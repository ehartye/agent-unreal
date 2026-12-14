// node --test examples/unreal/fab_toolset/fab-driver.test.mjs  (no Unreal, no network, no dependencies; the fab_driver.py tests also run the system python)
// The payloads are synthetic, built from the engine literals cited in fab-driver-fixtures.mjs; no engine has answered them. Each test
// changes one fact and expects the matching refusal or state, so a check cannot pass by accident.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ERROR_MATCHER_TABLE, INSTALLABLE_FORMATS, STATES, TOOLS, TOOLSET, TOOL_NAMES,
  classify, classifyError, decodeResult, isEngineVersion, isIsoDate, isSafeIdentifier, isSuccess, makeRecord, planCalls, resolveTool,
  summarizeSearchPage, validateCall,
} from './fab-driver-checks.mjs';
import {
  ENGINE_ERRORS, IDS, LOOKALIKE_ERRORS, SELLER_TEXT, installAlreadyRunning, installChooseFile, installStarted, libraryPage, listingDetail,
  listingsPage, mcpError, mcpOk, pythonError, pythonOk, pythonPending, sellersPage, signInStarted, wrap,
} from './fab-driver-fixtures.mjs';
import { PLAN_SCHEMA, VALIDATED_BY, buildStampedPlan, planDigest } from './fab-driver-plan.mjs';
import { buildProbePlan, probeRequests } from './fab-probe-checks.mjs';

const UE_INSTALL = { listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.6', distributionMethod: 'asset_pack' };
const errorsOf = (tool, args) => validateCall(tool, args).errors;
const stateOf = (tool, raw) => classify(tool, decodeResult(raw));

test('the catalogue has the six callable tools, their snake_case aliases and sign-in needs', () => {
  assert.equal(TOOLSET, 'FabToolset.FabToolset');
  assert.deepEqual(TOOL_NAMES, ['SearchFabListings', 'SearchFabSellers', 'GetFabListingDetails', 'SearchFabMyLibrary', 'InstallFabListing', 'FabSignIn']);
  assert.deepEqual(TOOL_NAMES.map((n) => TOOLS[n].alias), ['search_fab_listings', 'search_fab_sellers', 'get_fab_listing_details', 'search_fab_my_library', 'install_fab_listing', 'fab_sign_in']);
  assert.deepEqual(TOOL_NAMES.filter((n) => TOOLS[n].requiresSignIn), ['GetFabListingDetails', 'SearchFabMyLibrary', 'InstallFabListing']);
  assert.deepEqual(Object.keys(TOOLS.FabSignIn.args), []);
});

test('an alias or the qualified schema name resolves to the PascalCase name and keeps both', () => {
  assert.deepEqual(resolveTool('install_fab_listing'), { name: 'InstallFabListing', alias: 'install_fab_listing', requested: 'install_fab_listing' });
  assert.deepEqual(resolveTool('FabToolset.FabToolset.SearchFabListings'), { name: 'SearchFabListings', alias: 'search_fab_listings', requested: 'FabToolset.FabToolset.SearchFabListings' });
  assert.equal(resolveTool('searchfablistings'), null);
  assert.equal(resolveTool('InstallFabListings'), null);
  const v = validateCall('search_fab_listings', { keywords: 'crate' });
  assert.equal(v.ok, true);
  assert.equal(v.tool.name, 'SearchFabListings');
  assert.equal(v.tool.alias, 'search_fab_listings');
});

test('an unknown tool, an unknown argument key or a non-object argument list is refused', () => {
  assert.match(errorsOf('DeleteFabListing', {})[0], /unknown tool "DeleteFabListing"/);
  assert.equal(validateCall(undefined, {}).ok, false);
  assert.deepEqual(errorsOf('SearchFabListings', { keyword: 'crate' }), ['SearchFabListings takes no argument "keyword"']);
  assert.deepEqual(errorsOf('SearchFabListings', { freeOnly: true }), ['SearchFabListings takes no argument "freeOnly"']);
  assert.deepEqual(errorsOf('FabSignIn', { force: true }), ['FabSignIn takes no argument "force"']);
  assert.deepEqual(errorsOf('SearchFabListings', ['crate']), ['arguments must be a JSON object']);
});

test('SearchFabListings: types, count and rating ranges, sort words and format codes', () => {
  assert.deepEqual(errorsOf('SearchFabListings', {
    keywords: 'crate', sortBy: 'Rating', bFreeOnly: true, assetFormats: ' GLB, fbx ,', count: 24, cursor: 'c', listingTypes: '3d-model',
    categories: 'props', sellers: IDS.seller, excludedSellers: IDS.seller, licenses: 'cc-0', minAverageRating: 0, tags: 'stylized',
  }), []);
  assert.deepEqual(errorsOf('SearchFabListings', { count: 0 }), ['count must be 1 to 24, not 0']);
  assert.deepEqual(errorsOf('SearchFabListings', { count: 25 }), ['count must be 1 to 24, not 25']);
  assert.match(errorsOf('SearchFabListings', { count: 12.5 })[0], /count must be a whole number/);
  assert.match(errorsOf('SearchFabListings', { count: '12' })[0], /count must be a whole number/);
  assert.deepEqual(errorsOf('SearchFabListings', { minAverageRating: 6 }), ['minAverageRating must be 0 to 5, not 6']);
  assert.match(errorsOf('SearchFabListings', { minAverageRating: 4.5 })[0], /whole number/);
  assert.match(errorsOf('SearchFabListings', { bFreeOnly: 'true' })[0], /bFreeOnly must be true or false/);
  assert.match(errorsOf('SearchFabListings', { sortBy: 'price' })[0], /sortBy must be one of relevance, newest, rating/);
  assert.match(errorsOf('SearchFabListings', { assetFormats: 'glb,png' })[0], /formats Fab does not recognise: png/);
  assert.deepEqual(errorsOf('SearchFabListings', { keywords: '' }), ['keywords is empty; omit it instead']);
  assert.match(errorsOf('SearchFabListings', { keywords: 3 })[0], /keywords must be a string/);
});

test('SearchFabMyLibrary: its own sort words (no rating) and a real calendar date', () => {
  assert.deepEqual(errorsOf('search_fab_my_library', { sortBy: 'newest', addedSince: '2024-02-29', assetFormats: 'uefn', minAverageRating: 4 }), []);
  assert.match(errorsOf('SearchFabMyLibrary', { sortBy: 'rating' })[0], /sortBy must be one of newest, oldest/);
  assert.match(errorsOf('SearchFabMyLibrary', { addedSince: '2026-02-30' })[0], /calendar date/);
  assert.match(errorsOf('SearchFabMyLibrary', { addedSince: '2026-1-15' })[0], /calendar date/);
  assert.match(errorsOf('SearchFabMyLibrary', { addedSince: '2026-01-15T00:00:00' })[0], /calendar date/);
  assert.equal(isIsoDate('2023-02-29'), false);
  assert.equal(isIsoDate('2026-12-31'), true);
});

test('SearchFabSellers needs a seller name of 3 to 250 characters after trimming', () => {
  assert.deepEqual(errorsOf('SearchFabSellers', { sellerName: 'Syn' }), []);
  assert.deepEqual(errorsOf('SearchFabSellers', {}), ['sellerName is required']);
  assert.deepEqual(errorsOf('SearchFabSellers', { sellerName: '' }), ['sellerName is required']);
  assert.match(errorsOf('SearchFabSellers', { sellerName: '  ab  ' })[0], /3 to 250 characters after trimming, not 2/);
  assert.match(errorsOf('SearchFabSellers', { sellerName: 'x'.repeat(251) })[0], /not 251/);
});

test('GetFabListingDetails needs a safe listing id', () => {
  assert.deepEqual(errorsOf('GetFabListingDetails', { listingId: IDS.listing }), []);
  assert.deepEqual(errorsOf('GetFabListingDetails', {}), ['listingId is required']);
  for (const bad of ['../x', '.x', 'x.', 'a..b', 'a/b', 'a b', 'caf\u00e9']) {
    assert.match(errorsOf('GetFabListingDetails', { listingId: bad })[0], /safe identifier/, bad);
  }
  assert.equal(isSafeIdentifier('a.b-c_D9'), true);
});

test('InstallFabListing refuses without an explicit listingId and assetFormat; nothing is defaulted', () => {
  assert.deepEqual(errorsOf('InstallFabListing', UE_INSTALL), []);
  assert.deepEqual(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'glb' }), []);
  assert.deepEqual(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'fbx', fileId: IDS.file1, title: 'Synthetic listing one' }), []);
  assert.deepEqual(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'metahuman', engineVersion: 'UE_5.6' }), []);

  assert.deepEqual(errorsOf('InstallFabListing', { assetFormat: 'glb' }), ['listingId is required']);
  assert.deepEqual(errorsOf('InstallFabListing', { listingId: IDS.listing }), ['assetFormat is required']);
  assert.deepEqual(errorsOf('InstallFabListing', {}), ['listingId is required', 'assetFormat is required']);
  assert.deepEqual(errorsOf('InstallFabListing', { listingId: '', assetFormat: '' }), ['listingId is required', 'assetFormat is required']);
  assert.match(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'obj' })[0], /assetFormat must be one of unreal-engine, glb/);
  assert.match(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'GLB' })[0], /assetFormat must be one of/, 'case-sensitive, as IsInstallableFormat');
  assert.match(errorsOf('InstallFabListing', { listingId: `${IDS.listing}/..`, assetFormat: 'glb' })[0], /safe identifier/);
  assert.deepEqual(INSTALLABLE_FORMATS, ['unreal-engine', 'glb', 'gltf', 'fbx', 'converted-files', 'metahuman']);
});

