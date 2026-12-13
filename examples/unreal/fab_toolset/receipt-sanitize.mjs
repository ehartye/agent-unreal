// Shared receipt hygiene for the runners in this folder (fab_probe.mjs, fab_driver_cli_proof.mjs, build_matrix/fab_build_matrix.mjs):
// machine paths become placeholders, text becomes ASCII, and a receipt that would still name this machine is refused before it is
// written. Pure: no file system, no network, no dependencies.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replaces machine paths with placeholders. `replacements` is [[path, placeholder], ...]; longer paths should come first. Each
 * path is matched case-insensitively in backslash and forward-slash form. A final pass replaces any remaining
 * <drive>:\Users\<name> prefix with <home>.
 */
export function sanitize(text, replacements = []) {
  let out = String(text ?? '');
  for (const [path, placeholder] of replacements) {
    if (!path) continue;
    const trimmed = String(path).replace(/[\\/]+$/, '');
    for (const form of new Set([trimmed.replace(/\//g, '\\'), trimmed.replace(/\\/g, '/')])) {
      out = out.replace(new RegExp(escape(form), 'gi'), placeholder);
    }
  }
  return out.replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/g, '<home>');
}

/** Printable ASCII only: anything else becomes '?'. */
export function ascii(text) {
  return String(text).replace(/[^\x20-\x7e]/g, '?');
}

/**
 * The machine-specific terms (home folder, user name, host name: the caller passes them) that appear in `text`, case-insensitively.
 * Terms of two characters or fewer are ignored: they would match by accident. Empty when the text is clean; a runner writes its
 * receipt only then.
 */
export function machineTermsIn(text, terms) {
  const lower = String(text ?? '').toLowerCase();
  const seen = new Set();
  for (const t of terms ?? []) {
    if (typeof t !== 'string' || t.length <= 2) continue;
    // A path term also counts in its other slash form and JSON-escaped (doubled backslashes).
    const forms = new Set([t, t.replace(/\\/g, '/'), t.replace(/\//g, '\\'), t.replace(/[\\/]/g, '\\\\')]);
    if ([...forms].some((f) => lower.includes(f.toLowerCase()))) seen.add(t);
  }
  return [...seen];
}
