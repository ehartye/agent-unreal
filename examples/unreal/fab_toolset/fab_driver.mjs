// node examples/unreal/fab_toolset/fab_driver.mjs --call <Tool> [--args '<json>'] [--call ... --args ...]
//   [--execute --engine <UE root> --project <path/to/Project.uproject>] [--report <file>] [--timeout <s>] [--call-timeout <s>] [--logs <dir>]
// The general entry point for Epic's Fab toolset: any of the six tools (search listings, search sellers, listing details, my
// library, install, sign in), called through Epic's toolset only (unreal.ToolsetRegistry.execute_tool in fab_driver.py).
//
// Without --execute it is a dry run: it validates the requests (planCalls, dryRun on) and prints the plan as JSON (calls that
// would run, wouldInstall, suppressed, refused). It launches nothing, reads no project and needs no engine. Exit 0, or 2 when a
// request is refused.
//
// With --execute it refuses (exit 2, nothing launched) when any request fails validation, when the caller's .uproject does not
// enable PythonScriptPlugin and ToolsetRegistry (or disables Fab), or when the engine is not there. The .uproject is only read,
// never edited. Otherwise it writes the stamped plan (fab-driver-plan.mjs) to --logs (default: a new OS-temp folder), starts the
// editor on the caller's project with -ExecCmds="py fab_driver.py", waits for the adapter's report and prints one makeRecord per
// call as JSON on stdout (and to --report). Exit 0 only when the editor exited 0 (or was legitimately left open), did not time out
// and every record is ok; any other state (install-started, already-in-progress, choose-file, sign-in-browser-opened, an error, a
// timeout, an editor that failed to start or exited non-zero) exits 1, by design, with the state in the record.
//
// --report and --logs are refused (exit 2, nothing written) when they point at the .uproject, any .uproject file (--report), the
// project folder itself (--logs), the project's Content, Config, Source or Plugins folder, or (--report) an existing file that is
// not an earlier output of this driver. Containment is judged on where the path really goes (links, junctions and 8.3 short names
// resolved), and a path whose form hides that is refused before the disk is touched: \\?\, \\.\ and UNC paths, a ':' beyond the
// drive letter (an alternate data stream) and a name ending in '.' or a space.
// The report holds absolute paths and the full seller-written results: do not commit it.
//
// A plan with an InstallFabListing call also carries readback.before in its output: a snapshot of the project's Content packages,
// its plugins and the engine's Marketplace plugins (fab-readback-checks.mjs snapshotProject, no absolute path), taken after every
// refusal and before the editor starts. fab_readback.mjs --install-record <this output> diffs against it later. A read-only plan
// has no readback key.
//
// Editor lifecycle: the adapter quits the editor after the report unless an InstallFabListing call actually handed a download to
// it (report.editorStaysOpen), since a quit would abort that download. Then this returns once the report is written, leaves the
// editor open and does not delete --logs (the editor still writes its log there); reading back what landed is a separate step.
// Otherwise this waits for the exit (up to --timeout, then it stops only the editor it started). Every FAB_DRIVER_* variable in the
// caller's environment is dropped before the editor starts; this sets the ones the adapter needs.
//
// Windows only (UnrealEditor.exe). Run it inside the shared owned process tree when the engine is shared:
//   pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_driver.mjs ...
// Human-readable progress goes to stderr; stdout carries only the JSON.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath, { dirname, join, resolve } from 'node:path';
import { isSuccess } from './fab-driver-checks.mjs';
import { buildStampedPlan, editorEnv, launchArgs } from './fab-driver-plan.mjs';
import {
  EXIT, RUN_SCHEMA, USAGE, canonicalPath, checkProject, dryRunOutput, expectsEditorOpen, hasInstallCall, keepsEditorOpen, outputPathFormProblem, outputPathProblem, parseCliArgs,
  readbackBefore, runExitCode, runRecords,
} from './fab-driver-cli-checks.mjs';
import { executeMcpPlan, validateMcpUrl } from './fab-mcp-client.mjs';
import { snapshotProject } from './fab-readback-checks.mjs';

