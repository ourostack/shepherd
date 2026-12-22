import { parseProcessStart } from './abrupt-recovery.mjs';

// WebKit services are children of launchd, not of the app. When macOS won't
// identify the responsible PID, only infer ownership during an unambiguous launch.
const LAUNCH_MS = 5000;
const WEBKIT = /(?:^|\/)com\.apple\.WebKit\.(?:WebContent|GPU|Networking)$/;
const APP = /\/([^/]+\.app)\/Contents\/MacOS\/[^/]+$/;

export async function appMemory(run, uid) {
  const ps = await run('/bin/ps', ['-A', '-ww', '-o', 'pid=,uid=,rss=,lstart=,comm='], {
    timeout: 3000, maxBuffer: 16 << 20, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  const apps = [], helpers = [];
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+?)\s*$/.exec(line);
    if (!m || (uid !== 0 && Number(m[2]) !== uid)) continue;
    const bundle = APP.exec(m[5])?.[1];
    const web = WEBKIT.test(m[5]);
    if (!bundle && !web) continue;
    const row = { pid: Number(m[1]), uid: Number(m[2]), rss: Number(m[3]), start: parseProcessStart(m[4]).ms, bundle };
    if (web) helpers.push(row);
    else apps.push(row);
  }
  const mains = apps.filter((a) => a.bundle === 'GitHub Copilot.app');
  if (mains.length !== 1) return null;
  const [main] = mains;
  const result = { rssKiB: main.rss, webKitKiB: 0, estimatedKiB: 0, unmatchedKiB: 0 };
  // Bound all procinfo calls together, even on a host with many web views. Never elevate.
  const deadline = performance.now() + 1000;
  for (const helper of helpers) {
    if (helper.uid !== main.uid) continue;
    const timeout = Math.ceil(deadline - performance.now());
    let owner;
    if (uid === 0 && timeout > 0) {
      const info = await run('/bin/launchctl', ['procinfo', String(helper.pid)], { timeout }).catch(() => '');
      owner = Number(/^\s*responsible pid\s*=\s*(\d+)\s*$/m.exec(info)?.[1]);
    }
    if (owner > 0) {
      if (owner !== main.pid) continue;
    } else {
      const matches = apps.filter((a) => a.uid === helper.uid && a.start !== null && helper.start !== null
        && helper.start >= a.start && helper.start - a.start <= LAUNCH_MS);
      if (matches.length !== 1) { result.unmatchedKiB += helper.rss; continue; }
      if (matches[0] !== main) continue;
      result.estimatedKiB += helper.rss;
    }
    result.webKitKiB += helper.rss;
    result.rssKiB += helper.rss;
  }
  return result;
}

export function latestAppMemory(readings) {
  const last = readings.at(-1);
  if (last?.appMemory === undefined) return {};
  return { appMemory: last.appMemory && { at: last.at, ...last.appMemory } };
}

export function renderAppMemory(m) {
  if (!m) return 'Copilot RSS unavailable; check that the app is running and try shepherd responsiveness read';
  const mib = (kb) => `${Math.round(kb / 1024)} MiB`;
  const estimate = m.estimatedKiB === m.webKitKiB ? 'estimated by start time' : `${mib(m.estimatedKiB)} estimated by start time`;
  const web = m.webKitKiB ? ` (includes ${mib(m.webKitKiB)} WebKit${m.estimatedKiB ? `, ${estimate}` : ''})` : '';
  const unmatched = m.unmatchedKiB ? `; ${mib(m.unmatchedKiB)} WebKit unmatched, not included` : '';
  return `Copilot RSS: ${m.unmatchedKiB ? 'at least ' : ''}${mib(m.rssKiB)}${web}${unmatched} at ${new Date(m.at).toISOString()}`;
}
