// How Shepherd runs itself on another host over SSH. An SSH command runs in the far account's login shell, which may be sh,
// bash, zsh, dash, ksh, csh or tcsh, and may not have read the files that set PATH in a terminal, so its PATH can miss a normal
// install. The far line hands a fixed /bin/sh script to `exec /bin/sh -c '…'`, which each of those shells parses the same way.
// The script tries, in this fixed order: `shepherd` on that PATH, the `install --cli` shim in ~/.local/bin, then Housesitter's
// release folder. Only absolute PATH folders count. One whose first line names node (the release, or an older
// symlink to bin/shepherd.mjs) runs with the node its own first line names, else the node on that PATH, else the first of
// the fixed nodes, each only by an absolute path. It never changes PATH or a startup file, and runs at most one.

// The far Mac's Shepherd, as Housesitter deploys it, and the node it runs with: the stable links Shepherd's own installer prefers.
export const REMOTE_SHEPHERD = 'Library/Application Support/housesitter/releases/shepherd/current/bin/shepherd.mjs';
export const REMOTE_NODES = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
export const READY = 'shepherd-via:ready';
export const MISSING = 'shepherd-via:missing';
export const NO_NODE = 'shepherd-via:no-node';

const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

// The far line, with fixed arguments to follow it. The script has no single quote, backslash, `!` or newline, so csh and
// tcsh read it as literally as sh does. With `gate`, it says which it found before that Shepherd reads stdin, or, before
// exit 127, that it found none, or found a node script but no node for it. `nodes` is for tests only.
export function remoteShepherd({ gate = false, nodes = REMOTE_NODES } = {}) {
  const ready = gate ? `echo ${READY}; ` : '';
  const script = [
    // The first executable `$1` in an absolute PATH folder. A relative folder (`.`, `bin` or an empty entry) is skipped, even
    // where the shell's own lookup would make its hit absolute. It runs in $(…), so IFS and set -f stay there.
    `p() { IFS=:; set -f; for d in $PATH; do case "$d" in /*) if [ -f "$d/$1" ] && [ -x "$d/$1" ]; then echo "$d/$1"; return; fi;; esac; done; }`,
    `f=; for s in "$(p shepherd)" "$HOME/.local/bin/shepherd" "$HOME/${REMOTE_SHEPHERD}"; do case "$s" in /*) ;; *) continue;; esac; [ -f "$s" ] || continue; l=; read -r l < "$s"`,
    `case "$l" in "#"*node*) f=$s; i=\${l#??}; i=\${i%% *}; for n in "$i" "$(p node)" ${nodes.join(' ')}; do case "$n" in /*/node) if [ -f "$n" ] && [ -x "$n" ]; then ${ready}exec "$n" "$s" "$@"; fi;; esac; done;; *) if [ -x "$s" ]; then ${ready}exec "$s" "$@"; fi;; esac; done`,
    `if [ -n "$f" ]; then ${gate ? `echo ${NO_NODE}; ` : ''}echo "shepherd: no node to run $f: none named by its first line, on the SSH PATH, ${nodes.length ? `at ${nodes.join(' or ')}` : 'or fixed'}" >&2`,
    `else ${gate ? `echo ${MISSING}; ` : ''}echo "shepherd: not on the SSH PATH, in ~/.local/bin or in the Housesitter release folder" >&2; fi; exit 127`,
  ].join('; ');
  if (/['\\!\n]/.test(script)) throw new Error('the far script must stay literal in every login shell');
  return `exec /bin/sh -c '${script}' shepherd`;
}

// What the far side said before any payload: 'shepherd' or 'node' only for an exact refusal (its marker as the first and
// only line, then exit 127), else null. Anything else, 127 included, is not a refusal.
export function refusal(gate, code, output) {
  for (const [marker, missing] of [[MISSING, 'shepherd'], [NO_NODE, 'node']]) if (gate === marker && code === 127 && output === `${marker}\n`) return missing;
  return null;
}

// The SSH options every call to a far Shepherd uses, printed ones too: no TTY, no prompt, a known host key, no agent.
export const SSH_OPTIONS = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no'];

// What a person or agent types here to run Shepherd on `host`, before its arguments: `${farCommand(host)} messages <id> --json`.
export const farCommand = (host) => `ssh ${SSH_OPTIONS.join(' ')} -- ${host} ${quote(remoteShepherd())}`;
