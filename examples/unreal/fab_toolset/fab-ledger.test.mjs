// node --test examples/unreal/fab_toolset/fab-ledger.test.mjs  (no Unreal, no network, no dependencies)
// The payloads are synthetic, shaped after the engine literals cited beside them (paths under Engine/Plugins of a UE 5.8 install,
// Fab plugin 0.0.23; FTJ = Fab/Source/Fab/Private/FabToolsetJson.cpp, FCP = .../FabCatalogParser.cpp) and passed through m1's
// makeRecord, so every record is decoded and classified the way the driver would. No engine has answered them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRecord } from './fab-driver-checks.mjs';
import { pythonError, pythonOk } from './fab-driver-fixtures.mjs';
import {
  ENTRY_FIELDS, LEDGER_FILE_NAME, LEDGER_SCHEMA, LedgerError, buildEntry, defaultLedgerPath, emptyLedger, landedPathProblem, parseLedger,
  readLedger, recordInstall, serializeLedger, upsertEntry,
} from './fab-ledger.mjs';

const ID = '00000000-0000-0000-0000-0000000000f1';
const ID2 = '00000000-0000-0000-0000-0000000000f2';
const SELLER_ID = '00000000-0000-0000-0000-0000000000a1';
const T1 = '2026-01-02T03:04:05.006Z';
const T2 = '2026-01-03T03:04:05.006Z';
const T3 = '2026-01-04T03:04:05.006Z';
// Non-ASCII, a query string, percent-escapes, a fragment and '+': nothing may be folded, decoded or rebuilt (FT:341-342).
const FAB_URL = 'https://www.fab.com/listings/' + ID + '?q=caf\u00e9+%C3%A9t%C3%A9&x=\u65e5\u672c&y=%2F#r\u00e9sum\u00e9';

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fab-ledger-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const strayTemps = (dir) => readdirSync(dir).filter((n) => n.endsWith('.tmp'));
const refusal = (code) => (error) => error instanceof LedgerError && error.code === code;

// install_fab_listing results: handed-to-editor (FTJ:876-909: listingId, assetFormat, engineVersion when set, title, status, kind,
// message) and already-in-progress (FTJ:912-924: listingId, assetFormat, title, status, message; no kind, no engineVersion).
const installRecord = ({ listingId = ID, assetFormat = 'unreal-engine', finishedAt = T1, kind = 'content', running = false } = {}) => makeRecord({
  tool: 'InstallFabListing',
  args: { listingId, assetFormat, engineVersion: 'UE_5.6', distributionMethod: 'asset_pack' },
  raw: pythonOk(running
    ? { listingId, assetFormat, title: 'Synthetic install title', status: 'already-in-progress', message: 'This asset is already downloading.' }
    : { listingId, assetFormat, engineVersion: 'UE_5.6', title: 'Synthetic install title', status: 'handed-to-editor', kind, message: 'The download has started.' }),
  startedAt: finishedAt,
  finishedAt,
});

// search_fab_listings item (FTJ:363-417): licenses [{ name, licenseId }] (FTJ:206-224), sellerId and fabUrl only when non-empty.
const searchRecord = (item = {}) => makeRecord({
  tool: 'SearchFabListings',
  args: { keywords: 'synthetic' },
  raw: pythonOk({
    query: 'synthetic',
    results: [{
      listingId: ID, title: 'Search title', seller: 'Search Seller', listingType: '3d-model', sellerId: SELLER_ID, fabUrl: FAB_URL, free: false,
      licenses: [{ name: 'Personal', licenseId: 'lic-personal' }, { name: 'Professional', licenseId: 'lic-pro' }], installOptions: [], ...item,
    }],
  }),
  finishedAt: T1,
});

// search_fab_my_library item (FTJ:1082-1150): licenses are the slugs of the user's entitlement, not the listing's offer (FTJ:1109,
// FCP:747-756); owned always true.
const libraryRecord = (item = {}) => makeRecord({
  tool: 'SearchFabMyLibrary',
  args: {},
  raw: pythonOk({
    query: '',
    results: [{
      listingId: ID, title: 'Library title', seller: 'Library Seller', listingType: '3d-model', sellerId: SELLER_ID, fabUrl: FAB_URL,
      licenses: ['personal', 'professional'], acquiredVia: 'synthetic', addedAt: '2026-01-01T00:00:00.000Z', owned: true, installable: true,
      installOptions: [], ...item,
    }],
  }),
  finishedAt: T1,
});

// get_fab_listing_details (FTJ:1012-1080): no sellerId; licenses [{ name, licenseId, free, price? }] (FTJ:232-252), omitted when
// empty; aiTrainingForbidden and aiGenerated always sent (FTJ:1076-1077, from isAiForbidden at FCP:689).
const detailsRecord = (fields = {}) => {
  const value = {
    listingId: ID, title: 'Details title', seller: 'Details Seller', listingType: '3d-model', description: 'Synthetic.',
    licenses: [{ name: 'Personal', licenseId: 'lic-personal', free: false, price: { amount: 9.99, currency: 'USD' } }],
    free: false, fabUrl: FAB_URL, aiTrainingForbidden: true, aiGenerated: false, ...fields,
  };
  for (const [k, v] of Object.entries(value)) if (v === undefined) delete value[k];
  return makeRecord({ tool: 'GetFabListingDetails', args: { listingId: ID }, raw: pythonOk(value), finishedAt: T1 });
};

