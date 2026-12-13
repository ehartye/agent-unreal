// node examples/unreal/fab_toolset/fab_readback.mjs --project <Project.uproject> --snapshot-only --out <snapshot.json> [--engine <UE root>]
// node examples/unreal/fab_toolset/fab_readback.mjs --project <Project.uproject> --install-record <run.json> [--before <snapshot.json>]
//   [--engine <UE root>] [--no-editor] [--ledger [<FabLedger.json>]] [--out <record.json>] [--logs <dir>] [--timeout <s>]
// Reads back what a Fab install landed in a project (fab-readback-checks.mjs). InstallFabListing hands a download to the editor and
// returns; its result names no landed path and nothing signals when the import is done (FabToolsetJson.cpp:892-893, FabToolset.cpp:
// 586-590). So the read-back compares two file-system snapshots of the project, taken before the install and now.
//
// The before snapshot: fab_driver.mjs --execute takes one for every plan with an InstallFabListing call, before it starts the editor,
// and puts it in its run output (readback.before). Given that run output as --install-record, this reads it from there. --before
// <snapshot.json> wins over it. --snapshot-only takes one by hand: it writes it to --out and launches nothing: every .uasset/.umap
// under <Project>/Content, every .uplugin under <Project>/Plugins and, with --engine, under <Engine>/Engine/Plugins/Marketplace, each
// with its size and modification time. It holds no absolute path.
//
// Otherwise it reads the InstallFabListing record from --install-record (the output of fab_driver.mjs, schema
// agent-unreal-fab-driver-run@1, or one makeRecord; it must hold exactly one InstallFabListing call), takes the after snapshot, and
// builds the read-back record (schema agent-unreal-fab-readback@1): state landed, nothing-landed (both snapshots, nothing attributable
// changed) or not-inventoried (no before snapshot and no folder named after the install, or an install record whose call started no
// download, such as choose-file or an error; see buildReadback). completionSignal is always 'none': nothing-landed may only mean the
// import is still running.
//
// When content landed and --no-editor is absent, it starts one editor on the project, as a separate session from the install's,
// with -ExecCmds="py fab_readback.py" -RenderOffScreen -unattended (launchArgs, as fab_driver.mjs). fab_readback.py rescans the asset
// registry, counts each landed package's class and describes meshes (unreal_import_native.py read_back) and materials
// (asset_probe.py), then quits. It needs --engine, a project that enables PythonScriptPlugin, and no other editor on the project.
// Unless --no-editor is given, it refuses (exit 2) up front, whatever has landed: when the path of fab_readback.py contains a space or
// a comma, which -ExecCmds would split, when --engine is missing, or when the engine has no UnrealEditor.exe. --timeout (default
// 600 s) bounds that editor; on timeout this stops only the editor it started. The editor's environment drops every FAB_READBACK_*,
// FAB_DRIVER_* and PROBE_* variable and AGENT_ENGINE_IMPORT_REQUEST, which would make the importer module run an import. The
// request, the editor's report and its log go to a new OS-temp folder, deleted when the session went cleanly, or to --logs (kept).
//
// --ledger records the install in the provenance ledger (fab-ledger.mjs recordInstall) after the read-back: at the path given, or
// with no value at <ProjectDir>/FabLedger.json. Every record in the run file goes with it, so a GetFabListingDetails,
// SearchFabMyLibrary or SearchFabListings record of the same listing in the same run supplies fabUrl, seller, licences and (details
// only) the NoAI flags. The ledger is read before any snapshot or editor: a file that is not a ledger (malformed JSON, a byte order
// mark, another schema), a folder, or a missing parent folder is refused (exit 2) and left as it is. An install record whose call
// handed no download to the editor (choose-file, an engine error, incomplete) is not recorded: the output says
// { action: 'not-recorded', reason } and the exit code follows the read-back. With --ledger, stdout (and --out) carries
// { schema: agent-unreal-fab-readback-run@1, readback: <record>, ledger: { action, path, entry? | reason? } }, where action is
// created, updated, unchanged or not-recorded and path has the project folder as <project>.
//
// --out, --ledger and --logs are refused (exit 2, nothing written) under the rules fab_driver.mjs applies to its --report and --logs
// (fab-driver-cli-checks.mjs outputPathProblem): not the .uproject or any .uproject file, not inside the project's Content, Config,
// Source or Plugins folder, no device, UNC or alternate-data-stream form, and judged on where the path really goes. --out may replace
// only an earlier output of this tool; --out may not be the --ledger or the --before file; the nearest existing folder above --out
// and --logs must be a folder, not a file. A flag given an empty value (--ledger "", --out "", --before "", --engine "", ...) is
// refused, never read as absent; --ledger with no value at all still means the project's default.
// The --before snapshot must be one: a file holding null, false or anything else that is not a snapshot is refused, and so is one
// taken later than now (it cannot be from before the install).
// --out is staged before the ledger is written (its folder made, a temp file created beside it), so an --out the system refuses
// leaves the ledger as it was; the output then replaces --out through a rename. A symbolic-link --ledger is written through to its
// target (fab-ledger.mjs recordInstall).
//
// stdout carries the JSON (also written to --out); progress goes to stderr. It holds no absolute path: text from the editor has the
// project, engine, checkout and temp folders, home folders and any other drive or UNC path replaced. A project that does not enable
// PythonScriptPlugin runs no script, so the editor step then waits until --timeout.
// Every read-back record says whether the editor facts were read: factsRead true only when fab_readback.py wrote a report that was
// neither refused nor ended by an exception; otherwise factsNotReadReason says why (--no-editor, the editor did not start, timed
// out or wrote no report, nothing landed in /Game). A landed install is still recorded in the ledger when the facts were not read:
// its landed paths come from the snapshots, not from the editor.
// Every read-back record says whether the editor facts were read; a report that described none of the landed packages counts as
// not read (fab-readback-checks.mjs buildReadback).
// Exit codes, the first that applies:
//   2  a usage error (bad arguments, an unreadable --install-record or --before, a refused --out, --ledger or --logs, a ledger file
//      that is not a ledger), with nothing on stdout; or the ledger could not be read or written after the read-back (a read-only
//      file, a full disk: the file is left as it was), which then is on stdout with ledger.action 'refused' and the error; or any
//      other failure (an --out the system refused, an unexpected error), with { schema: agent-unreal-fab-readback-error@1, error:
//      { code, message }, output } on stdout, output being what would have been printed, or null
//   1  nothing-landed or not-inventoried, or a landed read-back the ledger did not record (ledger.action not-recorded)
//   3  landed with content under /Game, --no-editor not given, and the editor facts were not read (factsRead false); the record
//      and any ledger entry are written as for exit 0
//   0  landed (and, with --ledger, the install is in the ledger), with the editor facts read, --no-editor given, or no /Game content
// Windows only for the editor step.
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath, { basename, dirname, join, resolve } from 'node:path';
import { RUN_SCHEMA, canonicalPath, outputPathFormProblem, outputPathProblem } from './fab-driver-cli-checks.mjs';
import { editorEnv, launchArgs } from './fab-driver-plan.mjs';
import { INSTALL_STATES, LedgerError, buildEntry, defaultLedgerPath, readLedger, recordInstall } from './fab-ledger.mjs';
import {
  READBACK_RUN_SCHEMA, READBACK_SCHEMA, SNAPSHOT_SCHEMA, buildReadback, landedContent, landedContentPaths, pickInstallRecord, redactPaths,
  snapshotProblems, snapshotProject,
} from './fab-readback-checks.mjs';

