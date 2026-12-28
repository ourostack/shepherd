// The hook a command-line session runs after each tool call and before it finishes. Shepherd copies this file into its state
// folder and the hook runs the copy, so it uses only Node's own modules. It prints one waiting message for its own session.
import fs from 'node:fs';
import path from 'node:path';

const [root, event] = process.argv.slice(2);
let out = {};
try {
  const call = JSON.parse(fs.readFileSync(0, 'utf8'));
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
      out = event === 'agentStop' ? { decision: 'block', reason: text } : { additionalContext: text };
      fs.writeSync(1, JSON.stringify(out));
      fs.renameSync(claimed, path.join(root, 'given', name));
    }
  }
} catch { /* another call took it, or there is nothing to read */ }
if (!Object.keys(out).length) fs.writeSync(1, '{}');