const readback = (landedPaths, state = 'landed', extra = {}) => ({
  schema: 'agent-unreal-fab-readback@1', listingId: ID, assetFormat: 'unreal-engine', kind: 'content', completionSignal: 'none', state, landedPaths, ...extra,
});

test('the synthetic records classify as the driver would: install-started, already-in-progress and ok listing records', () => {
  assert.equal(installRecord().state, 'install-started');
  assert.equal(installRecord({ running: true }).state, 'already-in-progress');
  for (const r of [searchRecord(), libraryRecord(), detailsRecord()]) assert.equal(r.state, 'ok', r.tool);
});

test('defaultLedgerPath is FabLedger.json beside the .uproject', (t) => {
  const dir = tempDir(t);
  assert.equal(defaultLedgerPath(join(dir, 'Game.uproject')), join(dir, LEDGER_FILE_NAME));
  assert.throws(() => defaultLedgerPath(join(dir, 'Game.txt')), refusal('LEDGER_INPUT'));
});

test('create: a first install writes a canonical ledger (UTF-8, LF, 2-space, trailing newline, fixed key order)', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  const out = recordInstall({ ledgerPath, installRecord: installRecord(), records: [detailsRecord(), libraryRecord(), searchRecord()], readback: readback(['/Game/Fab/Synthetic/SM_Rock', '/Game/Fab/Synthetic']) });
  assert.equal(out.action, 'created');
  assert.equal(out.path, ledgerPath);
  const text = readFileSync(ledgerPath, 'utf8');
  assert.equal(text, serializeLedger(parseLedger(text)));
  assert.ok(text.endsWith('}\n') && !text.endsWith('\n\n') && !text.includes('\r'));
  assert.ok(text.startsWith('{\n  "schema": "agent-unreal-fab-ledger@1",\n  "entries": [\n    {\n      "listingId"'));
  const [entry] = JSON.parse(text).entries;
  assert.deepEqual(Object.keys(entry), ENTRY_FIELDS);
  assert.deepEqual(entry, out.entry);
  assert.equal(entry.firstInstalledAt, T1);
  assert.equal(entry.lastInstalledAt, T1);
  assert.equal(entry.installState, 'install-started');
  assert.equal(entry.readbackState, 'landed');
  assert.deepEqual(entry.landedPaths, ['/Game/Fab/Synthetic', '/Game/Fab/Synthetic/SM_Rock']);
  assert.equal(entry.kind, 'content');
  assert.equal(entry.engineVersion, 'UE_5.6');
  assert.equal(entry.distributionMethod, 'asset_pack');
  assert.deepEqual(entry.absent, []);
  assert.deepEqual(strayTemps(dir), []);
});

test('update: a second install of the same key changes lastInstalledAt and landedPaths, keeps firstInstalledAt, never duplicates', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  recordInstall({ ledgerPath, installRecord: installRecord({ finishedAt: T1 }), records: [detailsRecord()], readback: readback(['/Game/Fab/Synthetic/A']) });
  const out = recordInstall({ ledgerPath, installRecord: installRecord({ finishedAt: T2 }), records: [detailsRecord()], readback: readback(['/Game/Fab/Synthetic/B', '/Game/Fab/Synthetic/A']) });
  assert.equal(out.action, 'updated');
  const { entries } = readLedger(ledgerPath).ledger;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].firstInstalledAt, T1);
  assert.equal(entries[0].lastInstalledAt, T2);
  assert.deepEqual(entries[0].landedPaths, ['/Game/Fab/Synthetic/A', '/Game/Fab/Synthetic/B']);
});

test('idempotence: the same input twice is unchanged and leaves the file byte-identical, with no write', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  const input = { ledgerPath, installRecord: installRecord(), records: [libraryRecord(), detailsRecord()], readback: readback(['/Game/Fab/Synthetic/A']) };
  assert.equal(recordInstall(input).action, 'created');
  const before = readFileSync(ledgerPath);
  // Bytes and the directory listing, not mtime: the CRLF test below shows an unchanged record performs no write at all.
  const second = recordInstall(input);
  assert.equal(second.action, 'unchanged');
  assert.deepEqual(readFileSync(ledgerPath), before);
  assert.deepEqual(readdirSync(dir), [LEDGER_FILE_NAME]);
});

test('unchanged never writes: a CRLF checkout of the same ledger stays CRLF until something changes, then is written LF', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  const input = { ledgerPath, installRecord: installRecord(), records: [detailsRecord()] };
  recordInstall(input);
  const crlf = readFileSync(ledgerPath, 'utf8').replace(/\n/g, '\r\n');
  writeFileSync(ledgerPath, crlf); // what git with core.autocrlf may check out
  assert.equal(recordInstall(input).action, 'unchanged');
  assert.equal(readFileSync(ledgerPath, 'utf8'), crlf);
  assert.equal(recordInstall({ ...input, installRecord: installRecord({ finishedAt: T2 }) }).action, 'updated');
  assert.ok(!readFileSync(ledgerPath, 'utf8').includes('\r'));
});

