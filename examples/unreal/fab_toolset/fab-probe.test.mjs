// node --test examples/unreal/fab_toolset/fab-probe.test.mjs  (no Unreal, no network, no dependencies)
// The pure parts of fab_probe.mjs and the plan contract fab_driver.py enforces, on synthetic payloads from fab-driver-fixtures.mjs,
// and the committed receipt of the native run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_NAMES, TOOLSET } from './fab-driver-checks.mjs';
import { IDS, SELLER_TEXT, installChooseFile, listingsPage, sellersPage, wrap } from './fab-driver-fixtures.mjs';
import {
  PLUGINS, PROBE_ALLOWLIST, VALIDATED_BY, buildProbePlan, buildReceipt, cursorChain, launchArgs, leakedSellerText, planDigest,
  probeRequests, projectFile, receiptCall, redactArgs, runtimeTools, sellerStrings, sellerTextIn,
} from './fab-probe-checks.mjs';

const CURSOR = 'synthetic-cursor-0123456789';
const SIX = TOOL_NAMES.map((n) => `${TOOLSET}.${n}`);
const page1 = () => ({ ...listingsPage(), nextCursor: CURSOR });
const page2 = () => ({ query: 'rock', results: [{ listingId: '00000000-0000-0000-0000-000000000009', title: 'Synthetic listing nine', seller: 'Synthetic Seller', listingType: 'material' }] });
const call = (index, value, extra = {}) => ({
  index, tool: 'SearchFabListings', args: { keywords: 'rock', count: 3 }, complete: true, error: '', value: wrap(value),
  startedAt: '2026-12-13T00:00:00.000Z', finishedAt: '2026-12-13T00:00:01.500Z', ...extra,
});
const goodReport = () => ({
  engineVersion: '5.8.4-0+UE5', pythonVersion: '3.11.8 (synthetic)', isToolsetRegistered: true, registryAvailable: true, schemaToolsetVersion: '1.0',
  schemaToolNames: SIX, planDigest: 'x',
  calls: [call(0, page1()), call(1, page2(), { cursorFrom: 0, args: { keywords: 'rock', count: 3, cursor: CURSOR } })],
});

test('the allowlist admits only SearchFabListings and refuses sign-in, install, library and details, by name or alias', () => {
  assert.deepEqual([...PROBE_ALLOWLIST], ['SearchFabListings']);
  for (const tool of ['FabSignIn', 'fab_sign_in', 'InstallFabListing', 'install_fab_listing', 'SearchFabMyLibrary', 'GetFabListingDetails', 'FabToolset.FabToolset.FabSignIn', 'SearchFabSellers']) {
    const args = tool.toLowerCase().includes('install') ? { listingId: IDS.listing, assetFormat: 'glb' } : tool.toLowerCase().includes('details') ? { listingId: IDS.listing } : {};
    const r = buildProbePlan([{ tool: 'SearchFabListings', args: { keywords: 'rock' } }, { tool, args }]);
    assert.equal(r.ok, false, tool);
    assert.equal(r.plan, null, tool);
    assert.match(r.refused.map((x) => x.errors.join(' ')).join(' '), /not on the probe allowlist/, tool);
  }
});

test('the probe plan executes (dryRun false), carries the validation stamp and digest, and chains page 2 to page 1', () => {
  const r = buildProbePlan(probeRequests({ keywords: 'rock', count: 3 }));
  assert.equal(r.ok, true);
  const { plan } = r;
  assert.equal(plan.dryRun, false);
  assert.equal(plan.toolset, TOOLSET);
  assert.deepEqual(plan.allowedTools, ['SearchFabListings']);
  assert.deepEqual(plan.validation, { by: VALIDATED_BY, ok: true, refused: 0, digest: planDigest(plan.calls) });
  assert.deepEqual(plan.calls.map((c) => [c.index, c.tool, c.input, c.cursorFrom]), [
    [0, 'SearchFabListings', '{"keywords":"rock","count":3}', undefined], [1, 'SearchFabListings', '{"keywords":"rock","count":3}', 0]]);
  // The digest moves with any call change, so a hand-edited plan fails fab_driver.py's check.
  assert.notEqual(planDigest([{ ...plan.calls[0], input: '{"keywords":"rocks","count":3}' }, plan.calls[1]]), plan.validation.digest);
});