test('InstallFabListing for unreal-engine needs engineVersion and distributionMethod, and takes no fileId', () => {
  const without = (key) => { const a = { ...UE_INSTALL }; delete a[key]; return a; };
  assert.match(errorsOf('InstallFabListing', without('engineVersion'))[0], /engineVersion is required for unreal-engine/);
  assert.match(errorsOf('InstallFabListing', without('distributionMethod'))[0], /distributionMethod is required for unreal-engine/);
  assert.match(errorsOf('InstallFabListing', { ...UE_INSTALL, distributionMethod: 'complete_project' })[0], /one of asset_pack, code_plugin/);
  assert.match(errorsOf('InstallFabListing', { ...UE_INSTALL, fileId: IDS.file1 })[0], /fileId does not apply to unreal-engine/);
  for (const bad of ['5.6', 'UE_5', 'UE_05.6', 'UE_5.6.1', 'UE_5.0EA', 'ue_5.6']) {
    assert.match(errorsOf('InstallFabListing', { ...UE_INSTALL, engineVersion: bad })[0], /UE_<major>\.<minor>/, bad);
  }
  assert.equal(isEngineVersion('UE_5.10'), true);
  // An installOptions entry for glb can carry an engineVersion (FTJ:679-682); passed through unchanged, it is accepted.
  assert.deepEqual(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'glb', engineVersion: 'UE_5.6' }), []);
  assert.match(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'glb', engineVersion: '5.6' })[0], /UE_<major>\.<minor>/);
  assert.match(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'fbx', distributionMethod: 'asset_pack' })[0], /applies only to unreal-engine/);
  assert.match(errorsOf('InstallFabListing', { listingId: IDS.listing, assetFormat: 'fbx', fileId: 'a..b' })[0], /fileId must be a safe identifier/);
});

const requests = () => [
  { tool: 'search_fab_my_library', args: { keywords: 'crate' } },
  { tool: 'InstallFabListing', args: { ...UE_INSTALL, title: 'Synthetic listing one' } },
  { tool: 'install_fab_listing', args: { listingId: IDS.listing2, assetFormat: 'fbx', fileId: IDS.file1 } },
  { tool: 'fab_sign_in', args: {} },
  { tool: 'FabSignIn' },
  { tool: 'GetFabListingDetails', args: { listingId: IDS.listing } },
];