test('a different assetFormat of the same listing is a separate entry', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  recordInstall({ ledgerPath, installRecord: installRecord({ assetFormat: 'unreal-engine' }) });
  assert.equal(recordInstall({ ledgerPath, installRecord: installRecord({ assetFormat: 'glb' }) }).action, 'created');
  const { entries } = readLedger(ledgerPath).ledger;
  assert.deepEqual(entries.map((e) => [e.listingId, e.assetFormat]), [[ID, 'glb'], [ID, 'unreal-engine']]);
});

test('deterministic: the same entries recorded in any order give byte-identical files', () => {
  const entries = [
    buildEntry({ installRecord: installRecord({ listingId: ID2, assetFormat: 'fbx' }) }),
    buildEntry({ installRecord: installRecord({ listingId: ID, assetFormat: 'unreal-engine' }) }),
    buildEntry({ installRecord: installRecord({ listingId: ID, assetFormat: 'glb' }) }),
    // Upper-case sorts before lower-case on code units; a locale comparison would interleave them.
    buildEntry({ installRecord: installRecord({ listingId: 'Zeta-listing', assetFormat: 'glb' }) }),
    buildEntry({ installRecord: installRecord({ listingId: 'alpha-listing', assetFormat: 'glb' }) }),
  ];
  const texts = [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3]].map((order) => {
    let ledger = emptyLedger();
    for (const i of order) ledger = upsertEntry(ledger, entries[i]).ledger;
    return serializeLedger(ledger);
  });
  assert.equal(texts[1], texts[0]);
  assert.equal(texts[2], texts[0]);
  assert.deepEqual(JSON.parse(texts[0]).entries.map((e) => `${e.listingId}/${e.assetFormat}`),
    [`${ID}/glb`, `${ID}/unreal-engine`, `${ID2}/fbx`, 'Zeta-listing/glb', 'alpha-listing/glb']);
});

test('merge: installs applied out of order give the same entry; a re-record without listing records or read-back keeps them', () => {
  const a = buildEntry({ installRecord: installRecord({ finishedAt: T1 }), records: [detailsRecord()], readback: readback(['/Game/Fab/Synthetic/A']) });
  const b = buildEntry({ installRecord: installRecord({ finishedAt: T3, running: true }) });
  const ab = upsertEntry(upsertEntry(emptyLedger(), a).ledger, b);
  const ba = upsertEntry(upsertEntry(emptyLedger(), b).ledger, a);
  assert.equal(ab.action, 'updated');
  assert.equal(ba.action, 'updated');
  assert.equal(serializeLedger(ab.ledger), serializeLedger(ba.ledger));
  const [e] = ab.ledger.entries;
  assert.equal(e.firstInstalledAt, T1);
  assert.equal(e.lastInstalledAt, T3);
  assert.equal(e.installState, 'already-in-progress'); // the newer install's facts
  assert.equal(e.kind, 'content'); // already-in-progress has no kind and started nothing new (FTJ:912-924): the earlier kind stands
  assert.equal(e.sources.kind, 'InstallFabListing');
  assert.equal(e.fabUrl, FAB_URL); // listing facts the newer record lacks keep the older value and source
  assert.equal(e.sources.fabUrl, 'GetFabListingDetails');
  assert.equal(e.title, 'Details title'); // the newer install's display title never displaces a catalogue title
  assert.equal(e.sources.title, 'GetFabListingDetails');
  assert.equal(e.aiTrainingForbidden, true);
  assert.equal(e.readbackState, 'landed');
  assert.deepEqual(e.landedPaths, ['/Game/Fab/Synthetic/A']);
  assert.ok(!e.absent.includes('kind') && !e.absent.includes('fabUrl'));
  // Applying an older install again to the merged entry changes nothing.
  assert.equal(upsertEntry(ab.ledger, a).action, 'unchanged');
});

test('merge across installs ranks listing sources: a later library or search record never displaces details; later details do', () => {
  const details = buildEntry({ installRecord: installRecord({ finishedAt: T1 }), records: [detailsRecord()] });
  const library = buildEntry({ installRecord: installRecord({ finishedAt: T2 }), records: [libraryRecord()] });
  const kept = upsertEntry(upsertEntry(emptyLedger(), details).ledger, library);
  const [e] = kept.ledger.entries;
  assert.equal(e.licenses.source, 'GetFabListingDetails'); // free and price survive for a licence audit
  assert.equal(e.title, 'Details title');
  assert.equal(e.sellerId, SELLER_ID); // details has none: the library fills it
  assert.equal(e.sources.sellerId, 'SearchFabMyLibrary');
  assert.equal(e.lastInstalledAt, T2);
  const newerDetails = buildEntry({ installRecord: installRecord({ finishedAt: T3 }), records: [detailsRecord({ title: 'Renamed title', aiTrainingForbidden: false })] });
  const [r] = upsertEntry(kept.ledger, newerDetails).ledger.entries;
  assert.equal(r.title, 'Renamed title');
  assert.equal(r.aiTrainingForbidden, false);
  // A newer read-back that found nothing never clears what an earlier one saw land.
  const later = buildEntry({ installRecord: installRecord({ finishedAt: T3 }), readback: readback([], 'not-inventoried') });
  const landed = buildEntry({ installRecord: installRecord({ finishedAt: T1 }), readback: readback(['/Game/Fab/A']) });
  const [rb] = upsertEntry(upsertEntry(emptyLedger(), landed).ledger, later).ledger.entries;
  assert.equal(rb.readbackState, 'landed');
  assert.deepEqual(rb.landedPaths, ['/Game/Fab/A']);
  assert.equal(rb.lastInstalledAt, T3);
});

