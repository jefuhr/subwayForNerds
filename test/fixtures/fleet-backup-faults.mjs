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
const { statSync, statfsSync, fsyncSync } = fs;

// Clear a table root's cell count, which hides its rows from ordinary queries.
function damage(file) {
	const fd = fs.openSync(file, 'r+');
	fs.writeSync(fd, Buffer.alloc(2), 0, 2, Number(process.env.FAULT_OFFSET));
	fs.closeSync(fd);
}

if (process.send) {
	fs.writeFileSync(marker('reader-pid'), String(process.pid));
	const { backup } = sqlite;
	sqlite.backup = async (source, destination, options) => {
		let paused = !faults.has('pause-copy');
		await backup(source, destination, paused ? options : { rate: 20, progress() {
			if (paused) return;
			paused = true;
			pause();
		} });
		if (faults.has('damage-copy')) damage(destination);
	};
	fs.statfsSync = (...args) => {
		if (faults.has('damage-source')) damage(marker('fleet.sqlite'));
		return faults.has('low-space') ? { bavail: 2 * 1024 ** 3 / 4096, bsize: 4096 } : statfsSync(...args);
	};
	fs.fsyncSync = fd => {
		if (faults.has('sync-fails')) throw Object.assign(new Error('EIO: injected sync failure'), { code: 'EIO' });
		if (faults.has('pause-sync')) pause();
		return fsyncSync(fd);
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
	if (faults.has('link-fails')) fs.linkSync = () => { throw Object.assign(new Error('EPERM: injected link failure'), { code: 'EPERM' }); };
	if (faults.has('directory-sync-fails')) fs.fsyncSync = () => { throw Object.assign(new Error('EINVAL: injected directory sync failure'), { code: 'EINVAL' }); };
}
syncBuiltinESMExports();
