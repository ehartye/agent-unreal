// What a Fab install left in a project, read from the file system: a snapshot of the project's packages and plugins, the diff of two
// snapshots, the folders the Fab plugin writes each kind of install to, and the read-back record (schema agent-unreal-fab-readback@1).
// The install result Epic's toolset returns names no landed path, and nothing signals when the install finished (FabToolsetJson.cpp:892-893,
// FabToolset.cpp:586-590), so the read-back is a diff, judged against the folders the engine's own workflows import to.
// File system only (snapshotProject reads directories and stats files); no Unreal, no network. fab_readback.mjs is the runner and
// fab_readback.py the editor-side half that reads the classes and mesh and material facts.
//
// Folder and file names are compared with ASCII case folding, as the engine compares them: FName and so every package path is
// case-insensitive but case-preserving (Engine/Source/Runtime/Core/Public/UObject/NameTypes.h:629), lower-casing with
// TChar::ToLower (Engine/Source/Runtime/Core/Private/UObject/UnrealNames.cpp:1055, :1075), which converts ASCII letters only
// (Engine/Source/Runtime/Core/Public/Misc/Char.h:85-91). So /Game/Fab/rock_pile and /Game/Fab/Rock_Pile are one folder, and a project
// whose Content/fab folder exists in lower case still has its Fab root there. Paths are reported with their case on disk.
//
// Engine citations are paths under Engine/Plugins/Fab/Source/Fab/Private of a UE 5.8 install (Fab plugin 0.0.23) unless they start
// with Engine/: GIW = Workflows/GenericImportWorkflow.cpp, QIW = Workflows/QuixelImportWorkflow.cpp, MHW =
// Workflows/MetaHumanImportWorkflow.cpp, PIW = Workflows/PackImportWorkflow.cpp, PLW = Workflows/PluginInstallWorkflow.cpp, AU =
// Utilities/AssetUtils.cpp, FT = FabToolset.cpp, FTJ = FabToolsetJson.cpp, FAI = FabAssetInstaller.cpp.
import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isTimestamp, landedPathProblem } from './fab-ledger.mjs';
import { sanitize, scrub } from './receipt-sanitize.mjs';

export const READBACK_SCHEMA = 'agent-unreal-fab-readback@1';
export const SNAPSHOT_SCHEMA = 'agent-unreal-fab-snapshot@1';
/** fab_readback.mjs --ledger output: { schema, readback: <record>, ledger: { action, path, ... } }. */
export const READBACK_RUN_SCHEMA = 'agent-unreal-fab-readback-run@1';
export const CATEGORIES = Object.freeze(['fab-generic', 'fab-megascans', 'fab-materials', 'fab-metahuman', 'asset-pack', 'project-plugin', 'engine-plugin', 'other']);

/** Where each rule comes from (see the header for the short forms). */
export const SOURCES = Object.freeze({
  generic: 'GIW:221-224 (folder) and AU:16-27 (SanitizeFolderName); FT:1279 (AssetName is the result title)',
  megascans: 'QIW:325 (/Game/Fab/Megascans/<SubType>/<Name>_<Id>/<Tier>); FT:1316-1349 (only a gltf zip can route there)',
  materials: 'QIW:143-150 and QIW:224 (shared Megascans materials in /Game/Fab/Materials)',
  metahuman: 'MHW:60 (/Game/Fab/MetaHuman)',
  assetPack: 'PIW:36 (downloaded into the project) and PIW:294-301 (/Game/<first folder under Content>)',
  projectPlugin: 'PLW:42 and PLW:186-216 (<Project>/Plugins/Marketplace/<.uplugin name>/<name>.uplugin); FT:1284-1291 (the toolset installs to the project)',
  enginePlugin: 'PLW:34-38 and PLW:68-85 (Engine/Plugins/Marketplace/<.uplugin name>/<name>.uplugin, when an install targets the engine)',
});

