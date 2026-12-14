// node --test examples/unreal/fab_toolset/fab-driver-cli.test.mjs  (no Unreal, no network, no dependencies)
// The pure parts of fab_driver.mjs, and the CLI itself at its boundary for everything that stops before an editor would start:
// the dry run, a refused request, a project without the required plugins and a missing engine. Fixtures live in unique OS-temp
// folders; the engine path given is always one that does not exist, so nothing can launch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath, { join } from 'node:path';
import { TOOL_NAMES } from './fab-driver-checks.mjs';
import { IDS, SELLER_TEXT, installStarted, listingsPage, sellersPage, wrap } from './fab-driver-fixtures.mjs';
import { buildStampedPlan, editorEnv } from './fab-driver-plan.mjs';
import { runtimeTools } from './fab-probe-checks.mjs';
import {
  CLI_RECEIPT_SCHEMA, DRY_RUN_SCHEMA, EXIT, RUN_SCHEMA, buildCliReceipt, canonicalPath, checkProject, dryRunOutput, expectsEditorOpen, keepsEditorOpen,
  outputPathFormProblem, outputPathProblem, ownArgText, parseCliArgs, readbackBefore, redactCliArgs, runExitCode, runRecords,
} from './fab-driver-cli-checks.mjs';
import { SNAPSHOT_SCHEMA, snapshotProblems } from './fab-readback-checks.mjs';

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

test('checkProject counts only a literal Enabled true, refuses a plugin listed twice, and honours platform and target lists', () => {
  const base = [{ Name: 'PythonScriptPlugin', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: true }];
  const check = (...extra) => checkProject(JSON.stringify({ Plugins: [...base, ...extra] }));
  // Fab: any entry whose Enabled is not literally true disables it; no entry leaves it on by default.
  for (const Enabled of [0, 'false', null, 'true', 1]) {
    const r = check({ Name: 'Fab', Enabled });
    assert.equal(r.ok, false, JSON.stringify(Enabled));
    assert.equal(r.plugins.Fab, false);
    assert.match(r.errors[0], /disables Fab/);
  }
  assert.equal(check({ Name: 'Fab' }).ok, false, 'an entry without Enabled');
  assert.equal(check().plugins.Fab, true);
  // A required plugin with a non-boolean Enabled is not enabled.
  assert.equal(checkProject(JSON.stringify({ Plugins: [{ Name: 'PythonScriptPlugin', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: 'true' }] })).ok, false);
  // Listed twice (names compare ignoring case): ambiguous, refused whichever entry comes first.
  const dup = check({ Name: 'toolsetregistry', Enabled: false });
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(' '), /lists ToolsetRegistry 2 times; which entry applies is ambiguous/);
  assert.match(check({ Name: 'Fab', Enabled: true }, { Name: 'FAB', Enabled: true }).errors.join(' '), /lists Fab 2 times/);
  // Platform and target lists, as FPluginReferenceDescriptor reads them (the deprecated names too).
  const withLists = (lists) => checkProject(JSON.stringify({ Plugins: [base[0], { ...base[1], ...lists }] }));
  for (const lists of [{ PlatformDenyList: ['Win64'] }, { BlacklistPlatforms: ['Win64'] }, { PlatformAllowList: ['Linux'] }, { HasExplicitPlatforms: true },
    { TargetAllowList: ['Game'] }, { TargetDenyList: ['Editor'] }, { WhitelistTargets: ['Program'] }]) {
    const r = withLists(lists);
    assert.equal(r.ok, false, JSON.stringify(lists));
    assert.match(r.errors[0], /does not enable ToolsetRegistry for the Win64 editor/, JSON.stringify(lists));
  }
  for (const lists of [{ PlatformAllowList: ['Win64'] }, { PlatformDenyList: ['Linux'] }, { TargetAllowList: ['Editor'] }, { HasExplicitPlatforms: true, PlatformAllowList: ['Win64'] }]) {
    assert.equal(withLists(lists).ok, true, JSON.stringify(lists));
  }
  assert.match(check({ Name: 'Fab', Enabled: true, PlatformDenyList: ['Win64'] }).errors[0], /disables Fab \(its platform deny list names Win64\)/);
});

