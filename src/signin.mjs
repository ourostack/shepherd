// The morning sign-in queue. An agent flow that needs the owner to sign in or approve something (a QR code, a passkey, a device
// code, MFA, a headful browser sign-in, GitHub sudo) never prompts live: it queues one short item here (what, why, the one command
// that resumes it) and carries on. Once each morning the open items go out as ONE message, the owner does them in one sitting, and
// each flow resumes with its own command. The queue is a record in Shepherd's state folder; a write that fails throws, because an
// item that was not recorded would be lost.
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOuro, readJson, writeJson } from './store.mjs';
import { plain } from './notice.mjs';
import { ShepherdError } from './error.mjs';
import { wakeSender } from './wakes.mjs';
import { execFileGroup } from './group-exec.mjs';

export const signinFile = (env = process.env, home = os.homedir()) => env.SHEPHERD_SIGNIN_CONFIG || path.join(home, '.config', 'shepherd', 'signin.json');
export const queueFile = (d) => path.join(d.state, 'signin-queue.json');
export const DEFAULT_HOUR = 8;
export const DEFAULT_HOUSESITTER_AS = 'shepherd';

// { session, hour, personal, work, housesitter }: the session that gets the morning message and the local hour it goes out. With no
// session named, the agent (SHEPHERD_AGENT, else ouroboros) gets it with `ouro msg`, and tells the owner. `personal` splits the
// batch: when it names an A2A card, the owner's personal items go to that agent instead, as one item, and only work items stay with the
// session. `work` adds patterns (case-insensitive) that mark an item as work, beside the built-in ones (Microsoft, Teams and the like).
// `housesitter` routes unattended sign-ins to Housesitter first via signed `housesitter peer send --op signin`, keeping sent items out
// of the morning batch and falling back safely to the morning queue if routing fails or is off.
export function signinConfig(file = signinFile()) {
  const obj = readJson(file, {});
  const hour = Number.isInteger(obj.hour) && obj.hour >= 0 && obj.hour <= 23 ? obj.hour : DEFAULT_HOUR;
  return {
    session: typeof obj.session === 'string' && obj.session ? obj.session : null,
    hour,
    personal: personalConfig(obj.personal),
    work: Array.isArray(obj.work) ? obj.work.filter((w) => typeof w === 'string' && w) : [],
    housesitter: housesitterConfig(obj.housesitter),
  };
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
// { card, name, owner, ouro, identityFile }, or null when no card is named (then the whole batch goes to the session, as before).
function personalConfig(p) {
  if (!p || typeof p !== 'object' || !str(p.card)) return null;
  return { card: str(p.card), name: str(p.name) ?? 'the personal agent', owner: str(p.owner) ?? 'the owner', ouro: str(p.ouro), identityFile: str(p.identityFile) };
}

// { enabled: true, bin, as }, or null when omitted or not enabled. `housesitter: true` is shorthand for defaults.
function housesitterConfig(h) {
  if (h === true) return { enabled: true, bin: null, as: DEFAULT_HOUSESITTER_AS };
  if (!h || typeof h !== 'object' || h.enabled !== true) return null;
  return { enabled: true, bin: str(h.bin), as: str(h.as) ?? DEFAULT_HOUSESITTER_AS };
}

// The housesitter CLI: on PATH, or where its installer/Homebrew puts it (launchd's PATH is short).
export function findHousesitter(home = os.homedir(), env = process.env) {
  const onPath = (env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'housesitter')).find((p) => fs.existsSync(p));
  return onPath || [path.join(home, '.local', 'bin', 'housesitter'), '/opt/homebrew/bin/housesitter', '/usr/local/bin/housesitter'].find((p) => fs.existsSync(p)) || null;
}

// Content fingerprint of the ask Housesitter receives, so an unchanged repeat (even with fresher evidence.at) is never re-sent,
// while a keyed correction that changes what, why, resume, tool, expires or evidence output routes the updated ask once.
export const housesitterSig = (item) => crypto.createHash('sha256').update(JSON.stringify([
  item.what ?? '',
  item.why ?? '',
  item.resume ?? '',
  item.tool ?? '',
  item.key ?? '',
  item.expires ?? '',
  item.evidence?.command ?? '',
  item.evidence?.output ?? '',
])).digest('hex').slice(0, 16);

export const routedToHousesitter = (item) => item?.housesitter?.status === 'sent' && item.housesitter.sig === housesitterSig(item);

const read = (d) => {
  const q = readJson(queueFile(d), {});
  return {
    items: Array.isArray(q.items) ? q.items : [],
    dropped: Array.isArray(q.dropped) ? q.dropped : [],
    sentSig: q.sentSig && typeof q.sentSig === 'object' ? q.sentSig : {},
    sentIds: q.sentIds && typeof q.sentIds === 'object' ? q.sentIds : {},
    deliveryFailures: q.deliveryFailures && typeof q.deliveryFailures === 'object' ? q.deliveryFailures : {},
    lastSent: q.lastSent ?? null,
    lastSentPersonal: q.lastSentPersonal ?? null,
    personalRetryAt: q.personalRetryAt ?? null,
  };
};
const write = (d, q) => writeJson(queueFile(d), q);

