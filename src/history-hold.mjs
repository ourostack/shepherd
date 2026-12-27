import { holdAllowsReading, holdLink, macHold } from './hold.mjs';

export function historyHold() {
  const hold = macHold();
  if (holdAllowsReading(hold)) return null;
  const { what, why, who, problem, link } = hold;
  return { what, reason: why ?? problem, who, ...(link && { link }), ...(why && problem && { problem }) };
}

// Never forward command suggestions or control characters from a remote result.
export function remoteHold(value) {
  const clean = (s) => typeof s === 'string' && s.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) ? s : null;
  const reason = clean(value?.reason);
  if (!reason) return null;
  const link = holdLink(value.link);
  return { what: clean(value.what), reason, who: clean(value.who), ...(link && { link }) };
}

export const holdText = ({ what, reason, who, link, problem }) => [
  `Session history hold: ${what ? `${what}. ` : ''}${reason}`, link, who && `Who lifts it: ${who}.`, problem,
].filter(Boolean).join(' ');