test('a dry run lists the reads that would run, never an install or sign-in by name or alias, and records what would install', () => {
  for (const options of [{ dryRun: true }, {}, { dryRun: 'false' }, { dryRun: 0 }, undefined]) {
    const plan = planCalls(requests(), options);
    assert.equal(plan.dryRun, true, JSON.stringify(options));
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.calls.map((c) => c.tool), ['SearchFabMyLibrary', 'GetFabListingDetails']);
    assert.equal(plan.calls.some((c) => /install|sign/i.test(`${c.tool} ${c.alias} ${c.input}`)), false);
    assert.deepEqual(plan.wouldInstall, [
      { index: 1, tool: 'InstallFabListing', alias: 'install_fab_listing', listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.6', distributionMethod: 'asset_pack', hasTitle: true },
      { index: 2, tool: 'InstallFabListing', alias: 'install_fab_listing', listingId: IDS.listing2, assetFormat: 'fbx', fileId: IDS.file1, hasTitle: false },
    ]);
    assert.deepEqual(plan.suppressed.map((s) => [s.index, s.tool]), [[3, 'FabSignIn'], [4, 'FabSignIn']]);
    assert.match(plan.suppressed[0].reason, /opens the system browser/);
  }
});

test('only an explicit dryRun false plans the install and sign-in calls, in request order, with their JSON input', () => {
  const plan = planCalls(requests(), { dryRun: false });
  assert.equal(plan.dryRun, false);
  assert.deepEqual(plan.calls.map((c) => [c.index, c.tool]), [[0, 'SearchFabMyLibrary'], [1, 'InstallFabListing'], [2, 'InstallFabListing'], [3, 'FabSignIn'], [4, 'FabSignIn'], [5, 'GetFabListingDetails']]);
  assert.deepEqual(plan.wouldInstall, []);
  assert.equal(plan.calls[1].toolset, TOOLSET);
  assert.deepEqual(JSON.parse(plan.calls[1].input), { ...UE_INSTALL, title: 'Synthetic listing one' });
  assert.equal(plan.calls[3].input, '{}');
});

test('a request that throws when read is refused, not thrown, and the rest of the plan still validates', () => {
  const hostile = [
    { tool: { toString() { throw new Error('boom'); } } },
    { tool: 'SearchFabListings', args: { get keywords() { throw new Error('getter'); } } },
    { tool: 'SearchFabListings', args: { keywords: 'rock', count: 10n } },
  ];
  for (const request of hostile) {
    const plan = planCalls([{ tool: 'SearchFabListings', args: {} }, request], { dryRun: false });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.calls.map((c) => c.index), [0]);
    assert.equal(plan.refused[0].index, 1);
  }
});

test('a refused request is never planned and makes the plan not ok, dry or live', () => {
  for (const dryRun of [true, false]) {
    const plan = planCalls([{ tool: 'InstallFabListing', args: { listingId: IDS.listing } }, { tool: 'SearchFabListings', args: {} }, 'junk'], { dryRun });
    assert.equal(plan.ok, false);
    assert.deepEqual(plan.calls.map((c) => c.tool), ['SearchFabListings']);
    assert.deepEqual(plan.wouldInstall, []);
    assert.deepEqual(plan.refused.map((r) => [r.index, r.requested, r.errors[0]]), [[0, 'InstallFabListing', 'assetFormat is required'], [2, null, `unknown tool undefined; use one of ${TOOL_NAMES.join(', ')} (or its snake_case alias)`]]);
  }
  assert.equal(planCalls('nope').ok, false);
});

test('decodeResult decodes returnValue twice on both routes and agrees between them', () => {
  const py = decodeResult(pythonOk(listingsPage()));
  const mcp = decodeResult(mcpOk(listingsPage()));
  assert.equal(py.route, 'python');
  assert.equal(mcp.route, 'mcp');
  for (const d of [py, mcp]) {
    assert.equal(d.complete, true);
    assert.equal(d.error, null);
    assert.deepEqual(d.value, listingsPage());
    assert.equal(d.problem, null);
  }
  assert.equal(py.text, wrap(listingsPage()));
  assert.deepEqual(decodeResult({ is_complete: true, error: '', value: wrap(signInStarted()) }).value, signInStarted());
});

test('decodeResult never yields a value for a pending, empty, failed or malformed result', () => {
  const cases = [
    [pythonPending(), 'not complete'],
    [{ complete: 'yes', error: '', value: wrap({}) }, 'not complete'],
    [{ complete: true, error: '', value: '' }, 'empty'],
    [{ complete: true, error: '', value: 'not json' }, 'value is not JSON'],
    [{ complete: true, error: '', value: JSON.stringify({ query: 'x', results: [] }) }, 'value has no returnValue string'],
    [{ complete: true, error: '', value: JSON.stringify({ returnValue: { query: 'x' } }) }, 'value has no returnValue string'],
    [{ complete: true, error: '', value: JSON.stringify({ returnValue: '{bad' }) }, 'returnValue is not JSON'],
    [{ complete: true, error: '', value: JSON.stringify({ returnValue: '[1,2]' }) }, 'returnValue is not a JSON object'],
    [{ complete: true, error: '', value: JSON.stringify({ returnValue: 'null' }) }, 'returnValue is not a JSON object'],
    [{ complete: true, error: '', value: JSON.stringify({ returnValue: '"ok"' }) }, 'returnValue is not a JSON object'],
    [{ complete: true, error: 7, value: wrap({}) }, 'error is not a string'],
    [{ content: [] }, 'MCP result has no text content'],
    [{ content: [{ type: 'text', text: wrap({}) }, { type: 'text', text: wrap({}) }] }, 'MCP result has more than one text item'],
    [{ content: [{ type: 'text', text: JSON.stringify({ query: 'x', results: [] }) }] }, 'value has no returnValue string'],
    // isError must be a boolean: a truthy non-boolean is malformed, so a valid page beside it is never taken as success.
    ...['true', 1, 'yes', {}].map((isError) => [{ content: [{ type: 'text', text: wrap({ query: 'x', results: [] }) }], isError }, 'isError is not a boolean']),
    [{ status: 'browser-opened' }, 'unrecognised result shape'],
    [null, 'no result'],
    ['{"returnValue":"{}"}', 'result is not an object'],
  ];
  for (const [raw, problem] of cases) {
    const d = decodeResult(raw);
    assert.equal(d.value, null, JSON.stringify(raw));
    assert.equal(d.problem, problem, JSON.stringify(raw));
  }
  const failed = decodeResult(mcpError('Not signed in to Fab. Use fab_sign_in to sign in, then try again.'));
  assert.deepEqual([failed.complete, failed.error, failed.value], [true, 'Not signed in to Fab. Use fab_sign_in to sign in, then try again.', null]);
});

