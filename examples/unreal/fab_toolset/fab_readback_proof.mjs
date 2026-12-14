// pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_readback_proof.mjs --engine "C:/Program Files/Epic Games/UE_5.8"
//   [--logs <dir>] [--receipt <file>] [--timeout 900] [--date YYYY-MM-DD]
// Native rehearsal of the Fab read-back and the provenance ledger, without Fab: no sign-in, no Fab call, no Fab bytes. Every receipt
// field that describes what landed says so: "rehearsal: engine sample content placed by script, not a Fab install".
//   1. Writes a throwaway project with no modules in a new OS-temp folder (PythonScriptPlugin and EditorScriptingUtilities only).
//   2. Builds a synthetic fab_driver.mjs run output the way the driver does (buildStampedPlan, readbackBefore, runRecords) for a
//      GetFabListingDetails + InstallFabListing pair with placeholder ids and invented results: the before snapshot is taken now, before
//      anything is placed.
//   3. Setup editor session: a script duplicates engine-shipped content (/Engine/BasicShapes Cube, BasicShapeMaterial and
//      BasicShapeMaterial_Inst) into the folder the synthetic install would land in (expectedRoots: /Game/Fab/<title>) and saves it.
//      This stands in for the install's import.
//   4. fab_readback.mjs --install-record <run> --engine --ledger (editor session 2): the read-back reads the before snapshot from the
//      run, diffs, and describes the landed meshes and materials in its own editor session; the ledger is a temp file.
//   5. The same read-back again with --no-editor: the ledger must say unchanged and stay byte-identical.
//   6. Nothing landed: a snapshot of now as --before, so before equals after; no editor starts. Into the SAME ledger as step 4 it
//      must change nothing (a read-back that found nothing never clears landed paths: unchanged, byte-identical); into a second
//      temp ledger it is recorded as a nothing-landed entry.
// Then it deletes the project, counts surviving processes that name it and UnrealEditor processes, and writes a sanitised receipt
// (default: fab-readback-receipt.json next to this file) through rehearsalFacts and receipt-sanitize.mjs scrub. It refuses to write
// a receipt with a machine-specific term or a non-ASCII character. --logs keeps the run file, the outputs, the ledgers, the editor
// reports and logs (default: a new OS-temp folder, deleted afterwards); do not commit them. Windows only; not part of
// node scripts/check.mjs. Exit 0 when every step showed what it should and nothing was left running, 1 otherwise, 2 on a usage error.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { RUN_SCHEMA, readbackBefore, runRecords } from './fab-driver-cli-checks.mjs';
import { buildStampedPlan, editorEnv, launchArgs, PLAN_SCHEMA } from './fab-driver-plan.mjs';
import { parseLedger } from './fab-ledger.mjs';
import { projectFile } from './fab-probe-checks.mjs';
import { REHEARSAL_LABEL, REHEARSAL_SCHEMA, expectedRoots, rehearsalFacts, snapshotProject } from './fab-readback-checks.mjs';
import { machineTermsIn, scrub } from './receipt-sanitize.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const engine = flag('--engine') ? resolve(flag('--engine')) : null;
const usage = 'usage: node fab_readback_proof.mjs --engine <UE_5.8 folder> [--logs <dir>] [--receipt <file>] [--timeout <s>] [--date YYYY-MM-DD]';
if (!engine) { console.error(usage); process.exit(2); }
const here = import.meta.dirname;
const repoRoot = resolve(here, '..', '..', '..');
const receiptPath = resolve(flag('--receipt') || join(here, 'fab-readback-receipt.json'));
const logsGiven = !!flag('--logs');
const logs = resolve(flag('--logs') || mkdtempSync(join(tmpdir(), 'fab-readback-proof-logs-')));
mkdirSync(logs, { recursive: true });
const timeout = Number(flag('--timeout') || 900);
const editor = join(engine, 'Engine', 'Binaries', 'Win64', 'UnrealEditor.exe');
if (!existsSync(editor)) { console.error(`not found: ${editor}`); process.exit(2); }
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return undefined; } };
const ps = (command) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true }).stdout.trim();
const editorCount = () => Number(ps('@(Get-Process -Name UnrealEditor -ErrorAction SilentlyContinue).Count'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const say = (line) => console.log(line);

const editorsBefore = editorCount();
if (editorsBefore !== 0) { console.error(`refusing to start: ${editorsBefore} UnrealEditor process(es) already running`); process.exit(2); }

// 1. The project.
const PROJECT = 'FabReadbackRehearsal';
const PLUGINS = ['PythonScriptPlugin', 'EditorScriptingUtilities'];
const root = mkdtempSync(join(tmpdir(), 'fab-readback-proof-'));
const uproject = join(root, `${PROJECT}.uproject`);
writeFileSync(uproject, JSON.stringify(projectFile(PLUGINS), null, 2));

// 2. The synthetic run output. Placeholder ids; every value below is invented here, none came from Fab.
const LISTING = '00000000-0000-0000-0000-0000000000e1';
const TITLE = 'ReadbackRehearsal';
const SYNTHETIC = 'synthetic: built by fab_readback_proof.mjs, no Fab call; the results are invented, shaped as FabToolsetJson.cpp writes them';
const requests = [{ tool: 'GetFabListingDetails', args: { listingId: LISTING } }, { tool: 'InstallFabListing', args: { listingId: LISTING, assetFormat: 'glb' } }];
const built = buildStampedPlan(requests);
if (!built.ok || built.plan.schema !== PLAN_SCHEMA) { console.error('the synthetic plan was refused'); process.exit(2); }
const values = {
  // get_fab_listing_details (FabToolsetJson.cpp:1012-1078): fabUrl when non-empty, both AI flags always.
  GetFabListingDetails: {
    listingId: LISTING, title: 'Synthetic rehearsal listing', seller: 'Synthetic Seller', listingType: '3d-model', description: 'Synthetic.',
    tags: [], licenses: [{ name: 'Synthetic licence', licenseId: 'synthetic-licence', free: true }], free: true,
    fabUrl: `https://www.fab.com/listings/${LISTING}`, aiTrainingForbidden: true, aiGenerated: false,
  },
  // install_fab_listing handed-to-editor (FabToolsetJson.cpp:876-909): the title names the generic import folder.
  InstallFabListing: { listingId: LISTING, assetFormat: 'glb', title: TITLE, status: 'handed-to-editor', kind: 'content', message: 'synthetic' },
};
const wrap = (v) => JSON.stringify({ returnValue: JSON.stringify(v) });
const stamp = new Date().toISOString();
const rawReport = { calls: built.plan.calls.map((c) => ({ index: c.index, tool: c.tool, args: c.args, complete: true, error: '', value: wrap(values[c.tool]), startedAt: stamp, finishedAt: stamp })) };
const run = {
  schema: RUN_SCHEMA, mode: 'execute', launched: false, synthetic: SYNTHETIC,
  records: runRecords(built.plan, rawReport),
  ...readbackBefore(built.plan, () => snapshotProject({ projectDir: root, engineDir: engine })),
};
const install = run.records.find((r) => r.tool === 'InstallFabListing');
const destination = expectedRoots(install)[0].root;
const runFile = join(logs, 'run.json');
writeFileSync(runFile, JSON.stringify(run, null, 2));
say(`synthetic run: ${run.records.map((r) => `${r.tool} ${r.state}`).join(', ')}; before snapshot ${Object.keys(run.readback.before.files).length} file(s); destination ${destination}`);

// 3. The setup session: engine sample content duplicated into the destination and saved. Embedded Python 3.11; always writes its
// report and quits, as fab_readback.py does.
const SETUP_PY = String.raw`
import json, os, sys, traceback
import unreal

REPORT = os.environ.get("FAB_REHEARSAL_REPORT")
DEST = os.environ.get("FAB_REHEARSAL_DEST")
SOURCES = (("/Engine/BasicShapes/Cube", "SM_RehearsalCube"), ("/Engine/BasicShapes/BasicShapeMaterial", "M_RehearsalShape"),
           ("/Engine/BasicShapes/BasicShapeMaterial_Inst", "MI_RehearsalShape"))
report = {"schema": "agent-unreal-fab-rehearsal-setup@1", "engineVersion": unreal.SystemLibrary.get_engine_version(),
          "pythonVersion": sys.version.split()[0], "created": [], "problems": []}
state = {"t": 0.0, "busy": False, "done": False, "handle": None}


def work():
    for source, name in SOURCES:
        target = DEST + "/" + name
        asset = unreal.EditorAssetLibrary.duplicate_asset(source, target)
        if asset is None:
            report["problems"].append("could not duplicate " + source)
            continue
        saved = unreal.EditorAssetLibrary.save_asset(target, only_if_is_dirty=False)
        report["created"].append({"from": source, "package": target, "class": asset.get_class().get_name(), "saved": bool(saved)})


def finish():
    if state["done"]:
        return
    state["done"] = True
    try:
        if state["handle"] is not None:
            unreal.unregister_slate_post_tick_callback(state["handle"])
        with open(REPORT, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=2)
    finally:
        unreal.SystemLibrary.execute_console_command(None, "QUIT_EDITOR")


def tick(dt):
    # duplicate_asset and save_asset can tick Slate while they run: a re-entered tick must not start the work again.
    if state["done"] or state["busy"]:
        return
    state["t"] += dt
    if state["t"] < 1.0:
        return
    state["busy"] = True
    try:
        work()
    except Exception:
        report["error"] = traceback.format_exc()[-1500:]
    finish()


try:
    if not REPORT or not DEST or not DEST.startswith("/Game/Fab/"):
        report["refused"] = "FAB_REHEARSAL_REPORT and a /Game/Fab/ FAB_REHEARSAL_DEST are required"
        finish()
    else:
        state["handle"] = unreal.register_slate_post_tick_callback(tick)
except Exception:
    report["error"] = traceback.format_exc()[-1500:]
    finish()
`;
const setupScript = join(logs, 'rehearsal_setup.py');
const setupReportPath = join(logs, 'rehearsal-setup-report.json');
writeFileSync(setupScript, SETUP_PY);
let setupLaunch;
try { setupLaunch = launchArgs({ uproject, script: setupScript, log: join(logs, 'rehearsal-setup-editor.log') }); } catch (e) { console.error(e.message); process.exit(2); }

async function editorSession(argv, env) {
  const started = Date.now();
  let exit = null;
  let exited = false;
  let spawnError = null;
  let child = null;
  try {
    child = spawn(editor, argv, { env: editorEnv(process.env, env), stdio: 'ignore', windowsHide: true });
    child.on('exit', (code) => { exit = code; exited = true; });
    child.on('error', (e) => { spawnError = e; exited = true; });
  } catch (e) { spawnError = e; exited = true; }
  while (!exited && Date.now() < started + timeout * 1000) await sleep(500);
  const timedOut = !exited;
  if (timedOut) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  return { exit, timedOut, launched: !spawnError, seconds: Math.round((Date.now() - started) / 1000) };
}

say('setup session: duplicating engine sample content (rehearsal, not a Fab install)');
const setupEditor = await editorSession(setupLaunch, { FAB_REHEARSAL_REPORT: setupReportPath, FAB_REHEARSAL_DEST: destination });
const setupReport = readJson(setupReportPath) ?? null;
const folderOnDisk = join(root, 'Content', ...destination.split('/').slice(2));
const onDisk = existsSync(folderOnDisk) ? readdirSync(folderOnDisk).filter((n) => n.endsWith('.uasset')).sort() : [];
say(`  exit ${setupEditor.exit}, ${setupEditor.seconds} s; created ${setupReport?.created?.length ?? 0}; .uasset files on disk: ${onDisk.join(', ') || 'none'}`);

// 4-6. The read-back CLI, as a caller runs it.
const node = (label, argv) => {
  const r = spawnSync(process.execPath, [join(here, 'fab_readback.mjs'), ...argv], { encoding: 'utf8', windowsHide: true, timeout: (timeout + 120) * 1000 });
  writeFileSync(join(logs, `readback-${label}.stderr.txt`), r.stderr ?? '');
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { status: r.status, json };
};
const ledgerDir = join(logs, 'ledger');
const nothingDir = join(logs, 'ledger-nothing');
mkdirSync(ledgerDir, { recursive: true });
mkdirSync(nothingDir, { recursive: true });
const ledgerFile = join(ledgerDir, 'FabLedger.json');
const nothingLedger = join(nothingDir, 'FabLedger.json');
const readbackLogs = join(logs, 'readback-editor');

let landed = { status: null, json: null };
let repeat = { status: null, json: null };
let ledgerText = null;
let repeatIdentical = null;
if (onDisk.length) {
  say('read-back session: fab_readback.mjs --ledger (editor session 2)');
  landed = node('landed', ['--project', uproject, '--install-record', runFile, '--engine', engine, '--ledger', ledgerFile, '--logs', readbackLogs, '--timeout', String(timeout)]);
  ledgerText = existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : null;
  say(`  exit ${landed.status}; state ${landed.json?.readback?.state}; ledger ${landed.json?.ledger?.action}`);
  repeat = node('repeat', ['--project', uproject, '--install-record', runFile, '--engine', engine, '--no-editor', '--ledger', ledgerFile]);
  repeatIdentical = ledgerText !== null && existsSync(ledgerFile) && readFileSync(ledgerFile, 'utf8') === ledgerText;
  say(`  repeat: exit ${repeat.status}; ledger ${repeat.json?.ledger?.action}; byte-identical ${repeatIdentical}`);
}
const nowSnapshot = join(logs, 'now-snapshot.json');
const snap = spawnSync(process.execPath, [join(here, 'fab_readback.mjs'), '--project', uproject, '--snapshot-only', '--engine', engine, '--out', nowSnapshot], { encoding: 'utf8', windowsHide: true });
// The same install read back again with before equal to after, into the ledger that already holds the landed entry.
let reread = { status: null, json: null };
let rereadIdentical = null;
if (ledgerText !== null) {
  reread = node('reread-same-ledger', ['--project', uproject, '--install-record', runFile, '--before', nowSnapshot, '--engine', engine, '--ledger', ledgerFile, '--timeout', String(timeout)]);
  rereadIdentical = existsSync(ledgerFile) && readFileSync(ledgerFile, 'utf8') === ledgerText;
  say(`  re-read into the same ledger: exit ${reread.status}; state ${reread.json?.readback?.state}; ledger ${reread.json?.ledger?.action}; byte-identical ${rereadIdentical}`);
}
const nothing = node('nothing', ['--project', uproject, '--install-record', runFile, '--before', nowSnapshot, '--engine', engine, '--ledger', nothingLedger, '--timeout', String(timeout)]);
say(`nothing-landed: snapshot exit ${snap.status}; read-back exit ${nothing.status}; state ${nothing.json?.readback?.state}; ledger ${nothing.json?.ledger?.action}`);
const editorReport = readJson(join(readbackLogs, 'fab-readback-report.json')) ?? null;

const entryOf = (text) => { try { return parseLedger(text).entries[0] ?? null; } catch { return null; } };
const ledgerFacts = (text, output) => {
  const e = text ? entryOf(text) : null;
  return {
    action: output?.ledger?.action ?? null,
    entries: text ? (() => { try { return parseLedger(text).entries.length; } catch { return null; } })() : 0,
    fields: e ? Object.keys(e) : null,
    readbackState: e?.readbackState ?? null, landedPaths: e?.landedPaths ?? null, installState: e?.installState ?? null,
    aiTrainingForbidden: e?.aiTrainingForbidden ?? null, aiGenerated: e?.aiGenerated ?? null,
    licensesSource: e?.licenses?.source ?? null, entitledLicenses: e ? e.entitledLicenses : null,
    fabUrlKeptExactly: e ? e.fabUrl === values.GetFabListingDetails.fabUrl : null,
    // Each source's tool, and whether its at is the install's own finishedAt (the receipt keeps no timestamps).
    sources: e?.sources ? Object.fromEntries(Object.entries(e.sources).map(([k, v]) => [k, { tool: v.tool, atLastInstall: v.at === e.lastInstalledAt }])) : null,
    absent: e?.absent ?? null,
  };
};

// Cleanup: count (never stop) any process still naming the project, remove the project, then count UnrealEditor processes.
const needle = root.replace(/'/g, "''");
const leftoverProcesses = Number(ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${needle}') }).Count`));
rmSync(root, { recursive: true, force: true });
const editorsAfter = editorCount();
const cleanup = { projectRemoved: !existsSync(root), leftoverProcesses, unrealEditorProcessesBefore: editorsBefore, unrealEditorProcessesAfter: editorsAfter };

const buildVersion = readJson(join(engine, 'Engine', 'Build', 'Build.version')) ?? {};
const receipt = scrub({
  schema: REHEARSAL_SCHEMA,
  label: REHEARSAL_LABEL,
  date: flag('--date') || new Date().toISOString().slice(0, 10),
  entryPoint: 'examples/unreal/fab_toolset/fab_readback.mjs',
  engine: {
    buildVersion: `${buildVersion.MajorVersion}.${buildVersion.MinorVersion}.${buildVersion.PatchVersion} (CL ${buildVersion.Changelist})`,
    buildVersionNote: 'Engine/Build/Build.version names the patch one lower than the running editor reports; the changelist matches, from which we infer it is one build (an inference, not checked against the binaries)',
    reportedBySetupEditor: setupReport?.engineVersion ?? null, reportedByReadbackEditor: editorReport?.engineVersion ?? null,
    distribution: 'installed Launcher binary engine',
  },
  embeddedPython: { setupSession: setupReport?.pythonVersion ?? null, readbackSession: typeof editorReport?.pythonVersion === 'string' ? editorReport.pythonVersion.split(' ')[0] : null },
  project: { location: '<tmp>\\fab-readback-proof-<random>', plugins: PLUGINS },
  syntheticInstall: {
    label: SYNTHETIC, listingId: LISTING, assetFormat: 'glb', tools: run.records.map((r) => r.tool), states: run.records.map((r) => r.state),
    expectedRoot: destination, beforeSnapshotFiles: Object.keys(run.readback.before.files).length, beforeSnapshotFrom: 'readbackBefore in the run file',
  },
  setup: {
    label: REHEARSAL_LABEL,
    editor: setupEditor,
    created: (setupReport?.created ?? []).map((c) => ({ from: c.from, package: c.package, class: c.class, saved: c.saved === true })),
    problems: (setupReport?.problems ?? []).length, raisedError: !!setupReport?.error, uassetFilesOnDisk: onDisk.length,
  },
  landed: {
    label: REHEARSAL_LABEL,
    command: ['node', 'examples/unreal/fab_toolset/fab_readback.mjs', '--project', `<project>\\${PROJECT}.uproject`, '--install-record', '<logs>\\run.json',
      '--engine', '<engine>', '--ledger', '<logs>\\ledger\\FabLedger.json', '--logs', '<logs>\\readback-editor', '--timeout', String(timeout)],
    exitCode: landed.status,
    readback: rehearsalFacts(landed.json?.readback),
    editorReport: editorReport ? { written: true, refused: editorReport.refused ?? null, raisedError: !!editorReport.error, missing: (editorReport.missing ?? []).length,
      nativeReadBackLoaded: editorReport.nativeReadBack?.loaded ?? null, assetProbeLoaded: editorReport.assetProbe?.loaded ?? null } : { written: false },
    ledger: ledgerFacts(ledgerText, landed.json),
  },
  repeat: { exitCode: repeat.status, ledgerAction: repeat.json?.ledger?.action ?? null, ledgerByteIdentical: repeatIdentical },
  rereadIntoSameLedger: {
    how: 'the same install with a snapshot of now as --before (nothing landed since), into the ledger that holds the landed entry',
    exitCode: reread.status, readbackState: reread.json?.readback?.state ?? null, ledgerAction: reread.json?.ledger?.action ?? null,
    ledgerByteIdentical: rereadIdentical, entryReadbackState: reread.json?.ledger?.entry?.readbackState ?? null,
    entryLandedPaths: reread.json?.ledger?.entry?.landedPaths ?? null,
  },
  nothingLanded: {
    how: 'a snapshot of now as --before, so before equals after',
    snapshotExitCode: snap.status, exitCode: nothing.status, readback: rehearsalFacts(nothing.json?.readback),
    ledger: ledgerFacts(existsSync(nothingLedger) ? readFileSync(nothingLedger, 'utf8') : null, nothing.json),
  },
  cleanup,
}, [[logs, '<logs>'], [root, '<project>'], [engine, '<engine>'], [repoRoot, '<repo>'], [tmpdir(), '<tmp>'], [homedir(), '<home>']]);
const out = `${JSON.stringify(receipt, null, 2)}\n`;
const machine = machineTermsIn(out, [homedir(), userInfo().username, hostname()]);
const nonAscii = /[^\x09\x0a\x0d\x20-\x7e]/.test(out);
if (!logsGiven) rmSync(logs, { recursive: true, force: true });
if (machine.length || nonAscii) { console.error(`receipt NOT written: ${machine.length} machine-specific terms, non-ASCII ${nonAscii}`); process.exit(1); }
writeFileSync(receiptPath, out);
say(`receipt: ${receiptPath}`);
say(`cleanup: ${JSON.stringify(cleanup)}`);
const r = receipt;
const ok = setupEditor.exit === 0 && r.setup.created.length === 3 && r.landed.exitCode === 0 && r.landed.readback?.state === 'landed'
  && r.landed.readback?.factsRead === true
  && (r.landed.readback?.meshes?.length ?? 0) >= 1 && (r.landed.readback?.materials?.length ?? 0) >= 1 && r.landed.ledger.action === 'created'
  && r.repeat.ledgerAction === 'unchanged' && r.repeat.ledgerByteIdentical === true
  && r.rereadIntoSameLedger.exitCode === 1 && r.rereadIntoSameLedger.readbackState === 'nothing-landed' && r.rereadIntoSameLedger.ledgerAction === 'unchanged'
  && r.rereadIntoSameLedger.ledgerByteIdentical === true && r.rereadIntoSameLedger.entryReadbackState === 'landed'
  && JSON.stringify(r.rereadIntoSameLedger.entryLandedPaths) === JSON.stringify(r.landed.ledger.landedPaths)
  && r.nothingLanded.exitCode === 1 && r.nothingLanded.readback?.state === 'nothing-landed' && r.nothingLanded.ledger.readbackState === 'nothing-landed'
  && cleanup.projectRemoved && leftoverProcesses === 0 && editorsAfter === 0;
say(ok ? 'rehearsal passed' : 'rehearsal did NOT show everything it should; see the receipt');
process.exit(ok ? 0 : 1);
