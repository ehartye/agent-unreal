// The Fab provenance ledger: one entry per installed (listingId, assetFormat), written by default beside the .uproject so that it is
// kept in version control and survives a clean of Saved/, Intermediate/, DerivedDataCache/ and Binaries/. A project that is deleted
// whole and regenerated takes that file with it: keep the ledger at a caller-given path outside such a project.
//   - parseLedger / serializeLedger: the strict file format, pure (a licence audit can parse a ledger without touching the disk)
//   - buildEntry / upsertEntry: an entry from one InstallFabListing record, the listing records beside it and an optional read-back
//   - readLedger / recordInstall: refuse a malformed file and leave it byte-identical; write only on change, through a temp file
//     in the same directory as the file and a rename. A ledger path that is a symbolic link is written through: the link stays and
//     its target is replaced (temp file and rename in the target's directory); a link to nothing is refused. A failed read or
//     write is a LedgerError (LEDGER_READ, LEDGER_WRITE) whose reason carries the system error code, never an absolute path.
// No Unreal, no network, no dependencies.
//
// Merging: every entry carries, per known fact, where it came from and when: sources.<field> = { tool, at }, where at is the
// finishedAt of the install whose records supplied the value. upsertEntry picks each field from the contributing entries by a total
// order (source rank, then the later at, then the value's JSON text), so a merged entry depends only on the SET of installs recorded:
// any order and any grouping of the same installs gives a byte-identical entry (commutative, associative, idempotent).
//
// Engine citations are paths under Engine/Plugins of a UE 5.8 install (Fab plugin 0.0.23), short forms as in fab-driver-checks.mjs:
// FT = Fab/Source/Fab/Private/FabToolset.cpp, FTJ = .../FabToolsetJson.cpp, FCP = .../FabCatalogParser.cpp.
//
// File format: UTF-8 without a byte order mark, 2-space JSON, LF, one trailing newline, keys in the order of ENTRY_FIELDS, entries
// sorted by (listingId, assetFormat) on UTF-16 code units (no locale). Identical input gives a byte-identical file. On read, CRLF
// line ends are accepted (a git checkout with core.autocrlf may produce them) and the next write is LF; a byte order mark is
// refused (RFC 8259 section 8.1: JSON text must not start with one, and nothing this module or git writes adds one). A number that
// JavaScript cannot hold exactly (1e400, a 20-digit integer, a decimal with more digits than a double keeps) is refused as malformed:
// a rewrite would otherwise change it silently (RFC 8259 section 6 leaves such numbers to the implementation).
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { INSTALLABLE_FORMATS, isSafeIdentifier } from './fab-driver-checks.mjs';

export const LEDGER_SCHEMA = 'agent-unreal-fab-ledger@1';
export const READBACK_SCHEMA = 'agent-unreal-fab-readback@1';
export const LEDGER_FILE_NAME = 'FabLedger.json';

/** Every entry key, in the order the file writes them. */
export const ENTRY_FIELDS = Object.freeze([
  'listingId', 'assetFormat', 'fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'licenses', 'entitledLicenses', 'aiTrainingForbidden',
  'aiGenerated', 'engineVersion', 'distributionMethod', 'kind', 'firstInstalledAt', 'lastInstalledAt', 'installState', 'readbackState',
  'landedPaths', 'absent', 'sources',
]);

/**
 * The fields the toolset may or may not report for a listing: null when it did not, named in absent, and when it did, sourced in
 * sources as { tool, at }: the tool whose record supplied the value and the finishedAt of the install it was recorded with.
 */
export const FACT_FIELDS = Object.freeze([
  'fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'licenses', 'entitledLicenses', 'aiTrainingForbidden', 'aiGenerated',
  'engineVersion', 'distributionMethod', 'kind',
]);

/** The listing fields read from listing records. */
const LISTING_FIELDS = Object.freeze(['fabUrl', 'title', 'seller', 'sellerId', 'listingType', 'licenses', 'entitledLicenses', 'aiTrainingForbidden', 'aiGenerated']);
export const LISTING_PRECEDENCE = Object.freeze(['GetFabListingDetails', 'SearchFabMyLibrary', 'SearchFabListings']);
/**
 * The tools a listing field may come from, most authoritative first; a field not named here takes LISTING_PRECEDENCE. Two licence
 * fields, because the tools report two different things under one name:
 *   licenses          the licences the listing OFFERS: details' [{ name, licenseId, free, price? }] (FTJ:232-252) or search's
 *                     [{ name, licenseId }] (FTJ:206-224)
 *   entitledLicenses  the licences the signed-in user HOLDS: the library's slugs, read from the entitlement (FCP:747-756, FTJ:1109)
 * The NoAI flags only from details: get_fab_listing_details is the one tool that writes them (FTJ:1076-1077); a search item that
 * happens to carry such a key is not taken.
 */