test('a well-formed success classifies by tool: ok for reads, the install and sign-in statuses for the others', () => {
  for (const make of [pythonOk, mcpOk]) {
    assert.equal(stateOf('SearchFabListings', make(listingsPage())), 'ok');
    assert.equal(stateOf('search_fab_sellers', make(sellersPage())), 'ok');
    assert.equal(stateOf('SearchFabMyLibrary', make(libraryPage())), 'ok');
    assert.equal(stateOf('GetFabListingDetails', make(listingDetail())), 'ok');
    assert.equal(stateOf('InstallFabListing', make(installStarted())), 'install-started');
    assert.equal(stateOf('InstallFabListing', make(installStarted('plugin'))), 'install-started');
    assert.equal(stateOf('InstallFabListing', make(installAlreadyRunning())), 'already-in-progress');
    assert.equal(stateOf('InstallFabListing', make(installChooseFile())), 'choose-file');
    assert.equal(stateOf('fab_sign_in', make(signInStarted())), 'sign-in-browser-opened');
  }
});

test('a success value of the wrong shape for its tool is malformed, never ok', () => {
  const cases = [
    ['SearchFabListings', { query: 'x', listings: [] }],
    ['SearchFabListings', { query: 'x', results: [1] }],
    ['SearchFabListings', { query: 'x', results: [], nextCursor: 3 }],
    ['SearchFabListings', { results: [] }],
    ['GetFabListingDetails', { title: 'Synthetic listing one' }],
    ['InstallFabListing', { ...installStarted(), status: 'installed' }],
    ['InstallFabListing', { ...installStarted(), status: undefined }],
    ['InstallFabListing', listingsPage()],
    ['InstallFabListing', { ...installChooseFile(), files: [] }],
    ['InstallFabListing', { ...installChooseFile(), files: [{ fileName: 'x.fbx' }] }],
    ['FabSignIn', { status: 'signed-in' }],
    ['FabSignIn', listingDetail()],
    ['NoSuchTool', listingsPage()],
  ];
  for (const [tool, value] of cases) assert.equal(stateOf(tool, pythonOk(value)), 'malformed', `${tool} ${JSON.stringify(value)}`);
  assert.equal(classify('SearchFabListings', null), 'malformed');
  assert.equal(stateOf('SearchFabListings', { complete: true, error: '', value: 'not json' }), 'malformed');
  assert.equal(stateOf('SearchFabListings', { content: [] }), 'malformed');
  assert.equal(stateOf('SearchFabListings', pythonPending()), 'incomplete');
  assert.equal(stateOf('SearchFabListings', { complete: true, error: '', value: '' }), 'incomplete');
  assert.equal(stateOf('SearchFabListings', { status: 'browser-opened' }), 'malformed');
  assert.equal(stateOf('SearchFabListings', 'text'), 'malformed');
  assert.equal(stateOf('SearchFabListings', undefined), 'incomplete');
});

test('every engine error string classifies to its state on both routes', () => {
  for (const [state, text, source] of ENGINE_ERRORS) {
    assert.equal(classifyError(text), state, `${source}: ${text}`);
    assert.equal(stateOf('InstallFabListing', pythonError(text)), state, `python ${source}`);
    assert.equal(stateOf('InstallFabListing', mcpError(text)), state, `mcp ${source}`);
  }
});

test('look-alike strings keep their own state: anchored matching, no substring bleed', () => {
  for (const [state, text, why] of LOOKALIKE_ERRORS) assert.equal(classifyError(text), state, why);
  assert.equal(classifyError(''), 'unknown-error');
  assert.equal(classifyError(undefined), 'unknown-error');
});

test('the matcher table is anchored and cites a source for every entry', () => {
  assert.ok(ERROR_MATCHER_TABLE.length > 50);
  for (const m of ERROR_MATCHER_TABLE) {
    assert.ok(['exact', 'prefix', 'suffix', 'regex'].includes(m.kind), m.text);
    assert.ok(STATES.includes(m.state), m.state);
    assert.match(m.cite, /^(FT|FTJ|FCC|FCP|TR\/|MCP )/, m.text);
    if (m.kind === 'regex') assert.match(m.text, /^\/\^/, `regex is anchored at the start: ${m.text}`);
  }
  // Suffix matchers run last, so server text appended after a fixed prefix cannot reach one first.
  const kinds = ERROR_MATCHER_TABLE.map((m) => m.kind);
  assert.ok(kinds.lastIndexOf('exact') < kinds.indexOf('suffix') && kinds.lastIndexOf('prefix') < kinds.indexOf('suffix') && kinds.lastIndexOf('regex') < kinds.indexOf('suffix'));
});

test('every state in the closed set is reachable, and only ok is success', () => {
  const reached = new Set(ENGINE_ERRORS.map(([state]) => state));
  for (const [state] of LOOKALIKE_ERRORS) reached.add(state);
  for (const [tool, value] of [['SearchFabListings', listingsPage()], ['InstallFabListing', installStarted()], ['InstallFabListing', installAlreadyRunning()], ['InstallFabListing', installChooseFile()], ['FabSignIn', signInStarted()]]) {
    reached.add(stateOf(tool, pythonOk(value)));
  }
  reached.add(stateOf('SearchFabListings', pythonPending()));
  reached.add(stateOf('SearchFabListings', { complete: true, error: '', value: 'x' }));
  reached.add(makeRecord({ tool: 'InstallFabListing', args: UE_INSTALL, dryRun: true }).state);
  assert.deepEqual([...reached].sort(), [...STATES].sort());

  assert.deepEqual(STATES.filter(isSuccess), ['ok']);
  for (const state of ['install-started', 'already-in-progress', 'choose-file', 'sign-in-browser-opened', 'not-run', 'malformed', 'incomplete', 'unknown-error']) {
    assert.equal(isSuccess(state), false, state);
  }
  assert.equal(isSuccess('OK'), false);
  assert.equal(isSuccess(undefined), false);
});

