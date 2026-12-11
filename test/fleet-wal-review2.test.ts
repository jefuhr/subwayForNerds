import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, readFile, writeFile, symlink, utimes, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { FleetStore } from '../server/fleet-store.mjs';
import { FleetPackService } from '../server/fleet-pack';

const cli = resolve('scripts/fleet-db.mjs'), run = promisify(execFile);
const stagingModule = new URL('../scripts/fleet-backup-staging.mjs', import.meta.url).href;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const exists = async (file: string) => !!await stat(file).catch(() => undefined);

async function abandoned(dir: string) {
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e',
    `import {createBackupStaging} from ${JSON.stringify(stagingModule)}; const job=createBackupStaging(process.argv[1]); console.log(job.path); job.release();`, dir]);
  return stdout.trim();
}
function initialized(file: string) {
  const store = new FleetStore(file);
  store.importRoster([{ car_number: '1', car_class: 'R160' }], '2026-01-01', 1);
  store.close();
}

test('staged recovery input and canonical aliases are refused before its bytes can be reaped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-stage-source-'));
  try {
    const stage = await abandoned(dir), source = join(stage, 'snapshot.sqlite'), alias = join(dir, 'alias.sqlite');
    initialized(source);
    const original = await readFile(source);
    await symlink(source, alias);
    // The direct path is enough to reproduce the destructive deletion; the
    // alias must fail identically, without touching the nominated file.
    for (const input of [source, alias]) {
      const result = await Promise.allSettled([
        run(process.execPath, [cli, 'backup', input, join(dir, 'salvaged.sqlite')]),
      ]);
      assert.equal(result[0].status, 'rejected');
      assert.equal(await exists(source), true, 'nominated recovery source must survive');
      assert.deepEqual(await readFile(source), original);
      assert.match(String((result[0] as PromiseRejectedResult).reason), /staging namespace/);
      await assert.rejects(run(process.execPath, [cli, 'check', input]), /staging namespace/);
      assert.equal(await exists(join(dir, 'salvaged.sqlite')), false);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('nested and aliased output destinations refused; unexpected completed backup preserved by sibling scan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-stage-output-'));
  try {
    const source = join(dir,'source.sqlite'); initialized(source);
    const stage = await abandoned(dir), alias = join(dir,'alias');
    await symlink(stage, alias);
    for (const output of [join(stage,'completed.sqlite'), join(alias,'completed.sqlite')]) {
      await assert.rejects(run(process.execPath, [cli, 'backup', source, output]), /staging namespace/);
      assert.equal(await exists(output), false);
    }
    // Recreate the reviewer's previously published nested file directly;
    // a subsequent ordinary backup may not recurse through it.
    const completed = join(stage,'completed.sqlite');
    await copyFile(source, completed);
    const snapshot = join(stage,'snapshot.sqlite'); await copyFile(source,snapshot);
    const prior = await readFile(completed);
    const result = await run(process.execPath, [cli, 'backup', source, join(dir,'next.sqlite')]);
    assert.match(result.stderr, /Orphaned backup staging:.*bytes/);
    assert.deepEqual(await readFile(completed), prior);
    assert.deepEqual(await readFile(snapshot), prior);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('sibling scan preserves a genuine old nested live owner and its staging', async () => {
  const dir = await mkdtemp(join(tmpdir(),'fleet-stage-nested-'));
  let owner: ReturnType<typeof fork> | undefined;
  try {
    const source = join(dir,'source.sqlite'); initialized(source);
    const outer = await abandoned(dir), inner = join(outer,'.fleet-backup-v2-Nested');
    await mkdir(inner);
    await copyFile(join(outer,'owner'),join(inner,'owner'));
    const script = join(dir,'owner.mjs');
    await writeFile(script, `import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
const db=new DatabaseSync(join(process.argv[2],'.fleet-backup-jobs.sqlite'));
db.exec('BEGIN; SELECT name FROM sqlite_master');
process.send('holding');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);`);
    owner = fork(script,[outer],{execArgv:[]});
    const closed = once(owner,'close');
    await Promise.race([once(owner,'message'),closed.then(()=>{throw new Error('owner closed early')})]);
    await writeFile(join(inner,'snapshot.sqlite'),'live nested bytes');
    await run(process.execPath,[cli,'backup',source,join(dir,'sibling.sqlite')]);
    assert.equal(owner.exitCode,null); assert.equal(owner.signalCode,null);
    assert.equal(await readFile(join(inner,'snapshot.sqlite'),'utf8'),'live nested bytes');
  } finally {
    if (owner && owner.exitCode === null && owner.signalCode === null) {
      const closed=once(owner,'close'); owner.kill('SIGKILL'); await closed;
    }
    await rm(dir,{recursive:true,force:true});
  }
});

test('zero-length, generic and partial fleet sources fail both maintenance commands', async () => {
  const dir = await mkdtemp(join(tmpdir(),'fleet-uninitialized-'));
  try {
    const healthy = join(dir,'fleet.sqlite'); initialized(healthy);
    const zero = join(dir,'zero.sqlite'); await writeFile(zero,Buffer.alloc(0));
    const generic = join(dir,'generic.sqlite'), g = new DatabaseSync(generic);
    g.exec('CREATE TABLE unrelated(id INTEGER)'); g.close();
    const partial = join(dir,'partial.sqlite'), p = new DatabaseSync(partial);
    p.exec('CREATE TABLE migrations(version INTEGER PRIMARY KEY); INSERT INTO migrations VALUES(1)'); p.close();
    for (const source of [zero,generic,partial]) {
      const output = source+'.backup';
      const results = [];
      results.push(...await Promise.allSettled([run(process.execPath,[cli,'check',source])]));
      results.push(...await Promise.allSettled([run(process.execPath,[cli,'backup',source,output])]));
      assert.deepEqual(results.map(r=>r.status),['rejected','rejected']);
      for (const result of results) assert.match(String((result as PromiseRejectedResult).reason), /Uninitialized|fleet schema/);
      assert.equal(await exists(output),false);
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

async function packFixture() {
  const dir=await mkdtemp(join(tmpdir(),'fleet-reclaim-')), source=join(dir,'fleet.sqlite'), output=join(dir,'packs');
  const store=new FleetStore(source);
  store.importRoster([{car_number:'1',car_class:'R160'}],'2026-01-01',1);
  const options={reserveBytes:0}, service=new FleetPackService(source,output,options);
  await service.start();
  async function build(at:number,days:7|30) {
    const job=await service.request({equipment:[],yards:[],historyDays:days},Math.floor(at/1000));
    for(let i=0;i<1000 && service.status(job.jobId)?.state==='preparing';i++) await sleep(8);
    return service.status(job.jobId)!;
  }
  return {dir,output,store,options,service,build};
}

test('low-space reclaim protects the digest-verified older pack, not same-size damaged newer pack', async () => {
  const {dir,output,store,options,service,build}=await packFixture();
  try {
    const older=await build(Date.now()-7200000,7), newer=await build(Date.now()-7198000,30);
    assert.equal(older.state,'ready'); assert.equal(newer.state,'ready');
    const oldPath=join(output,older.manifest!.id+'.jsonl.gz'), path=join(output,newer.manifest!.id+'.jsonl.gz');
    const valid=await readFile(oldPath), broken=await readFile(path); broken[0]=0; await writeFile(path,broken);
    options.reserveBytes=Number.MAX_SAFE_INTEGER;
    const attempt=await build(Date.now(),7);
    assert.equal(attempt.state,'unavailable');
    assert.equal(service.status(older.jobId)?.state,'ready');
    assert.deepEqual(await readFile(oldPath),valid);
    assert.equal(await service.artifact(newer.manifest!.id),undefined);
  } finally { await service.stop(); store.close(); await rm(dir,{recursive:true,force:true}); }
});

test('low-space failed builds expire old unleased packs at the existing 24-hour boundary', async () => {
  const {dir,output,store,options,service,build}=await packFixture();
  try {
    const age=Date.now()-48*3600000, old=await build(age,7);
    assert.equal(old.state,'ready');
    const path=join(output,old.manifest!.id+'.jsonl.gz'); await utimes(path,age/1000,age/1000);
    options.reserveBytes=Number.MAX_SAFE_INTEGER;
    for(let i=0;i<2;i++) assert.equal((await build(Date.now(),7)).state,'unavailable');
    const retained=await service.artifact(old.manifest!.id);
    if (retained) { await retained.file.close(); retained.release(); }
    assert.equal(retained,undefined);
    assert.equal(await exists(path),false);
  } finally { await service.stop(); store.close(); await rm(dir,{recursive:true,force:true}); }
});

test('healthy initialized fleet backup restores committed WAL rows byte-for-byte', async () => {
  const dir = await mkdtemp(join(tmpdir(),'fleet-healthy-copy-'));
  const source = join(dir,'fleet.sqlite'), output = join(dir,'backup.sqlite');
  const store = new FleetStore(source);
  try {
    store.importRoster([{car_number:'7',car_class:'R160'}],'2026-01-01',1);
    store.db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE sample(id INTEGER PRIMARY KEY,payload BLOB,label TEXT); CREATE INDEX lab ON sample(label); BEGIN');
    const insert=store.db.prepare('INSERT INTO sample VALUES(?,?,?)');
    const sequence=Buffer.from(Array.from({length:256},(_,i)=>i));
    for(let i=1;i<=100;i++) insert.run(i,Buffer.concat(Array.from({length:i},()=>sequence)),'🚇'+i);
    store.db.exec('COMMIT');
    const rows=store.db.prepare('SELECT * FROM sample ORDER BY id').all();
    const hashRows=(records:typeof rows)=>{
      const hash=createHash('sha256');
      for(const {id,payload,label} of records) {
        const int=Buffer.alloc(8); int.writeBigUInt64BE(BigInt(id as number));
        for(const value of [int,Buffer.from(payload as Uint8Array),Buffer.from(label as string)]) {
          const len=Buffer.alloc(8); len.writeBigUInt64BE(BigInt(value.length)); hash.update(len).update(value);
        }
      }
      return hash.digest('hex');
    };
    await run(process.execPath,[cli,'check',source]);
    await run(process.execPath,[cli,'backup',source,output]);
    const restored=new DatabaseSync(output,{readOnly:true});
    try {
      const result=restored.prepare('SELECT * FROM sample ORDER BY id').all();
      assert.deepEqual(result,rows);
      assert.equal(hashRows(result),'a0a920c8ecfc3c49ba216d023af3dfc261e39317ff75bf5fd0d2b377ca16d9ef');
      assert.equal(hashRows(result),hashRows(rows));
      assert.deepEqual(restored.prepare('SELECT * FROM cars ORDER BY id').all(),store.db.prepare('SELECT * FROM cars ORDER BY id').all());
      assert.equal(restored.prepare('PRAGMA journal_mode').get()!.journal_mode,'delete');
      assert.equal(restored.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
    } finally { restored.close(); }
  } finally { store.close(); await rm(dir,{recursive:true,force:true}); }
});