test('checkProject compares platform names and field names ignoring case, as the engine does, and target names exactly', () => {
  const base = [{ Name: 'PythonScriptPlugin', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: true }];
  const withLists = (lists) => checkProject(JSON.stringify({ Plugins: [base[0], { ...base[1], ...lists }] }));
  // TArray<FString>::Contains uses FString ==, which ignores case: "win64" in a deny list turns the plugin off for Win64.
  for (const lists of [{ PlatformDenyList: ['win64'] }, { BlacklistPlatforms: ['WIN64'] }, { PlatformAllowList: ['linux'] }, { platformdenylist: ['Win64'] },
    { Enabled: false, enabled: true }]) {
    assert.equal(withLists(lists).ok, false, JSON.stringify(lists));
  }
  for (const lists of [{ PlatformAllowList: ['win64'] }, { WhitelistPlatforms: ['WIN64'] }, { hasexplicitplatforms: true, platformallowlist: ['wIN64'] }]) {
    assert.equal(withLists(lists).ok, true, JSON.stringify(lists));
  }
  // Fab disabled through a lower-case key, or a lower-case platform name, is still disabled.
  const fab = (entry) => checkProject(JSON.stringify({ Plugins: [...base, { Name: 'Fab', ...entry }] }));
  assert.match(fab({ Enabled: true, PlatformDenyList: ['win64'] }).errors.join(' '), /disables Fab \(its platform deny list names Win64\)/);
  assert.match(fab({ enabled: false }).errors.join(' '), /disables Fab/);
  assert.equal(fab({ enabled: true }).ok, true);
  // Required plugins found under lower-case keys.
  assert.equal(checkProject(JSON.stringify({ plugins: [{ name: 'PythonScriptPlugin', enabled: true }, { NAME: 'ToolsetRegistry', ENABLED: true }] })).ok, true);
  // Targets parse with a case-sensitive Strcmp in the engine: only "Editor" names the editor target.
  assert.equal(withLists({ TargetAllowList: ['editor'] }).ok, false, 'an allow list holding no exact "Editor" leaves the editor out (refused, fail closed)');
  assert.equal(withLists({ TargetDenyList: ['editor'] }).ok, true, 'a deny list without an exact "Editor" does not name the editor');
});

test('checkProject: with DisableEnginePluginsByDefault, Fab must be listed and enabled explicitly', () => {
  const base = [{ Name: 'PythonScriptPlugin', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: true }];
  const project = (extra, ...plugins) => checkProject(JSON.stringify({ ...extra, Plugins: [...base, ...plugins] }));
  for (const extra of [{ DisableEnginePluginsByDefault: true }, { disableenginepluginsbydefault: true }, { DisableEnginePluginsByDefault: 1 }, { DisableEnginePluginsByDefault: 'true' }]) {
    const r = project(extra);
    assert.equal(r.ok, false, JSON.stringify(extra));
    assert.equal(r.plugins.Fab, false, JSON.stringify(extra));
    assert.match(r.errors.join(' '), /sets DisableEnginePluginsByDefault, so Fab is off unless listed; add \{ "Name": "Fab", "Enabled": true \}/, JSON.stringify(extra));
    assert.deepEqual(project(extra, { Name: 'Fab', Enabled: true }), { ok: true, errors: [], plugins: { PythonScriptPlugin: true, ToolsetRegistry: true, Fab: true } }, JSON.stringify(extra));
    assert.match(project(extra, { Name: 'Fab', Enabled: false }).errors.join(' '), /disables Fab/);
  }
  for (const extra of [{}, { DisableEnginePluginsByDefault: false }, { DisableEnginePluginsByDefault: 0 }, { DisableEnginePluginsByDefault: null }]) {
    assert.deepEqual(project(extra), { ok: true, errors: [], plugins: { PythonScriptPlugin: true, ToolsetRegistry: true, Fab: true } }, JSON.stringify(extra));
  }
});

test('only a plan with InstallFabListing or FabSignIn may keep the editor open, and readbackBefore runs only for InstallFabListing', () => {
  const reads = buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]).plan;
  const signIn = buildStampedPlan([{ tool: 'FabSignIn', args: {} }]).plan;
  const installs = buildStampedPlan([{ tool: 'SearchFabListings', args: {} }, { tool: 'install_fab_listing', args: INSTALL }]).plan;
  assert.equal(keepsEditorOpen(reads), false);
  assert.equal(keepsEditorOpen(signIn), true);
  assert.equal(keepsEditorOpen(installs), true);
  assert.equal(keepsEditorOpen(null), false);
  // The adapter keeps the editor open only once an install was handed off or browser sign-in opened; a refused or failed call
  // makes it quit, and then the runner waits for the exit like any other run.
  assert.equal(expectsEditorOpen(installs, { editorStaysOpen: true }), true);
  assert.equal(expectsEditorOpen(signIn, { editorStaysOpen: true }), true);
  for (const report of [{ editorStaysOpen: false }, { editorStaysOpen: 'true' }, {}, undefined]) {
    assert.equal(expectsEditorOpen(installs, report), false, JSON.stringify(report));
    assert.equal(expectsEditorOpen(signIn, report), false, JSON.stringify(report));
  }
  assert.equal(expectsEditorOpen(reads, { editorStaysOpen: true }), false, 'a read-only plan never leaves the editor open');
  let snapCalls = 0;
  const snap = () => { snapCalls += 1; return { files: {} }; };
  assert.deepEqual(readbackBefore(reads, snap), {});
  assert.deepEqual(readbackBefore(signIn, snap), {});
  assert.equal(snapCalls, 0, 'FabSignIn must not take a readback before snapshot');
  assert.deepEqual(readbackBefore(installs, snap), { readback: { before: { files: {} } } });
  assert.equal(snapCalls, 1);
});