test('a record has a fixed key order, survives JSON, and carries tool, alias, arguments, completion, error, result and state', () => {
  const KEYS = ['toolset', 'tool', 'alias', 'requested', 'arguments', 'dryRun', 'startedAt', 'finishedAt', 'route', 'complete', 'error', 'result', 'problem', 'state', 'success'];
  const ok = makeRecord({ tool: 'search_fab_listings', args: { keywords: 'crate' }, raw: pythonOk(listingsPage()), startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z' });
  assert.deepEqual(Object.keys(ok), KEYS);
  assert.deepEqual(JSON.parse(JSON.stringify(ok)), ok);
  assert.deepEqual([ok.toolset, ok.tool, ok.alias, ok.requested], [TOOLSET, 'SearchFabListings', 'search_fab_listings', 'search_fab_listings']);
  assert.deepEqual([ok.route, ok.complete, ok.error, ok.state, ok.success, ok.dryRun], ['python', true, null, 'ok', true, false]);
  assert.deepEqual(ok.result, listingsPage());

  const failed = makeRecord({ tool: 'InstallFabListing', args: UE_INSTALL, raw: mcpError("You don't appear to own a license to this listing, or it cannot be downloaded in that format.") });
  assert.deepEqual(Object.keys(failed), KEYS);
  assert.deepEqual([failed.route, failed.complete, failed.state, failed.success, failed.result], ['mcp', true, 'not-owned', false, null]);
  assert.match(failed.error, /^You don't appear to own/);

  const started = makeRecord({ tool: 'InstallFabListing', args: UE_INSTALL, raw: pythonOk(installStarted()) });
  assert.deepEqual([started.state, started.success], ['install-started', false]);

  const pending = makeRecord({ tool: 'SearchFabListings', args: {}, raw: pythonPending() });
  assert.deepEqual([pending.complete, pending.state, pending.success, pending.problem], [false, 'incomplete', false, 'not complete']);

  const dry = makeRecord({ tool: 'install_fab_listing', args: UE_INSTALL, dryRun: true });
  assert.deepEqual(Object.keys(dry), KEYS);
  assert.deepEqual([dry.dryRun, dry.route, dry.complete, dry.error, dry.result, dry.state, dry.success], [true, null, false, null, null, 'not-run', false]);
});

test('the page summary keeps ids, counts and cursor presence, and no seller-written text', () => {
  const listings = summarizeSearchPage(listingsPage());
  assert.deepEqual(listings, {
    resultCount: 3, listingIds: [IDS.listing, IDS.listing2, IDS.listing3], sellerIds: [], hasNextCursor: true,
    listingTypes: { '3d-model': 2, material: 1 }, installable: 0, notInstallable: 0,
  });
  const library = summarizeSearchPage(libraryPage());
  assert.deepEqual([library.resultCount, library.hasNextCursor, library.installable, library.notInstallable], [2, false, 1, 1]);
  assert.deepEqual(library.listingTypes, { '3d-model': 1, 'game-template': 1 });
  const sellers = summarizeSearchPage(sellersPage());
  assert.deepEqual([sellers.listingIds, sellers.sellerIds], [[], [IDS.seller]]);

  for (const summary of [listings, library, sellers]) {
    const json = JSON.stringify(summary);
    for (const text of SELLER_TEXT) assert.equal(json.includes(text), false, `${text} leaked into ${json}`);
    assert.equal(/title|seller"|description|fabUrl|https?:|notInstallableReason/.test(json), false, json);
  }
  assert.equal(summarizeSearchPage(listingDetail()), null);
  assert.equal(summarizeSearchPage({ query: 'x', results: 'none' }), null);
  assert.equal(summarizeSearchPage(null), null);
});

// fab_driver.py, the editor-side adapter, run by the system Python against a stand-in `unreal` module (the pattern of
// examples/unreal/metahuman/mh-probe.test.mjs): the stand-in only records execute_tool calls, console commands and log lines and
// answers each call with an engine-shaped result (complete, error, value) that the test hands it. No editor, no Fab, no network.
// The adapter enforces its rules on its own, so these plans are stamped the way anyone can stamp a plan: the digest is public.
const ADAPTER = join(import.meta.dirname, 'fab_driver.py');
const ADAPTER_HARNESS = String.raw`
import json, os, runpy, sys, types
cfg = json.loads(sys.argv[1])
for k in [k for k in os.environ if k.upper().startswith("FAB_DRIVER_")]:
    del os.environ[k]
os.environ.update(cfg["env"])
calls, console, logs, ticks = [], [], [], []
class Result:
    def __init__(self, answer):
        self._answer = answer
    @property
    def is_complete(self):
        if self._answer.get("mode") == "raise-on-poll": raise RuntimeError("result raised when polled")
        return self._answer.get("mode") != "pending"
    def get_editor_property(self, name):
        return self._answer.get(name, "")
class ToolsetRegistry:
    @staticmethod
    def is_available(): return True
    @staticmethod
    def is_toolset_registered(name): return name == "FabToolset.FabToolset"
    @staticmethod
    def get_all_toolset_json_schemas(): return json.dumps([{"name": "FabToolset.FabToolset", "version": "1.0", "tools": [{"name": n} for n in cfg["six"]]}])
    @staticmethod
    def execute_tool(toolset, tool, arguments):
        calls.append({"toolset": toolset, "tool": tool, "arguments": arguments})
        answer = cfg["answers"].get(tool, {})
        if answer.get("mode") == "raise": raise RuntimeError("execute_tool raised")
        if answer.get("mode") == "none": return None
        return Result(answer)
class SystemLibrary:
    @staticmethod
    def get_engine_version(): return "stand-in"
    @staticmethod
    def get_project_directory(): return cfg["project"]
    @staticmethod
    def execute_console_command(world, command): console.append(command)
unreal = types.ModuleType("unreal")
unreal.ToolsetRegistry, unreal.SystemLibrary = ToolsetRegistry, SystemLibrary
unreal.register_slate_post_tick_callback = lambda fn: ticks.append(fn) or len(ticks)
unreal.unregister_slate_post_tick_callback = lambda handle: ticks.clear()
unreal.log = lambda m: logs.append(m)
unreal.log_warning = lambda m: logs.append(m)
unreal.log_error = lambda m: logs.append(m)
sys.modules["unreal"] = unreal
runpy.run_path(cfg["script"], run_name="__fab_driver__")
for _ in range(2000):
    if not ticks: break
    ticks[0](0.5)
report = json.load(open(cfg["env"]["FAB_DRIVER_REPORT"], encoding="utf-8")) if os.path.exists(cfg["env"]["FAB_DRIVER_REPORT"]) else None
print(json.dumps({"calls": calls, "quit": "QUIT_EDITOR" in console, "tickLeft": bool(ticks), "report": report}))
`;

/**
 * The system Python 3 for these tests: on Windows (`win32`), `python` first (the standard install name, avoiding the Windows
 * Store `python3` App Execution Alias, which can hang under `spawnSync` without a timeout), then `python3`; elsewhere `python3`
 * first (the POSIX name, PEP 394; GitHub's ubuntu-latest images ship it and may have no `python`), then `python`. A candidate
 * counts only when it runs within 5 s and reports major version 3. null when neither does: the tests then skip, saying so.
 */
const PYTHON = (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']).find((cmd) => {
  const r = spawnSync(cmd, ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  return r.status === 0 && r.stdout.trim() === '3';
}) ?? null;

/** Runs fab_driver.py on `plan` (an object, or raw text) under the stand-in; null when no Python 3 is on the PATH (PYTHON). */
function runAdapter(plan, { answers = {}, env = {} } = {}) {
  if (!PYTHON) return null;
  const dir = mkdtempSync(join(tmpdir(), 'fab-adapter-test-'));
  try {
    const planPath = join(dir, 'plan.json');
    if (plan !== undefined) writeFileSync(planPath, typeof plan === 'string' ? plan : JSON.stringify(plan));
    const cfg = {
      script: ADAPTER, project: dir, six: TOOL_NAMES, answers,
      env: { FAB_DRIVER_PLAN: planPath, FAB_DRIVER_REPORT: join(dir, 'out', 'report.json'), ...env },
    };
    const result = spawnSync(PYTHON, ['-I', '-B', '-c', ADAPTER_HARNESS, JSON.stringify(cfg)], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const NO_PYTHON = 'neither python3 nor python on the PATH runs Python 3: the fab_driver.py rules were not exercised';
const answer = (value, extra = {}) => ({ error: '', value: wrap(value), ...extra });
const READ_ANSWERS = { SearchFabListings: answer({ ...listingsPage(), nextCursor: 'synthetic-cursor' }), SearchFabSellers: answer(sellersPage()) };
/** A plan stamped by hand: what anyone who can write the plan file can do. */
const forged = (calls, extra = {}) => ({
  schema: PLAN_SCHEMA, toolset: TOOLSET, dryRun: false, allowedTools: [...new Set(calls.map((c) => c.tool))], calls,
  validation: { by: VALIDATED_BY, ok: true, refused: 0, digest: planDigest(calls) }, ...extra,
});
const step = (index, tool, args, more = {}) => ({ index, tool, args, input: JSON.stringify(args), ...more });
const refusedRun = (r, pattern, label) => {
  assert.equal(r.calls.length, 0, `${label}: nothing executed`);
  assert.equal(r.quit, true, `${label}: the editor quits`);
  assert.equal(r.report.editorStaysOpen, false, label);
  assert.match(r.report.refused ?? '', pattern, label);
  assert.equal(r.report.error, undefined, `${label}: refused, not an exception`);
};

test('adapter: the plans Node builds run as planned (probe, CLI proof, an alias-requested install) and the editor quits after reads', (t) => {
  const probe = runAdapter(buildProbePlan(probeRequests({ keywords: 'rock', count: 3 })).plan, { answers: READ_ANSWERS });
  if (!probe) return t.skip(NO_PYTHON);
  assert.deepEqual(probe.calls.map((c) => [c.toolset, c.tool, JSON.parse(c.arguments)]), [
    [TOOLSET, 'SearchFabListings', { keywords: 'rock', count: 3 }], [TOOLSET, 'SearchFabListings', { keywords: 'rock', count: 3, cursor: 'synthetic-cursor' }]]);
  assert.deepEqual([probe.quit, probe.report.editorStaysOpen, probe.report.refused, probe.report.calls.length], [true, false, undefined, 2]);
  const cli = runAdapter(buildStampedPlan([{ tool: 'SearchFabListings', args: { keywords: 'rock', count: 2 } }, { tool: 'SearchFabSellers', args: { sellerName: 'Two Words', count: 2 } }]).plan,
    { answers: READ_ANSWERS });
  assert.deepEqual(cli.calls.map((c) => c.tool), ['SearchFabListings', 'SearchFabSellers']);
  assert.equal(cli.quit, true);
  const alias = runAdapter(buildStampedPlan([{ tool: 'install_fab_listing', args: { listingId: IDS.listing, assetFormat: 'glb' } }]).plan,
    { answers: { InstallFabListing: answer(installStarted()) } });
  assert.deepEqual(alias.calls.map((c) => [c.tool, JSON.parse(c.arguments)]), [['InstallFabListing', { listingId: IDS.listing, assetFormat: 'glb' }]]);
});

test('adapter: an unreadable plan, or JSON that is not a plan object, is refused with a report and the editor quits', (t) => {
  const missing = runAdapter(undefined);
  if (!missing) return t.skip(NO_PYTHON);
  refusedRun(missing, /no readable plan/, 'no plan file');
  refusedRun(runAdapter('{not json'), /no readable plan/, 'not JSON');
  for (const text of ['null', '[]', '5', '"plan"']) refusedRun(runAdapter(text), /not a fab driver plan/, text);
});

test('adapter: tool names must be one of the six exactly, on its own allowlist and the plan\'s', (t) => {
  const install = { listingId: IDS.listing, assetFormat: 'glb' };
  const first = runAdapter(forged([step(0, 'installfablisting', {})]));
  if (!first) return t.skip(NO_PYTHON);
  refusedRun(first, /not one of the six tools/, 'lower case');
  for (const tool of ['INSTALLFABLISTING', 'install_fab_listing', `${TOOLSET}.InstallFabListing`, 'fabsignin', 'SomethingElse']) {
    refusedRun(runAdapter(forged([step(0, tool, install)])), /not one of the six tools/, tool);
    // Even with a plan allowlist of exactly the six, the call's own name must match one of them exactly.
    refusedRun(runAdapter(forged([step(0, tool, install)], { allowedTools: TOOL_NAMES })), /not one of the six tools, exactly as named/, `${tool} (six allowed)`);
  }
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {})], { allowedTools: ['SearchFabListings', 'installfablisting'] })), /allowedTools names/, 'unknown allowedTools entry');
  refusedRun(runAdapter(forged([step(0, 'InstallFabListing', install)], { allowedTools: ['SearchFabListings'] })), /not in allowedTools/, 'off the plan allowlist');
});

test('adapter: InstallFabListing needs a safe-identifier listingId and an exact installable assetFormat, both strings', (t) => {
  const first = runAdapter(forged([step(0, 'InstallFabListing', { listingId: true, assetFormat: 1 })]));
  if (!first) return t.skip(NO_PYTHON);
  refusedRun(first, /safe identifier/, 'non-string values');
  for (const listingId of ['../..', ' ', '', '.a', 'a.', 'a..b', 'a/b', 'a b', 7, null]) {
    refusedRun(runAdapter(forged([step(0, 'InstallFabListing', { listingId, assetFormat: 'glb' })])), /safe identifier/, JSON.stringify(listingId));
  }
  refusedRun(runAdapter(forged([step(0, 'InstallFabListing', { assetFormat: 'glb' })])), /safe identifier/, 'no listingId');
  for (const assetFormat of ['GLB', ' glb', ' ', '', 'obj', 1, null]) {
    refusedRun(runAdapter(forged([step(0, 'InstallFabListing', { listingId: IDS.listing, assetFormat })])), /assetFormat from unreal-engine, glb, gltf, fbx, converted-files, metahuman/, JSON.stringify(assetFormat));
  }
  refusedRun(runAdapter(forged([step(0, 'InstallFabListing', { listingId: IDS.listing })])), /assetFormat/, 'no assetFormat');
  // A trailing newline is not part of an identifier or a format: Python's $ would match before it, \Z does not.
  refusedRun(runAdapter(forged([step(0, 'InstallFabListing', { listingId: `${IDS.listing}\n`, assetFormat: 'glb' })])), /safe identifier/, 'listingId with a trailing newline');
  refusedRun(runAdapter(forged([step(0, 'InstallFabListing', { listingId: IDS.listing, assetFormat: 'glb\n' })])), /assetFormat from/, 'assetFormat with a trailing newline');
  refusedRun(runAdapter(forged([step(0, 'InstallFabListing\n', { listingId: IDS.listing, assetFormat: 'glb' })], { allowedTools: TOOL_NAMES })), /not one of the six tools/, 'tool name with a trailing newline');
});

test('adapter: the plan must say dryRun false, match its digest and number its calls in order', (t) => {
  const calls = [step(0, 'SearchFabListings', { keywords: 'rock' })];
  const ok = runAdapter(forged(calls), { answers: READ_ANSWERS });
  if (!ok) return t.skip(NO_PYTHON);
  assert.deepEqual([ok.calls.length, ok.report.refused], [1, undefined], 'the forged plan itself runs: each case below changes one fact');
  for (const dryRun of [true, 'false', 0, null, '']) refusedRun(runAdapter(forged(calls, { dryRun })), /dry run/, `dryRun ${JSON.stringify(dryRun)}`);
  const { dryRun, ...noDryRun } = forged(calls);
  assert.equal(dryRun, false);
  refusedRun(runAdapter(noDryRun), /dry run/, 'dryRun missing');
  const stamped = forged(calls);
  refusedRun(runAdapter({ ...stamped, validation: { ...stamped.validation, digest: planDigest([step(0, 'SearchFabListings', { keywords: 'rocks' })]) } }), /do not match its validation digest/, 'digest of other calls');
  refusedRun(runAdapter({ ...stamped, validation: { ...stamped.validation, digest: stamped.validation.digest.toUpperCase() } }), /do not match its validation digest/, 'digest in another case');
  // The digest covers tool, input and cursorFrom: a call changed after stamping no longer matches.
  refusedRun(runAdapter({ ...stamped, calls: [{ ...calls[0], input: '{"keywords":"rocks"}', args: { keywords: 'rocks' } }] }), /do not match its validation digest/, 'input changed after stamping');
  for (const index of [1, '0', true, null, 0.5]) refusedRun(runAdapter(forged([{ ...calls[0], index }])), /index is/, `index ${JSON.stringify(index)}`);
  const { index, ...noIndex } = calls[0];
  assert.equal(index, 0);
  refusedRun(runAdapter(forged([noIndex])), /index is None, expected 0/, 'index missing');
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}), step(0, 'SearchFabListings', {})])), /call 1: index is 0, expected 1/, 'a repeated index');
});

