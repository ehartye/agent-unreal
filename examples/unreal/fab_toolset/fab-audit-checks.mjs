// The Fab licence-compliance audit (schema agent-unreal-fab-audit@1): what Fab content a project holds, which ledger entry each file
// came from, which licence class each entry is under, whether the content is tracked by git, whether the repository is public, and
// the findings that follow. fab_audit.mjs is the runner; README.md "Licence audit" documents the rules and their limits.
//   - inventoryProject: every file under Content/<fab> and Plugins/<marketplace>/<X>, plus the ledger's landed paths elsewhere
//   - gitTracking / detectVisibility: git ls-files and an optional `gh repo view`; detection never throws
//   - licenceClass: one ledger entry's licence class from the licences the user holds, else the licences the listing offers
//   - findCopyleft: licence files and SPDX headers of copyleft licences in the project tree
//   - runAudit: the whole document, with findings sorted and no absolute path
// Reads only: it writes nothing anywhere, and the only network use is `gh` (only with a github.com remote and no --visibility).
//
// Folder names compare with ASCII case folding, as the engine compares package paths (fab-readback-checks.mjs foldCase). Engine
// licence vocabulary (Engine/Plugins/Fab/Source/Fab/Private of a UE 5.8 install, Fab plugin 0.0.23): the slugs personal and
// professional (the two tiers of the Fab Standard licence), cc-0, cc-by, uefn-reference-only and legacy-uem (FT:398, FT:543, FT =
// FabToolset.cpp); the display names "Personal", "Professional", "CC-BY" (FabCatalogTypes.h:184).
// Licence citations are text only, never fetched.
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LEDGER_FILE_NAME, LedgerError, compareText, readLedger } from './fab-ledger.mjs';
import { PLUGIN_ROOTS, classifyRoot, foldCase, redactPaths, underRoot } from './fab-readback-checks.mjs';

export const AUDIT_SCHEMA = 'agent-unreal-fab-audit@1';

/** The only licence documents the audit cites. */
export const CITATIONS = Object.freeze({
  eula: 'https://www.fab.com/eula',
  terms: 'https://www.fab.com/terms-of-service',
  legacy: 'https://www.unrealengine.com/en-US/eula/content',
  licences: 'https://dev.epicgames.com/documentation/en-us/fab/licenses-and-pricing-in-fab',
});

export const SEVERITIES = Object.freeze(['error', 'warning', 'info']);
export const VISIBILITIES = Object.freeze(['public', 'private', 'internal', 'unknown']);

/** Library entitlement slugs (FT:398, FT:543) to licence classes. */
export const SLUG_CLASSES = Object.freeze({
  personal: 'standard', professional: 'standard', 'legacy-uem': 'legacy', 'uefn-reference-only': 'reference-only', 'cc-by': 'cc-by', 'cc-0': 'cc0',
});
/** Offered licence display names (FabCatalogTypes.h:184), lower case without spaces, hyphens or underscores. */
export const NAME_CLASSES = Object.freeze({ personal: 'standard', professional: 'standard', ccby: 'cc-by', cc0: 'cc0' });
export const RESTRICTED = Object.freeze(['standard', 'legacy', 'reference-only']);
export const PERMISSIVE = Object.freeze(['cc-by', 'cc0']);
/** When an entitlement holds several restricted kinds, the one cited: the legacy licence first, then Standard, then reference-only. */
const RESTRICTED_ORDER = Object.freeze(['legacy', 'standard', 'reference-only']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const unique = (list) => [...new Set(list)];
/** An own property only: a slug such as "constructor" must not reach Object.prototype. */
const lookup = (table, key) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined);
const toSlash = (p) => p.split(sep).join('/');

// ---------- licence class

const RECORD_LIBRARY = 'run SearchFabMyLibrary with the listing in the same install run so the ledger records the licence you hold';

/**
 * The licence class of one ledger entry: { class, basis, slugs | names, detail }. basis 'entitled' when the ledger holds at least one
 * entitlement slug (what the user holds, preferred), 'offered' when it holds only the listing's offered licences, 'none' otherwise.
 * class is standard, legacy or reference-only (RESTRICTED), cc-by or cc0 (PERMISSIVE), or unknown.
 */
