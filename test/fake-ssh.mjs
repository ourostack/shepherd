// A pretend `ssh` for tests: `node fake-ssh.mjs <config.json> -o … <host> <command…>`. Like ssh, it joins the command words with
// spaces and gives the line to the far shell (zsh when there is one), with stdin passed through. The config's hosts say how each
// host behaves: "up" answers; "down" refuses the connection (exit 255); "cut" runs the command but loses the answer (the client
// is killed once the far side is done); "slow" runs the command but only answers after a long delay, so the caller's deadline
// kills it first. The far command runs in its own process group, so killing this client never kills it, as with a real ssh.
// Every call is logged to the config's log file. Nothing here touches a real host.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [configFile, ...args] = process.argv.slice(2);
const options = [];
let i = 0;
while (args[i] === '-o') { options.push(args[i + 1]); i += 2; }
const host = args[i];
const command = args.slice(i + 1).join(' ');
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const input = fs.readFileSync(0);
fs.appendFileSync(config.log, `${JSON.stringify({ host, options, command, input: input.toString('utf8') })}\n`);
const far = config.hosts?.[host];
if (!far || far.mode === 'down') {
  process.stderr.write(`ssh: connect to host ${host} port 22: Connection refused\n`);
  process.exit(255);
}
const shell = ['/bin/zsh', '/usr/bin/zsh'].find((p) => fs.existsSync(p)) ?? '/bin/sh';
const child = spawn(shell, ['-c', command], {
  detached: true,
  env: { HOME: far.home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C.UTF-8' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
let out = '';
let err = '';
child.stdout.on('data', (c) => { out += c; });
child.stderr.on('data', (c) => { err += c; });
child.stdin.end(input);
child.on('close', (code) => {
  if (far.mode === 'cut') process.kill(process.pid, 'SIGKILL');
  const answer = () => {
    process.stdout.write(out);
    process.stderr.write(err);
    process.exit(code ?? 255);
  };
  if (far.mode === 'slow') setTimeout(answer, 60000);
  else answer();
});
