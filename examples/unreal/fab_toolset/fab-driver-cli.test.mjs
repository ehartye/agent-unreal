// node --test examples/unreal/fab_toolset/fab-driver-cli.test.mjs  (no Unreal, no network, no dependencies)
// The pure parts of fab_driver.mjs, and the CLI itself at its boundary for everything that stops before an editor would start:
// the dry run, a refused request, a project without the required plugins and a missing engine. Fixtures live in unique OS-temp
// folders; the engine path given is always one that does not exist, so nothing can launch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOL_NAMES } from './fab-driver-checks.mjs';
import { IDS, SELLER_TEXT, installStarted, listingsPage, sellersPage, wrap } from './fab-driver-fixtures.mjs';
import { buildStampedPlan } from './fab-driver-plan.mjs';
import { runtimeTools } from './fab-probe-checks.mjs';
import {
  CLI_RECEIPT_SCHEMA, EXIT, buildCliReceipt, checkProject, dryRunOutput, keepsEditorOpen, ownArgText, parseCliArgs, redactCliArgs,
  runExitCode, runRecords,
} from './fab-driver-cli-checks.mjs';

const CLI = join(import.meta.dirname, 'fab_driver.mjs');
const INSTALL = { listingId: IDS.listing, assetFormat: 'glb' };
const tempDir = (t) => { const d = mkdtempSync(join(tmpdir(), 'fab-driver-cli-test-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
const uprojectWith = (dir, plugins) => {
  const p = join(dir, 'Caller.uproject');
  writeFileSync(p, JSON.stringify({ FileVersion: 3, Modules: [], Plugins: plugins.map(([Name, Enabled]) => ({ Name, Enabled })) }));
  return p;
};

test('parseCliArgs pairs each --args with its --call and defaults missing arguments to {}', () => {
  const r = parseCliArgs(['--call', 'SearchFabListings', '--args', '{"keywords":"rock","count":2}', '--call', 'FabSignIn', '--execute', '--engine', 'E', '--project', 'P.uproject', '--timeout', '90']);
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual(r.requests, [{ tool: 'SearchFabListings', args: { keywords: 'rock', count: 2 } }, { tool: 'FabSignIn', args: {} }]);
  assert.deepEqual([r.options.execute, r.options.engine, r.options.project, r.options.timeout, r.options.callTimeout], [true, 'E', 'P.uproject', 90, 60]);
  assert.equal(parseCliArgs(['--call', 'SearchFabListings']).options.execute, false, 'dry run by default');
});

test('parseCliArgs refuses stray, malformed or incomplete command lines', () => {
  const errs = (argv) => parseCliArgs(argv).errors.join(' | ');
  assert.match(errs([]), /at least one --call/);
  assert.match(errs(['--args', '{}', '--call', 'SearchFabListings']), /--args must follow its --call/);
  assert.match(errs(['--call', 'SearchFabListings', '--args', '{nope']), /not JSON/);
  assert.match(errs(['--call', 'SearchFabListings', '--args', '{}', '--args', '{}']), /--args must follow its --call/);
  assert.match(errs(['--call', 'SearchFabListings', '--bogus']), /unknown argument "--bogus"/);
  assert.match(errs(['--call']), /--call needs a value/);
  assert.match(errs(['--call', 'SearchFabListings', '--timeout', '0']), /positive number/);
  assert.match(errs(['--call', 'SearchFabListings', '--execute']), /--execute needs --engine.*\| --execute needs --project/);
  // JSON that is not an object is passed on, for validateCall to refuse in its own words.
  assert.deepEqual(parseCliArgs(['--call', 'SearchFabListings', '--args', '[1]']).requests[0].args, [1]);
});

test('the dry run reports the validated plan: reads that would run, installs that would happen, sign-in suppressed, nothing launched', () => {
  const out = dryRunOutput([{ tool: 'SearchFabListings', args: { keywords: 'rock' } }, { tool: 'InstallFabListing', args: INSTALL }, { tool: 'fab_sign_in', args: {} }]);
  assert.deepEqual([out.mode, out.launched, out.ok, out.dryRun, out.exitCode], ['dry-run', false, true, true, EXIT.ok]);
  assert.deepEqual(out.calls.map((c) => c.tool), ['SearchFabListings']);
  assert.deepEqual(out.wouldInstall, [{ index: 1, tool: 'InstallFabListing', alias: 'install_fab_listing', listingId: IDS.listing, assetFormat: 'glb', hasTitle: false }]);
  assert.deepEqual(out.suppressed.map((x) => x.tool), ['FabSignIn']);
  const bad = dryRunOutput([{ tool: 'InstallFabListing', args: { listingId: IDS.listing } }]);
  assert.deepEqual([bad.ok, bad.exitCode], [false, EXIT.refused]);
});

test('checkProject needs PythonScriptPlugin and ToolsetRegistry enabled and Fab not disabled, ignoring name case', () => {
  const text = (plugins) => JSON.stringify({ Plugins: plugins.map(([Name, Enabled]) => ({ Name, Enabled })) });
  assert.deepEqual(checkProject(text([['PythonScriptPlugin', true], ['toolsetregistry', true]])), { ok: true, errors: [], plugins: { PythonScriptPlugin: true, ToolsetRegistry: true, Fab: true } });
  assert.equal(checkProject(`\uFEFF${text([['PythonScriptPlugin', true], ['ToolsetRegistry', true]])}`).ok, true, 'a BOM is allowed');
  const missing = checkProject(text([['PythonScriptPlugin', true]]));
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(' '), /does not enable ToolsetRegistry.*never edits your \.uproject/);
  assert.equal(checkProject(text([['PythonScriptPlugin', true], ['ToolsetRegistry', false]])).ok, false);
  assert.match(checkProject(text([['PythonScriptPlugin', true], ['ToolsetRegistry', true], ['Fab', false]])).errors[0], /disables Fab/);
  assert.match(checkProject('{}').errors.join(' '), /PythonScriptPlugin.*ToolsetRegistry/);
  assert.match(checkProject('not json').errors[0], /not JSON/);
  assert.match(checkProject('[]').errors[0], /not a JSON object/);
});

test('only a plan with InstallFabListing keeps the editor open', () => {
  assert.equal(keepsEditorOpen(buildStampedPlan([{ tool: 'SearchFabListings', args: {} }, { tool: 'FabSignIn', args: {} }]).plan), false);
  assert.equal(keepsEditorOpen(buildStampedPlan([{ tool: 'SearchFabListings', args: {} }, { tool: 'install_fab_listing', args: INSTALL }]).plan), true);
  assert.equal(keepsEditorOpen(null), false);
});

test('the stamped plan admits all six tools for the general driver and still refuses an invalid request', () => {
  const r = buildStampedPlan(TOOL_NAMES.map((tool) => ({ tool, args: tool === 'InstallFabListing' ? INSTALL : tool === 'GetFabListingDetails' ? { listingId: IDS.listing } : tool === 'SearchFabSellers' ? { sellerName: 'Synthetic' } : {} })));
  assert.equal(r.ok, true, JSON.stringify(r.refused));
  assert.deepEqual(r.plan.allowedTools, TOOL_NAMES);
  assert.deepEqual(r.plan.calls.map((c) => c.tool), TOOL_NAMES);
  assert.equal(buildStampedPlan([{ tool: 'SearchFabListings', args: { count: 99 } }]).ok, false);
});

test('records follow the plan; exit 0 only when every record is ok, and install-started exits 1 by design', () => {
  const { plan } = buildStampedPlan([{ tool: 'SearchFabListings', args: { keywords: 'rock' } }, { tool: 'InstallFabListing', args: INSTALL }]);
  const raw = (index, value, extra = {}) => ({ index, tool: plan.calls[index].tool, args: plan.calls[index].args, complete: true, error: '', value: wrap(value), ...extra });
  const report = { calls: [raw(0, listingsPage()), raw(1, installStarted())] };
  const records = runRecords(plan, report);
  assert.deepEqual(records.map((r) => r.state), ['ok', 'install-started']);
  assert.equal(runExitCode({ report, records }), EXIT.notAllOk);
  const readsOnly = { plan: buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]).plan };
  const okRecords = runRecords(readsOnly.plan, { calls: [raw(0, listingsPage())] });
  assert.equal(runExitCode({ report: { calls: [] }, records: okRecords }), EXIT.ok);
  assert.equal(runExitCode({ report: { refused: 'x' }, records: okRecords }), EXIT.notAllOk);
  assert.equal(runExitCode({ report: { error: 'Traceback' }, records: okRecords }), EXIT.notAllOk);
  assert.equal(runExitCode({ report: undefined, records: okRecords }), EXIT.notAllOk);
  assert.equal(runExitCode({ report: {}, records: [] }), EXIT.notAllOk);
  // A call the report does not hold (no report, a crash, a timeout) is incomplete, never ok.
  assert.deepEqual(runRecords(plan, undefined).map((r) => r.state), ['incomplete', 'incomplete']);
  assert.deepEqual(runRecords(plan, { calls: [raw(0, listingsPage()), { index: 1, tool: 'InstallFabListing', complete: false, error: '', value: '', timedOut: true }] }).map((r) => r.state), ['ok', 'incomplete']);
});