test('read-back merge: a read-back that found nothing never clears landed paths, in any order, and the result depends only on the entries merged', () => {
  const merge = (...entries) => entries.reduce((ledger, e) => upsertEntry(ledger, e).ledger, emptyLedger());
  const text = (...entries) => serializeLedger(merge(...entries));
  // Same install, read twice (equal lastInstalledAt): landed, then nothing-landed (or not-inventoried), and the other way round.
  const landed = buildEntry({ installRecord: installRecord(), readback: readback(['/Game/Fab/A/SM_A', '/Game/Fab/A/M_A']) });
  for (const state of ['nothing-landed', 'not-inventoried']) {
    const nothing = buildEntry({ installRecord: installRecord(), readback: readback([], state) });
    assert.equal(text(landed, nothing), text(nothing, landed), state);
    const [e] = merge(landed, nothing).entries;
    assert.deepEqual([e.readbackState, e.landedPaths], ['landed', ['/Game/Fab/A/M_A', '/Game/Fab/A/SM_A']], state);
    assert.equal(upsertEntry(merge(landed), nothing).action, 'unchanged', `${state} after landed changes nothing`);
    assert.equal(upsertEntry(merge(nothing), landed).action, 'updated', `landed after ${state} is recorded`);
  }
  // Three installs: landed (T1), nothing-landed (T2), no read-back (T3); every order gives one entry.
  const a = buildEntry({ installRecord: installRecord({ finishedAt: T1 }), readback: readback(['/Game/Fab/A/SM_A']) });
  const b = buildEntry({ installRecord: installRecord({ finishedAt: T2 }), readback: readback([], 'nothing-landed') });
  const c = buildEntry({ installRecord: installRecord({ finishedAt: T3, running: true }) });
  const orders = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
  const texts = new Set(orders.map((o) => text(...o)));
  assert.equal(texts.size, 1, 'every order gives the same file');
  const [e] = merge(a, b, c).entries;
  assert.deepEqual([e.readbackState, e.landedPaths, e.installState, e.firstInstalledAt, e.lastInstalledAt],
    ['landed', ['/Game/Fab/A/SM_A'], 'already-in-progress', T1, T3]);
  // Two landed read-backs of different paths keep both; nothing-landed outranks not-inventoried; idempotent.
  const other = buildEntry({ installRecord: installRecord({ finishedAt: T2 }), readback: readback(['/Game/Fab/B/SM_B']) });
  assert.deepEqual(merge(a, other).entries[0].landedPaths, ['/Game/Fab/A/SM_A', '/Game/Fab/B/SM_B']);
  const ni = buildEntry({ installRecord: installRecord({ finishedAt: T1 }), readback: readback([], 'not-inventoried') });
  assert.equal(merge(ni, b).entries[0].readbackState, 'nothing-landed');
  assert.equal(merge(b, ni).entries[0].readbackState, 'nothing-landed');
  assert.equal(upsertEntry(merge(a, b, c), b).action, 'unchanged');
});

test('a same-install re-read through recordInstall: nothing-landed after landed leaves the file byte-identical', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  const base = { ledgerPath, installRecord: installRecord(), records: [detailsRecord()] };
  assert.equal(recordInstall({ ...base, readback: readback(['/Game/Fab/A/SM_A']) }).action, 'created');
  const bytes = readFileSync(ledgerPath);
  const out = recordInstall({ ...base, readback: readback([], 'nothing-landed') });
  assert.equal(out.action, 'unchanged');
  assert.deepEqual([out.entry.readbackState, out.entry.landedPaths], ['landed', ['/Game/Fab/A/SM_A']]);
  assert.deepEqual(readFileSync(ledgerPath), bytes);
});

test('fabUrl round-trips byte-exact: non-ASCII, query string, percent-escapes and fragment, never folded or rebuilt', (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, LEDGER_FILE_NAME);
  const out = recordInstall({ ledgerPath, installRecord: installRecord(), records: [searchRecord()] });
  assert.equal(out.entry.fabUrl, FAB_URL);
  const bytes = readFileSync(ledgerPath);
  assert.ok(bytes.includes(Buffer.from(`"fabUrl": "${FAB_URL}"`, 'utf8')), 'the UTF-8 bytes of the url appear verbatim');
  assert.equal(readLedger(ledgerPath).ledger.entries[0].fabUrl, FAB_URL);
  // No fabUrl from any tool: null and absent, never built from the listingId (FT:341-342).
  const none = buildEntry({ installRecord: installRecord(), records: [searchRecord({ fabUrl: undefined })] });
  assert.equal(none.fabUrl, null);
  assert.ok(none.absent.includes('fabUrl'));
  assert.ok(!JSON.stringify(none).includes('fab.com'));
});