// An ask reaches the owner only when it is current and verified. Queuing needs proof that the step fails without the sign-in (the
// failing command and its output, from the last EVIDENCE_WINDOW_MS); an item that is withdrawn, incomplete (no resume step, no request
// body, text cut off) or past its expiry (its own `expires`, a URL's expiry, or evidence older than MAX_AGE_MS once it has been sent
// at least once) is dropped by sweep. Proof older than EVIDENCE_WINDOW_MS is checked again live before the ask is queued or sent:
// see recheck. The drop is kept in `dropped` with its reason.
export const EVIDENCE_WINDOW_MS = 24 * 3600000;
export const MAX_AGE_MS = 48 * 3600000;
export const UNDELIVERED_GRACE_MS = 2 * 3600000;
export const RECHECK_MS = 60000;
const WHAT_MAX = 160;
const WHY_MAX = 240;
const droppedKept = 50;

const ts = (v) => { const t = typeof v === 'number' ? v : Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : null; };
const BODY_FLAG = /(^|\s)(-d|-f|-F|--data(-[a-z]+)?|--body|--input|--field|--raw-field|--json)(=|\s|$)/;
const BODY_FLAG_DANGLING = /(^|\s)(-d|-f|-F|--data(-[a-z]+)?|--body|--input|--field|--raw-field|--json)\s*$/;
const WRITE_CALL = /(\bgh\s+api\b|\bcurl\b)[^\n]*(-X|--request)[ =]*(PUT|POST|PATCH)\b/i;