test('the receipt keeps states and page structure, redacts seller names and cursors, and carries no result or seller text', () => {
  const requests = [{ tool: 'SearchFabListings', args: { keywords: 'rock', count: 2 } }, { tool: 'SearchFabSellers', args: { sellerName: 'Synthetic Seller', count: 2 } }];
  const { plan } = buildStampedPlan(requests);
  const raw = (index, value) => ({ index, tool: plan.calls[index].tool, args: plan.calls[index].args, complete: true, error: '', value: wrap(value), startedAt: '2026-12-13T00:00:00.000Z', finishedAt: '2026-12-13T00:00:00.700Z' });
  const records = runRecords(plan, { calls: [raw(0, listingsPage()), raw(1, sellersPage())] });
  const home = ['C:', 'Users', 'someone'].join('\\');
  const run = { exitCode: 0, planDigest: plan.validation.digest, editor: { launched: true, exit: 0, seconds: 20, timedOut: false, staysOpen: false },
    adapter: { engineVersion: '5.8', isToolsetRegistered: true, schemaToolNames: [], error: `${home}\\x` }, engineInfo: { buildVersion: '5.8', fabVersion: '0.0.23' }, records };
  const receipt = buildCliReceipt({ run, dryRuns: [{ request: [{ tool: 'InstallFabListing', args: INSTALL }], output: dryRunOutput([{ tool: 'InstallFabListing', args: INSTALL }]) }], meta: { date: '2026-12-13' } });
  assert.equal(receipt.schema, CLI_RECEIPT_SCHEMA);
  assert.deepEqual(receipt.execute.records.map((r) => [r.tool, r.state, r.success, r.seconds]), [['SearchFabListings', 'ok', true, 0.7], ['SearchFabSellers', 'ok', true, 0.7]]);
  assert.deepEqual(receipt.execute.records[1].arguments, { sellerName: { present: true, length: 'Synthetic Seller'.length }, count: 2 });
  assert.deepEqual(receipt.execute.records[1].page.sellerIds, [IDS.seller]);
  assert.equal(receipt.execute.adapter.raisedError, true);
  assert.deepEqual(receipt.dryRuns[0].wouldInstall.map((w) => [w.listingId, w.assetFormat]), [[IDS.listing, 'glb']]);
  assert.equal(receipt.dryRuns[0].launched, false);
  const text = JSON.stringify(receipt);
  for (const t of [...SELLER_TEXT, 'fab.com', '"result"', '"title"', 'someone']) assert.ok(!text.includes(t), t);
  assert.deepEqual(redactCliArgs({ cursor: '', keywords: 'k' }), { cursor: { present: false }, keywords: 'k' });
  assert.deepEqual(ownArgText(requests), ['rock']);
});