/** The install states whose call may have handed a download to the editor; any other state started nothing (fab-driver-checks.mjs classify). */
export const STARTED_STATES = Object.freeze(['install-started', 'already-in-progress', 'incomplete']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sorted = (list) => [...new Set(list)].sort();
/** ASCII case folding, the engine's (see the header): only A-Z change. */
export const foldCase = (text) => String(text).replace(/[A-Z]/g, (c) => c.toLowerCase());
const isUplugin = (name) => /\.uplugin$/i.test(name);

/**
 * The engine's import-folder sanitiser, FAssetUtils::SanitizeFolderName (AU:16-27): every character of
 * INVALID_OBJECTPATH_CHARACTERS and INVALID_LONGPACKAGE_CHARACTERS (Engine/Source/Runtime/Core/Public/UObject/NameTypes.h:194 and
 * :197), and '/', becomes '_'.
 */
const INVALID_FOLDER_CHARACTERS = new Set([...'"\' ,|&!~\n\r\t@#(){}[]=;^%$`', ...'\\:*?"<>|\' ,.&!~\n\r\t@#', '/']);
export function sanitizeFolderName(name) {
  return [...String(name)].map((c) => (INVALID_FOLDER_CHARACTERS.has(c) ? '_' : c)).join('');
}

/**
 * The title the toolset shows and names the generic import folder after, FabToolsetJson::SanitizeDisplayTitle
 * (FabToolsetJson.cpp:476-517, called at FT:1110): control and line-break characters become spaces, a run of spaces collapses to
 * one, at most 120 UTF-16 units (FabToolsetJson.cpp:24) without splitting a surrogate pair, trimmed; empty falls back to the listing
 * id. The result's title is already this; applying it again changes nothing.
 * The trim is the engine's, not String.prototype.trim: FString::TrimStartAndEndInline (FabToolsetJson.cpp:512) drops characters
 * while TChar::IsWhitespace holds (Engine/Source/Runtime/Core/Private/Containers/String.cpp.inl:948-980), which for a wide
 * character is the C runtime's iswspace (Engine/Source/Runtime/Core/Public/Misc/Char.h:282-290). ENGINE_WHITESPACE is that set,
 * measured from the Windows universal C runtime (ucrtbase iswspace, every UTF-16 unit): unlike JavaScript's trim it holds U+180E
 * and not U+FEFF.
 */
const MAX_DISPLAY_TITLE = 120;
const isLinebreak = (c) => (c >= 0x0a && c <= 0x0d) || c === 0x85 || c === 0x2028 || c === 0x2029;
export const ENGINE_WHITESPACE = Object.freeze(new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x180e,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]));
const engineTrim = (text) => {
  let start = 0;
  let end = text.length;
  while (start < end && ENGINE_WHITESPACE.has(text.charCodeAt(start))) start += 1;
  while (end > start && ENGINE_WHITESPACE.has(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
};
export function sanitizeDisplayTitle(title, fallback) {
  // One loop over UTF-16 code units, as the engine's loop over TCHARs: each break ends the whole title, so a high surrogate at the
  // last slot stops it there and nothing after it is appended.
  const text = String(title ?? '');
  let clean = '';
  for (let i = 0; i < text.length; i += 1) {
    if (clean.length >= MAX_DISPLAY_TITLE) break;
    const code = text.charCodeAt(i);
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || isLinebreak(code);
    const next = control ? ' ' : text[i];
    if (next === ' ' && clean.endsWith(' ')) continue;
    if (clean.length === MAX_DISPLAY_TITLE - 1 && code >= 0xd800 && code <= 0xdbff) break;
    clean += next;
  }
  clean = engineTrim(clean);
  return clean === '' ? fallback : clean;
}

/**
 * Every string in `value` (deeply) with machine paths replaced: each [path, placeholder] of `replacements` and any home folder
 * (receipt-sanitize.mjs sanitize), then any remaining drive-letter or UNC path, to the end of its quote or line, as <path>. /Game package paths are kept. For text
 * the editor wrote (exception messages carry file paths) before it enters the record.
 */
export function redactPaths(value, replacements = []) {
  if (typeof value === 'string') {
    return sanitize(value, replacements)
      // A home folder: the rest of the path below it goes too.
      .replace(/<home>(?:[\\/][^"'<>|\r\n]*)?/g, '<path>')
      // To the end of the quote or line, spaces included: a folder name may hold one.
      .replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^"'<>|\r\n]*/g, '<path>')
      .replace(/(?<![A-Za-z0-9:])[\\/]{2}[^\s"'<>|\\/]+[\\/][^"'<>|\r\n]*/g, '<path>')
      // POSIX OS temp/system paths (keeps Unreal /Game, /Engine, /Script package paths intact).
      .replace(/(["'])\/(?:tmp|var|private|opt|etc|usr)\/[^"'<>|\r\n]*\1/g, '$1<path>$1')
      .replace(/(?<![A-Za-z0-9_./-])\/(?:tmp|var|private|opt|etc|usr)\/[^\s"'<>|\r\n]*/g, '<path>');
  }
  if (Array.isArray(value)) return value.map((v) => redactPaths(v, replacements));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactPaths(v, replacements)]));
  return value;
}

// ---------- snapshots

/**
 * Walks `dir` without following links: an entry that is a symbolic link or a junction is skipped, so a link loop cannot recurse.
 * `visit(abs, rel, dirent)` per file; `enter(abs, rel, names)` per directory, returning false to stop descending.
 */
function walk(dir, { visit, enter = () => true }, rel = '') {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  if (enter(dir, rel, entries) === false) return;
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const abs = join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(abs, { visit, enter }, r);
    else if (e.isFile()) visit(abs, r, e);
  }
}

const stamp = (abs) => { const s = lstatSync(abs); return { size: s.size, mtimeMs: s.mtimeMs }; };

/**
 * The .uplugin files under `root` the way the engine finds them: a folder's first .uplugin ends the search there, and folders named
 * Content are not searched (Engine/Source/Runtime/Projects/Private/PluginManager.cpp:1120-1170). The extension matches in any case,
 * as Fab's plugin workflow finds it (PLW:171-177 compares FString extensions with ==, which ignores case,
 * Engine/Source/Runtime/Core/Public/Containers/UnrealString.h.inl:905-910), so such a plugin lands; the engine's own plugin search
 * matches ".uplugin" exactly (PluginManager.cpp:1159-1162, FCString::Strcmp), and buildReadback says it will not find it.
 */
function plugins(root, prefix, files) {
  walk(root, {
    enter: (abs, rel, entries) => {
      const plugin = entries.find((e) => e.isFile() && isUplugin(e.name));
      if (plugin) {
        files[`${prefix}/${rel ? `${rel}/` : ''}${plugin.name}`] = { ...stamp(join(abs, plugin.name)), ext: 'uplugin' };
        return false;
      }
      return !/^content$/i.test(basename(abs)) || rel === '';
    },
    visit: () => {},
  });
}

/**
 * Why a snapshot key is not one, or null: a key is a /Game/ package path, a Plugins/... or an Engine/Plugins/... path, with no
 * backslash and no empty, '.' or '..' segment after the root (so never one ending in '/'). snapshotProject leaves out any file
 * whose key would break this, and snapshotProblems refuses such a key, so every snapshot snapshotProject writes passes.
 */
export function snapshotKeyProblem(key) {
  if (typeof key !== 'string' || !/^(\/Game\/|Plugins\/|Engine\/Plugins\/)/.test(key) || key.includes('\\')
    || key.split('/').some((s, i) => (s === '' && i > 0) || s === '.' || s === '..')) {
    return `the snapshot key ${JSON.stringify(key)} is not a package path or a relative plugin path`;
  }
  return null;
}

/**
 * A snapshot of what a project holds, taken from the file system: every .uasset and .umap under <Project>/Content keyed by its package
 * path (Content/A/B.uasset is /Game/A/B), every .uplugin under <Project>/Plugins keyed project-relative (Plugins/...), and, with
 * engineDir, every .uplugin under <Engine>/Engine/Plugins/Marketplace keyed engine-relative (Engine/Plugins/Marketplace/...). Each
 * file is { size, mtimeMs, ext }. Extensions match in any case. A missing Content or Plugins folder is empty. Links and junctions
 * are not followed. A file with no package name (Content/X/.uasset, Content/X/..uasset: no key snapshotKeyProblem accepts) is left
 * out and listed in skipped by its project-relative path; the engine cannot name such a package either. The snapshot holds no
 * absolute path: project is the project folder's name.
 */
export function snapshotProject({ projectDir, engineDir = null, now = () => new Date() } = {}) {
  if (typeof projectDir !== 'string' || projectDir === '') throw new Error('snapshotProject needs projectDir');
  const files = {};
  const skipped = [];
  walk(join(projectDir, 'Content'), {
    visit: (abs, rel) => {
      const m = /^(.*)\.(uasset|umap)$/i.exec(rel);
      if (!m) return;
      const key = `/Game/${m[1]}`;
      if (snapshotKeyProblem(key)) skipped.push(`Content/${rel}`);
      else files[key] = { ...stamp(abs), ext: m[2].toLowerCase() };
    },
  });
  plugins(join(projectDir, 'Plugins'), 'Plugins', files);
  if (engineDir) plugins(join(engineDir, 'Engine', 'Plugins', 'Marketplace'), 'Engine/Plugins/Marketplace', files);
  const keys = Object.keys(files).sort();
  return {
    schema: SNAPSHOT_SCHEMA,
    takenAt: now().toISOString(),
    project: basename(projectDir),
    scope: { content: true, projectPlugins: true, enginePlugins: !!engineDir },
    files: Object.fromEntries(keys.map((k) => [k, files[k]])),
    skipped: skipped.sort(),
  };
}

/** Problems with a snapshot object read back from JSON; [] when it is one snapshotProject wrote. */
export function snapshotProblems(snapshot) {
  if (!isObject(snapshot)) return ['the snapshot is not a JSON object'];
  const problems = [];
  if (snapshot.schema !== SNAPSHOT_SCHEMA) problems.push(`the snapshot schema is ${JSON.stringify(snapshot.schema ?? null)}, not ${SNAPSHOT_SCHEMA}`);
  if (!isTimestamp(snapshot.takenAt)) problems.push('the snapshot has no takenAt time (an ISO 8601 date-time with a zone)');
  if (!isObject(snapshot.scope)) problems.push('the snapshot has no scope');
  if (snapshot.skipped !== undefined && (!Array.isArray(snapshot.skipped) || snapshot.skipped.some((p) => typeof p !== 'string'))) problems.push('the snapshot skipped list is not an array of strings');
  if (!isObject(snapshot.files)) problems.push('the snapshot has no files object');
  else {
    for (const [key, f] of Object.entries(snapshot.files)) {
      const keyProblem = snapshotKeyProblem(key);
      if (keyProblem) problems.push(keyProblem);
      else if (!isObject(f) || !Number.isFinite(f.size) || !Number.isFinite(f.mtimeMs)) problems.push(`the snapshot entry ${key} has no size and mtimeMs`);
    }
  }
  return problems;
}

/**
 * The difference of two snapshots, by path, size and modification time: added (in after only), changed (in both, size or mtime
 * different; a reinstall re-imports to the same paths, so it shows here) and removed (in before only). Each list is sorted.
 * Engine plugins are compared only when both snapshots took them.
 */
export function diffSnapshots(before, after) {
  const b = before?.files ?? {};
  const a = after?.files ?? {};
  const engineInBoth = !!before?.scope?.enginePlugins && !!after?.scope?.enginePlugins;
  const inScope = (k) => engineInBoth || !k.startsWith('Engine/');
  const added = [];
  const changed = [];
  const removed = [];
  for (const k of Object.keys(a)) {
    if (!inScope(k)) continue;
    if (!(k in b)) added.push(k);
    else if (a[k].size !== b[k].size || a[k].mtimeMs !== b[k].mtimeMs) changed.push(k);
  }
  for (const k of Object.keys(b)) if (inScope(k) && !(k in a)) removed.push(k);
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

// ---------- roots

/**
 * The category and root folder of one snapshot key. `assetPack` (the install was an unreal-engine asset pack) makes a top-level
 * /Game/<Folder> outside /Game/Fab an asset-pack root (PIW:294-301); otherwise such a path is other. Folder names compare with ASCII
 * case folding (Fab, fab and FAB are one folder; see the header); the root keeps the case on disk.
 *   /Game/Fab/Megascans/...                 fab-megascans   /Game/Fab/Megascans   (QIW:325)
 *   /Game/Fab/Materials/...                 fab-materials   /Game/Fab/Materials   (QIW:143-150, :224)
 *   /Game/Fab/MetaHuman/...                 fab-metahuman   /Game/Fab/MetaHuman   (MHW:60)
 *   /Game/Fab/<Name>/...                    fab-generic     /Game/Fab/<Name>      (GIW:221-224)
 *   Plugins/Marketplace/<X>/<X>.uplugin     project-plugin  Plugins/Marketplace/<X> (PLW:186-216 moves Fab's plugin there)
 *   Engine/Plugins/Marketplace/<X>/<...>    engine-plugin   Engine/Plugins/Marketplace/<X> (PLW:34-38)
 *   any other Plugins/<...>/<X>.uplugin     other           its folder: not where Fab puts a plugin
 * A Fab plugin's .uplugin sits right in Marketplace/<Name>: PLW:186-216 moves the folder that holds it to Marketplace/<its name>.
 */
export function classifyRoot(path, { assetPack = false } = {}) {
  const p = String(path);
  const parts = p.split('/');
  if (p.startsWith('/Game/')) {
    // parts: ['', 'Game', A, B, ...]
    const top = foldCase(parts[2] ?? '');
    if (top === 'fab' && parts.length > 4) {
      const fixed = { megascans: 'fab-megascans', materials: 'fab-materials', metahuman: 'fab-metahuman' }[foldCase(parts[3])];
      return { category: fixed ?? 'fab-generic', root: `/Game/${parts[2]}/${parts[3]}` };
    }
    if (assetPack && top !== 'fab' && parts.length > 3) return { category: 'asset-pack', root: `/Game/${parts[2]}` };
    return { category: 'other', root: parts.length > 3 ? `/Game/${parts[2]}` : '/Game' };
  }
  if (p.startsWith('Engine/Plugins/Marketplace/') && parts.length === 5) return { category: 'engine-plugin', root: parts.slice(0, -1).join('/') };
  if (p.startsWith('Plugins/') && parts.length === 4 && foldCase(parts[1]) === 'marketplace') return { category: 'project-plugin', root: parts.slice(0, -1).join('/') };
  if ((p.startsWith('Plugins/') || p.startsWith('Engine/Plugins/')) && parts.length > 2) return { category: 'other', root: parts.slice(0, -1).join('/') };
  return { category: 'other', root: p };
}

/** The install's facts from an m1 makeRecord: its arguments and its decoded result. */
export function installFacts(installRecord) {
  const args = isObject(installRecord?.arguments) ? installRecord.arguments : {};
  const result = isObject(installRecord?.result) ? installRecord.result : {};
  const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
  const kind = result.kind === 'plugin' || result.kind === 'content' ? result.kind
    : args.assetFormat === 'unreal-engine' && args.distributionMethod === 'code_plugin' ? 'plugin'
      : args.assetFormat && args.assetFormat !== 'unreal-engine' ? 'content'
        : args.assetFormat === 'unreal-engine' && args.distributionMethod === 'asset_pack' ? 'content' : null;
  return {
    listingId: str(result.listingId) ?? str(args.listingId),
    assetFormat: str(result.assetFormat) ?? str(args.assetFormat),
    distributionMethod: str(args.distributionMethod),
    // The folder title: the result's (already the display title), else what the call sent (FT:1110 makes it the same way).
    title: str(result.title) ?? (str(args.listingId) || str(args.title) ? sanitizeDisplayTitle(args.title, str(args.listingId)) : null),
    titleFrom: str(result.title) ? 'result' : str(args.title) ? 'arguments' : str(args.listingId) ? 'listingId' : null,
    kind,
    state: str(installRecord?.state),
  };
}

/**
 * The roots the engine imports this install to, from the m1 install record (arguments.assetFormat, arguments.distributionMethod, the
 * decoded result's kind and title). Each { root, rule, source, categories, exact }: exact means the folder name is known (only the
 * generic import names its folder after the install, by the result's title); categories are the snapshot categories the install can
 * write to.
 */
export function expectedRoots(installRecord) {
  const f = installFacts(installRecord);
  const roots = [];
  const generic = () => {
    // The result's title is FT:1110's SanitizeDisplayTitle of the caller's title, or the listing id when there was none; the
    // workflow names the folder after it (FT:1279, GIW:221-224). Without a decoded result the same title is made from the arguments.
    if (!f.title) return;
    const from = { result: '', arguments: ' (no decoded result: the title the call sent, as FT:1110 cleans it)', listingId: ' (no title: the listing id, the engine\'s fallback)' }[f.titleFrom];
    roots.push({ root: `/Game/Fab/${sanitizeFolderName(sanitizeDisplayTitle(f.title, f.listingId))}`, rule: `generic import of ${f.assetFormat} into /Game/Fab/<SanitizeFolderName(title)>${from}`, source: SOURCES.generic, categories: ['fab-generic'], exact: true });
  };
  if (f.kind === 'plugin') {
    roots.push({ root: 'Plugins/Marketplace', rule: 'code plugin, installed to the project, in a folder named after its .uplugin, which the result does not name', source: SOURCES.projectPlugin, categories: ['project-plugin'], exact: false });
    roots.push({ root: 'Engine/Plugins/Marketplace', rule: 'code plugin installed to the engine (the toolset itself installs to the project)', source: SOURCES.enginePlugin, categories: ['engine-plugin'], exact: false });
    return roots;
  }
  switch (f.assetFormat) {
    case 'glb': case 'fbx': case 'converted-files':
      generic();
      break;
    case 'gltf':
      // A gltf zip may be Megascans; the result does not say which route it took.
      generic();
      roots.push({ root: '/Game/Fab/Megascans', rule: 'a gltf zip of a Megascans listing: /Game/Fab/Megascans/<SubType>/<Name>_<Id>/<Tier>', source: SOURCES.megascans, categories: ['fab-megascans'], exact: false });
      roots.push({ root: '/Game/Fab/Materials', rule: 'Megascans shared materials, copied once per project', source: SOURCES.materials, categories: ['fab-materials'], exact: false });
      break;
    case 'metahuman':
      roots.push({ root: '/Game/Fab/MetaHuman', rule: 'every MetaHuman install shares this folder', source: SOURCES.metahuman, categories: ['fab-metahuman'], exact: false });
      break;
    case 'unreal-engine':
      roots.push({ root: '/Game/<Pack>', rule: 'asset pack: the first folder under Content in the downloaded manifest, which the result does not name', source: SOURCES.assetPack, categories: ['asset-pack'], exact: false });
      break;
    default:
      break;
  }
  return roots;
}

// ---------- the read-back record

/** Whether snapshot key `key` lies under the folder `root`: a prefix match on whole segments, with ASCII case folding (see the header). */
export const underRoot = (key, root) => foldCase(key).startsWith(`${foldCase(root)}/`);

/**
 * A /Game package name the editor can look up and load: segments without '.', '\', ':', a control character or empty parts
 * (fab_readback.py PACKAGE is the same pattern). The snapshot keys a file Content/A/My.Mesh.uasset as /Game/A/My.Mesh, which is a
 * landed path but no package the engine loads ('.' is one of INVALID_LONGPACKAGE_CHARACTERS,
 * Engine/Source/Runtime/Core/Public/UObject/NameTypes.h:197; so are the line breaks and tab).
 */
export const DESCRIBABLE_PACKAGE = /^\/Game(\/[^/\\.:\u0000-\u001f\u007f]+)+$/;

const snapshotSummary = (s) => (s ? { takenAt: s.takenAt, files: Object.keys(s.files ?? {}).length } : null);
const contentPaths = (paths) => paths.filter((p) => p.startsWith('/Game/'));
/** The folders plugins are searched in; a .uplugin right in one of them has no plugin folder of its own. */
export const PLUGIN_ROOTS = Object.freeze(['Plugins', 'Engine/Plugins/Marketplace']);
/**
 * A path as the record lists it: the package path, or the plugin folder (not its .uplugin file). A .uplugin directly in a plugins
 * root (Plugins/X.uplugin) keeps its file name: its folder would be the bare root, which names no plugin. Such a file is never a
 * Fab install (PLW:186-216 always adds Marketplace/<X>) and classifyRoot calls it other, so it never reaches landedPaths.
 */
export const landedPath = (key) => {
  if (!isUplugin(key)) return key;
  const folder = key.split('/').slice(0, -1).join('/');
  return PLUGIN_ROOTS.includes(folder) ? key : folder;
};

/**
 * The read-back record (schema agent-unreal-fab-readback@1) of one install, from the install record and two snapshots.
 *   landed           at least one added or changed file under a root this install can write to
 *   nothing-landed   both snapshots exist and no added or changed file is attributable to the install (never final: the toolset
 *                    gives no completion signal, so the import may still be running)
 *   not-inventoried  no after snapshot, or no before snapshot and no root whose name the install fixes holds files, or the install
 *                    record's call started no download (a state other than STARTED_STATES: choose-file, an engine error)
 * Without a before snapshot only a generic import's /Game/Fab/<Name> is attributable (the folder is named after the result's
 * title); its files are reported as added, with a problem that says so. A plugin's folder is named after its .uplugin and the
 * shared Megascans, Materials and MetaHuman folders and an asset pack's folder are not named by the result: without a before
 * snapshot they are not-inventoried. With an exact root (a generic import, named after the result's title), a file under another
 * /Game/Fab/<Name> folder is another install's: it is listed in added or changed with category fab-generic, gets a problem, and is
 * never in landedPaths, with or without a before snapshot. A file under the exact root is this install's whatever that folder's
 * name: a generic import titled Materials, Megascans or MetaHuman lands in the shared /Game/Fab/<that name> (GIW:221-224 names the
 * folder after the title alone), so with or without a before snapshot it is landed, with a problem that the shared folder may
 * hold another install's files too. Roots compare with ASCII case folding (see the header).
 * Never attributed, with a problem each: a plugin outside Plugins/Marketplace/<Name> (or Engine/Plugins/Marketplace/<Name>), and any
 * file whose landed path the ledger would refuse (fab-ledger.mjs landedPathProblem: a plugin folder named *.uplugin, a control
 * character), so a landed read-back always fits the ledger.
 * A before snapshot taken after the after snapshot is not a before snapshot of this install: the record still diffs it, with a
 * problem (fab_readback.mjs refuses such a --before up front).
 * editorFacts (fab_readback.py's report) fills classes, meshes and materials, after redactPaths with `redact` ([[absolute path,
 * placeholder], ...]). factsRead is true only for a report that was neither refused nor ended by an exception and that described at
 * least one of the landed describable packages (landedContent): a package is described when the report lists it in assets with
 * described true (a mesh or material whose facts were read, or another class counted from the registry). A report that described
 * none (every package missing from the registry, the describers failed to load, every load failed) gives factsRead false; one that
 * described some lists the rest in a problem. Otherwise factsNotReadReason says why, `factsNotRead` when the caller gives one
 * (--no-editor, an editor that did not start or timed out).
 */
export function buildReadback({ installRecord, before = null, after = null, editorFacts = null, factsNotRead = null, redact = [] } = {}) {
  const f = installFacts(installRecord);
  const problems = [];
  const expected = expectedRoots(installRecord);
  const allowed = new Set(expected.flatMap((r) => r.categories));
  const assetPack = f.assetFormat === 'unreal-engine' && f.kind !== 'plugin';
  // A call that started nothing has nothing to attribute: whatever changed came from somewhere else.
  const startedNothing = !!f.state && !STARTED_STATES.includes(f.state);
  if (startedNothing) problems.push(`the install record's state is ${f.state}: that call started no download, so nothing is attributed to it`);
  if (f.state === 'incomplete') problems.push('the install call did not complete: it may or may not have started a download');
  if (!f.listingId || !f.assetFormat) problems.push('the install record names no listingId or assetFormat');
  if (expected.length === 0) problems.push(`no expected root is known for assetFormat ${JSON.stringify(f.assetFormat)}`);
  if (['glb', 'gltf', 'fbx', 'converted-files'].includes(f.assetFormat) && f.titleFrom !== 'result') problems.push(`the install record carries no decoded result title; the generic folder is named from the ${f.titleFrom === 'arguments' ? 'title the call sent' : 'listing id'}`);
  if (f.assetFormat === 'unreal-engine' && f.kind !== 'plugin') problems.push('an asset pack is attributed by exclusion: any added or changed top-level /Game folder outside /Game/Fab counts, including anything else saved there meanwhile');
  if (before && after && before.project && after.project && before.project !== after.project) problems.push(`the before snapshot is of project ${before.project}, the after snapshot of ${after.project}`);
  if (before?.scope?.enginePlugins && !after?.scope?.enginePlugins) problems.push('the before snapshot took engine plugins and the after snapshot did not: engine plugins were not compared');
  if (before && after && isTimestamp(before.takenAt) && isTimestamp(after.takenAt) && Date.parse(before.takenAt) > Date.parse(after.takenAt)) {
    problems.push(`the before snapshot (takenAt ${before.takenAt}) was taken after the after snapshot (${after.takenAt}): it is not a snapshot of the project before this install, so the diff may miss what landed`);
  }
  for (const [name, snap] of [['before', before], ['after', after]]) {
    const skipped = Array.isArray(snap?.skipped) ? snap.skipped.length : 0;
    if (skipped) problems.push(`the ${name} snapshot left out ${skipped} file(s) under Content with no package name (such as Content/X/.uasset)`);
  }
  // A path the ledger would refuse is never attributed, so recording a landed read-back cannot fail on it.
  const ledgerRefuses = (k) => landedPathProblem(landedPath(k)) !== null;
  const exact = expected.find((r) => r.exact);

  let added = [];
  let changed = [];
  let removed = [];
  let state;
  let attributable = [];
  if (!after) {
    state = 'not-inventoried';
    problems.push('no after snapshot was taken');
  } else if (before) {
    ({ added, changed, removed } = diffSnapshots(before, after));
    // A generic import's folder is named after this install (GIW:221-224): with that exact root known, a file under it is this
    // install's whatever the folder's category (a title such as Materials names a shared folder), and another /Game/Fab/<Name>
    // folder is some other install's, even though it has the same category.
    const fits = (k) => {
      if (ledgerRefuses(k)) return false;
      if (exact && underRoot(k, exact.root)) return true;
      const c = classifyRoot(k, { assetPack }).category;
      if (c === 'other' || (allowed.size !== 0 && !allowed.has(c))) return false;
      return !(c === 'fab-generic' && exact);
    };
    attributable = [...added, ...changed].filter(fits);
    const unrelated = [...added, ...changed].filter((k) => !fits(k));
    if (unrelated.length) problems.push(`${unrelated.length} added or changed file(s) lie outside the roots this install writes to and are not counted as landed`);
    const refused = sorted([...added, ...changed].filter(ledgerRefuses).map(landedPath));
    if (refused.length) problems.push(`${refused.map((p) => JSON.stringify(p)).join(', ')}: not a path the ledger can record (fab-ledger.mjs landedPathProblem), so not counted as landed`);
    const rootPlugins = [...added, ...changed].filter((k) => isUplugin(k) && PLUGIN_ROOTS.includes(k.split('/').slice(0, -1).join('/')));
    if (rootPlugins.length) problems.push(`${rootPlugins.join(', ')}: a .uplugin directly in a plugins folder is not where Fab installs (PLW:186-216), and the engine then searches no deeper there, so no other plugin under it loads (Engine/Source/Runtime/Projects/Private/PluginManager.cpp:1177-1210)`);
    const oddCase = sorted(attributable.filter((k) => isUplugin(k) && !k.endsWith('.uplugin')));
    if (oddCase.length) problems.push(`${oddCase.join(', ')}: the extension is not lower-case .uplugin; Fab installs it (PLW:171-177 ignores case) but the engine's plugin search matches .uplugin exactly (Engine/Source/Runtime/Projects/Private/PluginManager.cpp:1159-1162), so the editor will not find this plugin`);
    if (f.kind === 'plugin') {
      const outside = sorted([...added, ...changed].filter((k) => isUplugin(k) && classifyRoot(k).category === 'other' && !rootPlugins.includes(k)).map(landedPath));
      if (outside.length) problems.push(`${outside.join(', ')}: a plugin outside Plugins/Marketplace/<Name>, where Fab puts the plugins it installs (PLW:186-216), so not counted as landed`);
    }
    if (exact) {
      const others = sorted(unrelated.filter((k) => classifyRoot(k).category === 'fab-generic').map((k) => classifyRoot(k).root));
      for (const root of others) problems.push(`files landed in ${root}, not in this install's ${exact.root}: another install's folder, not counted as landed`);
    }
    if (startedNothing) attributable = [];
    state = startedNothing ? 'not-inventoried' : attributable.length ? 'landed' : 'nothing-landed';
    if (state === 'nothing-landed') problems.push('nothing attributable landed between the snapshots; the toolset gives no completion signal, so the import may still be running');
  } else {
    // Only the exact root counts here: any other /Game/Fab/<Name> is left out, as with a before snapshot.
    const present = exact && !startedNothing ? Object.keys(after.files ?? {}).filter((k) => underRoot(k, exact.root) && !ledgerRefuses(k)).sort() : [];
    if (present.length) {
      state = 'landed';
      added = present;
      attributable = present;
      problems.push(`no before snapshot: the ${present.length} file(s) under ${exact.root} are reported as added only because the engine names that folder after this install's title; an earlier install of the same title, or anything else saved there, cannot be told apart`);
    } else {
      state = 'not-inventoried';
      if (!startedNothing) problems.push(exact ? `no before snapshot, and nothing is under ${exact.root}` : 'no before snapshot, and the install\'s folder is not named by its result, so nothing can be attributed to it');
    }
  }

  const roots = new Map();
  for (const [list, field] of [[added, 'added'], [changed, 'changed']]) {
    for (const k of list) {
      const { category, root } = classifyRoot(k, { assetPack });
      const entry = roots.get(root) ?? { root, category, added: 0, changed: 0 };
      entry[field] += 1;
      roots.set(root, entry);
    }
  }

  if (state === 'landed' && exact && classifyRoot(`${exact.root}/x`).category !== 'fab-generic') {
    problems.push(`this install's folder ${exact.root} is also a shared Fab folder (${classifyRoot(`${exact.root}/x`).category}): files another install put there at the same time cannot be told apart`);
  }

  const landedPathsList = sorted(attributable.map(landedPath));
  const content = contentPaths(landedPathsList);
  const undescribable = content.filter((p) => !DESCRIBABLE_PACKAGE.test(p));
  if (undescribable.length) problems.push(`${undescribable.join(', ')}: not a package name the editor can load (a '.', '\\' or ':' in a segment), so not described`);

  // The editor's report is text the engine and Python wrote (exception messages carry file paths): redacted before it is copied. A
  // refused report carries no facts; one that raised an exception may carry some, but is not a complete read.
  const report = isObject(editorFacts) ? redactPaths(editorFacts, redact) : null;
  const facts = report && !report.refused ? report : null;
  if (facts) for (const p of Array.isArray(facts.problems) ? facts.problems : []) problems.push(`editor: ${p}`);
  // Which of the packages the editor was asked to describe it did describe: listed in assets with described true.
  const wanted = content.filter((p) => DESCRIBABLE_PACKAGE.test(p));
  const described = new Set((facts && Array.isArray(facts.assets) ? facts.assets : []).filter((a) => isObject(a) && a.described === true).map((a) => a.package));
  const gaps = wanted.filter((p) => !described.has(p));
  const describedNone = !!facts && !facts.error && wanted.length > 0 && gaps.length === wanted.length;
  if (facts && !facts.error && !describedNone && gaps.length) {
    problems.push(`the editor did not describe ${gaps.length} of ${wanted.length} landed package(s) (not in the asset registry, not loaded, or no describer): ${gaps.slice(0, 20).join(', ')}${gaps.length > 20 ? ', ...' : ''}`);
  }
  const factsRead = !!facts && !facts.error && !describedNone;
  let factsNotReadReason = null;
  if (!factsRead) {
    factsNotReadReason = factsNotRead ?? (report?.refused ? `fab_readback.py refused the request: ${report.refused}`
      : report?.error ? 'fab_readback.py raised an exception'
        : describedNone ? `the editor report described none of the ${wanted.length} landed package(s) (not in the asset registry, not loaded, or no describer)`
          : content.length === 0 ? 'no landed content package to describe'
            : content.length === undescribable.length ? 'no landed content package has a name the editor can load'
              : 'no editor report was given');
  }
  return {
    schema: READBACK_SCHEMA,
    listingId: f.listingId,
    assetFormat: f.assetFormat,
    kind: f.kind,
    completionSignal: 'none',
    snapshots: { before: snapshotSummary(before), after: snapshotSummary(after) },
    state,
    expectedRoots: expected.map(({ root, rule, source }) => ({ root, rule, source })),
    landedPaths: landedPathsList,
    roots: [...roots.values()].sort((x, y) => (x.root < y.root ? -1 : x.root > y.root ? 1 : 0)),
    added: added.map(landedPath),
    changed: changed.map(landedPath),
    removed: removed.map(landedPath),
    classes: facts && isObject(facts.classes) ? facts.classes : null,
    meshes: facts && Array.isArray(facts.meshes) ? facts.meshes : null,
    materials: facts && Array.isArray(facts.materials) ? facts.materials : null,
    factsRead,
    factsNotReadReason,
    problems,
  };
}

/**
 * The /Game package paths an editor session should describe: the landed content packages of a record whose names the editor can
 * load (DESCRIBABLE_PACKAGE). The others stay in landedPaths and buildReadback names them in a problem.
 */
export function landedContent(record) {
  return contentPaths(record?.landedPaths ?? []).filter((p) => DESCRIBABLE_PACKAGE.test(p));
}

/** Every landed /Game path of a record, describable or not: content landed, so the editor step has facts to read. */
export function landedContentPaths(record) {
  return contentPaths(record?.landedPaths ?? []);
}

/**
 * The one InstallFabListing makeRecord in a parsed --install-record file: a fab_driver.mjs run output (schema
 * agent-unreal-fab-driver-run@1, its records) or a single makeRecord. { record, error }: error when there is none or more than one.
 */
export function pickInstallRecord(parsed) {
  const candidates = isObject(parsed) && parsed.schema === 'agent-unreal-fab-driver-run@1' ? (Array.isArray(parsed.records) ? parsed.records : [])
    : isObject(parsed) && 'tool' in parsed ? [parsed] : null;
  if (candidates === null) return { record: null, error: 'the install record is neither a fab_driver.mjs run output nor a single call record' };
  const installs = candidates.filter((r) => isObject(r) && r.tool === 'InstallFabListing');
  if (installs.length === 0) return { record: null, error: 'the install record holds no InstallFabListing call' };
  if (installs.length > 1) return { record: null, error: `the install record holds ${installs.length} InstallFabListing calls; pass a file with one` };
  return { record: installs[0], error: null };
}

// ---------- the native rehearsal's receipt (fab_readback_proof.mjs)

export const REHEARSAL_SCHEMA = 'agent-unreal-fab-readback-rehearsal@1';
/** Every rehearsal receipt carries this: what landed was placed by a script, not downloaded by Fab. */
export const REHEARSAL_LABEL = 'rehearsal: engine sample content placed by script, not a Fab install';

/**
 * A fact value a receipt may carry: booleans, numbers and null as they are; a string only when it is at most 160 characters of
 * letters, digits, '_', spaces and . / ( ) , ' - (so no ':' or '\') and, if it starts with '/', is a /Game/ or /Engine/ object path
 * (an enum name such as BLEND_Opaque, a package path); any other string becomes 'present'. Arrays and objects are reduced the same way, item by item.
 */
export function receiptFact(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const pathOk = !value.startsWith('/') || /^\/(Game|Engine)\//.test(value);
    return value.length <= 160 && pathOk && /^[\w ./(),'-]*$/.test(value) ? value : 'present';
  }
  if (Array.isArray(value)) return value.map(receiptFact);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, receiptFact(v)]));
  return 'present';
}

/**
 * A read-back record (agent-unreal-fab-readback@1) reduced for a committed receipt: state, roots, landed paths, class counts, and per
 * mesh (unreal_import_native.py read_back) and per material (asset_probe.py) the fields present with receiptFact values. Problems are
 * counted, never copied: editor text can name the machine. Run the result through receipt-sanitize.mjs scrub as well.
 */
export function rehearsalFacts(record) {
  if (!isObject(record)) return null;
  const problems = Array.isArray(record.problems) ? record.problems : [];
  return scrub({
    schema: record.schema ?? null,
    state: record.state ?? null,
    completionSignal: record.completionSignal ?? null,
    listingId: record.listingId ?? null,
    assetFormat: record.assetFormat ?? null,
    kind: record.kind ?? null,
    snapshots: { before: record.snapshots?.before ? { files: record.snapshots.before.files } : null, after: record.snapshots?.after ? { files: record.snapshots.after.files } : null },
    expectedRoots: (record.expectedRoots ?? []).map((r) => r.root),
    landedPaths: record.landedPaths ?? [],
    roots: record.roots ?? [],
    counts: { added: (record.added ?? []).length, changed: (record.changed ?? []).length, removed: (record.removed ?? []).length },
    classes: record.classes ?? null,
    factsRead: typeof record.factsRead === 'boolean' ? record.factsRead : null,
    factsNotReadReason: receiptFact(record.factsNotReadReason ?? null),
    meshes: Array.isArray(record.meshes) ? record.meshes.map((m) => ({
      fieldsPresent: Object.keys(m ?? {}).filter((k) => k !== 'unreadable').sort(),
      unreadable: Object.keys(m?.unreadable ?? {}).sort(),
      facts: receiptFact(Object.fromEntries(Object.entries(m ?? {}).filter(([k]) => k !== 'unreadable'))),
    })) : null,
    materials: Array.isArray(record.materials) ? record.materials.map((m) => ({
      class: receiptFact(m?.class ?? null),
      fieldsPresent: Object.keys(m ?? {}).sort(),
      facts: receiptFact(m ?? {}),
    })) : null,
    problems: { count: problems.length, fromEditor: problems.filter((p) => typeof p === 'string' && p.startsWith('editor:')).length },
  });
}
