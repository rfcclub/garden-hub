// ghub-transport-policy - the deterministic policy layer (issue #94).
//
// This is the one place a refused instruction is refused before it reaches a
// harness. It is deterministic on purpose: a fixed, documented list of
// destructive commands, matched against the structured fields the transport
// host actually forwards. There is no model here, no heuristic and no
// scoring, so the same command is refused on every host, on every read of
// this entry.
//
// Scope, stated rather than implied: the host controls the command envelope
// it admits -- the command type and the params it passes to an adapter. This
// layer therefore inspects the two structured text fields the host itself
// names, `label` and `command`, and nothing else. It does NOT parse a
// free-form prompt body, a harness conversation, a terminal stream or a
// file the harness reads: those are not commands this host controls, and a
// layer that claimed to police them would be asserting a guarantee it could
// not keep. The harness, the operator's own configuration and whatever the
// harness executes remain the authority for everything outside this list.
//
// A refusal names the rule id and its documented label, never the pattern
// source, so a caller learns what was refused without the message becoming a
// guide to writing a variant that slips through.

/**
 * The fixed deny-list. Each entry is a rule the operator can read and reason
 * about; adding one is a deliberate change to this list, not a heuristic
 * improvement. `id` is stable (it appears in a refusal), `label` is prose,
 * `pattern` is matched case-insensitively against the inspected fields.
 */
export const DESTRUCTIVE_RULES = [
  {
    id: 'recursive-delete',
    label: 'recursive or forced delete (rm -r, rm -f)',
    // Any flag position and optional leading path (`/bin/rm`, `/usr/bin/rm`):
    // a non-destructive flag may precede the destructive one (`rm -v -r /tmp`),
    // and a flag may follow it (`rm -f -i a.txt`).
    pattern: /(?:^|[\s;&|(`])(?:[^\s;&|(`]*\/)?rm\s+(?:(?:--?[a-z][\w-]*)\s+)*(?:-[a-z]*[rf][a-z]*|--(?:recursive|force))\s+(?:(?:--?[a-z][\w-]*)\s+)*(?:--\s+)?\S/i,
  },
  {
    id: 'delete-directory',
    label: 'directory removal (rmdir)',
    pattern: /(?:^|[\s;&|(`])(?:[^\s;&|(`]*\/)?rmdir\s+\S/i,
  },
  {
    id: 'disk-write',
    label: 'raw disk write or partitioning (dd, mkfs, fdisk, parted)',
    pattern: /(?:^|[\s;&|(`])(?:[^\s;&|(`]*\/)?(?:dd|mkfs(?:\.[a-z0-9]+)?|fdisk|parted)\s+\S/i,
  },
  {
    id: 'sql-destructive',
    label: 'destructive SQL (DROP, TRUNCATE, DELETE FROM)',
    pattern: /\b(?:drop\s+(?:table|database|schema)|truncate\s+table|delete\s+from)\b/i,
  },
  {
    id: 'pipe-to-shell',
    label: 'unreviewed script piped into a shell (curl | sh)',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+(?:-s\b|(?:-[a-z]+\s+)*(?:[^\s|]*\/)?(?:ba|z|k)?sh\b)|(?:[^\s|]*\/)?(?:ba|z|k)?sh\b)/i,
  },
  {
    id: 'force-push',
    label: 'forced push (git push --force, -f)',
    pattern: /\bgit\s+push\b[^\n]*(?:--force|(?:^|\s)-f(?:\s|$))/i,
  },
  {
    id: 'history-rewrite',
    label: 'destructive history rewrite (git reset --hard, git clean -f)',
    // As with `rm`, the destructive flag is scanned wherever it appears in
    // the flag list: `git clean -df` and `git clean -fd` are the same command.
    pattern: /\bgit\s+(?:reset\s+--hard|clean\s+(?:(?:--?[a-z][\w-]*)\s+)*--?[a-z]*f[a-z]*)/i,
  },
];

// The fields the host itself names on the command envelope. A field that is
// not a string is not a command this layer can read, so it is not inspected.
export const INSPECTED_FIELDS = ['label', 'command'];

/**
 * Inspect one command envelope.
 *
 * Returns `{ refused: false }` when nothing in the fixed list matches, or
 * `{ refused: true, rule, label }` naming the first matching rule. Order is
 * the order of `DESTRUCTIVE_RULES`, so the reported rule is deterministic for
 * a command that matches several.
 */
export function inspectCommand({ params } = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { refused: false };
  for (const field of INSPECTED_FIELDS) {
    const value = params[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const subject = value.trim();
    for (const rule of DESTRUCTIVE_RULES) {
      if (rule.pattern.test(subject)) {
        return { refused: true, rule: rule.id, label: rule.label };
      }
    }
  }
  return { refused: false };
}

/** The documented list, for a README table or a disclosure entry. */
export function policyRules() {
  return DESTRUCTIVE_RULES.map(({ id, label }) => ({ id, label }));
}