// Why an item cannot be sent as written, or null when it is whole: the resume step is missing, ends where a request body should
// start, or is a write call with no body; or any text was cut off.
export function incomplete(item) {
  const resume = String(item.resume ?? '').trim();
  if (!resume) return 'it has no resume step';
  if ([item.what, item.why, resume].some((t) => /(…|\.\.\.)\s*$/.test(String(t ?? '').trim()))) return 'its text was cut off';
  if (BODY_FLAG_DANGLING.test(resume) || /<<-?\s*['"]?\w+['"]?\s*$/.test(resume)) return 'its resume step ends where the request body should be';
  if (WRITE_CALL.test(resume) && !BODY_FLAG.test(resume)) return 'its resume step is a write request with no body';
  return null;
}

const deliveredAtOf = (item) => ts(item?.sentAt) ?? (routedToHousesitter(item) && item.housesitter.delivery !== 'queued' ? ts(item.housesitter.sentAt) : null);

function inferredSentIds(q, cfg = null) {
  const ids = new Set();
  if (q?.sentIds && typeof q.sentIds === 'object') {
    for (const idsOfRoute of Object.values(q.sentIds)) {
      if (Array.isArray(idsOfRoute)) for (const id of idsOfRoute) ids.add(id);
    }
  }
  if (!q?.sentSig || typeof q.sentSig !== 'object') return ids;
  const open = forMorning(q.items ?? []);
  if (!open.length) return ids;
  const parts = cfg ? split(open, cfg) : { work: open, personal: open };
  for (const route of ['work', 'personal']) {
    if (Array.isArray(q.sentIds?.[route])) continue;
    if (q.sentSig[route] && parts[route].length && sig(parts[route]) === q.sentSig[route]) {
      for (const item of parts[route]) ids.add(item.id);
    }
  }
  return ids;
}

export function wasSent(item, q = null, cfg = null) {
  if (deliveredAtOf(item) != null) return true;
  return q ? inferredSentIds(q, cfg).has(item?.id) : false;
}

// Runs an ask's evidence command again, live, as `sh -c` would. Only a live failure keeps proof current: { output } when it still
// fails; { reason } to drop the ask when it now passes, or cannot be run (a syntax error, a missing command, a timeout).
export function recheck(command, run = spawnSync) {
  const sh = (args) => run('/bin/sh', args, { encoding: 'utf8', timeout: RECHECK_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  const r = sh(['-n', '-c', command]).status === 0 ? sh(['-c', command]) : { status: 2, error: { code: 'a syntax error' } };
  if (r.status === 0) return { reason: `resolved: \`${plain(command, 100)}\` passes now` };
  if (r.error || r.status == null || r.status === 126 || r.status === 127) return { reason: `unverified: \`${plain(command, 100)}\` could not be run again (${r.error?.code ?? `exit ${r.status}`})` };
  return { output: plain(`${r.stdout ?? ''} ${r.stderr ?? ''}`, 1000) || `exit ${r.status}` };
}
const stale = (item, now) => now - (ts(item.evidence?.at) ?? now) > EVIDENCE_WINDOW_MS;

const dropMeta = (item, delivered) => {
  const sentAt = deliveredAtOf(item);
  if (sentAt != null) return { sent: true, sentAt: new Date(sentAt).toISOString() };
  return delivered ? { sent: true } : {};
};

function pruneFailures(failures, items) {
  if (!failures || typeof failures !== 'object') return {};
  const openIds = new Set(forMorning(items).map((i) => i.id));
  const next = {};
  for (const [route, entry] of Object.entries(failures)) {
    if (!entry || !Array.isArray(entry.ids)) continue;
    const keptIds = entry.ids.filter((id) => openIds.has(id));
    if (keptIds.length) next[route] = keptIds.length === entry.ids.length ? entry : { ...entry, ids: keptIds };
  }
  return next;
}

const URL_EXPIRY = /[?&](?:expires?|expires_at|exp|se)=([0-9]{10}|[0-9]{4}-[0-9]{2}-[0-9]{2}[0-9T:.Z+-]*)/gi;
// When the item stops being worth asking, or null: its own `expires`, the earliest expiry a URL in it carries, or (only once
// the item has been part of a successful send) MAX_AGE_MS after the evidence that it was needed, with at least EVIDENCE_WINDOW_MS
// after delivery so a late-delivered ask does not vanish right after reaching the owner.
export function expiryOf(item, { delivered = wasSent(item) } = {}) {
  const found = [];
  if (item.expires != null) found.push(ts(item.expires));
  for (const m of [item.what, item.why, item.resume].join('\n').matchAll(URL_EXPIRY)) found.push(/^\d{10}$/.test(m[1]) ? Number(m[1]) * 1000 : ts(m[1]));
  if (delivered) {
    const at = ts(item.evidence?.at);
    const sentAt = deliveredAtOf(item);
    if (at != null) found.push(sentAt != null ? Math.max(at + MAX_AGE_MS, sentAt + EVIDENCE_WINDOW_MS) : at + MAX_AGE_MS);
  }
  const real = found.filter((t) => t != null);
  return real.length ? Math.min(...real) : null;
}

// Why an open item must not go out now, or null. Legacy items with no evidence are unverified and drop the same way.
export function staleReason(item, now, { delivered = wasSent(item) } = {}) {
  if (item.withdrawnAt) return 'withdrawn';
  const bad = incomplete(item);
  if (bad) return `incomplete: ${bad}`;
  if (!item.evidence?.command || !item.evidence?.output) return 'unverified: no evidence that the step fails without the sign-in';
  const end = expiryOf(item, { delivered });
  if (end != null && end <= now) return `expired at ${new Date(end).toISOString()}`;
  return null;
}

// Drops every open item that is withdrawn, incomplete, unverified or expired and records why. An open item whose proof is older
// than EVIDENCE_WINDOW_MS is checked again live (d.recheck in tests): it is dropped unless the check still fails, and then its proof is
// the live run.
export function sweep(d, cfg = null) {
  const q = read(d);
  const now = d.now();
  const sentSet = inferredSentIds(q, cfg);
  const gone = [];
  let changed = false;
  const keep = [];
  for (const i of q.items) {
    if (i.doneAt) { keep.push(i); continue; }
    const delivered = deliveredAtOf(i) != null || sentSet.has(i.id);
    const { staleEvidence: legacy, ...item } = i;
    const expired = staleReason(i, now, { delivered });
    const live = !expired && stale(i, now) ? (d.recheck ?? recheck)(i.evidence.command) : null;
    const reason = expired ?? live?.reason;
    if (reason || live || legacy) changed = true;
    if (reason) gone.push({ id: i.id, what: i.what, reason, at: new Date(now).toISOString(), ...dropMeta(i, delivered) });
    else keep.push(live ? { ...item, evidence: { ...i.evidence, output: live.output, at: new Date(now).toISOString() } } : item);
  }
  const deliveryFailures = pruneFailures(q.deliveryFailures, keep);
  if (Object.keys(deliveryFailures).length !== Object.keys(q.deliveryFailures).length) changed = true;
  if (changed) write(d, { ...q, items: keep, deliveryFailures, dropped: gone.length ? [...q.dropped, ...gone].slice(-droppedKept) : q.dropped });
  return gone;
}

const refuse = (problem, fix) => new ShepherdError({ code: 'signin-item', problem, fix });
const EVIDENCE_FIX = 'shepherd signin queue ... --evidence-command "<the command you ran>" --evidence-output "<what it printed when it failed>" (run it now, within the last day, and give the real output)';

// Queues one item and returns it. A repeat of an open item (the same key, else the same tool asking for the same thing) is merged into
// it: the open item comes back with merged: true. A keyed repeat replaces the open item's words, resume command and evidence, so an
// asker can correct its ask without a duplicate; an unkeyed repeat records nothing new. The resume command is stored exactly as given; only the
// owner-facing what and why are flattened. `forWhom` names someone other than the owner; that item is recorded but never goes in the owner's batch.
// `evidence` is { command, output, at }: the failing command (kept byte for byte, since it is run again), what it printed and when it ran
// (now when omitted); without it the ask is refused.
export function queue(d, { what, why, resume, tool, key, forWhom, scope, evidence, expires }) {
  const clean = { what: plain(what ?? '', WHAT_MAX), why: plain(why ?? '', WHY_MAX), resume: typeof resume === 'string' ? resume.trim().slice(0, 2000) : '', tool: plain(tool ?? 'agent', 60) };
  if (!clean.what || !clean.why || !clean.resume) throw refuse('an item needs what, why and the command that resumes it', 'shepherd signin queue --what "<what to sign in to>" --why "<what is waiting>" --resume "<the one command>" ' + EVIDENCE_FIX.replace('shepherd signin queue ... ', ''));
  if (scope != null && !SCOPES.includes(scope)) throw refuse(`scope is work or personal, not ${scope}`, 'shepherd signin queue ... --scope work');
  if (clean.what.endsWith('…') || clean.why.endsWith('…')) throw refuse(`what is at most ${WHAT_MAX} characters and why at most ${WHY_MAX}; this was cut off, and a cut-off ask is not sent`, 'shorten --what and --why so they fit whole');
  const bad = incomplete(clean);
  if (bad) throw refuse(`the ask is incomplete: ${bad}`, 'give the whole resume command, including any request body');
  const now = d.now();
  const proof = { command: typeof evidence?.command === 'string' ? evidence.command.trim().slice(0, 2000) : '', output: plain(evidence?.output ?? '', 1000), at: evidence?.at == null || evidence.at === '' ? now : ts(evidence.at) };
  if (!proof.command || proof.output.length < 8) throw refuse('no evidence that the step fails without this sign-in, so it is not queued', EVIDENCE_FIX);
  if (proof.at == null || proof.at > now + 300000) throw refuse('the evidence time is not a time in the past', 'give --evidence-at as an ISO time, or leave it out for now');
  const live = stale({ evidence: proof }, now) ? (d.recheck ?? recheck)(proof.command) : null;
  if (live?.reason) throw refuse(`the evidence is more than a day old, and checked again now it is ${live.reason}, so it is not queued`, `queue it only while ${EVIDENCE_FIX.replace('shepherd signin queue ... ', '')} fails`);
  if (live) Object.assign(proof, { output: live.output, at: now });
  if (expires != null && expires !== '' && ts(expires) == null) throw refuse('expires is not a time', 'give --expires as an ISO time');
  const extra = { ...(key ? { key: plain(key, 80) } : {}), ...(forWhom && !isOwner(forWhom) ? { for: plain(forWhom, 60) } : {}), ...(scope ? { scope } : {}), ...(expires ? { expires: new Date(ts(expires)).toISOString() } : {}) };
  const item = { id: crypto.createHash('sha256').update(`${clean.tool}|${clean.what}|${clean.resume}|${now}`).digest('hex').slice(0, 8), ...clean, ...extra, evidence: { ...proof, at: new Date(proof.at).toISOString() }, at: new Date(now).toISOString(), doneAt: null };
  const expired = staleReason(item, now);
  if (expired) throw refuse(`the ask is already stale: ${expired}`, 'queue it only while it is current');
  sweep(d);
  const q = read(d);
  const open = q.items.find((i) => !i.doneAt && (extra.key ? i.key === extra.key : !i.key && i.tool === clean.tool && i.what === clean.what));
  if (open && extra.key) {
    // A keyed repeat is the asker's current word on that ask: it corrects the open item in place, keeping its id and first time.
    // Preserve Housesitter routing and delivery state when the ask itself did not change, so recurring jobs never re-send duplicates.
    const sameContent = housesitterSig(open) === housesitterSig(item);
    const sameHs = open.housesitter && open.housesitter.sig === housesitterSig(item);
    const corrected = {
      ...item,
      id: open.id,
      at: open.at,
      ...(sameHs ? { housesitter: open.housesitter } : {}),
      ...(sameContent && open.sentAt ? { sentAt: open.sentAt } : {}),
      ...(sameContent ? (open.revisedAt ? { revisedAt: open.revisedAt } : {}) : { revisedAt: item.at }),
    };
    let sentSig = q.sentSig;
    let sentIds = q.sentIds;
    if (!sameContent) {
      sentSig = { ...q.sentSig };
      sentIds = { ...q.sentIds };
      for (const route of new Set([...Object.keys(sentIds), ...Object.keys(sentSig)])) {
        if (Array.isArray(sentIds[route])) {
          if (sentIds[route].includes(open.id)) {
            sentIds[route] = sentIds[route].filter((id) => id !== open.id);
            delete sentSig[route];
          }
        } else if (sentSig[route]) {
          delete sentSig[route];
        }
      }
    }
    write(d, { ...q, items: q.items.map((i) => (i === open ? corrected : i)), sentSig, sentIds });
    return { ...corrected, merged: true };
  }
  if (open) return { ...open, merged: true };
  write(d, { ...q, items: [...q.items, item] });
  return item;
}

// The agent that queued an ask takes it back (it was resolved, or turned out not to be needed). It is dropped and never sent.
export function withdraw(d, id, note) {
  const q = read(d);
  const hit = q.items.find((i) => i.id === id && !i.doneAt);
  if (!hit) return null;
  const delivered = wasSent(hit, q);
  const entry = { id: hit.id, what: hit.what, reason: `withdrawn${note ? `: ${plain(note, 160)}` : ''}`, at: new Date(d.now()).toISOString(), ...dropMeta(hit, delivered) };
  const items = q.items.filter((i) => i !== hit);
  write(d, { ...q, items, deliveryFailures: pruneFailures(q.deliveryFailures, items), dropped: [...q.dropped, entry].slice(-droppedKept) });
  return entry;
}

const SCOPES = ['work', 'personal'];

// Work is anything for the owner's employer: Microsoft accounts and services, Teams, and whatever signin.json's `work` adds (work
// repositories, a work GitHub account). Everything else is personal. An item queued with an explicit scope keeps it. The built-in words
// are matched in what, why and tool only (a resume command's paths say little); the configured patterns are matched in the resume too.
const WORK = /\b(microsoft|(?<!github )teams|azure|entra|outlook|office ?365|m365|sharepoint|onedrive for business|dev\.azure\.com|visualstudio\.com|aka\.ms|work github account)\b/i;
export function scopeOf(item, work = []) {
  if (SCOPES.includes(item.scope)) return item.scope;
  const words = [item.what, item.why, item.tool].join('\n');
  const all = `${words}\n${item.resume ?? ''}`.toLowerCase();
  return WORK.test(words) || work.some((w) => all.includes(w.toLowerCase())) ? 'work' : 'personal';
}

const isOwner = (who) => /^(owner|the owner|operator|the operator)?$/i.test(String(who).trim());
// Open items that go in the owner's morning batch; items for someone else wait for them.
export const mine = (items) => items.filter((i) => !i.for);
// Open owner items that still belong in the morning batch: items already routed to Housesitter stay out so the owner is not woken twice.
export const forMorning = (items) => items.filter((i) => !i.doneAt && !i.for && !routedToHousesitter(i));

export const list = (d) => { sweep(d); return read(d).items.filter((i) => !i.doneAt); };
export const dropped = (d) => read(d).dropped;
export const status = (d, id) => { sweep(d); const q = read(d); return q.items.find((i) => i.id === id) ?? (q.dropped.find((x) => x.id === id) ? { ...q.dropped.find((x) => x.id === id), dropped: true } : null); };

// Marks one item (or every open one) done. Returns the items it marked.
export function done(d, id) {
  const q = read(d);
  const at = new Date(d.now()).toISOString();
  const marked = [];
  const items = q.items.map((i) => {
    if (i.doneAt || (id !== 'all' && i.id !== id)) return i;
    const next = { ...i, doneAt: at };
    marked.push(next);
    return next;
  });
  if (marked.length) {
    const kept = items.filter((i) => !i.doneAt || Date.parse(i.doneAt) > d.now() - 7 * 86400000);
    write(d, { ...q, items: kept, deliveryFailures: pruneFailures(q.deliveryFailures, kept) });
  }
  return marked;
}

// The one message: every open item, what it is and the command that resumes it once the owner has done it.
export function batchMessage(items) {
  if (!items.length) return null;
  return [
    `Morning sign-ins: ${items.length} thing${items.length === 1 ? '' : 's'} waiting on the owner. Tell the owner on Teams as one message; they do them in one sitting, then run each resume command and \`shepherd signin done <id>\`.`,
    ...items.map((i, n) => `${n + 1}. [${i.id}] ${i.what}: ${i.why}. Resume: ${/\n/.test(i.resume) ? `\n\`\`\`\n${i.resume}\n\`\`\`` : i.resume}${proofLine(i)}`),
  ].join('\n');
}
const proofLine = (i) => (i.evidence ? ` Proof (${i.evidence.at}): \`${plain(i.evidence.command, 100)}\` printed: ${plain(i.evidence.output, 120)}` : '');

const dayKey = (ms) => { const t = new Date(ms); return `${t.getFullYear()}-${t.getMonth() + 1}-${t.getDate()}`; };
const isoDay = (ms) => { const t = new Date(ms); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
export const dedupeKey = (ms) => `shepherd-signin-${isoDay(ms)}`;

// The personal items as ONE item in the personal agent's intake format: from, urgency, ask, why only the owner, steps, deadline and
// a dedupe key, so a resend on the same day is the same item.
export function personalMessage(items, { owner = 'the owner', now = Date.now(), host = os.hostname() } = {}) {
  if (!items.length) return null;
  const n = `${items.length} sign-in${items.length === 1 ? '' : 's'}`;
  return [
    `from: Shepherd, the morning sign-in queue on ${host}`,
    'urgency: today',
    `ask: ${n} waiting on ${owner}; do them in one sitting.`,
    `why only ${owner}: each needs ${owner}'s own sign-in, passkey or approval, which no agent can give.`,
    'steps:',
    ...items.map((i, k) => `${k + 1}. [${i.id}] ${i.what}: ${i.why}. Then run: ${/\n/.test(i.resume) ? `\n\`\`\`\n${i.resume}\n\`\`\`` : i.resume}${proofLine(i)}`),
    `${items.length + 1}. Then \`shepherd signin done <id>\` on ${host} for each one done.`,
    `deadline: end of today (${isoDay(now)}); each flow stays paused until it is done.`,
    `dedupe key: ${dedupeKey(now)}`,
  ].join('\n');
}

export const fallbackNote = (name) => `${name.charAt(0).toUpperCase()}${name.slice(1)} unreachable, so this came here.`;

// Who gets what this morning: { work, personal } item lists. With no personal agent configured everything is work (the old batch).
export function split(items, cfg) {
  if (!cfg.personal) return { work: items, personal: [] };
  const work = [];
  const personal = [];
  for (const i of items) (scopeOf(i, cfg.work) === 'work' ? work : personal).push(i);
  return { work, personal };
}

// What a route last sent, as the ids it held: the same set is never sent again, on any later day.
const sig = (items) => crypto.createHash('sha256').update(items.map((i) => (typeof i === 'string' ? i : i.id)).sort().join(',')).digest('hex').slice(0, 16);
function pendingOf(q, cfg, now) {
  const today = dayKey(now);
  const sentSet = inferredSentIds(q, cfg);
  const live = q.items.filter((i) => !i.doneAt && !staleReason(i, now, { delivered: deliveredAtOf(i) != null || sentSet.has(i.id) }));
  const { work, personal } = split(forMorning(live), cfg);
  const fresh = (items, route, sentDay) => (sentDay !== today && items.length && q.sentSig[route] !== sig(items) ? items : []);
  return { work: fresh(work, 'work', q.lastSent), personal: fresh(personal, 'personal', q.lastSentPersonal), retryAt: q.personalRetryAt, all: { work, personal } };
}
const pending = (d, cfg) => {
  sweep(d, cfg);
  return pendingOf(read(d), cfg, d.now());
};

// The payload Housesitter's `op: signin` playbook expects: item id, host, optional key, tool, what, why, byte-for-byte resume command,
// evidence, optional expiry, and the done command that closes the item once the pause is cleared.
export function housesitterMessage(item, { host = os.hostname() } = {}) {
  const resume = /\n/.test(item.resume) ? `\n\`\`\`\n${item.resume}\n\`\`\`` : item.resume;
  return [
    `id: ${item.id}`,
    `host: ${host}`,
    ...(item.key ? [`key: ${item.key}`] : []),
    `tool: ${item.tool}`,
    `what: ${item.what}`,
    `why: ${item.why}`,
    `resume: ${resume}`,
    ...(item.evidence ? [`evidence: (${item.evidence.at}) \`${plain(item.evidence.command, 100)}\` printed: ${plain(item.evidence.output, 120)}`] : []),
    ...(item.expires ? [`expires: ${item.expires}`] : []),
    `done: shepherd signin done ${item.id}`,
  ].join('\n');
}

export const HOUSESITTER_TIMEOUT_MS = 30000;
export const HOUSESITTER_MAX_ATTEMPTS = 3;
export const HOUSESITTER_WHY = 'Shepherd sign-in queue: route an unattended Mac sign-in to Housesitter so it can sign in through the KVM and clear the job pause';

// Sends one signed `signin` peer request with `housesitter peer send <text> --op signin [--as <sender>] --json --why <reason>`.
// Uses execFileGroup (never a shell) so a timed-out child group is cleaned up. Resolves { ok, messageId, delivery, error }; never throws.
export function housesitterSender(housesitter, run = execFileGroup, find = () => housesitter.bin ?? findHousesitter()) {
  return (text) => new Promise((resolve) => {
    const bin = find();
    if (!bin) return resolve({ ok: false, messageId: null, delivery: null, error: 'the housesitter CLI was not found' });
    const args = ['peer', 'send', text, '--op', 'signin'];
    if (housesitter.as) args.push('--as', housesitter.as);
    args.push('--json', '--why', HOUSESITTER_WHY);
    run(bin, args, { timeout: HOUSESITTER_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      let r = null;
      for (const stream of [stdout, stderr]) {
        const last = String(stream ?? '').trim().split('\n').filter(Boolean).pop();
        if (!last) continue;
        try { const parsed = JSON.parse(last); if (parsed && typeof parsed === 'object') { r = parsed; break; } } catch {}
      }
      if (r?.ok === false) return resolve({ ok: false, messageId: typeof r.id === 'string' && r.id ? r.id : null, delivery: null, error: plain(r.problem ?? r.error ?? r.reason ?? r.message ?? 'refused', 240) });
      if (err?.killed) return resolve({ ok: false, messageId: null, delivery: null, error: 'housesitter peer send timed out' });
      if (err) return resolve({ ok: false, messageId: null, delivery: null, error: plain(String(stderr || stdout || err.message), 240) || 'housesitter peer send failed' });
      const messageId = typeof r?.id === 'string' && r.id ? r.id : null;
      if (r?.status === 'queued' && r?.error) return resolve({ ok: false, messageId, delivery: 'queued', error: plain(r.error, 240) });
      resolve({ ok: true, messageId, delivery: r?.status === 'queued' ? 'queued' : 'sent', error: null });
    });
  });
}

// Routes eligible open owner items to Housesitter via signed `signin` peer messages. Deduplicates by `housesitterSig`, backs off
// failed sends by RETRY_MS up to HOUSESITTER_MAX_ATTEMPTS (without re-sending a message already written to Housesitter's outbox),
// and records the routing state on each item so sent items stay out of the morning batch while failed items fall back safely.
export async function routeHousesitter(d, cfg = signinConfig(), send = cfg.housesitter ? housesitterSender(cfg.housesitter) : null, { id = null, host = os.hostname() } = {}) {
  if (!cfg.housesitter?.enabled || !send) return { routed: [], failed: [], skipped: [] };
  sweep(d);
  const now = d.now();
  const candidates = read(d).items.filter((i) => !i.doneAt && !i.for && (id == null || i.id === id));
  const routed = [];
  const failed = [];
  const skipped = [];
  for (const item of candidates) {
    const fp = housesitterSig(item);
    const hs = item.housesitter;
    if (hs?.status === 'sent' && hs.sig === fp) {
      skipped.push(item.id);
      continue;
    }
    if (hs?.status === 'failed' && hs.sig === fp) {
      const attempts = Number.isInteger(hs.attempts) ? hs.attempts : 1;
      const prevAt = ts(hs.attemptedAt);
      if (attempts >= HOUSESITTER_MAX_ATTEMPTS || (prevAt != null && now - prevAt < RETRY_MS)) {
        skipped.push(item.id);
        continue;
      }
    }
    let r;
    try {
      r = await send(housesitterMessage(item, { host }));
    } catch (e) {
      r = { ok: false, messageId: null, delivery: null, error: plain(e?.message ?? String(e), 240) || 'housesitter peer send failed' };
    }
    const at = new Date(d.now()).toISOString();
    const prevAttempts = hs?.status === 'failed' && hs.sig === fp && Number.isInteger(hs.attempts) ? hs.attempts : 0;
    const record = r?.ok
      ? { status: 'sent', delivery: r.delivery ?? 'sent', sentAt: at, messageId: r.messageId ?? null, sig: fp }
      : { status: 'failed', attemptedAt: at, attempts: r?.messageId ? HOUSESITTER_MAX_ATTEMPTS : prevAttempts + 1, error: plain(r?.error ?? 'housesitter peer send failed', 240), ...(r?.messageId ? { messageId: r.messageId } : {}), sig: fp };
    const latest = read(d);
    let updated = false;
    const nextItems = latest.items.map((cur) => {
      if (cur.id !== item.id || cur.doneAt || housesitterSig(cur) !== fp) return cur;
      updated = true;
      return { ...cur, housesitter: record };
    });
    if (updated) write(d, { ...latest, items: nextItems, deliveryFailures: pruneFailures(latest.deliveryFailures, nextItems) });
    if (r?.ok) routed.push({ id: item.id, messageId: record.messageId, delivery: record.delivery });
    else failed.push({ id: item.id, error: record.error });
  }
  return { routed, failed, skipped };
}

function scheduledAt(ms, hour) {
  const t = new Date(ms);
  t.setHours(hour, 0, 0, 0);
  return t.getTime();
}

function nextFailure(existing, items, err, now, hour, q, cfg) {
  const unsent = items.filter((i) => !wasSent(i, q, cfg));
  const basis = unsent.length ? unsent : items;
  const ids = basis.map((i) => i.id);
  const idSet = new Set(ids);
  const sameBatch = existing && Array.isArray(existing.ids) && existing.ids.some((id) => idSet.has(id));
  const earliestItem = unsent.length ? Math.min(...unsent.map((i) => Math.max(ts(i.at) ?? now, ts(i.revisedAt) ?? 0))) : now;
  const computedDue = Math.max(scheduledAt(now, hour), earliestItem);
  const at = new Date(now).toISOString();
  return {
    dueAt: sameBatch && ts(existing.dueAt) != null ? existing.dueAt : new Date(computedDue).toISOString(),
    firstAt: sameBatch && ts(existing.firstAt) != null ? existing.firstAt : at,
    lastAt: at,
    attempts: (sameBatch && Number.isInteger(existing.attempts) ? existing.attempts : 0) + 1,
    error: plain(err || 'send failed', 240) || 'send failed',
    ids,
  };
}

// When a due morning batch has failed to go out for more than UNDELIVERED_GRACE_MS past its due time (cfg.hour, or when
// an after-hour ask was queued), returns the broken status for `shepherd watch --status`; null otherwise. Read-only.
export function undeliveredMorning(d, cfg = signinConfig()) {
  const q = read(d);
  const failures = q.deliveryFailures;
  if (!failures || !Object.keys(failures).length) return null;
  const now = d.now();
  const p = pendingOf(q, cfg, now);
  const overdue = [];
  for (const route of ['work', 'personal']) {
    const f = failures[route];
    if (!f || !p[route].length) continue;
    const failedIds = new Set(Array.isArray(f.ids) ? f.ids : []);
    const stuck = p[route].filter((i) => failedIds.has(i.id));
    if (!stuck.length) continue;
    const dueMs = ts(f.dueAt) ?? ts(f.firstAt);
    if (dueMs == null) continue;
    const undeliveredMs = now - dueMs;
    if (undeliveredMs <= UNDELIVERED_GRACE_MS) continue;
    overdue.push({ route, f, stuck, dueMs, undeliveredMs });
  }
  if (!overdue.length) return null;
  const ids = [...new Set(overdue.flatMap((o) => o.stuck.map((i) => i.id)))];
  const dueMs = Math.min(...overdue.map((o) => o.dueMs));
  const firstMs = Math.min(...overdue.map((o) => ts(o.f.firstAt) ?? o.dueMs));
  const latest = overdue.reduce((best, cur) => ((ts(cur.f.lastAt) ?? 0) >= (ts(best.f.lastAt) ?? 0) ? cur : best));
  const undeliveredMs = now - dueMs;
  return {
    broken: true,
    count: ids.length,
    ids,
    routes: overdue.map((o) => o.route),
    dueAt: new Date(dueMs).toISOString(),
    firstFailedAt: new Date(firstMs).toISOString(),
    lastFailedAt: latest.f.lastAt ?? new Date(firstMs).toISOString(),
    attempts: Math.max(...overdue.map((o) => (Number.isInteger(o.f.attempts) ? o.f.attempts : 1))),
    undeliveredMs,
    undeliveredMinutes: Math.round(undeliveredMs / 60000),
    lastError: latest.f.error ?? 'send failed',
  };
}

// The batch is due once the local hour has come, on a day it has not already gone out, and something is open for a route that exists.
// A personal agent that failed with no session to fall back to is tried again after RETRY_MS, not on every pass.
export const RETRY_MS = 15 * 60000;
export const due = (d, cfg) => {
  if (new Date(d.now()).getHours() < cfg.hour) return false;
  const p = pending(d, cfg);
  return !!(p.work.length || (p.personal.length && (cfg.session || !(p.retryAt > d.now()))));
};

// Sends the personal message with `ouro a2a message`, which seals and signs it with this machine's A2A identity (the receiving agent
// must have onboarded that identity as a friend) and waits for the agent's reply, a whole turn. Resolves { ok, error, unconfirmed };
// never throws. Only a definite non-delivery (no connection, a refusal) is a failure: a timeout means the agent may well have it and is
// still answering, so it counts as sent (unconfirmed), never as a reason to send the same items to the work chat too.
export const SEND_TIMEOUT_MS = 120000;
export const SIGNIN_WHY = 'Shepherd morning sign-ins: the owner asked that personal sign-ins reach them only through their personal agent';
export function ouroSender(personal, run = execFile, ouro = () => personal.ouro ?? findOuro(), why = SIGNIN_WHY) {
  return (card, text) => new Promise((resolve) => {
    const bin = ouro();
    if (!bin) return resolve({ ok: false, error: 'the ouro CLI was not found' });
    const args = card === null ? ['msg', '--to', personal.agent, '--why', why, text] : ['a2a', 'message', '--to', card, '--text', text, '--json', '--why', why];
    if (personal.identityFile) args.push('--identity-file', personal.identityFile);
    run(bin, args, { timeout: SEND_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      let r = null;
      try { r = JSON.parse(String(stdout).trim().split('\n').pop()); } catch {}
      if (r?.ok === false) return resolve({ ok: false, error: plain(r.reason ?? r.message ?? 'refused', 240) });
      if (err?.killed) return resolve({ ok: true, error: null, unconfirmed: true });
      if (err) {
        const notSent = ['ENOENT', 'EACCES', 'E2BIG', 'ECONNREFUSED'].includes(err.code);
        return resolve({ ok: false, error: plain(String(stderr || err.message), 240) || 'ouro a2a message failed', ...(!notSent ? { unconfirmed: true } : {}) });
      }
      resolve({ ok: true, error: null });
    });
  });
}

// The same sender for the agent on this Mac, which has no card.
const agentSender = () => {
  const agent = process.env.SHEPHERD_AGENT || 'ouroboros';
  const tell = ouroSender({ agent }, execFile, findOuro, 'Shepherd morning sign-ins: work items waiting on the owner');
  return (_session, text) => tell(null, text);
};

// Sends the batch when it is due. `send` (the session) and `sendPersonal` (the personal agent) are injected for tests. With a personal
// agent configured, its items go there first as one item; if it can't be reached they join the session's message with a note saying
// so. Each route records its own day, the ids it held, and any delivery failure; a route with nothing to send that morning counts as
// sent, so an item queued later waits for tomorrow, as before. Resolves { sent, count, error, personal: 'sent' | 'fallback' | null, personalError }.
export async function morning(d, cfg = signinConfig(), send = cfg.session ? wakeSender(d) : agentSender(), sendPersonal = cfg.personal ? ouroSender(cfg.personal) : null) {
  sweep(d, cfg);
  if (!due(d, cfg)) return { sent: false, count: 0, error: null, personal: null, personalError: null };
  const today = dayKey(d.now());
  const p = pending(d, cfg);
  const { session } = cfg;
  const mark = ({ routeItems, deliveredFp, failRoutes, clearFailures, ...m }) => {
    const q = read(d);
    const now = d.now();
    const at = new Date(now).toISOString();
    const curById = new Map(q.items.map((i) => [i.id, i]));
    const unchanged = (id) => {
      const cur = curById.get(id);
      return Boolean(cur && deliveredFp && housesitterSig(cur) === deliveredFp.get(id));
    };
    const items = deliveredFp?.size
      ? q.items.map((i) => (deliveredFp.has(i.id) && !i.sentAt && housesitterSig(i) === deliveredFp.get(i.id) ? { ...i, sentAt: at } : i))
      : q.items;
    const sentSig = { ...q.sentSig };
    const sentIds = { ...q.sentIds };
    for (const [r, sentList] of Object.entries(routeItems ?? {})) {
      const ids = sentList.map((i) => i.id).filter(unchanged);
      if (ids.length) {
        sentIds[r] = ids;
        sentSig[r] = sig(ids);
      }
    }
    const deliveryFailures = { ...q.deliveryFailures };
    for (const r of clearFailures ?? []) delete deliveryFailures[r];
    for (const [r, info] of Object.entries(failRoutes ?? {})) {
      deliveryFailures[r] = nextFailure(deliveryFailures[r], info.items, info.error, now, cfg.hour, q, cfg);
    }
    write(d, { ...q, ...m, items, sentSig, sentIds, deliveryFailures });
  };
  let route = null;
  let personalError = null;
  let count = 0;
  let toSession = p.work;
  if (p.personal.length && (session || !(p.retryAt > d.now()))) {
    const personalFp = new Map(p.personal.map((i) => [i.id, housesitterSig(i)]));
    let r;
    try {
      r = await sendPersonal(cfg.personal.card, personalMessage(p.personal, { owner: cfg.personal.owner, now: d.now() }));
    } catch (e) {
      r = { ok: false, error: plain(e?.message ?? String(e), 240) || 'send failed' };
    }
    if (r?.ok) {
      route = 'sent';
      if (r.unconfirmed) personalError = 'sent, but the agent did not answer in time';
      count += p.personal.length;
      mark({ lastSentPersonal: today, personalRetryAt: null, routeItems: { personal: p.personal }, deliveredFp: personalFp, clearFailures: ['personal'] });
    } else {
      personalError = r?.error ?? 'no reply';
      if (session) { route = 'fallback'; toSession = [...toSession, ...p.personal]; }
      else mark({ personalRetryAt: d.now() + RETRY_MS, failRoutes: { personal: { items: p.personal, error: personalError } } });
    }
  }
  const quiet = { ...(p.work.length ? {} : { lastSent: today }), ...(p.personal.length ? {} : { lastSentPersonal: today }) };
  if (!toSession.length) {
    if (count) mark({ ...quiet, clearFailures: [...(p.work.length ? [] : ['work']), ...(p.personal.length ? [] : ['personal'])] });
    return { sent: count > 0, count, error: route === 'sent' ? null : personalError, personal: route, personalError };
  }
  const sessionFp = new Map(toSession.map((i) => [i.id, housesitterSig(i)]));
  let r;
  try {
    r = await send(session, [route === 'fallback' && fallbackNote(cfg.personal.name), batchMessage(toSession)].filter(Boolean).join('\n'), 'enqueue');
  } catch (e) {
    r = { ok: false, error: plain(e?.message ?? String(e), 240) || 'send failed' };
  }
  if (!r?.ok) {
    const err = r?.error ?? 'send failed';
    const failRoutes = {
      ...(p.work.length ? { work: { items: p.work, error: err } } : {}),
      ...(route === 'fallback' ? { personal: { items: p.personal, error: err } } : {}),
    };
    mark({ failRoutes });
    return { sent: count > 0, count, error: r?.error ?? err, personal: route, personalError };
  }
  mark({
    ...quiet,
    lastSent: today,
    routeItems: { ...(p.work.length ? { work: p.work } : {}), ...(route === 'fallback' ? { personal: p.personal } : {}) },
    deliveredFp: sessionFp,
    clearFailures: ['work', ...(route === 'fallback' || !p.personal.length ? ['personal'] : [])],
    ...(route === 'fallback' ? { lastSentPersonal: today, personalRetryAt: null } : {}),
  });
  return { sent: true, count: count + toSession.length, error: null, personal: route, personalError };
}
