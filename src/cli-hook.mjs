// The hook a command-line session runs after each tool call and before it finishes. Shepherd copies this file into its state
// folder and the hook runs the copy, so it uses only Node's own modules. It prints one waiting message for its own session, and
// what the cloud hook says of the same call, since one hook answers for both.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Copilot cuts a hook's text at 10,240 bytes, and the message's last line shows it arrived whole. The cloud line for a few dozen
// closed repositories fits in this.
const TEXT_MAX = 10240;
const CLOUD_ROOM = 4096;
const [root, event, blocks, ...cloud] = process.argv.slice(2);

// A cloud line is marked as told once it's asked for, so it's asked for only when there is room to print it. The message is
// already claimed here, so a slow answer is given up on and the message goes alone.
const CLOUD_MS = 10_000;
function cloudLine(input, used) {
  if (!blocks || used > TEXT_MAX - CLOUD_ROOM || !fs.existsSync(blocks)) return '';
  try { return JSON.parse(spawnSync(process.execPath, [...cloud, event], { input, encoding: 'utf8', timeout: CLOUD_MS, killSignal: 'SIGKILL' }).stdout).additionalContext ?? ''; } catch { return ''; }
}

let out = {}, input = '';
try {
  input = fs.readFileSync(0, 'utf8');
  const call = JSON.parse(input);
  // A subagent's tool call carries agentId. The message is for the session's own agent.
  if (!call.agentId && /^[a-z0-9-]+$/i.test(call.sessionId ?? '')) {
    const waiting = path.join(root, 'waiting');
    const name = fs.readdirSync(waiting).filter((f) => f.startsWith(`${call.sessionId}.`) && f.endsWith('.json')).sort()[0];
    if (name) {
      // Parallel tool calls run this at once; the rename lets one of them take the message. Shepherd puts back a claim that was
      // never finished, by its time.
      const now = new Date();
      const claimed = path.join(root, 'claimed', name);
      fs.utimesSync(path.join(waiting, name), now, now);
      fs.renameSync(path.join(waiting, name), claimed);
      const { text } = JSON.parse(fs.readFileSync(claimed, 'utf8'));
      const line = cloudLine(input, Buffer.byteLength(text));
      const whole = line && Buffer.byteLength(line) + 2 + Buffer.byteLength(text) <= TEXT_MAX ? `${line}\n\n${text}` : text;
      out = event === 'agentStop' ? { decision: 'block', reason: text } : { additionalContext: whole };
      fs.writeSync(1, JSON.stringify(out));
      fs.renameSync(claimed, path.join(root, 'given', name));
    }
  }
} catch { /* another call took it, or there is nothing to read */ }
if (!Object.keys(out).length) {
  const line = cloudLine(input, 0);
  fs.writeSync(1, JSON.stringify(line ? { additionalContext: line } : {}));
}