const say = (line) => process.stderr.write(`${line}\n`);
const emit = (out, reportPath) => {
  const text = `${JSON.stringify(out, null, 2)}\n`;
  if (reportPath) { mkdirSync(dirname(reportPath), { recursive: true }); writeFileSync(reportPath, text); }
  process.stdout.write(text);
};
const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const readJson = (p) => { try { return JSON.parse(readText(p).replace(/^\uFEFF/, '')); } catch { return undefined; } };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

const parsed = parseCliArgs(process.argv.slice(2));
if (!parsed.ok) { say(`${parsed.errors.join('\n')}\n${USAGE}`); process.exit(EXIT.refused); }
const { options, requests } = parsed;
const reportPath = options.report ? resolve(options.report) : null;

// --report and --logs are checked before anything is written, so neither a refusal nor a dry run can overwrite the caller's files.
const existing = (p) => {
  if (!existsSync(p)) return null;
  const isDirectory = statSync(p).isDirectory();
  return { isDirectory, text: isDirectory ? null : readFileSync(p, 'utf8') };
};
const projectGiven = options.project ? resolve(options.project) : null;
const real = (p) => canonicalPath(p, realpathSync.native, nodePath);
for (const [kind, given, p] of [['report', options.report, reportPath], ['logs', options.logs, options.logs ? resolve(options.logs) : null]]) {
  // The form first, on the path as typed and as resolved (path.resolve folds a POSIX //server into /server), before anything
  // reads it: a UNC or device path is refused without touching the network.
  const flag = kind === 'logs' ? '--logs' : '--report';
  const why = p && (outputPathFormProblem(given, flag) ?? outputPathFormProblem(p, flag)
    ?? outputPathProblem({ path: real(p), uproject: projectGiven && real(projectGiven), kind, existing: existing(p) }));
  if (why) {
    process.stdout.write(`${JSON.stringify({ schema: RUN_SCHEMA, mode: options.execute ? 'execute' : 'dry-run', launched: false, refused: why, exitCode: EXIT.refused }, null, 2)}\n`);
    say(`refused, nothing launched or written: ${why}`);
    process.exit(EXIT.refused);
  }
}

if (!options.execute) {
  const out = dryRunOutput(requests);
  emit(out, reportPath);
  say(out.ok ? `dry run: ${out.calls.length} call(s) would run, ${out.wouldInstall.length} would install, ${out.suppressed.length} suppressed; nothing launched`
    : `dry run refused: ${out.refused.map((r) => `request ${r.index}: ${r.errors.join('; ')}`).join(' | ')}`);
  process.exit(out.exitCode);
}

const refuse = (why, extra = {}) => {
  emit({ schema: RUN_SCHEMA, mode: 'execute', launched: false, refused: why, ...extra, exitCode: EXIT.refused }, reportPath);
  say(`refused, nothing launched: ${Array.isArray(why) ? why.join('; ') : why}`);
  process.exit(EXIT.refused);
};

// 1. The plan: every request validated (planCalls with dryRun false) and stamped; a refused request stops everything here.
const built = buildStampedPlan(requests);
if (!built.ok) refuse(built.refused.map((r) => `request ${r.index}: ${r.errors.join('; ')}`), { requests: built.refused });
const { plan } = built;