test('the editor environment drops every FAB_DRIVER_* variable the caller has, in any case, and sets only the runner\'s', () => {
  const env = editorEnv({ PATH: 'p', FAB_DRIVER_KEEP_OPEN: '1', fab_driver_plan: 'theirs', FAB_DRIVER_CALL_TIMEOUT: '9999', OTHER_FAB_DRIVER: 'kept' },
    { FAB_DRIVER_PLAN: 'mine', FAB_DRIVER_REPORT: 'r', FAB_DRIVER_CALL_TIMEOUT: 60, FAB_DRIVER_SKIP: undefined });
  assert.deepEqual(env, { PATH: 'p', OTHER_FAB_DRIVER: 'kept', FAB_DRIVER_PLAN: 'mine', FAB_DRIVER_REPORT: 'r', FAB_DRIVER_CALL_TIMEOUT: '60' });
  assert.deepEqual(editorEnv(undefined), {});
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
  const quit = { exit: 0, timedOut: false, spawnError: null, staysOpen: false };
  assert.equal(runExitCode({ report, records, editor: quit }), EXIT.notAllOk);
  const readsOnly = { plan: buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]).plan };
  const okRecords = runRecords(readsOnly.plan, { calls: [raw(0, listingsPage())] });
  assert.equal(runExitCode({ report: { calls: [] }, records: okRecords, editor: quit }), EXIT.ok);
  assert.equal(runExitCode({ report: { refused: 'x' }, records: okRecords, editor: quit }), EXIT.notAllOk);
  assert.equal(runExitCode({ report: { error: 'Traceback' }, records: okRecords, editor: quit }), EXIT.notAllOk);
  assert.equal(runExitCode({ report: undefined, records: okRecords, editor: quit }), EXIT.notAllOk);
  assert.equal(runExitCode({ report: {}, records: [], editor: quit }), EXIT.notAllOk);
  // A call the report does not hold (no report, a crash, a timeout) is incomplete, never ok.
  assert.deepEqual(runRecords(plan, undefined).map((r) => r.state), ['incomplete', 'incomplete']);
  assert.deepEqual(runRecords(plan, { calls: [raw(0, listingsPage()), { index: 1, tool: 'InstallFabListing', complete: false, error: '', value: '', timedOut: true }] }).map((r) => r.state), ['ok', 'incomplete']);
  // A report entry that contradicts itself or the plan is never taken as a result.
  assert.deepEqual(runRecords(plan, { calls: [raw(0, listingsPage(), { timedOut: true }), raw(1, installStarted(), { noResult: true })] }).map((r) => r.state), ['incomplete', 'incomplete']);
  assert.deepEqual(runRecords(readsOnly.plan, { calls: [{ ...raw(0, listingsPage()), tool: 'InstallFabListing' }] }).map((r) => r.state), ['incomplete']);
});