test('adapter: the arguments sent are the digest-covered input, as written', (t) => {
  // input and args are equal type-strictly but list their keys in different orders: what execute_tool receives follows input.
  const r = runAdapter(forged([{ index: 0, tool: 'SearchFabListings', args: { count: 2, keywords: 'rock' }, input: '{"keywords":"rock","count":2}' }]), { answers: READ_ANSWERS });
  if (!r) return t.skip(NO_PYTHON);
  assert.equal(r.report.refused, undefined);
  assert.deepEqual(r.calls.map((c) => Object.keys(JSON.parse(c.arguments))), [['keywords', 'count']]);
  assert.deepEqual(Object.keys(r.report.calls[0].args), ['keywords', 'count']);
});

test('adapter: cursorFrom names an earlier call of the same paged tool, without a cursor of its own; arguments compare type-strictly', (t) => {
  const first = runAdapter(forged([step(0, 'SearchFabListings', {}), step(1, 'SearchFabSellers', { sellerName: 'abc' }, { cursorFrom: 0 })]));
  if (!first) return t.skip(NO_PYTHON);
  refusedRun(first, /same paged tool/, 'across tools');
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}), step(1, 'InstallFabListing', { listingId: IDS.listing, assetFormat: 'glb' }, { cursorFrom: 0 })])), /same paged tool/, 'onto an install');
  refusedRun(runAdapter(forged([step(0, 'GetFabListingDetails', { listingId: IDS.listing }), step(1, 'GetFabListingDetails', { listingId: IDS.listing }, { cursorFrom: 0 })])), /same paged tool/, 'unpaged tool');
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}), step(1, 'SearchFabListings', { cursor: 'mine' }, { cursorFrom: 0 })])), /must not also pass cursor/, 'cursor and cursorFrom');
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}, { cursorFrom: 0 })])), /earlier call/, 'self');
  // Booleans are ints in Python: at these positions 0 <= False < 1 and 0 <= True < 2 hold, so only the type check refuses them.
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}), step(1, 'SearchFabListings', {}, { cursorFrom: false })])), /earlier call/, 'false at 1');
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}), step(1, 'SearchFabListings', {}), step(2, 'SearchFabListings', {}, { cursorFrom: true })])), /earlier call/, 'true at 2');
  refusedRun(runAdapter(forged([step(0, 'SearchFabListings', {}), step(1, 'SearchFabListings', {}, { cursorFrom: 0.5 })])), /earlier call/, 'a fraction');
  refusedRun(runAdapter(forged([{ index: 0, tool: 'SearchFabListings', args: { bFreeOnly: true }, input: '{"bFreeOnly":1}' }])), /input and args differ/, '1 is not true');
  refusedRun(runAdapter(forged([{ index: 0, tool: 'SearchFabListings', args: { count: 2 }, input: '{"count":2.5}' }])), /input and args differ/, 'number values');
});