test('NoAI flags: true and false are kept as sent by GetFabListingDetails; absent is null, never false', () => {
  const yes = buildEntry({ installRecord: installRecord(), records: [detailsRecord({ aiTrainingForbidden: true, aiGenerated: true })] });
  assert.equal(yes.aiTrainingForbidden, true);
  assert.equal(yes.aiGenerated, true);
  assert.equal(yes.sources.aiTrainingForbidden, 'GetFabListingDetails');
  const no = buildEntry({ installRecord: installRecord(), records: [detailsRecord({ aiTrainingForbidden: false, aiGenerated: false })] });
  assert.equal(no.aiTrainingForbidden, false);
  assert.equal(no.aiGenerated, false);
  assert.ok(!no.absent.includes('aiTrainingForbidden'));
  // Only search and library records: neither carries the flags, so they are unknown.
  const unknown = buildEntry({ installRecord: installRecord(), records: [searchRecord(), libraryRecord()] });
  assert.equal(unknown.aiTrainingForbidden, null);
  assert.equal(unknown.aiGenerated, null);
  assert.ok(unknown.absent.includes('aiTrainingForbidden') && unknown.absent.includes('aiGenerated'));
  // A details call that failed is not a source.
  const failed = makeRecord({ tool: 'GetFabListingDetails', args: { listingId: ID }, raw: pythonError('Synthetic failure.'), finishedAt: T1 });
  assert.notEqual(failed.state, 'ok');
  assert.equal(buildEntry({ installRecord: installRecord(), records: [failed] }).aiTrainingForbidden, null);
  // A non-boolean flag is not read as one.
  assert.equal(buildEntry({ installRecord: installRecord(), records: [detailsRecord({ aiTrainingForbidden: 'false' })] }).aiTrainingForbidden, null);
});

test('licences: offered licences (details, then search) in licenses; the library\'s entitlement slugs only in entitledLicenses', () => {
  const all = buildEntry({ installRecord: installRecord(), records: [searchRecord(), libraryRecord(), detailsRecord()] });
  assert.deepEqual(all.licenses, { source: 'GetFabListingDetails', value: [{ name: 'Personal', licenseId: 'lic-personal', free: false, price: { amount: 9.99, currency: 'USD' } }] });
  assert.deepEqual(all.entitledLicenses, { source: 'SearchFabMyLibrary', value: ['personal', 'professional'] });
  assert.deepEqual([all.sources.licenses, all.sources.entitledLicenses], ['GetFabListingDetails', 'SearchFabMyLibrary']);
  // Details omits licenses when there are none (FTJ:234-237): search's offer is next, never the library's entitlement.
  const noDetails = buildEntry({ installRecord: installRecord(), records: [searchRecord(), libraryRecord(), detailsRecord({ licenses: undefined })] });
  assert.deepEqual(noDetails.licenses, { source: 'SearchFabListings', value: [{ name: 'Personal', licenseId: 'lic-personal' }, { name: 'Professional', licenseId: 'lic-pro' }] });
  assert.deepEqual(noDetails.entitledLicenses.value, ['personal', 'professional']);
  // Only a library record: what the user holds is known, what the listing offers is not.
  const libraryOnly = buildEntry({ installRecord: installRecord(), records: [libraryRecord()] });
  assert.deepEqual([libraryOnly.licenses, libraryOnly.entitledLicenses], [null, { source: 'SearchFabMyLibrary', value: ['personal', 'professional'] }]);
  assert.ok(libraryOnly.absent.includes('licenses') && !libraryOnly.absent.includes('entitledLicenses'));
  // No library record: entitledLicenses is null and absent, never inferred from the offer.
  const noLibrary = buildEntry({ installRecord: installRecord(), records: [detailsRecord(), searchRecord()] });
  assert.equal(noLibrary.entitledLicenses, null);
  assert.ok(noLibrary.absent.includes('entitledLicenses') && !('entitledLicenses' in noLibrary.sources));
  // The library sends no licenses key for an empty entitlement (FTJ:135-141): absent, not [].
  assert.equal(buildEntry({ installRecord: installRecord(), records: [libraryRecord({ licenses: undefined })] }).entitledLicenses, null);
  // Round-trip through the file keeps each shape.
  const text = serializeLedger(upsertEntry(emptyLedger(), all).ledger);
  assert.deepEqual([parseLedger(text).entries[0].licenses, parseLedger(text).entries[0].entitledLicenses], [all.licenses, all.entitledLicenses]);
  // Merge: the newer entry's entitlement wins (an upgrade), the older one's stays when the newer has none.
  const upgraded = buildEntry({ installRecord: installRecord({ finishedAt: T2 }), records: [libraryRecord({ licenses: ['professional'] })] });
  const plain = buildEntry({ installRecord: installRecord({ finishedAt: T3 }) });
  for (const order of [[all, upgraded, plain], [plain, upgraded, all], [upgraded, plain, all]]) {
    const [m] = order.reduce((l, e) => upsertEntry(l, e).ledger, emptyLedger()).entries;
    assert.deepEqual([m.entitledLicenses.value, m.licenses.source], [['professional'], 'GetFabListingDetails']);
  }
});