test('the run exits non-zero when the editor timed out, failed to start or exited non-zero, even with every record ok', () => {
  const { plan } = buildStampedPlan([{ tool: 'SearchFabListings', args: {} }]);
  const report = { calls: [{ index: 0, tool: 'SearchFabListings', args: {}, complete: true, error: '', value: wrap(listingsPage()) }] };
  const records = runRecords(plan, report);
  assert.deepEqual(records.map((r) => r.state), ['ok']);
  const code = (editor) => runExitCode({ report, records, editor });
  assert.equal(code({ exit: 0, timedOut: false, spawnError: null, staysOpen: false }), EXIT.ok);
  assert.equal(code({ exit: null, timedOut: true, spawnError: null, staysOpen: false }), EXIT.notAllOk, 'timed out');
  assert.equal(code({ exit: 0, timedOut: true, spawnError: null, staysOpen: false }), EXIT.notAllOk, 'timed out, whatever the exit');
  assert.equal(code({ exit: null, timedOut: false, spawnError: 'spawn ENOENT', staysOpen: false }), EXIT.notAllOk, 'failed to spawn');
  assert.equal(code({ exit: 3, timedOut: false, spawnError: null, staysOpen: false }), EXIT.notAllOk, 'non-zero editor exit');
  assert.equal(code({ exit: -1073741819, timedOut: false, spawnError: null, staysOpen: false }), EXIT.notAllOk, 'crash exit');
  assert.equal(code({ exit: null, timedOut: false, spawnError: null, staysOpen: false }), EXIT.notAllOk, 'no exit and not left open');
  // No exit is fine only for an editor legitimately left open after an install was handed off.
  assert.equal(code({ exit: null, timedOut: false, spawnError: null, staysOpen: true }), EXIT.ok);
  assert.equal(code(undefined), EXIT.notAllOk, 'no editor facts');
  // timedOut counts as not timed out only when it is literally false or absent.
  assert.equal(code({ exit: 0, spawnError: null, staysOpen: false }), EXIT.ok, 'timedOut absent');
  for (const timedOut of ['true', 'false', 1, 0, null, {}]) assert.equal(code({ exit: 0, timedOut, spawnError: null, staysOpen: false }), EXIT.notAllOk, JSON.stringify(timedOut));
  // A report that carries refused or error at all, even empty or false, is not clean.
  for (const extra of [{ refused: '' }, { error: '' }, { refused: false }, { error: 0 }]) {
    assert.equal(runExitCode({ report: { ...report, ...extra }, records, editor: { exit: 0, timedOut: false, spawnError: null, staysOpen: false } }), EXIT.notAllOk, JSON.stringify(extra));
  }
  assert.equal(runExitCode({ report: { ...report, refused: null, error: null }, records, editor: { exit: 0, timedOut: false } }), EXIT.ok, 'null is absent');
});

