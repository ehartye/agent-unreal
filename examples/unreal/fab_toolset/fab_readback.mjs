// node examples/unreal/fab_toolset/fab_readback.mjs --project <Project.uproject> --snapshot-only --out <snapshot.json> [--engine <UE root>]
// node examples/unreal/fab_toolset/fab_readback.mjs --project <Project.uproject> --install-record <run.json> [--before <snapshot.json>]
//   [--engine <UE root>] [--no-editor] [--out <record.json>] [--timeout <s>]
// Reads back what a Fab install landed in a project (fab-readback-checks.mjs). InstallFabListing hands a download to the editor and
// returns; its result names no landed path and nothing signals when the import is done (FabToolsetJson.cpp:892-893, FabToolset.cpp:
// 586-590). So the read-back compares two file-system snapshots of the project, taken before the install and now.
//
// --snapshot-only writes a before snapshot to --out and launches nothing: every .uasset/.umap under <Project>/Content, every .uplugin
// under <Project>/Plugins and, with --engine, under <Engine>/Engine/Plugins/Marketplace, each with its size and modification time. It
// holds no absolute path. Take it before the install.
//
// Otherwise it reads the InstallFabListing record from --install-record (the output of fab_driver.mjs, schema
// agent-unreal-fab-driver-run@1, or one makeRecord; it must hold exactly one InstallFabListing call), takes the after snapshot, and
// builds the read-back record (schema agent-unreal-fab-readback@1): state landed, nothing-landed (both snapshots, nothing attributable
// changed) or not-inventoried (no before snapshot and no folder named after the install, or an install record whose call started no
// download, such as choose-file or an error; see buildReadback). completionSignal is
// always 'none': nothing-landed may only mean the import is still running.
//
// When content landed and --no-editor is absent, it starts one editor on the project, as a separate session from the install's,
// with -ExecCmds="py fab_readback.py" -RenderOffScreen -unattended (launchArgs, as fab_driver.mjs). fab_readback.py rescans the asset
// registry, counts each landed package's class and describes meshes (unreal_import_native.py read_back) and materials
// (asset_probe.py), then quits. It needs --engine, a project that enables PythonScriptPlugin, and no other editor on the project.
// Unless --no-editor is given, it refuses (exit 2) up front, whatever has landed: when the path of fab_readback.py contains a space or
// a comma, which -ExecCmds would split, when --engine is missing, or when the engine has no UnrealEditor.exe. --timeout (default
// 600 s) bounds that editor; on timeout this stops only the editor it started. The editor's environment drops every FAB_READBACK_*,
// FAB_DRIVER_* and PROBE_* variable and AGENT_ENGINE_IMPORT_REQUEST, which would make the importer module run an import.
//
// stdout carries the read-back record as JSON (also written to --out); progress goes to stderr. The record holds no absolute path:
// text from the editor has the project, engine, checkout and temp folders, home folders and any other drive or UNC path replaced.
// A project that does not enable PythonScriptPlugin runs no script, so the editor step then waits until --timeout.
// Exit 0 when the state is landed, 1 for nothing-landed or not-inventoried, 2 on a usage error (bad arguments, an unreadable
// --install-record or --before, an --out inside the project's Content or Plugins folder). Windows only for the editor step.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { editorEnv, launchArgs } from './fab-driver-plan.mjs';
import { buildReadback, landedContent, pickInstallRecord, redactPaths, snapshotProblems, snapshotProject } from './fab-readback-checks.mjs';

const USAGE = [
  'usage: node fab_readback.mjs --project <Project.uproject> --snapshot-only --out <snapshot.json> [--engine <UE root>]',
  '       node fab_readback.mjs --project <Project.uproject> --install-record <run.json> [--before <snapshot.json>]',
  '         [--engine <UE root>] [--no-editor] [--out <record.json>] [--timeout <seconds>]',
].join('\n');
const EXIT = Object.freeze({ landed: 0, notLanded: 1, usage: 2 });
const VALUE_FLAGS = new Set(['--project', '--engine', '--install-record', '--before', '--out', '--timeout']);
const SWITCHES = new Set(['--snapshot-only', '--no-editor']);

const say = (line) => process.stderr.write(`${line}\n`);
const usage = (why) => { say(`${why}\n${USAGE}`); process.exit(EXIT.usage); };
const readJson = (p, what) => {
  try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return usage(`${what} ${p} is not readable JSON (${e.code ?? e.name})`); }
};
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

const options = { timeout: 600 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i];
  if (SWITCHES.has(flag)) { options[flag.slice(2)] = true; continue; }
  if (!VALUE_FLAGS.has(flag)) usage(`unknown argument ${JSON.stringify(flag)}`);
  const value = argv[i + 1];
  if (value === undefined) usage(`${flag} needs a value`);
  i += 1;
  options[flag.slice(2)] = value;
}
const timeout = Number(options.timeout);
if (!Number.isFinite(timeout) || timeout <= 0) usage(`--timeout must be a positive number of seconds, not ${JSON.stringify(options.timeout)}`);
if (!options.project) usage('--project <Project.uproject> is required');
const uproject = resolve(options.project);
if (!/\.uproject$/i.test(uproject) || !existsSync(uproject)) usage(`no .uproject at ${uproject}`);
const projectDir = dirname(uproject);
const engine = options.engine ? resolve(options.engine) : null;
if (engine && !existsSync(join(engine, 'Engine'))) usage(`no Engine folder under --engine ${engine}`);
if (options['snapshot-only'] && !options.out) usage('--snapshot-only needs --out <file>');
if (options['snapshot-only'] && (options['install-record'] || options.before)) usage('--snapshot-only takes no --install-record or --before');
if (!options['snapshot-only'] && !options['install-record']) usage('--install-record <file> is required (or --snapshot-only)');