export const FIELD_TOOLS = Object.freeze({
  licenses: Object.freeze(['GetFabListingDetails', 'SearchFabListings']),
  entitledLicenses: Object.freeze(['SearchFabMyLibrary']),
  aiTrainingForbidden: Object.freeze(['GetFabListingDetails']),
  aiGenerated: Object.freeze(['GetFabListingDetails']),
});
const toolsFor = (field) => FIELD_TOOLS[field] ?? LISTING_PRECEDENCE;
const SOURCE_TOOLS = Object.freeze([...LISTING_PRECEDENCE, 'InstallFabListing']);
/** Lower is more authoritative; the install result only ever supplies a listing's display title. */
export const SOURCE_RANK = Object.freeze(Object.fromEntries(SOURCE_TOOLS.map((tool, i) => [tool, i])));
/** The facts of the install itself, always sourced from InstallFabListing. */
const INSTALL_FIELDS = Object.freeze(['engineVersion', 'distributionMethod', 'kind']);
/** The tools sources.<field>.tool may name. */
const allowedTools = (field) => (INSTALL_FIELDS.includes(field) ? ['InstallFabListing'] : field === 'title' ? SOURCE_TOOLS : toolsFor(field));

/**
 * The install record states an entry is built from: a download handed to the editor (FTJ:876-909) or one already running
 * (FTJ:912-924). fab-driver-checks.mjs classify never gives an InstallFabListing record the state ok.
 */
export const INSTALL_STATES = Object.freeze(['install-started', 'already-in-progress']);
/** Strongest first: the merged readbackState is the strongest any recorded read-back reached. */
export const READBACK_STATES = Object.freeze(['landed', 'nothing-landed', 'not-inventoried']);
const readbackRank = (state) => (state === null ? READBACK_STATES.length : READBACK_STATES.indexOf(state));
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

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
const daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
/**
 * An ISO 8601 date-time with a zone, as the driver stamps finishedAt (fab_driver.py now()), naming a real calendar date and time:
 * month 1-12, a day that month has (2026-02-30 is refused, where Date.parse would roll it over), hour 0-23, minute and second 0-59,
 * zone offset hour 0-23 and minute 0-59.
 */
export function isTimestamp(text) {
  if (typeof text !== 'string') return false;
  const m = TIMESTAMP.exec(text);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return false;
  return Number.isFinite(Date.parse(text));
}
/** Two timestamps in time order; the same instant written two ways (Z, +00:00) is ordered by its text, so the order is total. */
export const compareInstant = (a, b) => Math.sign(Date.parse(a) - Date.parse(b)) || compareText(a, b);

/** Why a value parsed from JSON may not be kept exactly, or null: a non-finite number, or an integer beyond 2^53 - 1. */
function unsafeNumber(value, where) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return `${where} holds a number JavaScript cannot keep exactly (${value})`;
    return null;
  }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i += 1) { const p = unsafeNumber(value[i], `${where}[${i}]`); if (p) return p; } return null; }
  if (isObject(value)) { for (const [k, v] of Object.entries(value)) { const p = unsafeNumber(v, `${where}.${k}`); if (p) return p; } return null; }
  return null;
}

/** A decimal number token as (sign, significant digits, exponent), so two spellings of one value compare equal; null for non-numbers. */
function decimalKey(token) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (!m) return null;
  let digits = `${m[2]}${m[3] ?? ''}`.replace(/^0+/, '');
  let exponent = Number(m[4] ?? 0) - (m[3] ?? '').length;
  if (digits === '') return '0';
  while (digits.endsWith('0')) { digits = digits.slice(0, -1); exponent += 1; }
  return `${m[1]}${digits}e${exponent}`;
}