test('--report and --logs never point at the project file, its Content, Config, Source or Plugins, or a file this driver did not write', () => {
  const root = ['D:', 'Work', 'Game'].join('\\');
  const uproject = `${root}\\Game.uproject`;
  const problem = (path, kind = 'report', existing = null) => outputPathProblem({ path, uproject, kind, existing, ignoreCase: true });
  assert.match(problem(uproject), /may not be a \.uproject file/);
  assert.match(problem(uproject.toLowerCase().replace(/\\/g, '/'), 'logs'), /is the project's \.uproject/);
  assert.match(problem(`${root}\\Other.uproject`), /may not be a \.uproject file/);
  for (const folder of ['Content', 'Config', 'Source', 'Plugins']) {
    assert.match(problem(`${root}\\${folder}\\run.json`), new RegExp(`inside the project's ${folder} folder`));
    assert.match(problem(`${root}/${folder.toUpperCase()}/logs`, 'logs'), new RegExp(`inside the project's ${folder} folder`));
    assert.match(problem(`${root}\\${folder}`, 'logs'), new RegExp(`inside the project's ${folder} folder`));
  }
  assert.equal(problem(`${root}\\Saved\\run.json`), null, 'a new file elsewhere in the project is fine');
  assert.equal(problem(`${root}\\ContentExtra\\run.json`), null, 'only the folder itself, not a name that starts the same');
  // An existing file is overwritten only when it is an earlier output of this driver.
  assert.match(problem('E:\\notes.txt', 'report', { isDirectory: false, text: 'my notes' }), /not an earlier output of this driver/);
  assert.match(problem('E:\\x.json', 'report', { isDirectory: false, text: '{"schema":"something-else"}' }), /not an earlier output/);
  assert.equal(problem('E:\\run.json', 'report', { isDirectory: false, text: JSON.stringify({ schema: RUN_SCHEMA }) }), null);
  assert.equal(problem('E:\\dry.json', 'report', { isDirectory: false, text: `\uFEFF${JSON.stringify({ schema: DRY_RUN_SCHEMA })}` }), null);
  assert.match(problem('E:\\dir', 'report', { isDirectory: true }), /existing folder/);
  assert.match(problem('E:\\file', 'logs', { isDirectory: false, text: '' }), /existing file, not a folder/);
  assert.equal(problem('E:\\logs', 'logs', { isDirectory: true }), null);
  // With no project (a dry run without --project) the existing-file rule still holds.
  assert.match(outputPathProblem({ path: 'E:\\Game.uproject', kind: 'report' }), /\.uproject/);
  // --logs may not be the project folder itself (it would write the driver's files beside the .uproject).
  assert.match(problem(root, 'logs'), /is the project folder itself/);
  assert.match(problem(`${root.toLowerCase()}\\`, 'logs', { isDirectory: true }), /is the project folder itself/);
  assert.equal(problem(`${root}\\Saved\\fab-logs`, 'logs'), null);
  // Case: ignored on Windows (the default there), kept where the file system keeps it.
  assert.match(outputPathProblem({ path: `${root}\\CONTENT\\r.json`, uproject, kind: 'report', ignoreCase: true }), /inside the project's Content folder/);
  assert.equal(outputPathProblem({ path: `${root}\\CONTENT\\r.json`, uproject, kind: 'report', ignoreCase: false }), null);
  assert.match(outputPathProblem({ path: `${root}\\Content\\r.json`, uproject, kind: 'report', ignoreCase: false }), /inside the project's Content folder/);
  assert.equal(outputPathProblem({ path: `${root}\\CONTENT\\r.json`, uproject, kind: 'report' }) === null, process.platform !== 'win32', 'the default follows the platform');
});

test('--report and --logs in a form a text comparison cannot pin down are refused: device, long and UNC paths, streams, trailing dots and spaces', () => {
  const root = ['C:', 'Work', 'Game'].join('\\');
  const uproject = `${root}\\P.uproject`;
  const problem = (path, kind = 'report') => outputPathProblem({ path, uproject, kind, ignoreCase: true });
  for (const path of [`\\\\?\\${root}\\Content\\r.json`, `\\\\.\\${root}\\Content\\r.json`, `\\\\localhost\\C$\\Work\\Game\\Content\\r.json`, '//server/share/r.json',
    '\\\\server\\share\\r.json', '/\\server\\share', '\\/server/share']) {
    assert.match(outputPathFormProblem(path), /device, long .* or network \(UNC\) path/, path);
    assert.match(problem(path, 'logs'), /^--logs may not be a device/, path);
  }
  for (const path of [`${uproject}:ads`, `${root}\\r.json:Zone.Identifier`, `${root}\\Saved:x\\r.json`, 'r.json:x', `${uproject}::$DATA`]) {
    assert.match(outputPathFormProblem(path, '--logs'), /^--logs may not hold a ':' beyond the drive letter/, path);
  }
  for (const path of [`${uproject}.`, `${uproject} `, `${root}\\Content.\\r.json`, `${root}\\Content \\r.json`, `${root}\\Content. .\\r.json`, '/tmp/x./r.json']) {
    assert.match(problem(path), /ends with '\.' or a space/, path);
  }
  // Ordinary absolute paths, a drive root and dots inside names pass the form rules.
  for (const path of [`${root}\\Saved\\run.json`, 'C:\\', 'C:/a.b/c.json', '/tmp/fab/run.json', `${root}\\.hidden\\r.json`, '/a/./b', '/a/../b']) {
    assert.equal(outputPathFormProblem(path), null, path);
  }
});

test('canonicalPath resolves the deepest existing ancestor and appends the rest, so links and 8.3 short names cannot hide Content', (t) => {
  // A stand-in realpath with Windows paths, the way fs.realpathSync.native answers on Windows: a short name and a \\?\ prefix expand
  // to the real long path; a path that does not exist throws.
  const real = new Map([['C:\\WORK~1', 'C:\\Work Folder'], ['C:\\WORK~1\\GAME', 'C:\\Work Folder\\Game'], ['C:\\WORK~1\\GAME\\CONTEN~1', 'C:\\Work Folder\\Game\\ContentPacks'],
    ['\\\\?\\C:\\Work Folder\\Game', 'C:\\Work Folder\\Game'], ['C:\\', 'C:\\']]);
  const realpath = (p) => { if (!real.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return real.get(p); };
  assert.equal(canonicalPath('C:\\WORK~1\\GAME\\Content\\new\\r.json', realpath, nodePath.win32), 'C:\\Work Folder\\Game\\Content\\new\\r.json');
  assert.equal(canonicalPath('C:\\WORK~1\\GAME\\CONTEN~1', realpath, nodePath.win32), 'C:\\Work Folder\\Game\\ContentPacks');
  assert.equal(canonicalPath('\\\\?\\C:\\Work Folder\\Game\\P.uproject', realpath, nodePath.win32), 'C:\\Work Folder\\Game\\P.uproject');
  assert.equal(canonicalPath('D:\\nowhere\\r.json', realpath, nodePath.win32), 'D:\\nowhere\\r.json', 'no ancestor resolves: unchanged');
  const uproject = 'C:\\Work Folder\\Game\\P.uproject';
  assert.match(outputPathProblem({ path: canonicalPath('C:\\WORK~1\\GAME\\Content\\r.json', realpath, nodePath.win32), uproject, kind: 'report', ignoreCase: true }), /inside the project's Content folder/);
  assert.match(outputPathProblem({ path: 'C:\\Work Folder\\Game\\Content\\r.json', uproject: canonicalPath('\\\\?\\C:\\Work Folder\\Game\\P.uproject', realpath, nodePath.win32), kind: 'report', ignoreCase: true }), /inside the project's Content folder/);
  // The real file system: a directory link (a junction on Windows) pointing into Content resolves to Content.
  const dir = realpathSync.native(tempDir(t));
  mkdirSync(join(dir, 'Game', 'Content'), { recursive: true });
  symlinkSync(join(dir, 'Game', 'Content'), join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(canonicalPath(join(dir, 'link', 'new', 'r.json'), realpathSync.native, nodePath), join(dir, 'Game', 'Content', 'new', 'r.json'));
  assert.equal(canonicalPath(join(dir, 'Game', 'Saved', 'r.json'), realpathSync.native, nodePath), join(dir, 'Game', 'Saved', 'r.json'));
});

test('the CLI refuses a --report or --logs that reaches Content through a link, a short name or a form it cannot compare, and writes nothing', (t) => {
  const dir = tempDir(t);
  const game = join(dir, 'LongProjectFolderName');
  mkdirSync(join(game, 'Content'), { recursive: true });
  const project = uprojectWith(game, [['PythonScriptPlugin', true], ['ToolsetRegistry', true]]);
  symlinkSync(join(game, 'Content'), join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const refused = (args, pattern) => {
    const r = cli(['--call', 'SearchFabListings', '--project', project, ...args]);
    assert.equal(r.status, EXIT.refused, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /refused, nothing launched or written/);
    assert.match(JSON.parse(r.stdout).refused, pattern);
  };
  refused(['--report', join(dir, 'link', 'r.json')], /inside the project's Content folder/);
  refused(['--logs', join(dir, 'link', 'logs')], /inside the project's Content folder/);
  refused(['--logs', game], /is the project folder itself/);
  refused(['--report', `${project}:ads`], /':' beyond the drive letter/);
  refused(['--report', `${project}.`], /ends with '\.' or a space/);
  refused(['--report', join(`${join(game, 'Content')}.`, 'r.json')], /ends with '\.' or a space/);
  if (process.platform === 'win32') {
    // The 8.3 short name of the project folder (when the volume makes them; otherwise its long name, refused all the same).
    const short = spawnSync('cmd', ['/d', '/c', `for %I in ("${game}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).stdout.trim();
    refused(['--report', join(short, 'Content', 'r.json')], /inside the project's Content folder/);
    refused(['--report', `\\\\?\\${join(game, 'Content', 'r.json')}`], /device, long .* or network/);
    refused(['--report', `\\\\localhost\\${game[0]}$${join(game, 'Content', 'r.json').slice(2)}`], /device, long .* or network/);
  }
  // A UNC path is refused as typed, on every platform: path.resolve would fold a POSIX //server into /server.
  refused(['--report', `//localhost/${join(game, 'Content', 'r.json')}`], /device, long .* or network/);
  refused(['--logs', '//localhost/share/logs'], /device, long .* or network/);
  refused(['--report', 'r.json:ads'], /':' beyond the drive letter/);
  assert.deepEqual([existsSync(join(game, 'Content', 'r.json')), existsSync(join(game, 'Content', 'logs')), existsSync(join(game, 'fab-driver-plan.json'))], [false, false, false]);
  assert.equal(existsSync(`${project}.`), false);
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
  // Arguments, the precondition, dry-run requests and refusals and page fields are sanitised and ASCII like everything else.
  const leaky = buildCliReceipt({
    run: { ...run, adapter: { ...run.adapter, error: null }, precondition: { ok: false, errors: [`no .uproject at ${home}\\P.uproject`] },
      records: runRecords(buildStampedPlan([{ tool: 'SearchFabListings', args: { keywords: `${home}\\k` } }]).plan,
        { calls: [{ index: 0, tool: 'SearchFabListings', args: { keywords: `${home}\\k` }, complete: true, error: '', value: wrap({ query: 'q', results: [{ listingId: 'na\u00efve', listingType: 't\u00ffpe' }] }) }] }) },
    dryRuns: [{ request: [{ tool: 'GetFabListingDetails', args: { listingId: home } }], output: dryRunOutput([{ tool: 'GetFabListingDetails', args: { listingId: home } }]) }],
    meta: { command: [`${home}\\node.exe`] },
  });
  const leakyText = JSON.stringify(leaky);
  assert.ok(!/someone/i.test(leakyText), leakyText);
  assert.ok(/^[\x20-\x7e]*$/.test(leakyText), 'ASCII only');
  assert.equal(leaky.execute.records[0].arguments.keywords, '<home>\\k');
  assert.deepEqual(leaky.execute.records[0].page.listingIds, ['na?ve']);
  assert.deepEqual(leaky.execute.records[0].page.listingTypes, { 't?pe': 1 });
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

test('the CLI refuses a --report that would overwrite the .uproject or a file it did not write, before writing anything', (t) => {
  const dir = tempDir(t);
  const project = uprojectWith(dir, [['PythonScriptPlugin', true], ['ToolsetRegistry', true]]);
  const before = readFileSync(project, 'utf8');
  for (const args of [
    ['--call', 'SearchFabListings', '--execute', '--engine', join(dir, 'no-engine'), '--project', project, '--report', project],
    ['--call', 'SearchFabListings', '--report', project],
    ['--call', 'SearchFabListings', '--execute', '--engine', join(dir, 'no-engine'), '--project', project, '--logs', join(dir, 'Content', 'logs')],
  ]) {
    const r = cli(args);
    assert.equal(r.status, EXIT.refused, r.stderr);
    assert.match(r.stderr, /refused, nothing launched or written/);
    assert.equal(JSON.parse(r.stdout).launched, false);
  }
  assert.equal(readFileSync(project, 'utf8'), before, 'the .uproject is untouched');
  assert.equal(existsSync(join(dir, 'Content')), false, 'no logs folder was created in Content');
  const notes = join(dir, 'notes.json');
  writeFileSync(notes, '{"mine":true}');
  const r = cli(['--call', 'SearchFabListings', '--report', notes]);
  assert.equal(r.status, EXIT.refused);
  assert.equal(readFileSync(notes, 'utf8'), '{"mine":true}');
  // An earlier report of this driver may be overwritten.
  const earlier = join(dir, 'dry.json');
  assert.equal(cli(['--call', 'SearchFabListings', '--report', earlier]).status, EXIT.ok);
  assert.equal(cli(['--call', 'SearchFabSellers', '--args', '{"sellerName":"abc"}', '--report', earlier]).status, EXIT.ok);
  assert.deepEqual(JSON.parse(readFileSync(earlier, 'utf8')).calls.map((c) => c.tool), ['SearchFabSellers']);
});

test('only a plan that installs takes the read-back\'s before snapshot, once, and carries it under readback.before', () => {
  const installs = buildStampedPlan([{ tool: 'GetFabListingDetails', args: { listingId: IDS.listing } }, { tool: 'InstallFabListing', args: INSTALL }]).plan;
  const reads = buildStampedPlan([{ tool: 'SearchFabListings', args: {} }, { tool: 'GetFabListingDetails', args: { listingId: IDS.listing } }]).plan;
  let taken = 0;
  const snapshot = () => { taken += 1; return { schema: SNAPSHOT_SCHEMA, files: {} }; };
  assert.deepEqual(readbackBefore(installs, snapshot), { readback: { before: { schema: SNAPSHOT_SCHEMA, files: {} } } });
  assert.equal(taken, 1);
  // A read-only plan installs nothing: no snapshot is taken and the run output has no readback key.
  assert.deepEqual(readbackBefore(reads, snapshot), {});
  assert.deepEqual(readbackBefore(null, snapshot), {});
  assert.equal(taken, 1);
});

test('the CLI takes the before snapshot after every refusal and before the editor starts: an editor that cannot start still leaves it in the output', (t) => {
  const dir = tempDir(t);
  // A project with one placeholder package (bytes, not an asset) and an engine folder whose UnrealEditor.exe is a text file: the
  // CLI passes every pre-launch check, takes the snapshot, and then the operating system refuses to start the "editor".
  const projectDir = join(dir, 'Caller');
  mkdirSync(join(projectDir, 'Content', 'Existing'), { recursive: true });
  writeFileSync(join(projectDir, 'Content', 'Existing', 'SM_Old.uasset'), 'placeholder');
  const project = uprojectWith(projectDir, [['PythonScriptPlugin', true], ['ToolsetRegistry', true]]);
  const engine = join(dir, 'engine');
  for (const [rel, text] of [['Binaries/Win64/UnrealEditor.exe', 'not a program'], ['Plugins/Fab/Fab.uplugin', '{}'],
    ['Plugins/Experimental/ToolsetRegistry/ToolsetRegistry.uplugin', '{}'], ['Plugins/Marketplace/SynthEng/SynthEng.uplugin', '{}']]) {
    mkdirSync(join(engine, 'Engine', ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(engine, 'Engine', ...rel.split('/')), text);
  }
  const run = (calls) => {
    const report = join(dir, `run-${calls.length}-${Date.now()}.json`);
    const r = cli(['--execute', '--engine', engine, '--project', project, ...calls, '--timeout', '20', '--report', report]);
    assert.equal(r.status, EXIT.notAllOk, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), out, 'the report is the same output');
    assert.equal(out.editor.launched, false, 'the stand-in editor did not start');
    assert.ok(out.editor.spawnError);
    return out;
  };
  const out = run(['--call', 'GetFabListingDetails', '--args', JSON.stringify({ listingId: IDS.listing }), '--call', 'InstallFabListing', '--args', JSON.stringify(INSTALL)]);
  const { before } = out.readback;
  assert.deepEqual(snapshotProblems(before), []);
  assert.deepEqual(Object.keys(before.files), ['/Game/Existing/SM_Old', 'Engine/Plugins/Marketplace/SynthEng/SynthEng.uplugin']);
  assert.deepEqual([before.project, before.scope], ['Caller', { content: true, projectPlugins: true, enginePlugins: true }]);
  const text = JSON.stringify(out.readback);
  assert.equal(text.includes(dir) || text.includes(dir.replace(/\\/g, '\\\\')) || /[A-Za-z]:[\\/]/.test(text), false, 'no absolute path in readback');
  // The records are incomplete (the editor never ran); the snapshot does not depend on them.
  assert.deepEqual(out.records.map((r) => r.state), ['incomplete', 'incomplete']);
  const reads = run(['--call', 'SearchFabListings', '--args', '{}']);
  assert.equal('readback' in reads, false, 'a read-only plan carries no snapshot');
  // A refusal before launch carries none either.
  const refused = cli(['--execute', '--engine', join(dir, 'no-engine'), '--project', project, '--call', 'InstallFabListing', '--args', JSON.stringify(INSTALL)]);
  assert.equal(refused.status, EXIT.refused);
  assert.equal('readback' in JSON.parse(refused.stdout), false);
});

test('fab_readback.mjs outputs follow the same path rules: --out and --ledger stay out of the project file and folders', () => {
  const root = ['D:', 'Work', 'Game'].join('\\');
  const uproject = `${root}\\Game.uproject`;
  const problem = (path, kind, existing = null, overwritable) => outputPathProblem({ path, uproject, kind, existing, overwritable, ignoreCase: true });
  for (const kind of ['out', 'ledger']) {
    assert.match(problem(uproject, kind), new RegExp(`--${kind} may not be a \\.uproject file`));
    assert.match(problem(`${root}\\Other.uproject`, kind), /\.uproject file/);
    for (const folder of ['Content', 'Config', 'Source', 'Plugins']) assert.match(problem(`${root}\\${folder}\\x.json`, kind), new RegExp(`--${kind} is inside the project's ${folder} folder`));
    assert.match(problem('E:\\dir', kind, { isDirectory: true }), /existing folder/);
    assert.match(problem('E:\\x.json:s', kind), /alternate data stream/);
  }
  // The default ledger sits at the project root, beside the .uproject: allowed.
  assert.equal(problem(`${root}\\FabLedger.json`, 'ledger'), null);
  // An existing ledger file is judged by fab-ledger.mjs (which refuses a non-ledger), not here.
  assert.equal(problem(`${root}\\FabLedger.json`, 'ledger', { isDirectory: false, text: 'not json' }), null);
  // --out replaces only what fab_readback.mjs writes.
  const outputs = ['agent-unreal-fab-snapshot@1', 'agent-unreal-fab-readback@1'];
  assert.match(problem('E:\\notes.txt', 'out', { isDirectory: false, text: 'mine' }, outputs), /not an earlier output of fab_readback\.mjs/);
  assert.match(problem('E:\\run.json', 'out', { isDirectory: false, text: JSON.stringify({ schema: RUN_SCHEMA }) }, outputs), /not an earlier output/);
  assert.equal(problem('E:\\rb.json', 'out', { isDirectory: false, text: JSON.stringify({ schema: outputs[1] }) }, outputs), null);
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
