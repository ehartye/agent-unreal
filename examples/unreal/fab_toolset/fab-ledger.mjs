// The Fab provenance ledger: one entry per installed (listingId, assetFormat), written beside the .uproject so that it is kept in
// version control and survives a project whose Saved/, Intermediate/, DerivedDataCache/ and Binaries/ are deleted and regenerated.
//   - parseLedger / serializeLedger: the strict file format, pure (a licence audit can parse a ledger without touching the disk)
//   - buildEntry / upsertEntry: an entry from one InstallFabListing record, the listing records beside it and an optional read-back
//   - readLedger / recordInstall: refuse a malformed file and leave it byte-identical; write only on change, through a temp file
//     in the same directory and a rename
// No Unreal, no network, no dependencies.
//
// Engine citations are paths under Engine/Plugins of a UE 5.8 install (Fab plugin 0.0.23), short forms as in fab-driver-checks.mjs:
// FT = Fab/Source/Fab/Private/FabToolset.cpp, FTJ = .../FabToolsetJson.cpp, FCP = .../FabCatalogParser.cpp.
//
// File format: UTF-8 without a byte order mark, 2-space JSON, LF, one trailing newline, keys in the order of ENTRY_FIELDS, entries
// sorted by (listingId, assetFormat) on UTF-16 code units (no locale). Identical input gives a byte-identical file. On read, CRLF
// line ends are accepted (a git checkout with core.autocrlf may produce them) and the next write is LF; a byte order mark is
// refused (RFC 8259 section 8.1: JSON text must not start with one, and nothing this module or git writes adds one).
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { INSTALLABLE_FORMATS, isSafeIdentifier } from './fab-driver-checks.mjs';

export const LEDGER_SCHEMA = 'agent-unreal-fab-ledger@1';
export const READBACK_SCHEMA = 'agent-unreal-fab-readback@1';
export const LEDGER_FILE_NAME = 'FabLedger.json';

/** Every entry key, in the order the file writes them. */
export const ENTRY_FIELDS = Object.freeze([
  'listingId', 'assetFormat', 'fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'licenses', 'aiTrainingForbidden', 'aiGenerated',
  'engineVersion', 'distributionMethod', 'kind', 'firstInstalledAt', 'lastInstalledAt', 'installState', 'readbackState', 'landedPaths',
  'absent', 'sources',
]);

/** The fields the toolset may or may not report for a listing: null when it did not, named in absent, sourced in sources when it did. */
export const FACT_FIELDS = Object.freeze([
  'fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'licenses', 'aiTrainingForbidden', 'aiGenerated', 'engineVersion',
  'distributionMethod', 'kind',
]);