test('field precedence: GetFabListingDetails > SearchFabMyLibrary > SearchFabListings per field, matched by listingId, sources recorded', () => {
  const other = makeRecord({ tool: 'GetFabListingDetails', args: { listingId: ID2 }, raw: pythonOk({ listingId: ID2, title: 'Other listing', seller: 'x', listingType: 'x', aiTrainingForbidden: false, aiGenerated: false }), finishedAt: T1 });
  const e = buildEntry({ installRecord: installRecord(), records: [searchRecord(), other, libraryRecord(), detailsRecord()] });
  assert.equal(e.title, 'Details title');
  assert.equal(e.seller, 'Details Seller');
  assert.equal(e.sources.title, 'GetFabListingDetails');
  // Details never carries sellerId: the library's is used.
  assert.equal(e.sellerId, SELLER_ID);
  assert.equal(e.sources.sellerId, 'SearchFabMyLibrary');
  const lib = buildEntry({ installRecord: installRecord(), records: [searchRecord(), libraryRecord()] });
  assert.equal(lib.title, 'Library title');
  assert.equal(lib.sources.title, 'SearchFabMyLibrary');
  const search = buildEntry({ installRecord: installRecord(), records: [searchRecord()] });
  assert.equal(search.title, 'Search title');
  assert.equal(search.sources.title, 'SearchFabListings');
  // Only the install result: its display title is the last resort, sourced as such.
  const bare = buildEntry({ installRecord: installRecord(), records: [other] });
  assert.equal(bare.title, 'Synthetic install title');
  assert.equal(bare.sources.title, 'InstallFabListing');
  assert.equal(bare.sources.engineVersion, 'InstallFabListing');
  assert.equal(bare.sources.distributionMethod, 'InstallFabListing');
});

test('absent names exactly the fields no tool reported, sorted', () => {
  const e = buildEntry({ installRecord: installRecord({ running: true }) });
  assert.deepEqual(e.absent, ['aiGenerated', 'aiTrainingForbidden', 'entitledLicenses', 'fabUrl', 'kind', 'licenses', 'listingType', 'seller', 'sellerId']);
  for (const f of e.absent) { assert.equal(e[f], null, f); assert.ok(!(f in e.sources), f); }
  assert.equal(e.installState, 'already-in-progress');
  assert.equal(e.readbackState, null);
  assert.deepEqual(e.landedPaths, []);
  assert.equal(e.engineVersion, 'UE_5.6'); // from the arguments: already-in-progress echoes none (FTJ:912-924)
});

test('landed paths: /Game/, Plugins/ and Engine/Plugins/ relative accepted; absolute and escaping paths refused', () => {
  const ok = buildEntry({ installRecord: installRecord(), readback: readback(['Plugins/Marketplace/Synthetic', 'Engine/Plugins/Marketplace/Synthetic', '/Game/Fab/Synthetic']) });
  assert.deepEqual(ok.landedPaths, ['/Game/Fab/Synthetic', 'Engine/Plugins/Marketplace/Synthetic', 'Plugins/Marketplace/Synthetic']);
  for (const bad of ['D:/Proj/Content/Fab/X', 'D:\\Proj\\Content\\X', '\\\\server\\share\\X', '//server/share/X', '/srv/proj/Content/X', 'Content/Fab/X', '/Game/../X', '/Game//X', 'Plugins/X\\Y', '']) {
    assert.ok(landedPathProblem(bad), bad);
    assert.throws(() => buildEntry({ installRecord: installRecord(), readback: readback([bad]) }), refusal('LEDGER_INPUT'), bad);
  }
  assert.match(landedPathProblem('D:/Proj/Content/Fab/X'), /absolute/);
  // A plugin is its folder below a plugins root, as fab-readback-checks.mjs landedPath lists it: never the bare root (what a
  // .uplugin directly in Plugins/ would give as its folder), never the .uplugin file, and on the engine side only under Marketplace.
  for (const bad of ['Plugins', 'Engine/Plugins/Marketplace', 'Engine/Plugins', 'Plugins/Loose.uplugin', 'Plugins/Marketplace/X/X.uplugin', 'Engine/Plugins/Runtime/X']) {
    assert.ok(landedPathProblem(bad), bad);
    assert.throws(() => buildEntry({ installRecord: installRecord(), readback: readback([bad]) }), refusal('LEDGER_INPUT'), bad);
  }
  assert.equal(landedPathProblem('Plugins/Marketplace'), null, 'a plugin whose own folder is named Marketplace is still a folder');
});