/** The first number token of valid JSON text that does not survive JSON.parse exactly, or null. Strings are skipped. */
function inexactNumber(text) {
  const token = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '"') {
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1;
      i += 1;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      token.lastIndex = i;
      const m = token.exec(text);
      const parsed = JSON.stringify(Number(m[0]));
      if (decimalKey(m[0]) !== decimalKey(parsed)) return m[0];
      i = token.lastIndex;
    } else i += 1;
  }
  return null;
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
  for (const field of FACT_FIELDS) if (own(entry.sources, field)) sources[field] = { tool: entry.sources[field].tool, at: entry.sources[field].at };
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
  for (const field of ['licenses', 'entitledLicenses']) {
    const v = entry[field];
    if (v === null) continue;
    if (!isObject(v) || Object.keys(v).sort().join() !== 'source,value') fail(`${field} is not { source, value } or null`);
    if (!toolsFor(field).includes(v.source)) fail(`${field}.source is not one of ${toolsFor(field).join(', ')}`);
    if (!Array.isArray(v.value)) fail(`${field}.value is not an array`);
    if (field === 'entitledLicenses' && v.value.some((slug) => !nonEmpty(slug))) fail('entitledLicenses.value is not an array of slug strings');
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
  for (const [field, src] of Object.entries(entry.sources)) {
    if (!FACT_FIELDS.includes(field)) fail(`sources names an unknown field ${JSON.stringify(field)}`);
    if (!isObject(src) || Object.keys(src).sort().join() !== 'at,tool') fail(`sources.${field} is not { tool, at }`);
    if (!allowedTools(field).includes(src.tool)) fail(`sources.${field}.tool is not one of ${allowedTools(field).join(', ')}`);
    if (!isTimestamp(src.at)) fail(`sources.${field}.at is not an ISO 8601 date-time with a zone`);
    // at is the finishedAt of one of the installs merged here, so it lies between the first and the last.
    if (Date.parse(src.at) < Date.parse(entry.firstInstalledAt) || Date.parse(src.at) > Date.parse(entry.lastInstalledAt)) {
      fail(`sources.${field}.at is outside firstInstalledAt..lastInstalledAt`);
    }
  }
  for (const field of FACT_FIELDS) {
    if ((entry[field] !== null) !== own(entry.sources, field)) fail(`sources.${field} must be present exactly when ${field} is not null`);
  }
  for (const field of ['licenses', 'entitledLicenses']) {
    if (entry[field] !== null && entry.sources[field].tool !== entry[field].source) fail(`sources.${field}.tool differs from ${field}.source`);
  }
  const numberProblem = unsafeNumber(entry, where);
  if (numberProblem) fail(numberProblem);
}

/** A ledger with no entries. */
export const emptyLedger = () => ({ schema: LEDGER_SCHEMA, entries: [] });

/**
 * The ledger in a file's text. Pure. Throws LedgerError LEDGER_MALFORMED with a reason for a byte order mark, text that is not
 * JSON, a value that is not a ledger (wrong or missing schema, unknown keys, wrong types), a duplicate (listingId, assetFormat)
 * and a landed path that is absolute or outside /Game/, Plugins/ and Engine/Plugins/, a sources entry that is not { tool, at } with a
 * tool allowed for its field and an at between firstInstalledAt and lastInstalledAt, a timestamp that names no real date, and a
 * number JavaScript cannot hold exactly. CRLF line ends are accepted. Entries are returned sorted.
 */
