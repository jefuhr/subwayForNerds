import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readFile, writeFile, readdir } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { FleetStore } from '../server/fleet-store.mjs';

const cli=resolve('scripts/fleet-db.mjs'), run=promisify(execFile);
const stagingModule=new URL('../scripts/fleet-backup-staging.mjs',import.meta.url).href;
const exists=async(path:string)=>!!await stat(path).catch(()=>undefined);
async function abandoned(dir:string) {
  const {stdout}=await run(process.execPath,['--input-type=module','-e',
    `import {createBackupStaging} from ${JSON.stringify(stagingModule)}; const job=createBackupStaging(process.argv[1]); console.log(job.path); job.release();`,dir]);
  return stdout.trim();
}
function initialized(file:string) {
  const store=new FleetStore(file);
  store.importRoster([{car_number:'1',car_class:'R160'}],'2026-01-01',1); store.close();
}
async function sameInode(a:string,b:string) {
  const first=await stat(a), second=await stat(b).catch(()=>undefined);
  return second?.dev===first.dev && second.ino===first.ino;
}
const aliases = [
  ['uppercase',(name:string)=>name.replace('.fleet-backup-','.FLEET-BACKUP-')],
  ['Unicode Kelvin sign',(name:string)=>name.replace('backup','bacKup')],
] as const;

for(const [label,aliasName] of aliases) {
  test(`stored directory-entry identity rejects ${label} staging aliases before any deletion`,async t=>{
    const dir=await mkdtemp(join(tmpdir(),'fleet-staging-alias-'));
    try {
      const stage=await abandoned(dir), input=join(stage,'snapshot.sqlite');
      initialized(input);
      const aliasDir=join(dir,aliasName(basename(stage))), alias=join(aliasDir,'snapshot.sqlite');
      if (!await sameInode(input,alias)) { t.skip('volume does not resolve alias to the same inode'); return; }
      assert.equal(realpathSync.native(alias),realpathSync.native(input));
      const original=await readFile(input);
      // Backup first: on the old version a check would create an unexpected
      // lock sidecar, incidentally making the old recursive reaper skip it.
      const result=await Promise.allSettled([run(process.execPath,[cli,'backup',alias,join(dir,'salvage.sqlite')])]);
      assert.equal(await exists(input),true,'alias recovery attempt must never delete the original');
      assert.deepEqual(await readFile(input),original);
      assert.equal(result[0].status,'rejected');
      assert.match(String((result[0] as PromiseRejectedResult).reason),/staging namespace/);
      assert.equal(await exists(join(dir,'salvage.sqlite')),false);
      await assert.rejects(run(process.execPath,[cli,'check',alias]),/staging namespace/);
      const ordinary=join(dir,'ordinary.sqlite'); initialized(ordinary);
      await assert.rejects(run(process.execPath,[cli,'backup',ordinary,join(aliasDir,'new.sqlite')]),/staging namespace/);
      assert.equal(await exists(join(stage,'new.sqlite')),false);
      assert.deepEqual(await readFile(input),original);
    } finally { await rm(dir,{recursive:true,force:true}); }
  });
}

test('ordinary backup reports all abandoned marked stages and their logical size in both outputs without deleting',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fleet-detect-orphans-'));
  try {
    const source=join(dir,'source.sqlite'); initialized(source);
    // Hold the first shared lock while creating the second stage, to make
    // two genuine preexisting stages even on the old reaper implementation.
    const {stdout}=await run(process.execPath,['--input-type=module','-e',
      `import {createBackupStaging} from ${JSON.stringify(stagingModule)};const a=createBackupStaging(process.argv[1]),b=createBackupStaging(process.argv[1]);console.log(a.path);console.log(b.path);b.release();a.release();`,dir]);
    const stages=stdout.trim().split('\n');
    const expected=[];
    for(const [i,stage] of stages.entries()) {
      const path=join(stage,'snapshot.sqlite'), payload=Buffer.alloc(2048*(i+1),i+1);
      await writeFile(path,payload);
      const bytes=(await stat(join(stage,'owner'))).size+payload.length;
      expected.push({stage,path,payload,bytes});
    }
    const output=join(dir,'new.sqlite');
    const {stdout:result,stderr}=await run(process.execPath,[cli,'backup',source,output]);
    for(const {stage,path,payload,bytes} of expected) {
      assert.equal(await exists(path),true,'orphan detection must not delete the staged file');
      assert.deepEqual(await readFile(path),payload);
      const canonical=realpathSync.native(stage);
      for(const text of [result,stderr]) {
        assert.ok(text.includes(canonical),text);
        assert.ok(text.includes(`${bytes} bytes`),text);
      }
    }
    assert.equal(await exists(output),true);
    assert.equal((await readdir(dir)).filter(name=>name.startsWith('.fleet-backup-v2-')).length,2,'current job cleaned only itself');
  } finally { await rm(dir,{recursive:true,force:true}); }
});

for(const [label,ddl] of [
  ['historical migration ledger','INSERT INTO migrations VALUES(0)'],
  ['SQLite case-insensitive column','ALTER TABLE meta RENAME COLUMN data TO DATA'],
  ['SQLite case-insensitive table','ALTER TABLE meta RENAME TO meta_tmp; ALTER TABLE meta_tmp RENAME TO META'],
] as const) {
  test(`fleet check and backup accept ${label} that FleetStore reads and writes`,async()=>{
    const dir=await mkdtemp(join(tmpdir(),'fleet-schema-compatible-'));
    const source=join(dir,'source.sqlite'),output=join(dir,'copy.sqlite');
    let store: FleetStore|undefined;
    try {
      initialized(source);
      const db=new DatabaseSync(source); db.exec(ddl); db.close();
      store=new FleetStore(source);
      assert.equal(store.list({},1800000000).rows.length,1);
      store.observe([{namespace:'nyct',cars:[{number:'1',type:'R160'}],observation:{timestamp:1800000000,location:'Test',route:'E',tripKey:'synthetic'}}],1800000000);
      assert.equal(store.db.prepare("SELECT data AS value FROM meta WHERE key='observedAt'").get()!.value,'1800000000');
      // Execute sequentially, so reader-gate contention cannot hide a schema failure.
      const check=await Promise.allSettled([run(process.execPath,[cli,'check',source])]);
      const backup=await Promise.allSettled([run(process.execPath,[cli,'backup',source,output])]);
      assert.deepEqual([check[0].status,backup[0].status],['fulfilled','fulfilled'],JSON.stringify([check[0],backup[0]]));
      const restored=new DatabaseSync(output,{readOnly:true});
      try {
        assert.deepEqual(restored.prepare('SELECT * FROM migrations ORDER BY version').all(),store.db.prepare('SELECT * FROM migrations ORDER BY version').all());
        assert.deepEqual(restored.prepare('SELECT * FROM cars ORDER BY id').all(),store.db.prepare('SELECT * FROM cars ORDER BY id').all());
        assert.deepEqual(restored.prepare('SELECT * FROM meta ORDER BY key').all(),store.db.prepare('SELECT * FROM meta ORDER BY key').all());
        assert.equal(restored.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
      } finally { restored.close(); }
    } finally { store?.close(); await rm(dir,{recursive:true,force:true}); }
  });
}