// 1b. MCP loopback route (--mcp http://127.0.0.1:<port>/mcp): never spawns or kills an editor.
if (options.mcp) {
  const checkedUrl = validateMcpUrl(options.mcp);
  if (!checkedUrl.ok) refuse(checkedUrl.error);
  const uproject = options.project ? resolve(options.project) : null;
  let precondition = null;
  if (uproject) {
    if (!existsSync(uproject)) refuse(`no .uproject at ${uproject}`);
    precondition = checkProject(readText(uproject), { route: 'mcp' });
    if (!precondition.ok) refuse(precondition.errors, { precondition });
  }
  const engineDir = options.engine ? resolve(options.engine) : null;
  const readback = readbackBefore(plan, () => snapshotProject({ projectDir: dirname(uproject), engineDir }));
  if (readback.readback) say(`  before snapshot: ${Object.keys(readback.readback.before.files).length} file(s), for fab_readback.mjs`);
  say(`fab driver (mcp): ${plan.calls.map((c) => `${c.tool} ${c.input}`).join('; ')}`);
  const started = Date.now();
  const mcpResult = await executeMcpPlan({
    mcpUrl: checkedUrl.url, plan,
    timeoutMs: options.timeout * 1000, callTimeoutMs: options.callTimeout * 1000,
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  const allOk = mcpResult.ok && mcpResult.records.length > 0 && mcpResult.records.every((r) => isSuccess(r?.state));
  const exitCode = allOk ? EXIT.ok : EXIT.notAllOk;
  const out = {
    schema: RUN_SCHEMA, mode: 'execute', launched: false, route: 'mcp',
    project: uproject, engineInfo: null, precondition,
    planDigest: plan.validation.digest,
    editor: { launched: false, route: 'mcp', exit: null, seconds, timedOut: false, staysOpen: hasInstallCall(plan), pid: null, spawnError: null },
    logs: null, adapter: mcpResult.adapter, records: mcpResult.records, ...readback, exitCode,
  };
  emit(out, reportPath);
  for (const r of mcpResult.records) say(`  ${r.tool}: ${r.state}${r.error ? ` (${r.error})` : ''}`);
  if (mcpResult.error) say(`  mcp error: ${mcpResult.error}`);
  process.exit(exitCode);
}

// 2. The caller's project, read only.
const uproject = resolve(options.project);
if (!existsSync(uproject)) refuse(`no .uproject at ${uproject}`);
const precondition = checkProject(readText(uproject));
if (!precondition.ok) refuse(precondition.errors, { precondition });

// 3. The engine.
const engine = resolve(options.engine);
const enginePath = (...p) => join(engine, 'Engine', ...p);
const editor = enginePath('Binaries', 'Win64', 'UnrealEditor.exe');
for (const p of [editor, enginePath('Plugins', 'Fab', 'Fab.uplugin'), enginePath('Plugins', 'Experimental', 'ToolsetRegistry', 'ToolsetRegistry.uplugin')]) {
  if (!existsSync(p)) refuse(`not found: ${p}`);
}
const buildVersion = readJson(enginePath('Build', 'Build.version')) ?? {};
const fab = readJson(enginePath('Plugins', 'Fab', 'Fab.uplugin')) ?? {};
const engineInfo = {
  buildVersion: `${buildVersion.MajorVersion}.${buildVersion.MinorVersion}.${buildVersion.PatchVersion} (CL ${buildVersion.Changelist})`,
  fabVersion: fab.VersionName ?? null,
};

// 4. The driver path: -ExecCmds cannot carry a space or comma in it (launchArgs), checked before anything is written.
const script = join(import.meta.dirname, 'fab_driver.py');
try { launchArgs({ uproject, script, log: 'check' }); } catch (e) { refuse(e.message); }

// 5. The read-back's before snapshot (readbackBefore): for a plan that installs, the project's packages and plugins and the engine's
// Marketplace plugins as they are before the editor starts, so fab_readback.mjs can later tell what the install added. Taken after
// every refusal above and before anything is written or launched. It holds no absolute path.
const readback = readbackBefore(plan, () => snapshotProject({ projectDir: dirname(uproject), engineDir: engine }));
if (readback.readback) say(`  before snapshot: ${Object.keys(readback.readback.before.files).length} file(s), for fab_readback.mjs`);

// 6. Launch.
const logsGiven = !!options.logs;
const logs = resolve(options.logs || mkdtempSync(join(tmpdir(), 'fab-driver-')));
mkdirSync(logs, { recursive: true });
const planPath = join(logs, 'fab-driver-plan.json');
const rawPath = join(logs, 'fab-driver-report.json');
const logPath = join(logs, 'fab-driver-editor.log');
rmSync(rawPath, { force: true });
writeFileSync(planPath, JSON.stringify(plan, null, 2));
const staysOpen = keepsEditorOpen(plan);
const launch = launchArgs({ uproject, script, log: logPath });
say(`fab driver: ${plan.calls.map((c) => `${c.tool} ${c.input}`).join('; ')}`);
say(`  editor on ${uproject}; plan, raw report and editor log in ${logs}${staysOpen ? '; the plan may stay open if an install or browser sign-in starts' : ''}`);

const started = Date.now();
let exit = null;
let didExit = false; // an exit by signal has no code, so the exit itself is tracked apart from its code
let spawnError = null;
let child = null;
// spawn reports a missing file as an 'error' event but throws for a file the system cannot run (not a program, access denied):
// both are an editor that did not start, recorded in the run output.
try {
  child = spawn(editor, launch, {
    env: editorEnv(process.env, { FAB_DRIVER_PLAN: planPath, FAB_DRIVER_REPORT: rawPath, FAB_DRIVER_CALL_TIMEOUT: options.callTimeout }),
    stdio: 'ignore', windowsHide: true, detached: staysOpen,
  });
  child.on('exit', (code) => { exit = code; didExit = true; });
  child.on('error', (e) => { spawnError = e; });
} catch (e) { spawnError = e; }
const deadline = started + options.timeout * 1000;
const exited = () => didExit || spawnError !== null;
let report;
// Wait for the adapter's report (it is written whole, so a parse failure means not yet), or the editor's exit, or the deadline.
while (Date.now() < deadline) {
  report = readJson(rawPath);
  if (report || exited()) break;
  await sleep(1000);
}
if (!report) report = readJson(rawPath);
// Unless the adapter says an install was handed off and the editor stays open, it quits the editor after the report: wait for that
// exit too.
const expectOpen = expectsEditorOpen(plan, report);
if (!expectOpen) while (!exited() && Date.now() < deadline) await sleep(500);
const timedOut = !exited() && !expectOpen;
if (timedOut) {
  // Stop only the editor this started, and its children; never anything else that has the project open.
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  say(`  timed out after ${options.timeout} s: stopped the editor this run started (PID ${child.pid})`);
}
const editorOpen = expectOpen && !exited();
if (editorOpen) child.unref();
const editorSeconds = Math.round((Date.now() - started) / 1000);

const records = runRecords(plan, report);
const exitCode = runExitCode({ report, records, editor: { exit, timedOut, spawnError, staysOpen: editorOpen } });
const adapter = report ? {
  engineVersion: report.engineVersion ?? null, pythonVersion: report.pythonVersion ?? null, registryAvailable: report.registryAvailable ?? null,
  isToolsetRegistered: report.isToolsetRegistered ?? null, schemaToolsetVersion: report.schemaToolsetVersion ?? null, schemaToolNames: report.schemaToolNames ?? [],
  refused: report.refused ?? null, error: report.error ?? null, editorStaysOpen: report.editorStaysOpen ?? null,
} : null;
// The raw report and the editor log hold seller text and machine paths; they are kept only when asked for, or while the editor
// still writes its log there.
const keepLogs = logsGiven || editorOpen;
const out = {
  schema: RUN_SCHEMA, mode: 'execute', launched: true, project: uproject, engineInfo, precondition,
  planDigest: plan.validation.digest,
  editor: { launched: !spawnError, exit, seconds: editorSeconds, timedOut, staysOpen: editorOpen, pid: child?.pid ?? null, spawnError: spawnError?.message ?? null },
  logs: keepLogs ? logs : null, adapter, records, ...readback, exitCode,
};
emit(out, reportPath);
for (const r of records) say(`  ${r.tool}: ${r.state}${r.error ? ` (${r.error})` : ''}`);
if (!report) say(`  no adapter report at ${rawPath}`);
else if (report.refused) say(`  the adapter refused the plan: ${report.refused}`);
if (out.editor.staysOpen) say('  the editor stays open: InstallFabListing download or FabSignIn browser OAuth is in progress; close it once finished');
else if (timedOut) say('  the run timed out: records without a result are incomplete');
if (!keepLogs) rmSync(logs, { recursive: true, force: true });
process.exit(exitCode);