const USAGE = [
  'usage: node fab_readback.mjs --project <Project.uproject> --snapshot-only --out <snapshot.json> [--engine <UE root>]',
  '       node fab_readback.mjs --project <Project.uproject> --install-record <run.json> [--before <snapshot.json>]',
  '         [--engine <UE root>] [--no-editor] [--ledger [<FabLedger.json>]] [--out <file>] [--logs <dir>] [--timeout <seconds>]',
].join('\n');
const EXIT = Object.freeze({ landed: 0, notLanded: 1, usage: 2, factsNotRead: 3 });
const ERROR_SCHEMA = 'agent-unreal-fab-readback-error@1';
const VALUE_FLAGS = new Set(['--project', '--engine', '--install-record', '--before', '--out', '--logs', '--timeout']);
const SWITCHES = new Set(['--snapshot-only', '--no-editor']);
/** The outputs --out may replace: a snapshot, a read-back record, or a read-back with its ledger result. */
const OUT_SCHEMAS = Object.freeze([SNAPSHOT_SCHEMA, READBACK_SCHEMA, READBACK_RUN_SCHEMA]);

const say = (line) => process.stderr.write(`${line}\n`);
const usage = (why) => { say(`${why}\n${USAGE}`); process.exit(EXIT.usage); };
const readJson = (p, what) => {
  try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return usage(`${what} ${p} is not readable JSON (${e.code ?? e.name})`); }
};
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// Machine paths text may carry, longest first; nothing printed keeps them. Filled in as soon as the paths are known.
let redact = [];
// What the run would print, once known: carried in the error object when a later step fails.
let pending = null;
// --out's staged temp file, removed if the run fails before it is renamed.
let outTemp = null;
/** Exit 2 with a JSON error object on stdout: never a bare crash. */
function fail(error, code = error?.code ?? error?.name ?? 'ERROR') {
  if (outTemp) { try { unlinkSync(outTemp); } catch { /* not created, or already renamed */ } }
  const message = redactPaths(String(error?.message ?? error), redact);
  process.stdout.write(`${JSON.stringify({ schema: ERROR_SCHEMA, error: { code, message }, output: pending }, null, 2)}\n`);
  say(`failed: ${code}: ${message}`);
  process.exit(EXIT.usage);
}
const systemReason = (e) => `${e?.code ?? e?.name ?? 'error'}${e?.syscall ? ` (${e.syscall})` : ''}`;