test('a bad request, a bad cursorFrom or a cursor alongside cursorFrom refuses the whole plan', () => {
  assert.equal(buildProbePlan([{ tool: 'SearchFabListings', args: { count: 30 } }]).ok, false);
  assert.equal(buildProbePlan([]).ok, false);
  assert.equal(buildProbePlan([{ tool: 'SearchFabListings', args: {}, cursorFrom: 0 }]).ok, false);
  assert.equal(buildProbePlan([{ tool: 'SearchFabListings', args: {} }, { tool: 'SearchFabListings', args: {}, cursorFrom: 5 }]).ok, false);
  const both = buildProbePlan([{ tool: 'SearchFabListings', args: {} }, { tool: 'SearchFabListings', args: { cursor: 'c' }, cursorFrom: 0 }]);
  assert.match(both.refused[0].errors[0], /must not also pass cursor/);
});

test('launch arguments use the editor tick route and refuse a script path -ExecCmds would split', () => {
  const a = launchArgs({ uproject: 'C:/t/P.uproject', script: 'C:\\r\\fab_driver.py', log: 'C:/l/e.log' });
  assert.deepEqual(a.slice(0, 3), ['C:/t/P.uproject', '-ExecCmds=py C:/r/fab_driver.py', '-abslog=C:/l/e.log']);
  for (const f of ['-RenderOffScreen', '-unattended', '-nosplash', '-nosound']) assert.ok(a.includes(f), f);
  assert.ok(!a.some((x) => /pythonscript/i.test(x)));
  assert.throws(() => launchArgs({ uproject: 'p', script: 'C:/My Dir/fab_driver.py', log: 'l' }), /spaces or commas/);
  assert.throws(() => launchArgs({ uproject: 'p', script: 'C:/a,b/fab_driver.py', log: 'l' }), /spaces or commas/);
});

test('the scratch project has no modules and enables the four plugins, Fab explicitly', () => {
  const p = projectFile();
  assert.deepEqual(p.Modules, []);
  assert.deepEqual(p.Plugins, PLUGINS.map((Name) => ({ Name, Enabled: true })));
  assert.ok(PLUGINS.includes('Fab') && PLUGINS.includes('ToolsetRegistry'));
});

test('cursors are redacted to presence and length', () => {
  assert.deepEqual(redactArgs({ keywords: 'rock', cursor: CURSOR }), { keywords: 'rock', cursor: { present: true, length: CURSOR.length } });
  assert.deepEqual(redactArgs({ keywords: 'rock' }), { keywords: 'rock' });
});

test('the cursor chain holds only when page 2 sent exactly page 1\'s nextCursor', () => {
  const [link] = cursorChain(goodReport());
  assert.equal(link.matches, true);
  assert.equal(link.sourceHadCursor, true);
  assert.ok(!('sha256Prefix' in link) && !JSON.stringify(link).includes(CURSOR));
  const wrong = goodReport();
  wrong.calls[1].args.cursor = 'another-cursor';
  assert.equal(cursorChain(wrong)[0].matches, false);
  const none = goodReport();
  const { nextCursor, ...last } = listingsPage();
  none.calls[0].value = wrap(last);
  assert.equal(cursorChain(none)[0].sourceHadCursor, false);
  assert.equal(cursorChain(none)[0].matches, false);
});

test('a receipt call keeps state and structure, never the page or its seller text', () => {
  const c = receiptCall(goodReport().calls[1]);
  assert.equal(c.state, 'ok');
  assert.equal(c.success, true);
  assert.equal(c.executedArgsValid, true);
  assert.deepEqual(c.arguments.cursor, { present: true, length: CURSOR.length });
  assert.deepEqual(Object.keys(c.page), ['resultCount', 'listingIds', 'hasNextCursor', 'listingTypes']);
  assert.equal(c.seconds, 1.5);
  assert.ok(!('result' in c));
  const failed = receiptCall({ ...goodReport().calls[0], error: 'Could not reach Fab. Check your network connection.', value: '' });
  assert.equal(failed.state, 'unreachable');
  assert.equal(failed.success, false);
  const skipped = receiptCall({ index: 1, tool: 'SearchFabListings', args: { keywords: 'rock' }, cursorFrom: 0, skipped: 'step 0 returned no nextCursor' });
  assert.equal(skipped.state, 'not-run');
  assert.equal(skipped.executed, false);
});