export function licenceClass(entry) {
  const slugs = Array.isArray(entry?.entitledLicenses?.value) ? entry.entitledLicenses.value : [];
  if (slugs.length > 0) {
    const classes = slugs.map((s) => lookup(SLUG_CLASSES, s) ?? 'unrecognised');
    const base = { basis: 'entitled', slugs: [...slugs] };
    if (classes.includes('cc0')) return { class: 'cc0', ...base, detail: 'you hold a CC0 licence' };
    if (classes.includes('cc-by')) return { class: 'cc-by', ...base, detail: 'you hold a CC BY licence, which lets you share the content under it' };
    if (classes.includes('unrecognised')) {
      const odd = slugs.filter((s) => !lookup(SLUG_CLASSES, s));
      return { class: 'unknown', ...base, detail: `the licence slug ${odd.map((s) => JSON.stringify(s)).join(', ')} is not one the audit knows` };
    }
    const held = RESTRICTED_ORDER.filter((c) => classes.includes(c));
    return { class: held[0], ...base, detail: `you hold ${held.join(', ')} (restricted)` };
  }
  const offered = Array.isArray(entry?.licenses?.value) ? entry.licenses.value : [];
  if (offered.length > 0) {
    const names = offered.map((l) => (isObject(l) && typeof l.name === 'string' ? l.name : null));
    const classes = names.map((n) => (n === null ? 'unrecognised' : lookup(NAME_CLASSES, n.toLowerCase().replace(/[\s_-]/g, '')) ?? 'unrecognised'));
    const base = { basis: 'offered', names: names.map((n) => n ?? '<no name>') };
    const families = unique(classes.map((c) => (RESTRICTED.includes(c) ? 'restricted' : c)));
    if (!classes.includes('unrecognised') && families.length === 1) {
      const cls = families[0] === 'restricted' ? RESTRICTED_ORDER.find((c) => classes.includes(c)) : families[0];
      return { class: cls, ...base, detail: `every licence the listing offers is ${cls}` };
    }
    const why = classes.includes('unrecognised')
      ? `the offered licence ${names.filter((n, i) => classes[i] === 'unrecognised').map((n) => JSON.stringify(n ?? '<no name>')).join(', ')} is not one the audit knows`
      : `the listing offers licences of different classes (${unique(classes).join(', ')})`;
    return { class: 'unknown', ...base, detail: `${why}, and which one you hold is not recorded: ${RECORD_LIBRARY}` };
  }
  return { class: 'unknown', basis: 'none', detail: `the ledger records no licence for this entry: ${RECORD_LIBRARY} and GetFabListingDetails` };
}

// ---------- walking

/** The names in dir, or [] when it cannot be read. */
function entries(dir) {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** The on-disk names of the subfolders of dir whose name folds to `name` (links and junctions are not followed). */
function foldedDirs(dir, name) {
  return entries(dir).filter((e) => e.isDirectory() && !e.isSymbolicLink() && foldCase(e.name) === foldCase(name)).map((e) => e.name).sort(compareText);
}
/** The on-disk names of the files in dir whose name folds to `name`. */
function foldedFiles(dir, name) {
  return entries(dir).filter((e) => e.isFile() && !e.isSymbolicLink() && foldCase(e.name) === foldCase(name)).map((e) => e.name).sort(compareText);
}

/**
 * Every file under dir, project-relative with '/', without following links. A .git entry (a folder, or the file of a linked
 * worktree or submodule) is never part of the content. `skip(rel, name)` drops a folder.
 */
function walkFiles(dir, rel, out, skip = () => false) {
  for (const e of entries(dir).sort((a, b) => compareText(a.name, b.name))) {
    if (e.isSymbolicLink() || foldCase(e.name) === '.git') continue;
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) { if (!skip(r, e.name)) walkFiles(join(dir, e.name), r, out, skip); } else if (e.isFile()) out.push(r);
  }
  return out;
}

/** The on-disk relative folders that `segments` names under base (each segment matched with case folding). */
function resolveFolded(projectDir, base, segments) {
  let found = [base];
  for (const seg of segments) {
    found = found.flatMap((rel) => foldedDirs(join(projectDir, ...rel.split('/')), seg).map((n) => `${rel}/${n}`));
  }
  return found;
}

/** Content/A/B.ext -> /Game/A/B (the last extension dropped; a name that is only an extension, such as .gitkeep, is kept). */
export function contentKey(rel) {
  const inner = rel.split('/').slice(1).join('/');
  return `/Game/${inner.replace(/(?<=[^/])\.[^./]*$/, '')}`;
}

/** Whether landed path lp covers key: equal, or key under it, with ASCII case folding. One way only. */
export const covers = (lp, key) => foldCase(lp) === foldCase(key) || underRoot(key, lp);

const inFabScope = (lp) => {
  const parts = lp.split('/');
  if (lp.startsWith('/Game/')) return foldCase(parts[2]) === 'fab';
  if (lp.startsWith(`${PLUGIN_ROOTS[0]}/`)) return foldCase(parts[1]) === 'marketplace' && parts.length > 2;
  return false;
};
const outsideProject = (lp) => lp.startsWith('Engine/');

/**
 * Whether a project-relative folder holds or lies in Fab content: it is, contains or lies under Content/<fab> or
 * Plugins/<marketplace>, or it is, contains or lies under a ledger landed path in the project.
 */
export function touchesFab(rel, landedPaths = []) {
  const segs = rel.split('/');
  if (foldCase(segs[0]) === 'content' && (segs.length === 1 || foldCase(segs[1]) === 'fab')) return true;
  if (foldCase(segs[0]) === foldCase(PLUGIN_ROOTS[0]) && (segs.length === 1 || foldCase(segs[1]) === 'marketplace')) return true;
  const key = foldCase(segs[0]) === 'content' ? `/Game/${segs.slice(1).join('/')}` : rel;
  return landedPaths.some((lp) => !outsideProject(lp) && (covers(lp, key) || covers(key, lp)));
}

