// Shared receipt hygiene for the runners in this folder (fab_probe.mjs, fab_driver_cli_proof.mjs, build_matrix/fab_build_matrix.mjs):
// machine paths become placeholders, text becomes ASCII, and a receipt that would still name this machine is refused before it is
// written. Pure: no file system, no network, no dependencies.

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One path separator as it can appear in text: a slash, a backslash, or a JSON-escaped (doubled) backslash, repeated. */
const SEP = '[\\\\/]+';
/** A percent sign, percent-encoded any number of times (%, %25, %2525, ...). */
const PCT = '%(?:25)*';
/** A separator, also percent-encoded once or more (%5C, %2F, %255C, ...). */
const SEP_OR_ENCODED = `(?:[\\\\/]|${PCT}5[Cc]|${PCT}2[Ff])+`;
/** Two or more separators at the start of a UNC path (\\server, //server, JSON-escaped or encoded). */
const UNC_START = `(?:[\\\\/]|${PCT}5[Cc]|${PCT}2[Ff]){2,}`;
/** A space as it can appear in text: a space, %20 (encoded any number of times) or a +. */
const SPACE = `(?: |${PCT}20|\\+)`;
/** The home-folder parents: Users and the older "Documents and Settings" (Windows), home (POSIX). */
const WIN_HOMES = `(?:Users|Documents${SPACE}and${SPACE}Settings)`;
const ANY_HOMES = `(?:Users|home|Documents${SPACE}and${SPACE}Settings)`;
/**
 * A user name: the whole path segment, spaces included, up to the next separator (also encoded), quote, line break or a character
 * no Windows user name may hold. A percent sign that is not an encoded separator stays in the name (Bob%20Smith).
 */
const NAME = `(?:(?!${PCT}(?:5[Cc]|2[Ff]|22|27))[^\\\\/"'\\r\\n\\t<>|:;=,*?\\[\\]])+`;
/** No path character, word character or dot right before: the start of a path, not a folder deeper in another one. */
const PATH_START = '(?<![\\w.~\\\\/%-])';

/**
 * Replaces machine paths with placeholders. `replacements` is [[path, placeholder], ...]; longer paths should come first. Each
 * path is matched case-insensitively with any mix of separators between its parts (forward, back, JSON-escaped double
 * backslashes). A final pass replaces any remaining home folder with <home>, in any case, with any separators (JSON-escaped \/ too)
 * and percent-encoded once or more: <drive>:\Users\<name> and <drive>:\Documents and Settings\<name> (also an admin share C$,
 * even glued to the character before the drive letter); UNC \\server\Users\<name> and //server/share/home/<name>; /Users/<name>
 * and /home/<name>; the drive mounts /c/Users/<name>, /mnt/c/Users/<name> and /cygdrive/c/Users/<name>. The name is the whole
 * segment, spaces included (a first and last name), up to the next separator or quote.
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
  const S = SEP_OR_ENCODED;
  // A drive or admin share: C:\Users\<name>, C$\Users\<name>, C%3A%5CUsers%5C<name>.
  out = out.replace(new RegExp(`[A-Za-z](?::|\\$|${PCT}3[Aa]|${PCT}24)${S}${WIN_HOMES}${S}${NAME}`, 'gi'), '<home>');
  // UNC: \\server\Users\x, //server/share/home/x (one share folder at most before the home parent). Not right after a drive
  // letter: C:\\Engine\\Users\\x is a JSON-escaped drive path, not a server.
  out = out.replace(new RegExp(`${PATH_START}(?<!(?:^|[^A-Za-z])[A-Za-z]:)${UNC_START}[^\\\\/\\s"'%]+(?:${S}[^\\\\/\\s"'%]+)?${S}${ANY_HOMES}${S}${NAME}`, 'gi'), '<home>');
  // POSIX and drive mounts: /Users/x, /home/x, /c/Users/x, /mnt/c/Users/x, /cygdrive/c/Users/x.
  return out.replace(new RegExp(`${PATH_START}${S}(?:(?:mnt|cygdrive)${S})?(?:[A-Za-z]${S})?${ANY_HOMES}${S}${NAME}`, 'gi'), '<home>');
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