test('the CLI dry run prints the plan, launches nothing and needs no engine or project', (t) => {
  const dir = tempDir(t);
  const report = join(dir, 'dry.json');
  const r = cli(['--call', 'InstallFabListing', '--args', JSON.stringify(INSTALL), '--call', 'SearchFabListings', '--args', '{"keywords":"rock"}', '--report', report,
    '--engine', join(dir, 'no-engine'), '--project', join(dir, 'none.uproject')]);
  assert.equal(r.status, EXIT.ok, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.mode, out.launched, out.dryRun], ['dry-run', false, true]);
  assert.deepEqual(out.wouldInstall.map((w) => w.listingId), [IDS.listing]);
  assert.deepEqual(out.calls.map((c) => c.tool), ['SearchFabListings']);
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), out);
  assert.match(r.stderr, /nothing launched/);
});

test('the CLI refuses before launch: a refused request, a project without the plugins, a missing project or engine', (t) => {
  const dir = tempDir(t);
  const engine = join(dir, 'no-engine');
  const good = uprojectWith(dir, [['PythonScriptPlugin', true], ['ToolsetRegistry', true]]);
  const refusedRun = (args, pattern) => {
    const r = cli([...args, '--execute', '--engine', engine]);
    assert.equal(r.status, EXIT.refused, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([out.launched, out.exitCode], [false, EXIT.refused]);
    assert.match(r.stderr, pattern);
    return out;
  };
  refusedRun(['--call', 'InstallFabListing', '--args', JSON.stringify({ listingId: IDS.listing }), '--project', good], /assetFormat is required/);
  refusedRun(['--call', 'GetFabListingDetails', '--args', '{"listingId":"a..b"}', '--project', good], /safe identifier/);
  const lacking = join(mkdtempSync(join(dir, 'p-')), 'Lacking.uproject');
  writeFileSync(lacking, JSON.stringify({ FileVersion: 3, Plugins: [{ Name: 'PythonScriptPlugin', Enabled: true }] }));
  const before = readFileSync(lacking, 'utf8');
  const out = refusedRun(['--call', 'SearchFabListings', '--project', lacking], /does not enable ToolsetRegistry/);
  assert.equal(out.precondition.plugins.ToolsetRegistry, false);
  assert.equal(readFileSync(lacking, 'utf8'), before, 'the caller\'s .uproject is never edited');
  refusedRun(['--call', 'SearchFabListings', '--project', join(dir, 'missing.uproject')], /no \.uproject/);
  refusedRun(['--call', 'SearchFabListings', '--project', good], /not found: .*UnrealEditor\.exe/);
  assert.equal(existsSync(engine), false);
  const usage = cli(['--execute', '--call', 'SearchFabListings']);
  assert.equal(usage.status, EXIT.refused);
  assert.match(usage.stderr, /--execute needs --engine/);
});

test('the committed CLI receipt shows the native run: both no-sign-in searches recorded, and the install dry run launched nothing', () => {
  const text = readFileSync(join(import.meta.dirname, 'fab-driver-cli-receipt.json'), 'utf8');
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text), 'ASCII only');
  assert.ok(!/[A-Za-z]:[\\/]+Users[\\/]/i.test(text), 'no home-directory paths');
  assert.ok(!/fab\.com|https?:/i.test(text), 'no urls');
  assert.ok(!/"(title|seller|sellerName|description|fabUrl|profileUrl|thumbnailUrl|result)"\s*:\s*"/.test(text), 'no seller text fields');
  const r = JSON.parse(text);
  assert.equal(r.schema, CLI_RECEIPT_SCHEMA);
  assert.equal(r.execute.editor.launched, true);
  assert.equal(r.execute.editor.timedOut, false);
  assert.equal(r.execute.editor.staysOpen, false);
  assert.equal(r.execute.adapter.reportWritten, true);
  assert.equal(r.execute.adapter.refused, null);
  assert.equal(r.execute.adapter.registered, true);
  assert.equal(runtimeTools(r.execute.adapter.toolNamesAtRuntime).sameSix, true);
  assert.deepEqual(r.execute.records.map((x) => x.tool), ['SearchFabListings', 'SearchFabSellers']);
  for (const x of r.execute.records) {
    assert.equal(x.complete, true, x.tool);
    assert.equal(x.success, x.state === 'ok', x.tool);
  }
  assert.equal(r.execute.records[0].state, 'ok');
  assert.ok(r.execute.records[0].page.resultCount >= 1);
  assert.deepEqual(r.execute.records[1].arguments.sellerName, { present: true, length: 'Epic Games'.length });
  assert.equal(r.execute.exitCode, r.execute.records.every((x) => x.success) ? 0 : 1);
  const [dry] = r.dryRuns;
  assert.deepEqual([dry.launched, dry.ok, dry.dryRun, dry.exitCode, dry.calls.length], [false, true, true, 0, 0]);
  assert.deepEqual(dry.wouldInstall.map((w) => [w.tool, w.listingId, w.assetFormat]), [['InstallFabListing', '00000000-0000-0000-0000-000000000001', 'glb']]);
  assert.equal(r.cleanup.projectRemoved, true);
  assert.equal(r.cleanup.leftoverProcesses, 0);
});