test('buildEntry refuses anything but an InstallFabListing record that handed a download to the editor', () => {
  const chooseFile = makeRecord({
    tool: 'InstallFabListing', args: { listingId: ID, assetFormat: 'fbx' }, finishedAt: T1,
    raw: pythonOk({ listingId: ID, assetFormat: 'fbx', title: 't', status: 'choose-file', files: [{ fileId: 'f1', fileName: 'a.fbx' }], message: 'm' }), // FTJ:947-975
  });
  assert.equal(chooseFile.state, 'choose-file');
  const failed = makeRecord({ tool: 'InstallFabListing', args: { listingId: ID, assetFormat: 'glb' }, raw: pythonError('Synthetic failure.'), finishedAt: T1 });
  const dry = makeRecord({ tool: 'InstallFabListing', args: { listingId: ID, assetFormat: 'glb' }, dryRun: true });
  const weird = makeRecord({ tool: 'InstallFabListing', args: { listingId: ID, assetFormat: 'glb' }, raw: pythonOk({ status: 'installed' }), finishedAt: T1 });
  assert.equal(dry.state, 'not-run');
  assert.equal(weird.state, 'malformed');
  const noTime = makeRecord({ tool: 'InstallFabListing', args: { listingId: ID, assetFormat: 'unreal-engine' }, raw: pythonOk({ listingId: ID, assetFormat: 'unreal-engine', title: 't', status: 'handed-to-editor', kind: 'content', message: 'm' }) });
  assert.equal(noTime.state, 'install-started');
  const mismatch = makeRecord({ tool: 'InstallFabListing', args: { listingId: ID, assetFormat: 'glb' }, raw: pythonOk({ listingId: ID2, assetFormat: 'glb', title: 't', status: 'handed-to-editor', kind: 'content', message: 'm' }), finishedAt: T1 });
  // classify never gives ok for an install (fab-driver-checks.mjs classify, FTJ:891-894): a record claiming it is refused.
  assert.throws(() => buildEntry({ installRecord: { ...installRecord(), state: 'ok' } }), refusal('LEDGER_INPUT'));
  for (const [name, rec] of [['choose-file', chooseFile], ['error', failed], ['dry run', dry], ['malformed', weird], ['no finishedAt', noTime], ['result mismatch', mismatch], ['details record', detailsRecord()], ['not a record', null]]) {
    assert.throws(() => buildEntry({ installRecord: rec }), refusal('LEDGER_INPUT'), name);
  }
  for (const [name, rb] of [['wrong schema', readback([], 'landed', { schema: 'x@1' })], ['other listing', readback([], 'landed', { listingId: ID2 })], ['other format', readback([], 'landed', { assetFormat: 'glb' })], ['bad state', readback([], 'installed')]]) {
    assert.throws(() => buildEntry({ installRecord: installRecord(), readback: rb }), refusal('LEDGER_INPUT'), name);
  }
});

test('malformed ledgers are refused with a reason and left byte-identical; no temp file is left', (t) => {
  const dir = tempDir(t);
  const good = JSON.parse(serializeLedger(upsertEntry(emptyLedger(), buildEntry({ installRecord: installRecord(), records: [detailsRecord()], readback: readback(['/Game/Fab/A']) })).ledger));
  const withEntry = (change) => { const l = structuredClone(good); change(l.entries[0], l); return `${JSON.stringify(l, null, 2)}\n`; };
  const cases = [
    ['invalid JSON', Buffer.from('{ "schema": "agent-unreal-fab-ledger@1", "entries": [ }\n'), /not JSON/],
    ['byte order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(serializeLedger(good))]), /byte order mark/],
    ['invalid UTF-8', Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), /UTF-8/],
    ['missing schema', withEntry((e, l) => { delete l.schema; }), /schema/],
    ['wrong schema', withEntry((e, l) => { l.schema = 'agent-unreal-fab-ledger@2'; }), /schema/],
    ['unknown top-level key', withEntry((e, l) => { l.extra = 1; }), /unknown top-level key/],
    ['entries not an array', withEntry((e, l) => { l.entries = {}; }), /entries is not an array/],
    ['unknown entry key', withEntry((e) => { e.price = 1; }), /unknown key "price"/],
    ['missing entry key', withEntry((e) => { delete e.sources; }), /missing key "sources"/],
    ['wrong type', withEntry((e) => { e.aiTrainingForbidden = 'true'; }), /aiTrainingForbidden/],
    ['bad timestamp', withEntry((e) => { e.lastInstalledAt = 'yesterday'; }), /lastInstalledAt/],
    ['absent out of step', withEntry((e) => { e.absent = []; e.sellerId = null; delete e.sources.sellerId; }), /absent/],
    ['sources out of step', withEntry((e) => { delete e.sources.fabUrl; }), /sources\.fabUrl/],
    ['absolute landed path', withEntry((e) => { e.landedPaths = ['D:/Proj/Content/Fab/A']; }), /absolute/],
    ['library slugs as offered licences', withEntry((e) => { e.licenses = { source: 'SearchFabMyLibrary', value: ['personal'] }; e.sources.licenses = 'SearchFabMyLibrary'; }), /licenses\.source/],
    ['entitlement from details', withEntry((e) => { e.entitledLicenses = { source: 'GetFabListingDetails', value: ['personal'] }; e.sources.entitledLicenses = 'GetFabListingDetails'; e.absent = e.absent.filter((a) => a !== 'entitledLicenses'); }), /entitledLicenses\.source/],
    ['entitlement not slugs', withEntry((e) => { e.entitledLicenses = { source: 'SearchFabMyLibrary', value: [{ name: 'x' }] }; e.sources.entitledLicenses = 'SearchFabMyLibrary'; e.absent = e.absent.filter((a) => a !== 'entitledLicenses'); }), /slug strings/],
    ['installState ok', withEntry((e) => { e.installState = 'ok'; }), /installState/],
    ['duplicate key', withEntry((e, l) => { l.entries.push(structuredClone(e)); }), /duplicate/],
  ];
  for (const [name, bytes, reason] of cases) {
    const ledgerPath = join(dir, `${name.replace(/\W+/g, '-')}.json`);
    writeFileSync(ledgerPath, bytes);
    const before = readFileSync(ledgerPath);
    assert.throws(() => recordInstall({ ledgerPath, installRecord: installRecord({ finishedAt: T2 }) }), (error) => refusal('LEDGER_MALFORMED')(error) && reason.test(error.reason), name);
    assert.deepEqual(readFileSync(ledgerPath), before, name);
  }
  assert.deepEqual(strayTemps(dir), []);
});

