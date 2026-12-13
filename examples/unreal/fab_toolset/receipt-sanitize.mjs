// Shared receipt hygiene for the runners in this folder (fab_probe.mjs, fab_driver_cli_proof.mjs, build_matrix/fab_build_matrix.mjs):
// machine paths become placeholders, text becomes ASCII, and a receipt that would still name this machine is refused before it is
// written. Pure: no file system, no network, no dependencies.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One path separator as it can appear in text: a slash, a backslash, or a JSON-escaped (doubled) backslash, repeated. */
const SEP = '[\\\\/]+';
/** A separator, also percent-encoded (%5C, %2F). */
const SEP_OR_ENCODED = '(?:[\\\\/]|%5[Cc]|%2[Ff])+';

/**
 * Replaces machine paths with placeholders. `replacements` is [[path, placeholder], ...]; longer paths should come first. Each
 * path is matched case-insensitively with any mix of separators between its parts (forward, back, JSON-escaped double
 * backslashes). A final pass replaces any remaining home folder with <home>: <drive>:\Users\<name> (any case, any separators,
 * percent-encoded too, even glued to the character before the drive letter), /Users/<name> and /home/<name>.
 */
export function sanitize(text, replacements = []) {
  let out = String(text ?? '');
  for (const [path, placeholder] of replacements) {
    if (!path) continue;
    const parts = String(path).split(/[\\/]+/).filter((p, i) => p !== '' || i === 0);
    while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
    if (!parts.join('')) continue;
    out = out.replace(new RegExp(parts.map(escape).join(SEP), 'gi'), placeholder);
  }
  out = out.replace(new RegExp(`[A-Za-z](?::|%3[Aa])${SEP_OR_ENCODED}Users${SEP_OR_ENCODED}[^\\\\/\\s"'%]+`, 'gi'), '<home>');
  return out.replace(/(?<![\w.~-])\/+(?:Users|home)\/+[^\\/\s"']+/gi, '<home>');
}

/** Printable ASCII only: anything else becomes '?'. */
export function ascii(text) {
  return String(text).replace(/[^\x20-\x7e]/g, '?');
}

/**
 * A receipt value with every string in it (object keys included) passed through sanitize and made ASCII; numbers, booleans and
 * null are kept. Used on a whole receipt, so a field added later cannot skip the sanitiser.
 */
export function scrub(value, replacements = []) {
  if (typeof value === 'string') return ascii(sanitize(value, replacements));
  if (Array.isArray(value)) return value.map((v) => scrub(v, replacements));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [ascii(sanitize(k, replacements)), scrub(v, replacements)]));
  }
  return value === undefined ? null : value;
}

/** A value reduced to whether it was there and how long it was (cursors, seller names, titles); never the value itself. */
export function presence(value) {
  return typeof value === 'string' && value !== '' ? { present: true, length: value.length } : { present: false };
}

/**
 * The machine-specific terms (home folder, user name, host name: the caller passes them) that appear in `text`, case-insensitively.
 * Separators do not matter: every run of slashes and backslashes (JSON-escaped ones too) counts as one separator on both sides, so a
 * path term is found in any mix of slash forms. Terms of two characters or fewer are ignored: they would match by accident. Empty
 * when the text is clean; a runner writes its receipt only then.
 */
export function machineTermsIn(text, terms) {
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[\\/]+/g, '/');
  const haystack = norm(text);
  const seen = new Set();
  for (const t of terms ?? []) {
    if (typeof t !== 'string' || t.length <= 2) continue;
    if (haystack.includes(norm(t))) seen.add(t);
  }
  return [...seen];
}
