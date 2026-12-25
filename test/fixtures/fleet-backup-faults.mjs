// Preloaded into scripts/fleet-db.mjs by test/fleet-backup.test.ts to inject faults at exact points.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import sqlite from 'node:sqlite';

const dir = process.env.FAULT_DIR;
const faults = new Set(process.env.FAULTS.split(','));
const marker = name => join(dir, name);
const read = name => Number(fs.readFileSync(marker(name), 'utf8'));
const block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Block the whole process, as a long SQLite or filesystem call would.
function pause() {
	fs.writeFileSync(marker('paused'), '');
	for (let i = 0; i < 2000 && !fs.existsSync(marker('resume')); i++) block(10);
}
const { statSync, statfsSync, fsyncSync, openSync } = fs;
const stagedSnapshot = () => join(dir, fs.readdirSync(dir).find(name => name.startsWith('.fleet-backup-')), 'snapshot.sqlite');
// Replace the private snapshot, as another process with access to the staging directory could.
function swap(contents) {
	const path = stagedSnapshot();
	fs.renameSync(path, marker('moved.sqlite'));
	if (contents) fs.writeFileSync(path, contents);
	else fs.symlinkSync(marker('prior.sqlite'), path);
}

// Clear a table root's cell count, which hides its rows from ordinary queries.
function damage(file) {
	const fd = fs.openSync(file, 'r+');
	fs.writeSync(fd, Buffer.alloc(2), 0, 2, Number(process.env.FAULT_OFFSET));
	fs.closeSync(fd);
}

if (process.send) {
	fs.writeFileSync(marker('reader-pid'), String(process.pid));
	if (faults.has('exit-at-start')) process.exit(0);
	const { backup } = sqlite;
	sqlite.backup = async (source, destination, options) => {
		if (faults.has('swap-at-copy')) swap();
		let paused = !faults.has('pause-copy');
		await backup(source, destination, paused ? options : { rate: 20, progress() {
			if (paused) return;
			paused = true;
			pause();
		} });
		if (faults.has('damage-copy')) damage(destination);
		if (faults.has('swap-after-copy')) swap();
	};
	fs.statfsSync = (...args) => {
		if (faults.has('damage-source')) damage(marker('fleet.sqlite'));
		if (faults.has('swap-before-copy')) swap();
		return faults.has('low-space') ? { bavail: 2 * 1024 ** 3 / 4096, bsize: 4096 } : statfsSync(...args);
	};
	fs.fsyncSync = fd => {
		if (faults.has('exit-before-verify')) process.exit(0);
		if (faults.has('sync-fails')) throw Object.assign(new Error('EIO: injected sync failure'), { code: 'EIO' });
		if (faults.has('pause-sync')) pause();
		return fsyncSync(fd);
	};
	const { disconnect } = process;
	process.disconnect = () => {
		if (faults.has('swap-after-verify')) swap('not a database');
		if (faults.has('edit-after-verify')) fs.writeFileSync(stagedSnapshot(), 'edited in place');
		return disconnect.call(process);
	};
} else {
	fs.statSync = (path, ...args) => {
		if (String(path).endsWith('-wal')) {
			if (faults.has('wal-stat-fails') && fs.existsSync(marker('paused'))) throw Object.assign(new Error('EIO: injected stat failure'), { code: 'EIO' });
			if (faults.has('wal-size')) return { size: read('wal-size') };
		}
		return statSync(path, ...args);
	};
	if (faults.has('wal-size')) sqlite.DatabaseSync.prototype.prepare = () => { throw new Error('injected: frame counts unavailable'); };
	if (faults.has('clock')) Object.defineProperty(performance, 'now', { value: () => read('clock') });
	if (faults.has('no-kill')) childProcess.ChildProcess.prototype.kill = () => false;
	const { prepare } = sqlite.DatabaseSync.prototype;
	if (faults.has('old-sqlite')) sqlite.DatabaseSync.prototype.prepare = function (sql) {
		if (sql.includes('wal_checkpoint')) fs.writeFileSync(marker('checkpointed'), '');
		return sql.includes('sqlite_version') ? { get: () => ({ version: '3.50.4' }) } : prepare.call(this, sql);
	};
	fs.openSync = (path, flags, ...args) => {
		if (faults.has('claim-fails') && flags === 'wx') throw Object.assign(new Error('ENOSPC: injected claim failure'), { code: 'ENOSPC' });
		return openSync(path, flags, ...args);
	};
	// Act at the last instant before publication, whichever call performs it.
	for (const name of ['linkSync', 'renameSync', 'copyFileSync']) {
		const call = fs[name];
		let armed = true;
		fs[name] = (from, to, ...args) => {
			const publishing = armed && String(to).endsWith('backup.sqlite');
			if (publishing) {
				armed = false;
				fs.writeFileSync(marker('publishing'), '');
				if (faults.has('destination-at-publish')) fs.writeFileSync(to, 'another job', { flag: 'wx' });
				if (faults.has('sidecar-at-publish')) fs.writeFileSync(to + '-wal', fs.readFileSync(marker('saved-wal')));
				if (faults.has('swap-at-publish')) swap('not a database');
			}
			call(from, to, ...args);
			if (publishing && faults.has('file-after-publish')) {
				fs.rmSync(to);
				fs.writeFileSync(to, 'another job');
			}
			if (publishing && faults.has('links-after-publish')) {
				fs.rmSync(to);
				fs.symlinkSync(marker('prior.sqlite'), to);
				swap();
			}
		};
	}
	if (faults.has('link-fails')) fs.linkSync = () => { throw Object.assign(new Error('EPERM: injected link failure'), { code: 'EPERM' }); };
	if (faults.has('directory-sync-fails')) fs.fsyncSync = () => { throw Object.assign(new Error('EINVAL: injected directory sync failure'), { code: 'EINVAL' }); };
}
syncBuiltinESMExports();