/**
 * The Fab content of a project: [{ rel, key, root, category, indexOnly }], rel project-relative with '/', key the package path
 * (content) or the project-relative path (plugins), sorted by rel.
 *   1. every file under Content/<fab> (root by classifyRoot; a file right in Content/Fab is under /Game/Fab)
 *   2. every file under Plugins/<marketplace>/<X> (root Plugins/Marketplace/<X>, on-disk case)
 *   3. each ledger landed path outside 1 and 2 and inside the project: /Game/X is Content/X (a folder) or Content/X.uasset|.umap;
 *      Plugins/... is that folder. Engine/Plugins/... is outside the project and not inspected.
 * The disk walk does not follow links. indexPaths (project-relative paths from the git index) fill what it cannot see: every
 * index path under the same roots, by the same case-folded rules, that the walk did not find (a linked folder, a file deleted
 * from disk, a sparse checkout, a name whose non-ASCII case differs on disk) is added with indexOnly true.
 */
export function inventoryProject(projectDir, landedPaths = [], indexPaths = []) {
  const files = new Map();
  let indexOnly = false;
  const add = (rel, key, root, category) => { if (!files.has(foldCase(rel))) files.set(foldCase(rel), { rel, key, root, category, indexOnly }); };
  const addContent = (rel, assetPack) => {
    const key = contentKey(rel);
    const { root, category } = classifyRoot(key, { assetPack });
    add(rel, key, root, category);
  };
  for (const content of foldedDirs(projectDir, 'Content')) {
    for (const fab of foldedDirs(join(projectDir, content), 'fab')) {
      for (const rel of walkFiles(join(projectDir, content, fab), `${content}/${fab}`, [])) addContent(rel, false);
    }
  }
  for (const plugins of foldedDirs(projectDir, PLUGIN_ROOTS[0])) {
    for (const market of foldedDirs(join(projectDir, plugins), 'marketplace')) {
      for (const e of entries(join(projectDir, plugins, market))) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const root = `${plugins}/${market}/${e.name}`;
        for (const rel of walkFiles(join(projectDir, plugins, market, e.name), root, [])) add(rel, rel, root, 'project-plugin');
      }
    }
  }
  for (const lp of unique(landedPaths).sort(compareText)) {
    if (outsideProject(lp) || inFabScope(lp)) continue;
    if (lp.startsWith('/Game/')) {
      const segs = lp.split('/').slice(2);
      for (const content of foldedDirs(projectDir, 'Content')) {
        for (const dir of resolveFolded(projectDir, content, segs)) for (const rel of walkFiles(join(projectDir, ...dir.split('/')), dir, [])) addContent(rel, true);
        for (const parent of resolveFolded(projectDir, content, segs.slice(0, -1))) {
          for (const ext of ['uasset', 'umap']) {
            for (const name of foldedFiles(join(projectDir, ...parent.split('/')), `${segs[segs.length - 1]}.${ext}`)) addContent(`${parent}/${name}`, true);
          }
        }
      }
    } else {
      for (const dir of resolveFolded(projectDir, '', lp.split('/')).map((d) => d.slice(1))) {
        for (const rel of walkFiles(join(projectDir, ...dir.split('/')), dir, [])) add(rel, rel, dir, 'other');
      }
    }
  }
  indexOnly = true;
  const extraLanded = unique(landedPaths).filter((lp) => !outsideProject(lp) && !inFabScope(lp)).sort(compareText);
  for (const rel of [...indexPaths].sort(compareText)) {
    if (files.has(foldCase(rel))) continue;
    const segs = rel.split('/');
    if (segs.some((s) => foldCase(s) === '.git')) continue;
    const isContent = foldCase(segs[0]) === 'content' && segs.length > 1;
    // A folder git stores as a link (core.symlinks) is one index entry, keyed like a file: a link at Content/Fab/<Name> is
    // /Game/Fab/<Name> (grouped under /Game/Fab), a link at Content/Fab itself is /Game/Fab (grouped under /Game), and a link at
    // Plugins/Marketplace/<X> is grouped under its own plugin root.
    if (isContent && foldCase(segs[1]) === 'fab') { addContent(rel, false); continue; }
    if (foldCase(segs[0]) === foldCase(PLUGIN_ROOTS[0]) && foldCase(segs[1] ?? '') === 'marketplace' && segs.length > 2) {
      add(rel, rel, segs.slice(0, 3).join('/'), 'project-plugin');
      continue;
    }
    for (const lp of extraLanded) {
      if (lp.startsWith('/Game/')) {
        if (isContent && covers(lp, contentKey(rel))) { addContent(rel, true); break; }
      } else if (covers(lp, rel)) { add(rel, rel, lp, 'other'); break; }
    }
  }
  return [...files.values()].sort((a, b) => compareText(a.rel, b.rel));
}

// ---------- git and visibility

/** One line of text a tool printed, without absolute paths: the project folder, home folders and any other path become placeholders. */
/**
 * Text that came from input data (ledger titles and licence names, file contents) with any absolute path replaced, deeply: the
 * project folder, home folders, drive and UNC paths (redactPaths), and POSIX absolute paths other than /Game package paths.
 */