test('adapter: the editor stays open only once an install was handed off or is still pending; a refused or raising install quits', (t) => {
  const plan = buildStampedPlan([{ tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat: 'glb' } }]).plan;
  const started = runAdapter(plan, { answers: { InstallFabListing: answer(installStarted()) } });
  if (!started) return t.skip(NO_PYTHON);
  assert.deepEqual([started.quit, started.report.editorStaysOpen, started.report.calls[0].complete], [false, true, true]);
  const running = runAdapter(plan, { answers: { InstallFabListing: answer(installAlreadyRunning()) } });
  assert.deepEqual([running.quit, running.report.editorStaysOpen], [false, true]);
  const pending = runAdapter(plan, { answers: { InstallFabListing: { mode: 'pending' } }, env: { FAB_DRIVER_CALL_TIMEOUT: '2' } });
  assert.deepEqual([pending.quit, pending.report.editorStaysOpen, pending.report.calls[0].timedOut], [false, true, true]);
  const refusedByEngine = runAdapter(plan, { answers: { InstallFabListing: { error: 'listingId must be copied unchanged from a search result.', value: '' } } });
  assert.deepEqual([refusedByEngine.quit, refusedByEngine.report.editorStaysOpen, refusedByEngine.calls.length], [true, false, 1]);
  const choose = runAdapter(plan, { answers: { InstallFabListing: answer(installChooseFile()) } });
  assert.deepEqual([choose.quit, choose.report.editorStaysOpen], [true, false], 'choose-file starts nothing');
  const raised = runAdapter(plan, { answers: { InstallFabListing: { mode: 'raise' } } });
  assert.deepEqual([raised.quit, raised.report.editorStaysOpen, raised.tickLeft], [true, false, false]);
  assert.match(raised.report.error, /execute_tool raised/);
  const none = runAdapter(plan, { answers: { InstallFabListing: { mode: 'none' } } });
  assert.deepEqual([none.quit, none.report.editorStaysOpen, none.report.calls[0].noResult], [true, false, true]);
  // A read-only plan quits after its last call.
  const reads = runAdapter(buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]).plan, { answers: READ_ANSWERS });
  assert.deepEqual([reads.quit, reads.report.editorStaysOpen], [true, false]);
  // An exception while an install is still pending: it may have handed a download to the editor already, so the editor stays open.
  const pendingRaise = runAdapter(plan, { answers: { InstallFabListing: { mode: 'raise-on-poll' } } });
  assert.deepEqual([pendingRaise.quit, pendingRaise.report.editorStaysOpen, pendingRaise.tickLeft, pendingRaise.calls.length], [false, true, false, 1]);
  assert.match(pendingRaise.report.error, /result raised when polled/);
  // The same exception while a read is pending quits.
  const readRaise = runAdapter(buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]).plan, { answers: { SearchFabListings: { mode: 'raise-on-poll' } } });
  assert.deepEqual([readRaise.quit, readRaise.report.editorStaysOpen], [true, false]);
  assert.match(readRaise.report.error, /result raised when polled/);
});

test('adapter: only FAB_DRIVER_KEEP_OPEN=1 keeps the editor open by hand; any other value quits', (t) => {
  const plan = buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]).plan;
  const kept = runAdapter(plan, { answers: READ_ANSWERS, env: { FAB_DRIVER_KEEP_OPEN: '1' } });
  if (!kept) return t.skip(NO_PYTHON);
  assert.deepEqual([kept.quit, kept.report.editorStaysOpen], [false, true]);
  for (const value of ['0', '', 'true', 'yes', ' 1', '1 ', '01', 'TRUE']) {
    const r = runAdapter(plan, { answers: READ_ANSWERS, env: { FAB_DRIVER_KEEP_OPEN: value } });
    assert.deepEqual([r.quit, r.report.editorStaysOpen], [true, false], JSON.stringify(value));
  }
});