/** The listing fields read from listing records, most authoritative tool first. */
const LISTING_FIELDS = Object.freeze(['fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'licenses', 'aiTrainingForbidden', 'aiGenerated']);
export const LISTING_PRECEDENCE = Object.freeze(['GetFabListingDetails', 'SearchFabMyLibrary', 'SearchFabListings']);
const SOURCE_TOOLS = Object.freeze([...LISTING_PRECEDENCE, 'InstallFabListing']);
/** Lower is more authoritative; the install result only ever supplies a listing's display title. */
export const SOURCE_RANK = Object.freeze(Object.fromEntries(SOURCE_TOOLS.map((tool, i) => [tool, i])));

/** The install record states an entry is built from: a download handed to the editor (FTJ:876-909) or one already running (FTJ:912-924). */
export const INSTALL_STATES = Object.freeze(['install-started', 'already-in-progress', 'ok']);
export const READBACK_STATES = Object.freeze(['landed', 'nothing-landed', 'not-inventoried']);
const KINDS = Object.freeze(['content', 'plugin']); // FTJ:897

export class LedgerError extends Error {
  constructor(code, reason) {
    super(`${code}: ${reason}`);
    this.name = 'LedgerError';
    this.code = code;
    this.reason = reason;
  }
}
const malformed = (reason) => new LedgerError('LEDGER_MALFORMED', reason);
const badInput = (reason) => new LedgerError('LEDGER_INPUT', reason);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const nonEmpty = (v) => typeof v === 'string' && v !== '';
/** Locale-independent order on UTF-16 code units. */
export const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compareEntries = (a, b) => compareText(a.listingId, b.listingId) || compareText(a.assetFormat, b.assetFormat);
const clone = (v) => JSON.parse(JSON.stringify(v));

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** An ISO 8601 date-time with a zone, as the driver stamps finishedAt (fab_driver.py now()). */
export function isTimestamp(text) {
  return typeof text === 'string' && TIMESTAMP.test(text) && Number.isFinite(Date.parse(text));
}

/**
 * Why a landed path is refused, or null. Accepted: a /Game/... content package path, a project-relative Plugins/<...> plugin folder or
 * an engine-relative Engine/Plugins/Marketplace/<...> plugin folder, with forward slashes, no empty, '.' or '..' segment, no ':' and no
 * control character. A bare plugins root (Plugins, Engine/Plugins/Marketplace) or a .uplugin file is refused.
 */
export function landedPathProblem(p) {
  if (typeof p !== 'string' || p === '') return 'landed path is not a non-empty string';
  if (/^[A-Za-z]:/.test(p) || p.startsWith('\\\\') || p.startsWith('//') || (p.startsWith('/') && !p.startsWith('/Game/'))) {
    return `landed path ${JSON.stringify(p)} is absolute; only /Game/..., Plugins/... or Engine/Plugins/... relative paths are recorded`;
  }
  if (p.includes('\\')) return `landed path ${JSON.stringify(p)} uses a backslash`;
  if (p.includes(':') || /[\u0000-\u001f\u007f]/.test(p)) return `landed path ${JSON.stringify(p)} has a ':' or a control character`;
  if (!(p.startsWith('/Game/') || p.startsWith('Plugins/') || p.startsWith('Engine/Plugins/'))) {
    return `landed path ${JSON.stringify(p)} is not under /Game/, Plugins/ or Engine/Plugins/`;
  }
  const segments = (p.startsWith('/') ? p.slice(1) : p).split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return `landed path ${JSON.stringify(p)} has an empty, '.' or '..' segment`;
  // A plugin is recorded by its folder below a plugins root, as fab-readback-checks.mjs landedPath lists it: never the bare root
  // (Plugins, Engine/Plugins/Marketplace), never a .uplugin file, and on the engine side only under Marketplace, the one engine
  // folder the read-back snapshots (.../Workflows/PluginInstallWorkflow.cpp:34-38).
  if (!p.startsWith('/Game/')) {
    if (p.toLowerCase().endsWith('.uplugin')) return `landed path ${JSON.stringify(p)} is a .uplugin file; a plugin is recorded by its folder`;
    if (p.startsWith('Engine/') && !(segments.length >= 4 && segments[2] === 'Marketplace')) return `landed path ${JSON.stringify(p)} is not a plugin folder under Engine/Plugins/Marketplace/`;
  }
  return null;
}

const absentOf = (entry) => FACT_FIELDS.filter((f) => entry[f] === null).sort(compareText);

/** The entry with its keys, sources and lists in canonical order. Assumes a valid entry. */
function canonicalEntry(entry) {
  const out = {};
  for (const field of ENTRY_FIELDS) out[field] = clone(entry[field]);
  out.landedPaths = [...new Set(entry.landedPaths)].sort(compareText);
  out.absent = absentOf(entry);
  const sources = {};
  for (const field of FACT_FIELDS) if (own(entry.sources, field)) sources[field] = entry.sources[field];
  out.sources = sources;
  return out;
}

/** Throws make(reason) for the first rule the entry breaks. */
function checkEntry(entry, where, make) {
  const fail = (reason) => { throw make(`${where}: ${reason}`); };
  if (!isObject(entry)) fail('is not an object');
  for (const key of Object.keys(entry)) if (!ENTRY_FIELDS.includes(key)) fail(`unknown key ${JSON.stringify(key)}`);
  for (const key of ENTRY_FIELDS) if (!own(entry, key)) fail(`missing key ${JSON.stringify(key)}`);
  if (!isSafeIdentifier(entry.listingId)) fail('listingId is not a safe identifier (FTJ:420-451)');
  if (!INSTALLABLE_FORMATS.includes(entry.assetFormat)) fail(`assetFormat is not one of ${INSTALLABLE_FORMATS.join(', ')}`);
  for (const f of ['fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'engineVersion', 'distributionMethod']) {
    if (entry[f] !== null && !nonEmpty(entry[f])) fail(`${f} is not a non-empty string or null`);
  }
  if (entry.kind !== null && !KINDS.includes(entry.kind)) fail('kind is not content, plugin or null');
  for (const f of ['aiTrainingForbidden', 'aiGenerated']) if (entry[f] !== null && typeof entry[f] !== 'boolean') fail(`${f} is not true, false or null`);
  if (entry.licenses !== null) {
    if (!isObject(entry.licenses) || Object.keys(entry.licenses).sort().join() !== 'source,value') fail('licenses is not { source, value } or null');
    if (!LISTING_PRECEDENCE.includes(entry.licenses.source)) fail(`licenses.source is not one of ${LISTING_PRECEDENCE.join(', ')}`);
    if (!Array.isArray(entry.licenses.value)) fail('licenses.value is not an array');
  }
  if (!isTimestamp(entry.firstInstalledAt)) fail('firstInstalledAt is not an ISO 8601 date-time with a zone');
  if (!isTimestamp(entry.lastInstalledAt)) fail('lastInstalledAt is not an ISO 8601 date-time with a zone');
  if (Date.parse(entry.firstInstalledAt) > Date.parse(entry.lastInstalledAt)) fail('firstInstalledAt is after lastInstalledAt');
  if (!INSTALL_STATES.includes(entry.installState)) fail(`installState is not one of ${INSTALL_STATES.join(', ')}`);
  if (entry.readbackState !== null && !READBACK_STATES.includes(entry.readbackState)) fail(`readbackState is not one of ${READBACK_STATES.join(', ')} or null`);
  if (!Array.isArray(entry.landedPaths)) fail('landedPaths is not an array');
  for (const p of entry.landedPaths) { const problem = landedPathProblem(p); if (problem) fail(problem); }
  if (new Set(entry.landedPaths).size !== entry.landedPaths.length) fail('landedPaths has a duplicate');
  if (entry.readbackState === null && entry.landedPaths.length) fail('landedPaths is not empty but there is no readbackState');
  if (!Array.isArray(entry.absent) || entry.absent.some((a) => typeof a !== 'string')) fail('absent is not an array of strings');
  if (JSON.stringify(entry.absent) !== JSON.stringify(absentOf(entry))) fail(`absent is not exactly the null fields, sorted: ${JSON.stringify(absentOf(entry))}`);
  if (!isObject(entry.sources)) fail('sources is not an object');
  for (const [field, tool] of Object.entries(entry.sources)) {
    if (!FACT_FIELDS.includes(field)) fail(`sources names an unknown field ${JSON.stringify(field)}`);
    if (!SOURCE_TOOLS.includes(tool)) fail(`sources.${field} is not one of ${SOURCE_TOOLS.join(', ')}`);
  }
  for (const field of FACT_FIELDS) {
    if ((entry[field] !== null) !== own(entry.sources, field)) fail(`sources.${field} must be present exactly when ${field} is not null`);
  }
  if (entry.licenses !== null && entry.sources.licenses !== entry.licenses.source) fail('sources.licenses differs from licenses.source');
}

/** A ledger with no entries. */
export const emptyLedger = () => ({ schema: LEDGER_SCHEMA, entries: [] });

/**
 * The ledger in a file's text. Pure. Throws LedgerError LEDGER_MALFORMED with a reason for a byte order mark, text that is not
 * JSON, a value that is not a ledger (wrong or missing schema, unknown keys, wrong types), a duplicate (listingId, assetFormat)
 * and a landed path that is absolute or outside /Game/, Plugins/ and Engine/Plugins/. CRLF line ends are accepted. Entries are
 * returned sorted.
 */
export function parseLedger(text) {
  if (typeof text !== 'string') throw malformed('ledger text is not a string');
  if (text.charCodeAt(0) === 0xfeff) throw malformed('the file starts with a byte order mark; a ledger is UTF-8 without one');
  let value;
  try { value = JSON.parse(text); } catch (error) { throw malformed(`not JSON (${error.message})`); }
  if (!isObject(value)) throw malformed('not a ledger: the top level is not an object');
  if (value.schema !== LEDGER_SCHEMA) throw malformed(`not a ledger: schema is ${JSON.stringify(value.schema ?? null)}, expected ${JSON.stringify(LEDGER_SCHEMA)}`);
  for (const key of Object.keys(value)) if (key !== 'schema' && key !== 'entries') throw malformed(`unknown top-level key ${JSON.stringify(key)}`);
  if (!Array.isArray(value.entries)) throw malformed('entries is not an array');
  const seen = new Set();
  value.entries.forEach((entry, i) => {
    checkEntry(entry, `entries[${i}]`, malformed);
    const key = JSON.stringify([entry.listingId, entry.assetFormat]);
    if (seen.has(key)) throw malformed(`entries[${i}]: duplicate (listingId, assetFormat) ${key}`);
    seen.add(key);
  });
  return { schema: LEDGER_SCHEMA, entries: value.entries.map(canonicalEntry).sort(compareEntries) };
}

/** The canonical text of a ledger: identical ledgers give identical strings. Throws LEDGER_MALFORMED for an invalid ledger. */
export function serializeLedger(ledger) {
  const parsed = parseLedger(JSON.stringify(ledger));
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

// Where a listing record carries each field, and the type that counts as carrying it. The engine omits an empty fabUrl, sellerId
// and licences (FTJ:383-386, FTJ:373-376, FTJ:208-211, FTJ:1064-1067, FTJ:1099-1108, FTJ:135-141); an empty string is treated the same.
const CARRIES = Object.freeze({
  fabUrl: nonEmpty, title: nonEmpty, seller: nonEmpty, sellerId: nonEmpty, listingType: nonEmpty,
  licenses: (v) => Array.isArray(v),
  aiTrainingForbidden: (v) => typeof v === 'boolean',
  aiGenerated: (v) => typeof v === 'boolean',
});

/** The listing objects for listingId in the ok records of one tool: the detail itself, or the matching items of a search page. */
function listingItems(records, tool, listingId) {
  const items = [];
  for (const r of records) {
    if (!isObject(r) || r.tool !== tool || r.state !== 'ok' || !isObject(r.result)) continue;
    if (tool === 'GetFabListingDetails') {
      if (r.result.listingId === listingId) items.push(r.result); // FTJ:1016
    } else if (Array.isArray(r.result.results)) {
      for (const item of r.result.results) if (isObject(item) && item.listingId === listingId) items.push(item); // FTJ:367, FTJ:1093
    }
  }
  return items;
}

/**
 * One ledger entry from an InstallFabListing record (makeRecord shape: tool, arguments, finishedAt, state, result) in state
 * install-started, already-in-progress or ok, plus optional listing records (makeRecord shape, any order) and an optional
 * read-back record. Pure. Each listing field comes from the first tool in LISTING_PRECEDENCE whose ok record carries it for the
 * same listingId; the title falls back to the install result's title (the display title the install echoes, FTJ:890, FTJ:917). Values
 * are kept exactly as returned: fabUrl is never built or normalised (FT:341-342), licences keep their shape per tool, and the AI
 * flags are null unless GetFabListingDetails sent them (FTJ:1076-1077); absence is never read as false.
 * Throws LedgerError LEDGER_INPUT for anything else.
 */
export function buildEntry({ installRecord, records = [], readback = null } = {}) {
  const r = installRecord;
  if (!isObject(r)) throw badInput('installRecord is not an object');
  if (r.tool !== 'InstallFabListing') throw badInput(`installRecord is a ${JSON.stringify(r.tool ?? null)} record, not InstallFabListing`);
  if (r.dryRun === true) throw badInput('installRecord is a dry run: nothing was installed');
  if (!INSTALL_STATES.includes(r.state)) throw badInput(`installRecord state ${JSON.stringify(r.state ?? null)} is not one of ${INSTALL_STATES.join(', ')}: no download was handed to the editor`);
  if (!isObject(r.arguments)) throw badInput('installRecord has no arguments');
  if (!isObject(r.result)) throw badInput('installRecord has no decoded result');
  const { listingId, assetFormat } = r.arguments;
  if (!isSafeIdentifier(listingId)) throw badInput('installRecord arguments.listingId is not a safe identifier');
  if (!INSTALLABLE_FORMATS.includes(assetFormat)) throw badInput(`installRecord arguments.assetFormat is not one of ${INSTALLABLE_FORMATS.join(', ')}`);
  // The result echoes both (FTJ:884-885, FTJ:915-916); a mismatch means the record was assembled from two calls.
  if (r.result.listingId !== listingId || r.result.assetFormat !== assetFormat) throw badInput('installRecord result listingId/assetFormat differ from its arguments');
  if (!isTimestamp(r.finishedAt)) throw badInput('installRecord finishedAt is not an ISO 8601 date-time with a zone: the install time is unknown');
  if (!Array.isArray(records)) throw badInput('records is not an array');

  const entry = Object.fromEntries(ENTRY_FIELDS.map((f) => [f, null]));
  entry.listingId = listingId;
  entry.assetFormat = assetFormat;
  entry.sources = {};
  const set = (field, value, tool) => { entry[field] = value; entry.sources[field] = tool; };

  for (const field of LISTING_FIELDS) {
    found: for (const tool of LISTING_PRECEDENCE) {
      for (const item of listingItems(records, tool, listingId)) {
        if (own(item, field) && CARRIES[field](item[field])) {
          set(field, field === 'licenses' ? { source: tool, value: clone(item[field]) } : item[field], tool);
          break found;
        }
      }
    }
  }
  if (entry.title === null && nonEmpty(r.result.title)) set('title', r.result.title, 'InstallFabListing');

  // engineVersion: the result's (only with handed-to-editor, FTJ:886-889), else the argument; distributionMethod is argument-only.
  if (nonEmpty(r.result.engineVersion)) set('engineVersion', r.result.engineVersion, 'InstallFabListing');
  else if (nonEmpty(r.arguments.engineVersion)) set('engineVersion', r.arguments.engineVersion, 'InstallFabListing');
  if (nonEmpty(r.arguments.distributionMethod)) set('distributionMethod', r.arguments.distributionMethod, 'InstallFabListing');
  if (KINDS.includes(r.result.kind)) set('kind', r.result.kind, 'InstallFabListing'); // FTJ:896-897; already-in-progress has none

  entry.firstInstalledAt = r.finishedAt;
  entry.lastInstalledAt = r.finishedAt;
  entry.installState = r.state;
  entry.landedPaths = [];

  if (readback !== null && readback !== undefined) {
    if (!isObject(readback)) throw badInput('readback is not an object');
    if (readback.schema !== READBACK_SCHEMA) throw badInput(`readback schema is ${JSON.stringify(readback.schema ?? null)}, expected ${JSON.stringify(READBACK_SCHEMA)}`);
    if (readback.listingId !== listingId || readback.assetFormat !== assetFormat) throw badInput('readback listingId/assetFormat differ from the install record');
    if (!READBACK_STATES.includes(readback.state)) throw badInput(`readback state is not one of ${READBACK_STATES.join(', ')}`);
    if (!Array.isArray(readback.landedPaths)) throw badInput('readback landedPaths is not an array');
    for (const p of readback.landedPaths) { const problem = landedPathProblem(p); if (problem) throw badInput(problem); }
    entry.readbackState = readback.state;
    entry.landedPaths = [...new Set(readback.landedPaths)].sort(compareText);
  }
  entry.absent = absentOf(entry);
  checkEntry(entry, 'built entry', badInput);
  return canonicalEntry(entry);
}

/**
 * The ledger with entry recorded under its (listingId, assetFormat). Pure; neither argument is changed.
 * A new key is created. For an existing key the two entries merge, newer meaning the later lastInstalledAt (the incoming entry on
 * a tie):
 *   - installState and lastInstalledAt are the newer entry's; firstInstalledAt is the earlier of the two
 *   - engineVersion, distributionMethod and kind are the newer entry's, or the older one's where the newer has none (an
 *     already-in-progress result has no kind: it started nothing new, FTJ:912-924)
 *   - each listing fact is taken from the higher-ranked source (SOURCE_RANK: details, library, search, then the install's display
 *     title), the newer entry on equal rank, the other entry when one is null; its source moves with it
 *   - the read-back (readbackState with its landedPaths) is the newer entry's, or the older one's when the newer has none
 * So re-recording without listing records or a read-back loses nothing, a later search never displaces details, and installs
 * applied out of order give the same entry. action is 'unchanged' when the result is identical to the stored entry.
 */
export function upsertEntry(ledger, entry) {
  const base = parseLedger(JSON.stringify(ledger));
  checkEntry(entry, 'entry', badInput);
  const incoming = canonicalEntry(entry);
  const i = base.entries.findIndex((e) => e.listingId === incoming.listingId && e.assetFormat === incoming.assetFormat);
  if (i === -1) {
    return { ledger: { schema: LEDGER_SCHEMA, entries: [...base.entries, incoming].sort(compareEntries) }, action: 'created' };
  }
  const stored = base.entries[i];
  const incomingNewer = Date.parse(incoming.lastInstalledAt) >= Date.parse(stored.lastInstalledAt);
  const [newer, older] = incomingNewer ? [incoming, stored] : [stored, incoming];
  const merged = clone(newer);
  const take = (field) => { merged[field] = clone(older[field]); merged.sources[field] = older.sources[field]; };
  for (const field of LISTING_FIELDS) {
    if (older[field] === null) continue;
    if (merged[field] === null || SOURCE_RANK[older.sources[field]] < SOURCE_RANK[merged.sources[field]]) take(field);
  }
  for (const field of ['engineVersion', 'distributionMethod', 'kind']) if (merged[field] === null && older[field] !== null) take(field);
  if (merged.readbackState === null && older.readbackState !== null) {
    merged.readbackState = older.readbackState;
    merged.landedPaths = [...older.landedPaths];
  }
  merged.firstInstalledAt = Date.parse(older.firstInstalledAt) < Date.parse(newer.firstInstalledAt) ? older.firstInstalledAt : newer.firstInstalledAt;
  merged.absent = absentOf(merged);
  const result = canonicalEntry(merged);
  const action = JSON.stringify(result) === JSON.stringify(stored) ? 'unchanged' : 'updated';
  const entries = [...base.entries];
  entries[i] = result;
  return { ledger: { schema: LEDGER_SCHEMA, entries }, action };
}

/** <ProjectDir>/FabLedger.json for a .uproject path: the project root, outside every folder a regeneration deletes. */
export function defaultLedgerPath(uprojectPath) {
  if (!nonEmpty(uprojectPath) || !/\.uproject$/i.test(uprojectPath)) throw badInput('uprojectPath is not a .uproject path');
  return join(dirname(resolve(uprojectPath)), LEDGER_FILE_NAME);
}

function fileState(path) {
  let stat;
  try { stat = statSync(path); } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
  if (stat.isDirectory()) throw new LedgerError('LEDGER_PATH', `${basename(path)} is a directory, not a ledger file`);
  if (!stat.isFile()) throw new LedgerError('LEDGER_PATH', `${basename(path)} is not a regular file`);
  return 'file';
}

/**
 * { ledger, exists }. A missing file is an empty ledger with exists false. A file that is not valid UTF-8 or not a ledger throws
 * LEDGER_MALFORMED; a directory or other non-file throws LEDGER_PATH. Never writes.
 */
export function readLedger(path) {
  if (!nonEmpty(path)) throw new LedgerError('LEDGER_PATH', 'ledger path is not a non-empty string');
  if (fileState(path) === 'missing') return { ledger: emptyLedger(), exists: false };
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)); } catch (error) {
    if (error instanceof TypeError) throw malformed('the file is not valid UTF-8');
    throw error;
  }
  return { ledger: parseLedger(text), exists: true };
}

function writeAtomic(path, text) {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx' });
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* the temp file was never created or is already renamed */ }
    throw error;
  }
}

