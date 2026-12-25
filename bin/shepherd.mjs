#!/usr/bin/env node
// `shepherd`: the command table, with its help, is in src/cli.mjs (`shepherd help`).
import { quietPipes } from '../lib/ouro-ui/registry/ouro/ax/cli.ts';

// SHEPHERD_HOME stands in for the home folder: every state, config and Copilot path Shepherd reads or writes sits under it. A harness
// that runs agents on scratch work (a skill evaluation) sets it, so nothing the agent runs can reach the real queue, config or app.
if (process.env.SHEPHERD_HOME) process.env.HOME = process.env.SHEPHERD_HOME;
const { main } = await import('../src/cli.mjs');

quietPipes(process);
const argv = process.argv.slice(2);
const [first, ...rest] = argv;
const words = first === undefined ? ['help'] : first === '--version' || first === '-v' ? ['version', ...rest] : argv;
process.exitCode = await main(words, process);
// The command is finished and its output written. All that can keep it running now is an app that never answers a WebSocket
// close, which Node waits on forever. A second is ample for a local app; the timer never delays a command that exits by itself.
setTimeout(() => process.exit(), 1000).unref();