export function parseLedger(text) {
  if (typeof text !== 'string') throw malformed('ledger text is not a string');
  if (text.charCodeAt(0) === 0xfeff) throw malformed('the file starts with a byte order mark; a ledger is UTF-8 without one');
  let value;
  try { value = JSON.parse(text); } catch (error) { throw malformed(`not JSON (${error.message})`); }
  const inexact = inexactNumber(text);
  if (inexact !== null) throw malformed(`the number ${inexact.length > 40 ? `${inexact.slice(0, 40)}...` : inexact} cannot be kept exactly by JavaScript; a ledger rewrite would change it`);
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
// Both licence fields read the record's own "licenses" key (RECORD_KEY); which tool it came from decides what it means (FIELD_TOOLS).
const RECORD_KEY = Object.freeze({ entitledLicenses: 'licenses' });
const CARRIES = Object.freeze({
  fabUrl: nonEmpty, title: nonEmpty, seller: nonEmpty, sellerId: nonEmpty, listingType: nonEmpty,
  licenses: (v) => Array.isArray(v),
  entitledLicenses: (v) => Array.isArray(v) && v.every(nonEmpty),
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
 * install-started or already-in-progress, plus optional listing records (makeRecord shape, any order) and an optional read-back
 * record. Pure. Each listing field comes from the first tool in its FIELD_TOOLS list (else LISTING_PRECEDENCE) whose ok record
 * carries it for the same listingId; the title falls back to the install result's title (the display title the install echoes,
 * FTJ:890, FTJ:917). Values are kept exactly as returned: fabUrl is never built or normalised (FT:341-342), licences keep their shape
 * per tool (offered licences in licenses, the library's entitlement slugs in entitledLicenses), and the AI flags are null unless
 * GetFabListingDetails sent them (FTJ:1076-1077); absence is never read as false. Every value set is sourced as { tool, at } with at
 * the install record's finishedAt. Throws LedgerError LEDGER_INPUT for anything else, including a licence value holding a number
 * JavaScript cannot keep exactly (non-finite, or an integer beyond 2^53 - 1): it is refused, never stored changed.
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
  const set = (field, value, tool) => { entry[field] = value; entry.sources[field] = { tool, at: r.finishedAt }; };

  for (const field of LISTING_FIELDS) {
    const key = RECORD_KEY[field] ?? field;
    found: for (const tool of toolsFor(field)) {
      for (const item of listingItems(records, tool, listingId)) {
        if (own(item, key) && CARRIES[field](item[key])) {
          const unsafe = unsafeNumber(item[key], `${tool} ${key}`);
          if (unsafe) throw badInput(`${unsafe}: refused rather than stored changed`);
          set(field, field === 'licenses' || field === 'entitledLicenses' ? { source: tool, value: clone(item[key]) } : item[key], tool);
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
 * Which of two known values of one fact the merge keeps: > 0 for a, < 0 for b, 0 only when they are the same value from the same
 * tool at the same time. A total order, so picking the greatest of any set gives one answer whatever the order or grouping:
 *   1. the more authoritative tool (SOURCE_RANK: details, library, search, then the install's display title)
 *   2. the later at (the install the value was recorded with; the same instant written two ways is ordered by its text)
 *   3. the value's JSON text, greater first: two different values recorded with the same tool at the same instant still give one
 *      answer
 */
function preferFact(a, b) {
  return (SOURCE_RANK[b.tool] - SOURCE_RANK[a.tool]) || compareInstant(a.at, b.at) || compareText(JSON.stringify(a.value), JSON.stringify(b.value));
}

/** The install states in merge order for one instant: a started download outranks one already running. */
const installStateRank = (state) => INSTALL_STATES.length - INSTALL_STATES.indexOf(state);

/**
 * The ledger with entry recorded under its (listingId, assetFormat). Pure; neither argument is changed.
 * A new key is created. For an existing key the two entries merge field by field. Every rule picks the greatest (or least) under a
 * total order, or takes a union, so the merged entry is a function of the SET of installs merged into it: commutative,
 * associative and idempotent. Installs applied in any order, or merged in any grouping, give byte-identical entries:
 *   - each fact (FACT_FIELDS: listing facts and the install's engineVersion, distributionMethod and kind) is the known value
 *     preferFact ranks highest, with its sources.<field> { tool, at }: a more authoritative tool first, then the later install,
 *     then the value's text. null only when no merged install knew it, so re-recording without listing records loses nothing, a
 *     later search never displaces details, and later details do. An already-in-progress result has no kind (it started nothing
 *     new, FTJ:912-924): the kind of an install that had one stays
 *   - lastInstalledAt and installState are the latest install's (on one instant: by its text, then install-started over
 *     already-in-progress); firstInstalledAt is the earliest
 *   - landedPaths is the union: every path any recorded read-back attributed to this key. A later read-back that found nothing
 *     (nothing-landed: the import may still be running; not-inventoried) never clears it. It is provenance, not an inventory of
 *     what is on disk now
 *   - readbackState is the strongest (landed, then nothing-landed, then not-inventoried, then null): once any read-back saw this
 *     key land, it stays landed. The state of the latest read-back itself is in fab_readback.mjs's output (readback.state)
 * action is 'unchanged' when the result is identical to the stored entry.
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
  const merged = clone(stored);
  for (const field of FACT_FIELDS) {
    const known = [stored, incoming].filter((e) => e[field] !== null).map((e) => ({ value: e[field], ...e.sources[field] }));
    if (known.length === 0) continue;
    const best = known.reduce((a, b) => (preferFact(a, b) >= 0 ? a : b));
    merged[field] = clone(best.value);
    merged.sources[field] = { tool: best.tool, at: best.at };
  }
  const latest = [stored, incoming].reduce((a, b) => {
    const order = compareInstant(a.lastInstalledAt, b.lastInstalledAt) || (installStateRank(a.installState) - installStateRank(b.installState));
    return order >= 0 ? a : b;
  });
  merged.lastInstalledAt = latest.lastInstalledAt;
  merged.installState = latest.installState;
  merged.firstInstalledAt = compareInstant(stored.firstInstalledAt, incoming.firstInstalledAt) <= 0 ? stored.firstInstalledAt : incoming.firstInstalledAt;
  if (readbackRank(incoming.readbackState) < readbackRank(stored.readbackState)) merged.readbackState = incoming.readbackState;
  merged.landedPaths = [...new Set([...stored.landedPaths, ...incoming.landedPaths])];
  merged.absent = absentOf(merged);
  const result = canonicalEntry(merged);
  const action = JSON.stringify(result) === JSON.stringify(stored) ? 'unchanged' : 'updated';
  const entries = [...base.entries];
  entries[i] = result;
  return { ledger: { schema: LEDGER_SCHEMA, entries }, action };
}

/**
 * <ProjectDir>/FabLedger.json for a .uproject path: the project root, outside Saved/, Intermediate/, DerivedDataCache/ and Binaries/,
 * which a clean deletes. Deleting and regenerating the whole project deletes it too.
 */
export function defaultLedgerPath(uprojectPath) {
  if (!nonEmpty(uprojectPath) || !/\.uproject$/i.test(uprojectPath)) throw badInput('uprojectPath is not a .uproject path');
  return join(dirname(resolve(uprojectPath)), LEDGER_FILE_NAME);
}

/** Why a system error happened, without the absolute paths Node puts in its message: the error code and the call that failed. */
const systemReason = (error) => `${error?.code ?? error?.name ?? 'error'}${error?.syscall ? ` (${error.syscall})` : ''}`;

function fileState(path) {
  let stat;
  try { stat = statSync(path); } catch (error) {
    if (error.code === 'ENOENT') {
      // A symbolic link whose target is gone: writing would replace the link with a file, so it is refused.
      let link = null;
      try { link = lstatSync(path); } catch { link = null; }
      if (link?.isSymbolicLink()) throw new LedgerError('LEDGER_PATH', `${basename(path)} is a symbolic link to nothing`);
      return 'missing';
    }
    throw new LedgerError('LEDGER_PATH', `${basename(path)} cannot be examined: ${systemReason(error)}`);
  }
  if (stat.isDirectory()) throw new LedgerError('LEDGER_PATH', `${basename(path)} is a directory, not a ledger file`);
  if (!stat.isFile()) throw new LedgerError('LEDGER_PATH', `${basename(path)} is not a regular file`);
  return 'file';
}

/**
 * { ledger, exists }. A missing file is an empty ledger with exists false. A file that is not valid UTF-8 or not a ledger throws
 * LEDGER_MALFORMED; a directory, other non-file or a link to nothing throws LEDGER_PATH; a file that cannot be read throws
 * LEDGER_READ. Never writes.
 */
export function readLedger(path) {
  if (!nonEmpty(path)) throw new LedgerError('LEDGER_PATH', 'ledger path is not a non-empty string');
  if (fileState(path) === 'missing') return { ledger: emptyLedger(), exists: false };
  let bytes;
  try { bytes = readFileSync(path); } catch (error) { throw new LedgerError('LEDGER_READ', `${basename(path)} cannot be read: ${systemReason(error)}`); }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw malformed('the file is not valid UTF-8'); }
  return { ledger: parseLedger(text), exists: true };
}

/**
 * The file a write to path replaces: path itself, or, when path is a symbolic link (or lies under a linked folder), the file it
 * resolves to, so the link survives and its target is updated.
 */
function writeTarget(path) {
  try { return realpathSync.native(path); } catch (error) {
    if (error.code !== 'ENOENT') throw new LedgerError('LEDGER_PATH', `${basename(path)} cannot be resolved: ${systemReason(error)}`);
  }
  try { return join(realpathSync.native(dirname(path)), basename(path)); } catch {
    throw new LedgerError('LEDGER_PATH', 'the ledger directory does not exist');
  }
}

/** Writes text to path through a temp file in the same directory and a rename; LEDGER_WRITE, with no temp file left, on failure. */
function writeAtomic(path, text) {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx' });
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* the temp file was never created or is already renamed */ }
    throw new LedgerError('LEDGER_WRITE', `${basename(path)} could not be written and is left as it was: ${systemReason(error)}`);
  }
}

/**
 * Records one install in the ledger at ledgerPath: reads it (a malformed or non-ledger file is refused and left byte-identical),
 * builds and upserts the entry, and writes the canonical text through a temp file and a rename, only when the action is not
 * 'unchanged'. The directory must exist. A ledgerPath that is a symbolic link is written through: the temp file goes beside the
 * link's target and replaces it, and the link stays a link. Returns { action, path, entry } with the entry as stored and path the
 * resolved ledgerPath as given (not the link's target). Every failure is a LedgerError: LEDGER_PATH, LEDGER_READ, LEDGER_MALFORMED,
 * LEDGER_INPUT, or LEDGER_WRITE when the write itself failed (a read-only file on Windows, a full disk), with the file unchanged.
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
  if (action !== 'unchanged') writeAtomic(writeTarget(path), serializeLedger(next));
  return { action, path, entry };
}
