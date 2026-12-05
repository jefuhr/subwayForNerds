/** Read-only, one-shot NJ TRANSIT bus G2 capture for diagnosing empty light rail
 * boards. It makes exactly one authenticateUser call, then calls getTripUpdates
 * and getVehiclePositions once each; getGTFS is called once only with --static.
 * It writes nothing and prints a sanitized JSON summary (no token, credentials
 * or free text) to stdout. See docs/njt.md.
 *
 *   node_modules/.bin/tsx --env-file-if-exists=.env scripts/njt-capture.ts [--static] [--state-dir <dir>]
 */
import { runCapture } from '../server/njt-capture';

const usage = 'Usage: tsx --env-file-if-exists=.env scripts/njt-capture.ts [--static] [--state-dir <dir>]\n'
	+ '  --static           call getGTFS once instead of reading <state-dir>/njt-live-static.json\n'
	+ '  --state-dir <dir>  server state directory (default: $STATE_DIR or ./state); only read\n';
let fetchStatic = false, stateDir = process.env.STATE_DIR || 'state';
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
	if (args[index] === '--static') fetchStatic = true;
	else if (args[index] === '--state-dir' && args[index + 1]) stateDir = args[++index];
	else if (args[index] === '--help') { process.stdout.write(usage); process.exit(0); }
	else { process.stderr.write(usage); process.exit(2); }
}
const username = process.env.NJT_USERNAME ?? '', password = process.env.NJT_PASSWORD ?? '';
const { ok, summary } = await runCapture({ credentials: username && password ? { username, password } : undefined, stateDir, fetchStatic });
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
process.exitCode = ok ? 0 : 1;