export function scrubUntrusted(value, projectDir = null) {
  if (typeof value === 'string') {
    return redactPaths(value, projectDir ? [[projectDir, '<project>']] : []).replace(/(^|[\s"'(=,;:])\/(?!Game\/)[^\s"']+/g, '$1<path>');
  }
  if (Array.isArray(value)) return value.map((v) => scrubUntrusted(v, projectDir));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubUntrusted(v, projectDir)]));
  return value;
}

export function sanitizeReason(text, projectDir = null) {
  const line = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
  const redacted = redactPaths(line, projectDir ? [[projectDir, '<project>']] : [])
    .replace(/(^|[\s"'(=])\/(?!Game\/)[^\s"']+/g, '$1<path>');
  return redacted.length > 200 ? `${redacted.slice(0, 200)}...` : redacted;
}

const spawnReason = (r, projectDir) => (r.error
  ? (r.error.code === 'ETIMEDOUT' ? 'timed out' : sanitizeReason(r.error.code ?? r.error.message, projectDir))
  : sanitizeReason(r.stderr || r.stdout || `exit code ${r.status}`, projectDir));

/**
 * The variables that select a repository, as `git rev-parse --local-env-vars` lists them (git 2.53). A caller such as a hook in a
 * linked worktree exports an absolute GIT_DIR without GIT_WORK_TREE; inherited, it would make git take the project folder as the
 * top of the work tree. They are dropped, so git finds the repository from the project folder alone.
 */
export const GIT_LOCAL_ENV = Object.freeze([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_DIR',
  'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_COMMON_DIR',
]);
/** git's environment: the caller's without GIT_LOCAL_ENV (names compared in upper case, as Windows does), English messages. */
export function gitEnv(env) {
  const out = Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => !GIT_LOCAL_ENV.includes(k.toUpperCase())));
  // English messages: gitTracking tells a folder outside any repository from a failure by git's stderr.
  return { ...out, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANGUAGE: 'C' };
}
function git(projectDir, args, env) {
  return spawnSync('git', args, { cwd: projectDir, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 1 << 28, env: gitEnv(env) });
}

/**
 * { state: 'tracked' | 'not-a-checkout' | 'unavailable', detail, tracked: Set of case-folded project-relative paths | null,
 * paths: the same paths as listed | [], submodules: the project-relative paths of gitlinks (mode 160000), kept out of both }. tracked is what `git ls-files` lists (the index: staged files count), relative to the
 * project folder, which may be a subfolder of the repository: listed with --full-name and the --show-prefix of the project
 * folder stripped, so the paths do not depend on how git resolved the folder. Never throws.
 */
export function gitTracking(projectDir, { env = process.env } = {}) {
  const probe = git(projectDir, ['rev-parse', '--is-inside-work-tree'], env);
  if (probe.error) {
    const reason = probe.error.code === 'ENOENT' ? 'git not available' : `git could not be run: ${spawnReason(probe, projectDir)}`;
    return { state: 'unavailable', detail: reason, tracked: null, paths: [], submodules: [] };
  }
  if (probe.status !== 0) {
    if (/not a git repository/i.test(probe.stderr ?? '')) return { state: 'not-a-checkout', detail: 'not a git checkout', tracked: new Set(), paths: [], submodules: [] };
    return { state: 'unavailable', detail: `git could not read the checkout: ${spawnReason(probe, projectDir)}`, tracked: null, paths: [], submodules: [] };
  }
  if (probe.stdout.trim() !== 'true') return { state: 'not-a-checkout', detail: 'not inside a git work tree', tracked: new Set(), paths: [], submodules: [] };
  const prefixRun = git(projectDir, ['rev-parse', '--show-prefix'], env);
  if (prefixRun.error || prefixRun.status !== 0) return { state: 'unavailable', detail: `git rev-parse --show-prefix failed: ${spawnReason(prefixRun, projectDir)}`, tracked: null, paths: [], submodules: [] };
  const prefix = prefixRun.stdout.replace(/\r?\n$/, '');
  // --stage gives each entry's mode: a submodule is a gitlink (160000), not a file of this repository, and is set apart.
  const list = git(projectDir, ['ls-files', '-z', '--full-name', '--stage'], env);
  if (list.error || list.status !== 0) return { state: 'unavailable', detail: `git ls-files failed: ${spawnReason(list, projectDir)}`, tracked: null, paths: [], submodules: [] };
  const paths = new Set();
  const submodules = new Set();
  for (const record of list.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const full = record.slice(tab + 1);
    if (foldCase(full.slice(0, prefix.length)) !== foldCase(prefix) || full.length === prefix.length) continue;
    (record.startsWith('160000 ') ? submodules : paths).add(full.slice(prefix.length));
  }
  return { state: 'tracked', detail: 'tracked files are the ones git ls-files lists (staged files count)', tracked: new Set([...paths].map(foldCase)), paths: [...paths], submodules: [...submodules].sort(compareText) };
}

/** Whether `git remote -v` text names a remote whose host is exactly github.com. */
export function githubRemote(remoteText) {
  for (const line of String(remoteText ?? '').split(/\r?\n/)) {
    const url = line.split(/\s+/)[1];
    if (!url) continue;
    if (/^[^@/\s:]+@github\.com:/i.test(url)) return true;
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (['https:', 'http:', 'ssh:'].includes(parsed.protocol) && parsed.hostname === 'github.com') return true;
  }
  return false;
}

/** The visibility a `gh repo view --json visibility` spawnSync result gives: { value, method: 'gh', detail }. Never throws. */
export function ghVisibility(result, projectDir = null) {
  const unknown = (detail) => ({ value: 'unknown', method: 'gh', detail });
  if (result?.error) return unknown(result.error.code === 'ENOENT' ? 'gh not available' : `gh failed: ${spawnReason(result, projectDir)}`);
  if (result?.status !== 0) return unknown(`gh failed: ${spawnReason(result ?? {}, projectDir)}`);
  let value;
  try { value = JSON.parse(result.stdout)?.visibility; } catch { return unknown('gh printed no JSON'); }
  const mapped = { PUBLIC: 'public', PRIVATE: 'private', INTERNAL: 'internal' }[value];
  return mapped ? { value: mapped, method: 'gh', detail: `gh repo view reports ${value}` } : unknown(`gh reported visibility ${JSON.stringify(value ?? null)}`);
}

/**
 * The repository's visibility: { value: public | private | internal | unknown, method: declared | gh | detect, detail }. declared
 * ('public' | 'private') is taken as given. Otherwise: not a checkout, or no remote on github.com, is unknown without running gh; a
 * github.com remote runs `gh repo view --json visibility` (ghCommand) in the project folder. Never throws.
 */
export function detectVisibility({ projectDir, declared = null, gitState, env = process.env, ghCommand = 'gh' } = {}) {
  if (declared === 'public' || declared === 'private') return { value: declared, method: 'declared', detail: `--visibility ${declared}` };
  const unknown = (detail) => ({ value: 'unknown', method: 'detect', detail });
  if (gitState?.state === 'not-a-checkout') return unknown('not a git checkout');
  if (gitState?.state === 'unavailable') return unknown(gitState.detail);
  const remotes = git(projectDir, ['remote', '-v'], env);
  if (remotes.error || remotes.status !== 0) return unknown(`git remote could not be read: ${spawnReason(remotes, projectDir)}`);
  if (!githubRemote(remotes.stdout)) return unknown('no GitHub remote');
  const result = spawnSync(ghCommand, ['repo', 'view', '--json', 'visibility'], {
    cwd: projectDir, encoding: 'utf8', timeout: 15000, windowsHide: true,
    env: { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
  });
  return ghVisibility(result, projectDir);
}

// ---------- credits and copyleft

export const CREDITS_NAMES = Object.freeze(['CREDITS.md', 'CREDITS.txt', 'CREDITS', 'ATTRIBUTION.md', 'ATTRIBUTION.txt']);

/** The first of CREDITS_NAMES (case-insensitive) that is a file at the project root: its on-disk name, or null. */
export function findCredits(projectDir) {
  for (const name of CREDITS_NAMES) {
    const found = foldedFiles(projectDir, name);
    if (found.length) return found[0];
  }
  return null;
}

/** Whether some line of the credits text holds the entry's listingId verbatim. */
export const attributed = (listingId, creditsText) => typeof creditsText === 'string' && creditsText.split(/\r?\n/).some((line) => line.includes(listingId));

/** The first `max` bytes of a file as UTF-8 text, or null when it cannot be read. */
function readHead(path, max) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(max);
    const n = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

/** A whole text file, or null when it cannot be read. */
function readText(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

export const LICENCE_FILE = /^(LICEN[CS]E|COPYING)([.-].*)?$/i;
export const LICENCE_TITLES = Object.freeze([
  /GNU AFFERO GENERAL PUBLIC LICENSE/i, /GNU (LESSER |LIBRARY )?GENERAL PUBLIC LICENSE/i, /Attribution-ShareAlike/i, /\bCC[- ]BY[- ]SA\b/i,
]);
export const SPDX_EXTENSIONS = Object.freeze(['.h', '.hpp', '.c', '.cc', '.cpp', '.cs', '.py', '.js', '.mjs', '.ts', '.uplugin', '.ini', '.md', '.txt']);
const COPYLEFT_ID = /^(?:A|L)?GPL-|^CC-BY-SA-/i;
const LICENCE_FILE_BYTES = 64 * 1024;
const SPDX_BYTES = 8 * 1024;
const SPDX_MAX_SIZE = 1024 * 1024;
const SKIP_TOP = new Set(['saved', 'intermediate', 'binaries', 'deriveddatacache']);
const SKIP_ANY = new Set(['.git', 'node_modules']);

/** The copyleft marker in a licence file's text: the title it matched, or null. */
export function licenceTitleMarker(text) {
  for (const re of LICENCE_TITLES) { const m = re.exec(text ?? ''); if (m) return m[0]; }
  return null;
}

/** The first SPDX-License-Identifier line naming a copyleft licence (GPL-, LGPL-, AGPL-, CC-BY-SA-): the line's expression, or null. */
export function spdxMarker(text) {
  for (const m of String(text ?? '').matchAll(/SPDX-License-Identifier:[ \t]*([^\r\n]*)/g)) {
    const expression = m[1].replace(/\s*(?:\*\/|-->|#+)\s*$/, '').trim();
    const ids = expression.split(/[\s()]+/).filter((t) => t && !/^(AND|OR|WITH)$/i.test(t));
    if (ids.some((id) => COPYLEFT_ID.test(id))) return `SPDX-License-Identifier: ${expression}`;
  }
  return null;
}

/**
 * Copyleft files in the project tree: [{ path, marker }] sorted by path. Walks without following links, skipping the top-level
 * Saved, Intermediate, Binaries and DerivedDataCache folders and every .git and node_modules folder. A licence file (LICENSE*,
 * LICENCE*, COPYING*) is read up to 64 KiB for a GPL, LGPL, AGPL or CC BY-SA title; a source or text file (SPDX_EXTENSIONS, at most
 * 1 MiB) up to 8 KiB for an SPDX identifier of one. Binary assets are not read.
 */
export function findCopyleft(projectDir) {
  const skip = (rel, name) => SKIP_ANY.has(foldCase(name)) || (rel.split('/').length === 2 && SKIP_TOP.has(foldCase(name)));
  const found = [];
  for (const rel of walkFiles(projectDir, '', [], skip).map((r) => r.slice(1))) {
    const abs = join(projectDir, ...rel.split('/'));
    const name = rel.split('/').pop();
    let marker = null;
    if (LICENCE_FILE.test(name)) marker = licenceTitleMarker(readHead(abs, LICENCE_FILE_BYTES));
    const ext = /\.[^.]+$/.exec(name)?.[0]?.toLowerCase();
    if (!marker && SPDX_EXTENSIONS.includes(ext)) {
      let size = Infinity;
      try { size = lstatSync(abs).size; } catch { /* unreadable: skipped */ }
      if (size <= SPDX_MAX_SIZE) marker = spdxMarker(readHead(abs, SPDX_BYTES));
    }
    if (marker) found.push({ path: rel, marker });
  }
  return found.sort((a, b) => compareText(a.path, b.path));
}

// ---------- findings

const EULA_SHARING = `Fab Standard License (EULA) section 5(a): ${CITATIONS.eula}`;
const LEGACY_SHARING = `Epic Content License section 4: ${CITATIONS.legacy}`;
const LICENCES_DOC = `Licenses and pricing in Fab: ${CITATIONS.licences}`;
const REFERENCE_ONLY = `Fab Standard License (EULA) section 2(d)(i) (access as a reference asset only) and section 5(a): ${CITATIONS.eula}`;
const citeFor = (cls) => (cls === 'legacy' ? LEGACY_SHARING : cls === 'reference-only' ? REFERENCE_ONLY : EULA_SHARING);

const severityRank = (s) => SEVERITIES.indexOf(s);
/** Findings in report order: severity (error, warning, info), then code, subject and message. */
export const sortFindings = (list) => [...list].sort((a, b) => severityRank(a.severity) - severityRank(b.severity)
  || compareText(a.code, b.code) || compareText(a.subject, b.subject) || compareText(a.message, b.message));

const entryKey = (e) => `${e.listingId}:${e.assetFormat}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The audit document for one project. projectDir and uprojectName name the project; ledgerPath the ledger (default
 * <ProjectDir>/FabLedger.json); visibility 'public' | 'private' declares it, anything else detects it; creditsPath an explicit
 * credits file. Throws LedgerError LEDGER_PATH for a ledger path that is a folder or not a file (a usage error); a malformed or
 * unreadable ledger is a finding. Writes nothing.
 */
export function runAudit({ projectDir, uprojectName, ledgerPath = null, visibility = 'detect', creditsPath = null, env = process.env, ghCommand = 'gh' } = {}) {
  const project = resolve(projectDir);
  const findings = [];
  const add = (code, severity, subject, message, cite) => findings.push({ code, severity, subject, message, ...(cite ? { cite } : {}) });

  // Ledger
  const ledgerAbs = resolve(ledgerPath ?? join(project, LEDGER_FILE_NAME));
  const ledgerRel = relative(project, ledgerAbs);
  const ledgerInside = ledgerRel !== '' && !ledgerRel.startsWith('..') && !isAbsolute(ledgerRel);
  const ledgerName = ledgerInside ? toSlash(ledgerRel) : ledgerAbs.split(/[\\/]/).pop();
  const ledgerOut = { location: ledgerInside ? 'project' : 'outside-project', name: ledgerName, exists: false, entries: 0 };
  let ledgerEntries = [];
  try {
    const { ledger, exists } = readLedger(ledgerAbs);
    ledgerOut.exists = exists;
    ledgerEntries = ledger.entries;
  } catch (error) {
    if (!(error instanceof LedgerError) || error.code === 'LEDGER_PATH') throw error;
    ledgerOut.exists = true;
    ledgerOut.error = { code: error.code, reason: sanitizeReason(error.reason, project) };
    add('LEDGER_UNREADABLE', 'error', ledgerName, `The ledger could not be used (${error.code}: ${ledgerOut.error.reason}); every Fab file is audited as unledgered.`);
  }
  ledgerOut.entries = ledgerEntries.length;

  // Inventory and coverage
  const allLanded = ledgerEntries.flatMap((e) => e.landedPaths);
  const gitState = gitTracking(project, { env });
  const files = inventoryProject(project, allLanded, gitState.paths);
  const isTracked = (f) => (gitState.tracked === null ? null : gitState.tracked.has(foldCase(f.rel)));
  for (const f of files) {
    f.tracked = isTracked(f);
    f.entries = ledgerEntries.filter((e) => e.landedPaths.some((lp) => !outsideProject(lp) && covers(lp, f.key))).map(entryKey);
  }
  if (!ledgerOut.exists) {
    add('LEDGER_MISSING', 'info', ledgerName, files.length
      ? `No ledger file: the project's ${plural(files.length, 'Fab content file')} cannot be traced to a listing.`
      : 'No ledger file (the project holds no Fab content either).');
  }
  if (gitState.state === 'unavailable') add('GIT_UNAVAILABLE', 'warning', 'git', `Whether Fab content is tracked could not be decided: ${gitState.detail}.`);
  if (gitState.state === 'not-a-checkout') add('NOT_A_CHECKOUT', 'info', 'git', 'The project is not in a git work tree: no Fab content is tracked.');
  for (const sub of (gitState.submodules ?? []).filter((p) => touchesFab(p, allLanded))) {
    add('FAB_SUBMODULE', 'info', sub, `${sub} is a submodule: its files are not tracked by this repository and count as untracked here. Its repository and visibility may differ: audit it separately.`);
  }

  const vis = detectVisibility({ projectDir: project, declared: visibility, gitState, env, ghCommand });
  const isPublic = vis.value === 'public';
  const undecidedVis = vis.value === 'unknown' || vis.value === 'internal';
  const visText = `visibility ${vis.value} (${vis.detail})`;

  // Credits
  let creditsName = null;
  let creditsText = null;
  if (creditsPath) {
    const abs = resolve(creditsPath);
    const rel = relative(project, abs);
    creditsName = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? toSlash(rel) : abs.split(/[\\/]/).pop();
    creditsText = readText(abs);
  } else {
    creditsName = findCredits(project);
    if (creditsName) creditsText = readText(join(project, creditsName));
  }

  // Entries
  let risky = false;
  const entriesOut = ledgerEntries.map((e) => {
    const key = entryKey(e);
    const covered = files.filter((f) => f.entries.includes(key));
    const present = covered.length > 0;
    const trackedFiles = gitState.tracked === null ? null : covered.filter((f) => f.tracked).length;
    const licence = scrubUntrusted(licenceClass(e), project);
    const title = e.title === null ? null : scrubUntrusted(e.title, project);
    for (const lp of e.landedPaths) {
      if (outsideProject(lp)) add('LEDGER_OUTSIDE_PROJECT', 'info', key, `The landed path ${lp} is in the engine, outside the project: not inspected.`);
      else if (!files.some((f) => covers(lp, f.key))) add('LEDGER_PATH_ABSENT', 'info', key, `Nothing is on disk or in the git index at the landed path ${lp}.`);
    }
    if (present) {
      const what = `${title ? `"${title}" ` : ''}(${key}, ${plural(covered.length, 'file')}, ${trackedFiles === null ? 'tracking unknown' : `${trackedFiles} tracked`})`;
      const cls = licence.class;
      if (RESTRICTED.includes(cls) || cls === 'unknown') risky = true;
      if (RESTRICTED.includes(cls) && trackedFiles > 0) {
        if (isPublic) {
          add('FAB_RESTRICTED_PUBLIC', 'error', key, `${what} is under a restricted licence (${cls}, ${licence.basis}). ${cls === 'legacy'
            ? 'It is under the legacy Epic Content License, whose section 4 sets the limits on distributing Content'
            : cls === 'reference-only'
              ? 'Fab EULA section 2(d)(i) grants access as a reference asset only, and section 5(a) limits sharing Content on its own to collaborators'
              : 'Fab EULA section 5(a) limits sharing Content on its own to collaborators (for example through a private repository)'}; a public repository makes it available to anyone.`, citeFor(cls));
        } else if (undecidedVis) {
          add('FAB_VISIBILITY_UNDECIDED', 'warning', key, `${what} is under a restricted licence (${cls}) and is tracked, but the repository's ${visText} could not be decided as public or private: pass --visibility public|private.`, citeFor(cls));
        }
      }
      if (cls === 'unknown') {
        add('FAB_LICENCE_UNKNOWN', 'warning', key, `${what}: the licence class could not be decided (basis ${licence.basis}): ${licence.detail}.`, LICENCES_DOC);
        if (trackedFiles > 0 && isPublic) add('FAB_UNDECIDED_PUBLIC', 'error', key, `${what} is tracked in a public repository and its licence could not be decided; if it is under the Fab Standard License, sharing it publicly goes beyond the sharing with collaborators that section 5(a) allows.`, EULA_SHARING);
        else if (trackedFiles > 0 && undecidedVis) add('FAB_VISIBILITY_UNDECIDED', 'warning', key, `${what} is tracked, its licence is unknown and the repository's ${visText} could not be decided: pass --visibility public|private.`, EULA_SHARING);
      }
      if (cls === 'cc-by' && !attributed(e.listingId, creditsText)) {
        const severity = trackedFiles > 0 && isPublic ? 'error' : 'warning';
        add('FAB_CCBY_UNATTRIBUTED', severity, key, `${what} is under CC BY and ${creditsName ? `no line of ${creditsName} names its listingId` : 'the project has no credits file'}: CC BY 4.0 section 3(a)(1) requires attribution when you share it.`, LICENCES_DOC);
      }
      if (e.aiTrainingForbidden === true) {
        add('FAB_NOAI', 'warning', key, `${what} is marked NoAI: do not use it as datasets, development or training inputs for Generative AI Programs (Fab EULA section 6, General Restrictions (vii); definition in section 16(l)). The Fab Terms of Service section 3.4 also bar using the Services to train machine learning.`, `${CITATIONS.eula}; ${CITATIONS.terms}`);
      } else if (e.aiTrainingForbidden === null) {
        add('FAB_NOAI_UNKNOWN', 'info', key, `${what}: whether it is marked NoAI is not recorded (run GetFabListingDetails in the install run); unknown is not "allowed".`);
      }
    }
    return { key, title, licence, aiTrainingForbidden: e.aiTrainingForbidden, present, files: covered.length, trackedFiles };
  });

  // Roots and unledgered content
  const roots = new Map();
  for (const f of files) {
    const k = foldCase(f.root);
    if (!roots.has(k)) roots.set(k, { root: f.root, category: f.category, files: [] });
    roots.get(k).files.push(f);
  }
  const content = [...roots.values()].sort((a, b) => compareText(a.root, b.root)).map((r) => {
    const tracked = gitState.tracked === null ? null : r.files.filter((f) => f.tracked).length;
    const loose = r.files.filter((f) => f.entries.length === 0);
    if (loose.length) {
      risky = true;
      const looseTracked = gitState.tracked === null ? null : loose.filter((f) => f.tracked).length;
      add('FAB_UNLEDGERED', 'warning', r.root, `${plural(loose.length, 'file')} under ${r.root} ${loose.length === 1 ? 'is' : 'are'} covered by no ledger entry: provenance and licence unknown.`);
      if (looseTracked > 0 && isPublic) add('FAB_UNDECIDED_PUBLIC', 'error', r.root, `${plural(looseTracked, 'unledgered file')} under ${r.root} ${looseTracked === 1 ? 'is' : 'are'} tracked in a public repository and the licence could not be decided; if it is under the Fab Standard License, sharing it publicly goes beyond the sharing with collaborators that section 5(a) allows.`, EULA_SHARING);
      else if (looseTracked > 0 && undecidedVis) add('FAB_VISIBILITY_UNDECIDED', 'warning', r.root, `${plural(looseTracked, 'unledgered file')} under ${r.root} ${looseTracked === 1 ? 'is' : 'are'} tracked and the repository's ${visText} could not be decided: pass --visibility public|private.`, EULA_SHARING);
    }
    return {
      root: r.root, category: r.category, files: r.files.length, trackedFiles: tracked, untrackedFiles: tracked === null ? null : r.files.length - tracked,
      indexOnlyFiles: r.files.filter((f) => f.indexOnly).length,
      entries: unique(r.files.flatMap((f) => f.entries)).sort(compareText),
    };
  });

  // Copyleft
  const copyleft = scrubUntrusted(findCopyleft(project), project);
  // Tracking unknown: whether restricted, unknown or unledgered content is committed cannot be decided.
  if (gitState.state === 'unavailable' && risky && vis.value !== 'private') {
    add('FAB_TRACKING_UNDECIDED', 'warning', 'git', `The project holds Fab content under a restricted or unknown licence (or unledgered) and the repository's ${visText} is not private, but whether that content is tracked could not be decided (${gitState.detail}): run the audit where git can read the checkout.`, EULA_SHARING);
  }
  if (risky) {
    for (const c of copyleft) {
      add('FAB_COPYLEFT', 'warning', c.path, `${c.path} carries a copyleft licence (${c.marker}) in a project that holds Fab content under a restricted or unknown licence. Check it against Fab EULA section 6(a) and how this file's licence reaches the content. Whether an LGPL dynamic-linking exception applies is not decided by the audit.`, `Fab EULA section 6(a): ${CITATIONS.eula}`);
    }
  }

  const sorted = sortFindings(findings.map((f) => redactPaths(f, [[project, '<project>']])));
  const summary = Object.fromEntries(SEVERITIES.map((s) => [s, sorted.filter((f) => f.severity === s).length]));
  return {
    schema: AUDIT_SCHEMA,
    project: project.split(/[\\/]/).pop(),
    uproject: uprojectName,
    ledger: ledgerOut,
    git: { state: gitState.state, detail: gitState.detail },
    visibility: vis,
    credits: { file: creditsName },
    content,
    entries: entriesOut.sort((a, b) => compareText(a.key, b.key)),
    copyleft,
    findings: sorted,
    summary,
    exitCode: summary.error > 0 ? 1 : 0,
  };
}