test('a file that is not a ledger is never overwritten, and a directory is refused as a ledger path', (t) => {
  const dir = tempDir(t);
  const notes = join(dir, 'package.json');
  writeFileSync(notes, '{\n  "name": "something-else",\n  "version": "1.0.0"\n}\n');
  const before = readFileSync(notes);
  assert.throws(() => recordInstall({ ledgerPath: notes, installRecord: installRecord() }), refusal('LEDGER_MALFORMED'));
  assert.deepEqual(readFileSync(notes), before);
  const text = join(dir, 'readme.txt');
  writeFileSync(text, 'plain text\n');
  assert.throws(() => recordInstall({ ledgerPath: text, installRecord: installRecord() }), refusal('LEDGER_MALFORMED'));
  assert.equal(readFileSync(text, 'utf8'), 'plain text\n');
  const folder = join(dir, 'FabLedger.json.d');
  mkdirSync(folder);
  assert.throws(() => recordInstall({ ledgerPath: folder, installRecord: installRecord() }), refusal('LEDGER_PATH'));
  assert.throws(() => recordInstall({ ledgerPath: join(dir, 'missing-dir', LEDGER_FILE_NAME), installRecord: installRecord() }), refusal('LEDGER_PATH'));
  assert.deepEqual(readLedger(join(dir, 'absent.json')), { ledger: emptyLedger(), exists: false });
  assert.deepEqual(strayTemps(dir), []);
});

// A clean of Saved/, Intermediate/, DerivedDataCache/ and Binaries/ leaves <Project>/FabLedger.json alone (it is not in them); a
// regeneration that deletes the whole project (skills/unreal-import/references/unreal-import-regenerated-projects.md) takes the
// default file with it, so such a project needs --ledger outside it.
test('survives regeneration: a ledger at a caller-given path outside a project that is deleted and recreated still parses and upserts', (t) => {
  const root = tempDir(t);
  const project = join(root, 'Generated', 'BakeProject');
  const ledgerPath = join(root, 'provenance', LEDGER_FILE_NAME);
  mkdirSync(join(root, 'provenance'));
  const makeProject = () => {
    mkdirSync(join(project, 'Content'), { recursive: true });
    writeFileSync(join(project, 'BakeProject.uproject'), '{ "FileVersion": 3 }\n');
  };
  makeProject();
  assert.equal(recordInstall({ ledgerPath, installRecord: installRecord(), readback: readback(['/Game/Fab/A']) }).action, 'created');
  const before = readFileSync(ledgerPath);
  rmSync(project, { recursive: true, force: true });
  makeProject();
  assert.deepEqual(readFileSync(ledgerPath), before);
  assert.equal(parseLedger(before.toString('utf8')).entries.length, 1);
  const out = recordInstall({ ledgerPath, installRecord: installRecord({ finishedAt: T2 }), readback: readback(['/Game/Fab/A', '/Game/Fab/B']) });
  assert.equal(out.action, 'updated');
  assert.equal(out.entry.firstInstalledAt, T1);
  assert.deepEqual(out.entry.landedPaths, ['/Game/Fab/A', '/Game/Fab/B']);
  assert.ok(!existsSync(join(project, LEDGER_FILE_NAME)));
});

test('the ledger schema constant is the one the file carries', () => {
  assert.equal(JSON.parse(serializeLedger(emptyLedger())).schema, LEDGER_SCHEMA);
  assert.equal(serializeLedger(emptyLedger()), '{\n  "schema": "agent-unreal-fab-ledger@1",\n  "entries": []\n}\n');
});