// --out must not land in what the snapshot reads, or the next snapshot would count it.
const out = options.out ? resolve(options.out) : null;
const inside = (child, parent) => { const r = relative(parent, child); return r === '' || (!!r && !r.startsWith('..') && !isAbsolute(r)); };
const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
if (out && ['Content', 'Plugins'].some((d) => inside(fold(out), fold(join(projectDir, d))))) usage(`--out may not be inside the project's Content or Plugins folder: ${out}`);
const write = (value) => {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, text); }
  return text;
};

if (options['snapshot-only']) {
  const snapshot = snapshotProject({ projectDir, engineDir: engine });
  write(snapshot);
  say(`snapshot of ${Object.keys(snapshot.files).length} file(s) written to ${out}; nothing launched`);
  process.exit(0);
}

const picked = pickInstallRecord(readJson(resolve(options['install-record']), '--install-record'));
if (picked.error) usage(picked.error);
let before = null;
if (options.before) {
  before = readJson(resolve(options.before), '--before');
  const problems = snapshotProblems(before);
  if (problems.length) usage(`--before is not a snapshot: ${problems.join('; ')}`);
}

// The editor step, checked before any snapshot is taken, so the answer does not depend on whether anything has landed yet: the
// script path first (it must not reach -ExecCmds with a space or comma), then the engine and its editor. --snapshot-only exited above.
const script = join(import.meta.dirname, 'fab_readback.py');
const editor = engine && join(engine, 'Engine', 'Binaries', 'Win64', 'UnrealEditor.exe');
if (!options['no-editor']) {
  try { launchArgs({ uproject, script, log: 'check' }); } catch (e) { usage(e.message.replace('the driver path', 'the path of fab_readback.py')); }
  if (!engine) usage('--engine <UE root> is needed to read landed content in the editor (or pass --no-editor)');
  if (!existsSync(editor)) usage(`not found: ${editor}`);
}

const after = snapshotProject({ projectDir, engineDir: engine });
// Machine paths the editor's text may carry, longest first; the record keeps none of them.
const repo = resolve(import.meta.dirname, '..', '..', '..');
const redact = [[projectDir, '<project>'], [engine, '<engine>'], [repo, '<repo>'], [tmpdir(), '<tmp>']]
  .filter(([p]) => p).sort((a, b) => b[0].length - a[0].length);
let record = buildReadback({ installRecord: picked.record, before, after, redact });
const content = landedContent(record);

if (content.length && !options['no-editor']) {
  const logs = mkdtempSync(join(tmpdir(), 'fab-readback-'));
  const requestPath = join(logs, 'fab-readback-request.json');
  const reportPath = join(logs, 'fab-readback-report.json');
  const logPath = join(logs, 'fab-readback-editor.log');
  writeFileSync(requestPath, JSON.stringify({
    schema: 'agent-unreal-fab-readback-request@1',
    packages: content,
    nativeReadBack: join(repo, 'skills', 'unreal-import', 'scripts', 'unreal_import_native.py'),
    assetProbe: resolve(import.meta.dirname, '..', 'editor_probes', 'asset_probe.py'),
  }, null, 2));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FAB_READBACK_|PROBE_|AGENT_ENGINE_IMPORT_REQUEST$)/i.test(k)));
  say(`fab read-back: editor on ${uproject} for ${content.length} landed package(s); request, report and log in ${logs}`);
  const started = Date.now();
  const child = spawn(editor, launchArgs({ uproject, script, log: logPath }), {
    env: editorEnv(base, { FAB_READBACK_REQUEST: requestPath, FAB_READBACK_REPORT: reportPath }), stdio: 'ignore', windowsHide: true,
  });
  let exit = null;
  let exited = false;
  let spawnError = null;
  child.on('exit', (code) => { exit = code; exited = true; });
  child.on('error', (e) => { spawnError = e; exited = true; });
  while (!exited && Date.now() < started + timeout * 1000) await sleep(500);
  const timedOut = !exited;
  if (timedOut) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    say(`  timed out after ${timeout} s: stopped the editor this run started (PID ${child.pid})`);
  }
  let facts = null;
  try { facts = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { facts = null; }
  const editorProblems = [];
  if (spawnError) editorProblems.push(`the editor did not start (${spawnError.code ?? spawnError.message})`);
  if (timedOut) editorProblems.push(`the editor timed out after ${timeout} s`);
  else if (exit !== 0 && !spawnError) editorProblems.push(`the editor exited ${exit}`);
  if (!facts) editorProblems.push('the editor wrote no read-back report: classes, meshes and materials were not read');
  else if (facts.refused) editorProblems.push(`fab_readback.py refused the request: ${facts.refused}`);
  else if (facts.error) editorProblems.push('fab_readback.py raised an exception (see its report in the kept logs)');
  record = buildReadback({ installRecord: picked.record, before, after, editorFacts: facts && !facts.refused ? facts : null, redact });
  record.problems.push(...redactPaths(editorProblems, redact));
  if (editorProblems.length) say(`  kept the request, report and editor log in ${logs}`);
  else rmSync(logs, { recursive: true, force: true });
} else if (content.length) {
  record.problems.push('--no-editor: classes, meshes and materials were not read');
}

process.stdout.write(write(record));
say(`read-back: ${record.state}, ${record.landedPaths.length} landed path(s)${record.problems.length ? `; ${record.problems.length} problem(s)` : ''}`);
process.exit(record.state === 'landed' ? EXIT.landed : EXIT.notLanded);
