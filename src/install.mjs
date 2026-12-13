// `shepherd install`: loads the macOS launch agent (`shepherd watch --every 60 --quiet`), or with `--cli` installs an
// executable `shepherd` shim onto PATH (default ~/.local/bin) for any agent host. Nothing here runs unless asked.
import { execFileGroup as execFile } from './group-exec.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LABEL = 'bot.ouro.shepherd';
export const WATCH_ARGS = ['watch', '--every', '60', '--quiet'];
export const CLI_SHIM_MARKER = '# shepherd-cli-shim';

// A Homebrew node runs from a versioned Cellar folder that the next upgrade removes; launchd and the CLI shim need the stable link.
export function stableNode(execPath, exists = fs.existsSync) {
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!cellar) return execPath;
  const [, prefix, formula] = cellar;
  return ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/home/linuxbrew/.linuxbrew/bin/node', `${prefix}/bin/node`, `${prefix}/opt/${formula}/bin/node`].find((p) => exists(p)) || execPath;
}
export const BIN = fileURLToPath(new URL('../bin/shepherd.mjs', import.meta.url));
export const defaultBinDir = (home = os.homedir()) => path.join(home, '.local', 'bin');
export const agentPath = (home = os.homedir()) => path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
export const logPath = (home = os.homedir()) => path.join(home, 'Library', 'Logs', 'shepherd-watch.launchd.log');

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const shQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const realOrResolve = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);

export function cliShim({ node, bin }) {
  return `#!/bin/sh\n${CLI_SHIM_MARKER}\nexec ${shQuote(node)} ${shQuote(bin)} "$@"\n`;
}

export function isOnPath(dir, envPath = process.env.PATH || '') {
  const want = realOrResolve(dir);
  return String(envPath || '').split(path.delimiter).filter(Boolean).some((entry) => realOrResolve(entry) === want);
}

function isShepherdSymlink(target) {
  try {
    const link = fs.readlinkSync(target);
    const resolved = path.resolve(path.dirname(target), link);
    const real = realOrResolve(target);
    const suffix = `${path.sep}bin${path.sep}shepherd.mjs`;
    return resolved.endsWith(suffix) || real.endsWith(suffix);
  } catch {
    return false;
  }
}

function isShepherdShim(target) {
  try {
    const fd = fs.openSync(target, 'r');
    try {
      const buf = Buffer.alloc(1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8').includes(CLI_SHIM_MARKER);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function renderCliInstall(r) {
  const lines = [`${r.dry_run ? 'would install' : 'installed'} shepherd CLI at ${r.path} -> ${r.bin}`];
  if (!r.on_path && r.path_hint) lines.push(`${r.binDir} is not on PATH. Add it: ${r.path_hint}`);
  if (r.dry_run) lines.push(r.text.trimEnd());
  return lines.join('\n');
}

// Writes an executable `shepherd` shim in `binDir` (default ~/.local/bin) pointing at `node` + `bin` (`bin/shepherd.mjs`).
// Refuses to overwrite an unrelated file, symlink or folder. dry: returns the shim and changes nothing.
export function installCli({
  home = os.homedir(),
  binDir = defaultBinDir(home),
  node = stableNode(process.execPath),
  bin = BIN,
  dry = false,
  envPath = process.env.PATH || '',
} = {}) {
  const resolvedBinDir = path.resolve(expandHome(binDir, home));
  const resolvedBin = realOrResolve(bin);
  const target = path.join(resolvedBinDir, 'shepherd');
  const onPath = isOnPath(resolvedBinDir, envPath);
  const pathHint = onPath
    ? null
    : resolvedBinDir === path.resolve(defaultBinDir(home))
      ? 'export PATH="$HOME/.local/bin:$PATH"'
      : `export PATH="${resolvedBinDir.replace(/(["\\$`])/g, '\\$1')}:$PATH"`;
  const text = cliShim({ node, bin: resolvedBin });
  const base = { dry_run: Boolean(dry), path: target, binDir: resolvedBinDir, bin: resolvedBin, node, on_path: onPath, path_hint: pathHint, text };

  if (/([/\\])node_modules\1/.test(resolvedBin)) {
    return { ok: false, code: 'node-modules', error: `${resolvedBin} sits inside a package dependency folder where Node cannot run Shepherd's TypeScript CLI`, ...base };
  }

  let existing = null;
  try { existing = fs.lstatSync(target); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  if (existing) {
    const owned = existing.isSymbolicLink() ? isShepherdSymlink(target) : existing.isFile() ? isShepherdShim(target) : false;
    if (!owned) {
      return { ok: false, code: 'exists', error: `${target} already exists and was not installed by shepherd`, ...base };
    }
  }

  if (dry) return { ok: true, error: null, ...base };

  fs.mkdirSync(resolvedBinDir, { recursive: true });
  if (existing?.isSymbolicLink()) fs.unlinkSync(target);
  const tmp = path.join(resolvedBinDir, `.shepherd.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    throw e;
  }
  return { ok: true, error: null, ...base };
}

export function watchPlist({ node, bin, log, path: searchPath }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${[node, bin, ...WATCH_ARGS].map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(searchPath)}</string>
  </dict>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
}

const run = (file, argv) => new Promise((res) => {
  execFile(file, argv, { timeout: 30000 }, (err, stdout, stderr) => res({
    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
    stderr: String(stderr || '').trim() || (err ? err.message : ''),
  }));
});

// Writes the plist and loads it (bootout, then bootstrap). dry: returns the plist text and changes nothing.
export async function install({ home = os.homedir(), node = stableNode(process.execPath), bin = BIN, dry = false, uid = process.getuid?.(), launchctl = (a) => run('/bin/launchctl', a) } = {}) {
  const file = agentPath(home), log = logPath(home);
  const searchPath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', path.join(home, '.ouro-cli', 'bin')].join(':');
  const text = watchPlist({ node, bin, log, path: searchPath });
  if (dry) return { ok: true, dry_run: true, label: LABEL, plist: file, log, text };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(file, text);
  await launchctl(['bootout', `gui/${uid}/${LABEL}`]);
  const r = await launchctl(['bootstrap', `gui/${uid}`, file]);
  return { ok: r.code === 0, dry_run: false, label: LABEL, plist: file, log, error: r.stderr.trim() || null, text };
}
