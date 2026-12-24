// A pretend `ssh` for tests: `node fake-ssh.mjs <config.json> [-T] [-o opt | -oopt]… [--] <host> <command…>`. Like ssh, it joins
// the command words with spaces and gives the line to the far shell (zsh when there is one), passing stdin through as it comes.
// The config's hosts say how each host behaves: "up" answers as it goes; "down" refuses the connection (exit 255) without
// reading stdin; "cut" runs the command but loses the answer (the client is killed once the far side is done); "slow" runs the
// command but only answers after a long delay, so the caller's deadline kills it first. A host's `path` replaces the far PATH,
// as a bare non-interactive SSH PATH does. The far command runs in its own process group, so killing this client never kills
// it, as with a real ssh. Every call is logged to the config's log file with the stdin bytes that reached it.
// Nothing here touches a real host.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [configFile, ...args] = process.argv.slice(2);
const options = [];
const flags = [];
let i = 0;
for (; i < args.length && args[i].startsWith('-'); i++) {
  if (args[i] === '--') { i++; break; }
  if (args[i] === '-o') options.push(args[++i]);
  else if (args[i].startsWith('-o')) options.push(args[i].slice(2));
  else flags.push(args[i]);
}
const host = args[i];
const command = args.slice(i + 1).join(' ');
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const chunks = [];
const log = () => fs.appendFileSync(config.log, `${JSON.stringify({ host, flags, options, command, input: Buffer.concat(chunks).toString('utf8') })}\n`);
const far = config.hosts?.[host];
if (!far || far.mode === 'down') {
  log();
  process.stderr.write(`ssh: connect to host ${host} port 22: Connection refused\n`);
  process.exit(255);
}
const shell = ['/bin/zsh', '/usr/bin/zsh'].find((p) => fs.existsSync(p)) ?? '/bin/sh';
const child = spawn(shell, ['-c', command], {
  detached: true,
  env: { HOME: far.home, PATH: far.path ?? `${path.dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C.UTF-8' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const live = far.mode === 'up';
let out = '';
let err = '';
child.stdout.on('data', (c) => { if (live) process.stdout.write(c); else out += c; });
child.stderr.on('data', (c) => { if (live) process.stderr.write(c); else err += c; });
child.stdin.on('error', () => { /* the far side exited before reading it all */ });
process.stdin.on('data', (c) => { chunks.push(c); child.stdin.write(c); });
process.stdin.on('end', () => child.stdin.end());
child.on('close', (code) => {
  log();
  if (far.mode === 'cut') process.kill(process.pid, 'SIGKILL');
  const answer = () => {
    process.stdout.write(out, () => process.stderr.write(err, () => process.exit(code ?? 255)));
  };
  if (far.mode === 'slow') setTimeout(answer, 60000);
  else answer();
});