try {
  const options = { timeout: 600 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (SWITCHES.has(flag)) { options[flag.slice(2)] = true; continue; }
    if (flag === '--ledger') {
      // The value is optional: without one (end of line or another flag next) the ledger is the project's default. An explicit
      // empty value names no file and is refused.
      const next = argv[i + 1];
      if (next === '') usage('--ledger "" names no file: give a path, or --ledger alone for <ProjectDir>/FabLedger.json');
      if (next !== undefined && !next.startsWith('--')) { options.ledger = next; i += 1; } else options.ledger = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) usage(`unknown argument ${JSON.stringify(flag)}`);
    const value = argv[i + 1];
    if (value === undefined) usage(`${flag} needs a value`);
    if (value === '') usage(`${flag} "" is empty: give a value or leave the flag out`);
    i += 1;
    options[flag.slice(2)] = value;
  }
  const timeout = Number(options.timeout);
  if (!Number.isFinite(timeout) || timeout <= 0) usage(`--timeout must be a positive number of seconds, not ${JSON.stringify(options.timeout)}`);
  if (options.project === undefined) usage('--project <Project.uproject> is required');
  const uproject = resolve(options.project);
  if (!/\.uproject$/i.test(uproject) || !existsSync(uproject)) usage(`no .uproject at ${uproject}`);
  const projectDir = dirname(uproject);
  const engine = options.engine !== undefined ? resolve(options.engine) : null;
  if (engine && !existsSync(join(engine, 'Engine'))) usage(`no Engine folder under --engine ${engine}`);
  if (options['snapshot-only'] && options.out === undefined) usage('--snapshot-only needs --out <file>');
  if (options['snapshot-only'] && (options['install-record'] !== undefined || options.before !== undefined || options.ledger !== undefined)) usage('--snapshot-only takes no --install-record, --before or --ledger');
  if (!options['snapshot-only'] && options['install-record'] === undefined) usage('--install-record <file> is required (or --snapshot-only)');

  // --out, --ledger and --logs, checked before anything is read or written: the rules of fab_driver.mjs --report and --logs. --out and
  // the ledger must also stay out of what the snapshot reads (Content, Plugins), or the next snapshot would count them.
  const out = options.out !== undefined ? resolve(options.out) : null;
  const ledgerPath = options.ledger === true ? defaultLedgerPath(uproject) : options.ledger !== undefined ? resolve(options.ledger) : null;
  const logsDir = options.logs !== undefined ? resolve(options.logs) : null;
  const repo = resolve(import.meta.dirname, '..', '..', '..');
  redact = [[projectDir, '<project>'], [engine, '<engine>'], [repo, '<repo>'], [logsDir, '<logs>'], [tmpdir(), '<tmp>']]
    .filter(([p]) => p).sort((a, b) => b[0].length - a[0].length);
  const real = (p) => canonicalPath(p, realpathSync.native, nodePath);
  const existing = (p) => {
    if (!existsSync(p)) return null;
    const isDirectory = statSync(p).isDirectory();
    return { isDirectory, text: isDirectory ? null : readFileSync(p, 'utf8') };
  };
  const outputs = [['out', options.out, out], ['ledger', typeof options.ledger === 'string' ? options.ledger : null, ledgerPath], ['logs', options.logs, logsDir]];
  for (const [kind, given, p] of outputs) {
    const flag = `--${kind}`;
    const why = p && ((given && outputPathFormProblem(given, flag)) ?? outputPathFormProblem(p, flag));
    if (why) usage(`refused, nothing launched or written: ${why}`);
  }
  // The folders --out and --logs go in are made later: the nearest folder that exists above each must be a folder, or that
  // would fail after the ledger was written. Checked before any path is resolved on the disk (a file in the way is ENOENT to
  // realpath on Windows, ENOTDIR on POSIX).
  const nearestIsFile = (p) => {
    let at = p;
    while (!existsSync(at)) { const up = dirname(at); if (up === at) return null; at = up; }
    return statSync(at).isDirectory() ? null : at;
  };
  for (const [flag, folder] of [['--out', out && dirname(out)], ['--logs', logsDir && dirname(logsDir)]]) {
    const file = folder && nearestIsFile(folder);
    if (file) usage(`refused, nothing launched or written: ${flag} goes through ${file}, which is a file, not a folder`);
  }
  for (const [kind, , p] of outputs) {
    const why = p && outputPathProblem({ path: real(p), uproject: real(uproject), kind, existing: existing(p), overwritable: OUT_SCHEMAS });
    if (why) usage(`refused, nothing launched or written: ${why}`);
  }
  const fold = (p) => { const t = p.replace(/[\\/]+/g, '/'); return process.platform === 'win32' ? t.toLowerCase() : t; };
  const same = (a, b) => fold(real(a)) === fold(real(b));
  if (out && ledgerPath && same(out, ledgerPath)) usage('refused, nothing launched or written: --out and --ledger are the same file');
  if (out && options.before !== undefined && same(out, resolve(options.before))) usage('refused, nothing launched or written: --out and --before are the same file; the output would replace the snapshot it was read from');

  /** Makes --out's folder and a temp file beside it: a refused --out fails here, before anything else is written. */
  const stageOut = () => {
    if (!out) return;
    try {
      mkdirSync(dirname(out), { recursive: true });
      const temp = join(dirname(out), `.${basename(out)}.${process.pid}.${randomUUID()}.tmp`);
      writeFileSync(temp, '', { flag: 'wx' });
      outTemp = temp;
    } catch (e) { fail(new Error(`--out could not be written: ${systemReason(e)}; nothing else was written`), 'OUT_WRITE'); }
  };
  /** The output's text, written to --out (staged) through a rename. */
  const commitOut = (value) => {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (out) {
      try { writeFileSync(outTemp, text); renameSync(outTemp, out); outTemp = null; } catch (e) {
        pending = value;
        fail(new Error(`--out could not be written: ${systemReason(e)}`), 'OUT_WRITE');
      }
    }
    return text;
  };

  if (options['snapshot-only']) {
    const snapshot = snapshotProject({ projectDir, engineDir: engine });
    stageOut();
    commitOut(snapshot);
    say(`snapshot of ${Object.keys(snapshot.files).length} file(s) written to ${out}${snapshot.skipped.length ? ` (${snapshot.skipped.length} file(s) with no package name left out)` : ''}; nothing launched`);
    process.exit(0);
  }

  const run = readJson(resolve(options['install-record']), '--install-record');
  const picked = pickInstallRecord(run);
  if (picked.error) usage(picked.error);
  // Every record of the run: listing records beside the install supply the ledger's listing facts.
  const runRecords = run?.schema === RUN_SCHEMA && Array.isArray(run.records) ? run.records : [picked.record];
  let before = null;
  let beforeFrom = null;
  if (options.before !== undefined) {
    before = readJson(resolve(options.before), '--before');
    beforeFrom = '--before';
  } else if (run?.schema === RUN_SCHEMA && run.readback?.before !== undefined && run.readback?.before !== null) {
    before = run.readback.before;
    beforeFrom = 'the run output (readback.before)';
  }
  if (beforeFrom) {
    // Whatever the file holds (null and false included) must be a snapshot: a --before is never quietly read as none.
    const problems = snapshotProblems(before);
    if (problems.length) usage(`the before snapshot from ${beforeFrom} is not a snapshot: ${problems.join('; ')}`);
    if (Date.parse(before.takenAt) > Date.now()) usage(`the before snapshot from ${beforeFrom} was taken at ${before.takenAt}, later than now: it cannot be from before the install`);
  }

  // The ledger, before any snapshot or editor: a file that is not a ledger is refused now and left as it is, and an install record the
  // ledger cannot take is known before an editor session is spent.
  let notRecorded = null;
  if (ledgerPath) {
    try {
      const { exists } = readLedger(ledgerPath);
      if (!exists) {
        let parent;
        try { parent = statSync(dirname(ledgerPath)); } catch { parent = null; }
        if (!parent?.isDirectory()) usage(`refused, nothing launched or written: the folder of --ledger ${ledgerPath} does not exist`);
      }
    } catch (e) {
      if (e instanceof LedgerError) usage(`refused, nothing launched or written: --ledger ${ledgerPath}: ${e.message}; the file is left as it is`);
      throw e;
    }
    if (!INSTALL_STATES.includes(picked.record.state)) {
      notRecorded = `the install record's state is ${picked.record.state ?? 'missing'}: only an install that handed a download to the editor (${INSTALL_STATES.join(', ')}) is recorded`;
    } else {
      try { buildEntry({ installRecord: picked.record, records: runRecords }); } catch (e) {
        if (e instanceof LedgerError) usage(`refused, nothing launched or written: the ledger cannot take this install record: ${e.message}`);
        throw e;
      }
    }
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
  if (beforeFrom) say(`before snapshot from ${beforeFrom}, taken ${before.takenAt}`);

  const after = snapshotProject({ projectDir, engineDir: engine });
  let record = buildReadback({ installRecord: picked.record, before, after, factsNotRead: options['no-editor'] ? '--no-editor' : null, redact });
  pending = record;
  const content = landedContent(record);

  if (content.length && !options['no-editor']) {
    const logs = logsDir ?? mkdtempSync(join(tmpdir(), 'fab-readback-'));
    mkdirSync(logs, { recursive: true });
    const requestPath = join(logs, 'fab-readback-request.json');
    const reportPath = join(logs, 'fab-readback-report.json');
    const logPath = join(logs, 'fab-readback-editor.log');
    rmSync(reportPath, { force: true });
    writeFileSync(requestPath, JSON.stringify({
      schema: 'agent-unreal-fab-readback-request@1',
      packages: content,
      nativeReadBack: join(repo, 'skills', 'unreal-import', 'scripts', 'unreal_import_native.py'),
      assetProbe: resolve(import.meta.dirname, '..', 'editor_probes', 'asset_probe.py'),
    }, null, 2));
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FAB_READBACK_|PROBE_|AGENT_ENGINE_IMPORT_REQUEST$)/i.test(k)));
    say(`fab read-back: editor on ${uproject} for ${content.length} landed package(s); request, report and log in ${logs}`);
    const started = Date.now();
    let exit = null;
    let exited = false;
    let spawnError = null;
    let child = null;
    // A file the system cannot run makes spawn throw rather than emit 'error': either way the editor did not start.
    try {
      child = spawn(editor, launchArgs({ uproject, script, log: logPath }), {
        env: editorEnv(base, { FAB_READBACK_REQUEST: requestPath, FAB_READBACK_REPORT: reportPath }), stdio: 'ignore', windowsHide: true,
      });
      child.on('exit', (code) => { exit = code; exited = true; });
      child.on('error', (e) => { spawnError = e; exited = true; });
    } catch (e) { spawnError = e; exited = true; }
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
    const factsNotRead = facts ? null : spawnError ? 'the editor did not start' : timedOut ? `the editor timed out after ${timeout} s` : 'the editor wrote no read-back report';
    record = buildReadback({ installRecord: picked.record, before, after, editorFacts: facts, factsNotRead, redact });
    record.problems.push(...redactPaths(editorProblems, redact));
    pending = record;
    if (logsDir) say(`  kept the request, report and editor log in ${logs} (--logs)`);
    else if (editorProblems.length || !record.factsRead) say(`  kept the request, report and editor log in ${logs}`);
    else rmSync(logs, { recursive: true, force: true });
  } else if (content.length) {
    record.problems.push('--no-editor: classes, meshes and materials were not read');
  }

  // Landed content whose facts the editor step should have read and did not: exit 3 (the record and the ledger entry are still written).
  const factsMissing = record.state === 'landed' && !options['no-editor'] && landedContentPaths(record).length > 0 && !record.factsRead;
  let exitCode = record.state !== 'landed' ? EXIT.notLanded : factsMissing ? EXIT.factsNotRead : EXIT.landed;
  let output = record;
  // --out first: staged before the ledger changes, so an --out the system refuses leaves the ledger as it was.
  stageOut();
  if (ledgerPath) {
    const shown = redactPaths(ledgerPath, redact).replace(/\\/g, '/');
    let ledger;
    if (notRecorded) ledger = { action: 'not-recorded', path: shown, reason: notRecorded };
    else {
      try {
        const done = recordInstall({ ledgerPath, installRecord: picked.record, records: runRecords, readback: record });
        ledger = { action: done.action, path: shown, entry: done.entry };
      } catch (e) {
        if (!(e instanceof LedgerError)) throw e;
        // The ledger was checked up front, so this is a ledger changed meanwhile or a read or write the system refused (a read-only
        // file, a full disk); recordInstall left the file as it was.
        ledger = { action: 'refused', path: shown, error: redactPaths(e.message, redact) };
        exitCode = EXIT.usage;
      }
    }
    // Exit 0 promises a landed install that is in the ledger: a landed read-back the ledger did not take (an incomplete install
    // call, which may have started a download but is not a recorded install) exits 1.
    if (ledger.action === 'not-recorded' && (exitCode === EXIT.landed || exitCode === EXIT.factsNotRead)) exitCode = EXIT.notLanded;
    output = { schema: READBACK_RUN_SCHEMA, readback: record, ledger };
    pending = output;
    say(`ledger: ${ledger.action} at ${shown}${ledger.reason ? ` (${ledger.reason})` : ''}${ledger.error ? ` (${ledger.error})` : ''}`);
  }

  process.stdout.write(commitOut(output));
  say(`read-back: ${record.state}, ${record.landedPaths.length} landed path(s), editor facts ${record.factsRead ? 'read' : `not read (${record.factsNotReadReason})`}${record.problems.length ? `; ${record.problems.length} problem(s)` : ''}`);
  process.exit(exitCode);
} catch (error) {
  fail(error);
}