test('a timed-out call is incomplete, not success', () => {
  const c = receiptCall({ index: 0, tool: 'SearchFabListings', args: {}, complete: false, error: '', value: '', timedOut: true });
  assert.equal(c.state, 'incomplete');
  assert.equal(c.timedOut, true);
});

test('runtime tool names must be exactly the six, as the engine reports them', () => {
  assert.equal(runtimeTools(SIX).sameSix, true);
  assert.equal(runtimeTools(SIX.slice(0, 5)).sameSix, false);
  assert.equal(runtimeTools([...SIX, `${TOOLSET}.Extra`]).sameSix, false);
  assert.equal(runtimeTools(undefined).sameSix, false);
});

test('the receipt passes AC2 on a good report, carries no seller text or cursor, and fails on each missing fact', () => {
  const report = goodReport();
  const receipt = buildReceipt({ report, meta: { date: '2026-12-13', launch: [['C:', 'Users', 'someone', 'x.uproject'].join('/')] }, replacements: [] });
  assert.deepEqual(receipt.ac2, { pass: true, reasons: [] });
  const text = JSON.stringify(receipt);
  for (const t of SELLER_TEXT) assert.ok(!text.includes(t), t);
  assert.ok(!text.includes(CURSOR));
  assert.ok(!text.includes('fab.com'));
  assert.ok(!text.includes('someone') && text.includes('<home>/x.uproject'), 'home paths become <home>');
  assert.deepEqual(leakedSellerText(text, report), []);
  assert.deepEqual(leakedSellerText(`${text} Synthetic Seller`, report), ['Synthetic Seller']);
  assert.equal(receipt.pages.sharedListingIds, 0);
  const fails = (mutate, pattern) => {
    const r = goodReport();
    mutate(r);
    const v = buildReceipt({ report: r }).ac2;
    assert.equal(v.pass, false);
    assert.match(v.reasons.join('; '), pattern);
  };
  fails((r) => { r.isToolsetRegistered = false; }, /not registered/);
  fails((r) => { r.schemaToolNames = SIX.slice(1); }, /not the six/);
  fails((r) => { r.calls[1].args.cursor = 'x'; }, /nextCursor/);
  fails((r) => { r.calls[1].error = 'Fab is not responding correctly. Try again shortly.'; }, /server-error/);
  fails((r) => { r.calls.pop(); }, /expected 2/);
  fails((r) => { r.calls[1].value = r.calls[0].value; }, /repeated 3 of page 1's listings/);
  // Page 2 must hold at least one listing and share none with page 1, even when the cursor chain holds.
  fails((r) => { r.calls[1].value = wrap({ query: 'rock', results: [] }); }, /page 2 returned no listings/);
  fails((r) => { r.calls[1].value = wrap({ query: 'rock', results: [{ listingId: IDS.listing, listingType: '3d-model' }, { listingId: '00000000-0000-0000-0000-000000000009' }] }); },
    /repeated 1 of page 1's listings/);
  fails((r) => { r.refused = 'the plan is a dry run'; }, /refused/);
  // Page 1 must hold listings, each with an id: two pages of id-less results would otherwise pass the overlap check.
  fails((r) => { r.calls[0].value = wrap({ query: 'rock', results: [], nextCursor: CURSOR }); }, /page 1 returned no listings/);
  fails((r) => {
    const idless = { query: 'rock', results: [{ listingType: 'material' }, { listingType: 'material' }] };
    r.calls[0].value = wrap({ ...idless, nextCursor: CURSOR });
    r.calls[1].value = wrap(idless);
  }, /page 1: 2 of 2 results carry no listingId; page 2: 2 of 2 results carry no listingId/);
  assert.equal(buildReceipt({ report: undefined }).ac2.pass, false);
});

test('every string in the probe receipt is sanitised and ASCII: arguments, listing ids and types, meta', () => {
  const home = ['C:', 'Users', 'someone'].join('\\');
  const report = goodReport();
  for (const c of report.calls) c.args.keywords = `${home}\\rock`;
  report.calls[0].value = wrap({ query: 'rock', nextCursor: CURSOR, results: [{ listingId: `id-${home}`, listingType: 'mat\u00e9rial' }, { listingId: 'na\u00efve\u202e' }] });
  const receipt = buildReceipt({ report, meta: { date: '2026-12-13', fabVersion: `${home}\\Fab`, cleanup: { note: `${home}/x` } } });
  const text = JSON.stringify(receipt);
  assert.ok(!/someone/i.test(text), text);
  assert.ok(/^[\x20-\x7e]*$/.test(text), 'ASCII only');
  assert.equal(receipt.calls[0].arguments.keywords, '<home>\\rock');
  assert.deepEqual(receipt.calls[0].page.listingIds, ['id-<home>', 'na?ve?']);
  assert.deepEqual(receipt.calls[0].page.listingTypes, { 'mat?rial': 1 });
  assert.equal(receipt.fab.version, '<home>\\Fab');
});

test('seller text covers seller pages, file names and links, and leaves out ids, statuses and the caller\'s own text', () => {
  const found = sellerTextIn([sellersPage(), installChooseFile(), listingsPage()]);
  for (const t of ['Synthetic Seller', 'https://www.fab.com/sellers/Synthetic', 'synthetic_low.fbx', 'synthetic_high.fbx', 'Synthetic listing one', 'synthetic-category']) {
    assert.ok(found.includes(t), t);
  }
  for (const t of [IDS.seller, IDS.listing, 'trader', 'choose-file', 'fbx']) assert.ok(!found.includes(t), t);
  assert.ok(!sellerTextIn([sellersPage()], { exclude: ['synthetic seller'] }).includes('Synthetic Seller'));
  // Anything nested under a seller-text field counts, even in a shape the engine does not write.
  assert.deepEqual(sellerTextIn([{ results: [{ listingId: IDS.listing, seller: { name: 'Nested Seller', links: ['https://x.invalid/s'] } }] }]).sort(), ['Nested Seller', 'https://x.invalid/s']);
  const report = { calls: [{ index: 0, tool: 'SearchFabSellers', args: { sellerName: 'Synthetic' }, complete: true, error: '', value: wrap(sellersPage()) }] };
  assert.deepEqual(sellerStrings(report).sort(), ['Synthetic Seller', 'https://www.fab.com/sellers/Synthetic'].sort());
});

test('the committed receipt shows AC2: registered, six runtime tools, two chained searches, sanitised and ASCII', () => {
  const text = readFileSync(join(import.meta.dirname, 'fab-toolset-probe-receipt.json'), 'utf8');
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text), 'ASCII only');
  assert.ok(!/[A-Za-z]:[\\/]+Users[\\/]/i.test(text), 'no home-directory paths');
  assert.ok(!/fab\.com|https?:/i.test(text), 'no urls');
  assert.ok(!/"(title|seller|sellerName|description|fabUrl|result)"\s*:/.test(text), 'no page fields');
  const r = JSON.parse(text);
  assert.equal(r.date, '2026-12-13');
  assert.equal(r.route, 'python-toolset-registry');
  assert.equal(r.toolset.registered, true);
  assert.equal(r.toolset.resolveToSixTools, true);
  assert.deepEqual(runtimeTools(r.toolset.toolNamesAtRuntime).sameSix, true);
  assert.equal(r.calls.length, 2);
  for (const c of r.calls) {
    assert.equal(c.tool, 'SearchFabListings');
    assert.equal(c.success, true);
    assert.equal(c.state, 'ok');
    assert.ok(!c.arguments.cursor || (c.arguments.cursor.present === true && Number.isInteger(c.arguments.cursor.length)));
  }
  assert.equal(r.calls[0].page.hasNextCursor, true);
  assert.equal(r.calls[1].cursorFromStep, 0);
  assert.equal(r.cursorChain[0].matches, true);
  assert.ok(!/sha256|hash/i.test(JSON.stringify(r.cursorChain)), 'no cursor hash');
  assert.notDeepEqual(r.calls[1].page.listingIds, r.calls[0].page.listingIds);
  assert.equal(r.pages.sharedListingIds, 0);
  assert.deepEqual(r.allowlist, ['SearchFabListings']);
  assert.equal(r.ac2.pass, true);
  assert.equal(r.cleanup.leftoverProcesses, 0);
  assert.equal(r.cleanup.projectRemoved, true);
});