/**
 * Records one install in the ledger at ledgerPath: reads it (a malformed or non-ledger file is refused and left byte-identical),
 * builds and upserts the entry, and writes the canonical text through a temp file in the same directory and a rename, only when
 * the action is not 'unchanged'. The directory must exist. Returns { action, path, entry } with the entry as stored.
 * No lock: two processes recording into one ledger at once can lose one update.
 */
export function recordInstall({ ledgerPath, installRecord, records = [], readback = null } = {}) {
  if (!nonEmpty(ledgerPath)) throw new LedgerError('LEDGER_PATH', 'ledgerPath is not a non-empty string');
  const path = resolve(ledgerPath);
  const { ledger, exists } = readLedger(path);
  if (!exists) {
    let dir;
    try { dir = statSync(dirname(path)); } catch { dir = null; }
    if (!dir || !dir.isDirectory()) throw new LedgerError('LEDGER_PATH', 'the ledger directory does not exist');
  }
  const built = buildEntry({ installRecord, records, readback });
  const { ledger: next, action } = upsertEntry(ledger, built);
  const entry = next.entries.find((e) => e.listingId === built.listingId && e.assetFormat === built.assetFormat);
  if (action !== 'unchanged') writeAtomic(path, serializeLedger(next));
  return { action, path, entry };
}
