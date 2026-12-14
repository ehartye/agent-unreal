// pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_ac3.mjs
//   --engine "<UE root>" --project "<Project.uproject>" --out "<evidence dir>"
//   [--listing-id <id> --asset-format <fmt> [--engine-version <v>] [--distribution-method <m>] [--title <t>] [--file-id <id>]]
//   [--library-keywords <q>] [--library-count 5] [--visibility private|public|detect] [--ledger <path>] [--credits <path>]
//   [--receipt <file>] [--poll-seconds 300] [--poll-interval 5] [--settle-seconds 10] [--timeout 600] [--call-timeout 60]
//   [--date YYYY-MM-DD] [--rehearsal]
//
// Single-command AC3 orchestrator (m5). Runs inside one process tree under with-engine-lock.ps1 so the editor kept open by
// Step 2 (InstallFabListing) stays alive while Step 3 polls fab_readback --no-editor, then closes that editor cleanly before
// Step 4 (editor fab_readback --ledger) and Step 5 (fab_audit).
//
// Pre-flight refuses (exit 2, nothing launched or written) when flags are invalid, --out or --receipt lies inside the project
// folder, --project does not enable PythonScriptPlugin + ToolsetRegistry + Fab, or the engine binaries/plugins are missing.
// In --rehearsal mode, runs Step 1 (SearchFabMyLibrary) only and never installs; not-signed-in exits 1 with a sanitized receipt.
// Raw outputs go to --out (do not commit them). The sanitized ASCII receipt goes to --receipt (default <out>/fab-ac3-receipt.json
// or <out>/fab-ac3-rehearsal-receipt.json) and to stdout; human-readable progress goes to stderr.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import nodePath, { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT, USAGE, ac3OutputProblem, buildAc3Receipt, buildStep1Calls, buildStep2Calls, classifyStep1, classifyStep2,
  hasSignInCompleted, leakedSellerStrings, parseAc3Args, step3PollDecision,
} from './fab-ac3-checks.mjs';
import { canonicalPath, checkProject, outputPathFormProblem, outputPathProblem } from './fab-driver-cli-checks.mjs';
import { ASSET_TOOLS_TOOLSET, findFabAssetsMcp, saveFabAssetsMcp } from './fab-mcp-client.mjs';
import { machineTermsIn } from './receipt-sanitize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DRIVER_CLI = join(HERE, 'fab_driver.mjs');
const READBACK_CLI = join(HERE, 'fab_readback.mjs');
const AUDIT_CLI = join(HERE, 'fab_audit.mjs');

const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const readJson = (p) => { try { return JSON.parse(readText(p).replace(/^\uFEFF/, '')); } catch { return null; } };
const existingOf = (p) => {
  if (!existsSync(p)) return null;
  const isDirectory = statSync(p).isDirectory();
  return { isDirectory, text: isDirectory ? null : readFileSync(p, 'utf8') };
};
const defaultSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function defaultRunNode(script, args, timeoutMs) {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 26,
  });
  let json = null;
  if (r.stdout) { try { json = JSON.parse(r.stdout); } catch { /* non-JSON stdout */ } }
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error ?? null, json };
}

function defaultCloseEditor(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { closed: true, method: 'none' };
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return { closed: r.status === 0 || /not found/i.test(r.stderr ?? ''), method: 'taskkill' };
  }
  try { process.kill(pid, 'SIGTERM'); return { closed: true, method: 'sigterm' }; } catch (e) {
    return { closed: e?.code === 'ESRCH', method: 'sigterm' };
  }
}

function driverArgsFor({ calls, engine, uproject, mcp, reportPath, logsDir, timeout, callTimeout }) {
  const args = ['--execute'];
  if (mcp) {
    args.push('--mcp', mcp);
    if (engine) args.push('--engine', engine);
    if (uproject) args.push('--project', uproject);
  } else {
    args.push('--engine', engine, '--project', uproject);
  }
  for (const c of calls) args.push('--call', c.tool, '--args', JSON.stringify(c.args));
  args.push('--report', reportPath, '--timeout', String(timeout), '--call-timeout', String(callTimeout));
  if (!mcp && logsDir) args.push('--logs', logsDir);
  return args;
}

/**
 * Runs the AC3 workflow. `deps` allows unit tests to inject `runNode`, `closeEditor`, `sleep`, `now`, `say`, and `machineTerms`.
 * Returns { exitCode, receipt, receiptPath, refused }.
 */
export async function runAc3(argv, deps = {}) {
  const say = deps.say ?? ((line) => process.stderr.write(`${line}\n`));
  const runNode = deps.runNode ?? defaultRunNode;
  const closeEditor = deps.closeEditor ?? defaultCloseEditor;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => Date.now());
  const findFabAssets = deps.findFabAssets ?? findFabAssetsMcp;
  const saveFabAssets = deps.saveFabAssets ?? saveFabAssetsMcp;
  const machineTerms = deps.machineTerms ?? [homedir(), userInfo().username, hostname()];

  const parsed = parseAc3Args(argv);
  if (!parsed.ok) {
    say(`${parsed.errors.join('\n')}\n${USAGE}`);
    return { exitCode: EXIT.refused, receipt: null, receiptPath: null, refused: parsed.errors };
  }
  const { options } = parsed;
  const uproject = resolve(options.project);
  const projectDir = dirname(uproject);
  const engine = resolve(options.engine);
  const outDir = resolve(options.out);
  const receiptPath = resolve(options.receipt ?? join(outDir, options.rehearsal ? 'fab-ac3-rehearsal-receipt.json' : 'fab-ac3-receipt.json'));
  const ledgerPath = options.ledger ? resolve(options.ledger) : null;
  const creditsPath = options.credits ? resolve(options.credits) : null;

  const real = (p) => canonicalPath(p, realpathSync.native, nodePath);
  const refuse = (why) => {
    say(`refused, nothing launched or written: ${Array.isArray(why) ? why.join('; ') : why}`);
    return { exitCode: EXIT.refused, receipt: null, receiptPath: null, refused: Array.isArray(why) ? why : [why] };
  };

  // Pre-flight 1: output paths must not touch the project folder or use unsafe forms.
  const outWhy = ac3OutputProblem({ path: options.out, uproject: real(uproject), kind: 'logs', existing: null, flag: '--out' })
    ?? ac3OutputProblem({ path: real(outDir), uproject: real(uproject), kind: 'logs', existing: existingOf(outDir), flag: '--out' });
  if (outWhy) return refuse(outWhy);

  const receiptWhy = ac3OutputProblem({ path: options.receipt ?? receiptPath, uproject: real(uproject), kind: 'out', existing: null, flag: '--receipt' })
    ?? ac3OutputProblem({ path: real(receiptPath), uproject: real(uproject), kind: 'out', existing: existingOf(receiptPath), flag: '--receipt' });
  if (receiptWhy) return refuse(receiptWhy);

  if (ledgerPath) {
    const ledgerWhy = outputPathFormProblem(options.ledger, '--ledger')
      ?? outputPathProblem({ path: real(ledgerPath), uproject: real(uproject), kind: 'ledger', existing: existingOf(ledgerPath) });
    if (ledgerWhy) return refuse(ledgerWhy);
  }
  if (creditsPath && !statSync(creditsPath, { throwIfNoEntry: false })?.isFile()) {
    return refuse(`--credits does not name an existing file`);
  }

  // Pre-flight 2: project .uproject must exist and enable required plugins for the selected route.
  if (!existsSync(uproject) || !statSync(uproject).isFile()) return refuse(`no .uproject file at ${uproject}`);
  const precondition = checkProject(readText(uproject), { route: options.mcp ? 'mcp' : 'python' });
  if (!precondition.ok) return refuse(precondition.errors);

  // Pre-flight 3: engine binaries and required plugins must exist (skip filesystem check only if injected in tests).
  const enginePath = (...p) => join(engine, 'Engine', ...p);
  if (!deps.skipEngineCheck) {
    for (const p of [
      enginePath('Binaries', 'Win64', 'UnrealEditor.exe'),
      enginePath('Plugins', 'Fab', 'Fab.uplugin'),
      enginePath('Plugins', 'Experimental', 'ToolsetRegistry', 'ToolsetRegistry.uplugin'),
    ]) {
      if (!existsSync(p)) return refuse(`not found: ${p}`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(receiptPath), { recursive: true });

  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const mode = options.rehearsal ? 'rehearsal' : 'owner-run';
  const route = options.mcp ? 'mcp' : 'python';
  const listing = options.listingId ? {
    listingId: options.listingId,
    assetFormat: options.assetFormat,
    engineVersion: options.engineVersion,
    distributionMethod: options.distributionMethod,
  } : null;
  const replacements = [
    [outDir, '<out>'], [projectDir, '<project>'], [engine, '<engine>'],
    [REPO_ROOT, '<repo>'], [tmpdir(), '<tmp>'], [homedir(), '<home>'],
  ];
  const driverRuns = [];
  let engineInfo = null;

  const finalize = ({ status, blockedReason = null, exitCode, signIn = null, step1 = null, step2 = null, step3 = null, step4 = null, step5 = null, cleanup = null }) => {
    const receipt = buildAc3Receipt({
      mode, route, date, engineInfo, listing, signIn, step1, step2, step3, step4, step5, cleanup, status, blockedReason, exitCode, replacements,
    });
    const text = `${JSON.stringify(receipt, null, 2)}\n`;
    const leaked = leakedSellerStrings(text, driverRuns);
    const machine = machineTermsIn(text, machineTerms);
    if (leaked.length || machine.length) {
      say(`receipt NOT written: it would carry ${leaked.length} seller string(s) and ${machine.length} machine term(s)`);
      return { exitCode: EXIT.notOk, receipt: null, receiptPath: null, refused: ['receipt sanitization check failed'] };
    }
    writeFileSync(receiptPath, text);
    return { exitCode, receipt, receiptPath, refused: null };
  };

  // Step 1: SearchFabMyLibrary (with optional --sign-in recovery if not-signed-in)
  const runLibrarySearch = (logsName) => {
    const reportFile = join(outDir, 'ac3-step1-library.json');
    const logsDir = join(outDir, logsName);
    const run = runNode(
      DRIVER_CLI,
      driverArgsFor({
        calls: buildStep1Calls(options), engine, uproject, mcp: options.mcp,
        reportPath: reportFile, logsDir,
        timeout: options.timeout, callTimeout: options.callTimeout,
      }),
      (options.timeout + 60) * 1000,
    );
    const doc = run.json ?? readJson(reportFile);
    if (doc) {
      driverRuns.push(doc);
      engineInfo = {
        buildVersion: doc.engineInfo?.buildVersion ?? null,
        fabVersion: doc.engineInfo?.fabVersion ?? null,
        embeddedPython: doc.adapter?.pythonVersion ?? null,
        toolsetRegistered: doc.adapter?.isToolsetRegistered ?? null,
        toolCount: Array.isArray(doc.adapter?.schemaToolNames) ? doc.adapter.schemaToolNames.length : null,
      };
    }
    return classifyStep1(doc);
  };

  say(`ac3 step 1/5: SearchFabMyLibrary (${mode})`);
  let step1 = runLibrarySearch('logs-step1');
  say(`  step 1 result: ${step1.state}${step1.error ? ` (${step1.error})` : ''}`);

  let signInSummary = null;
  if (step1.state === 'not-signed-in' && options.signIn) {
    say(`ac3 sign-in: launching FabSignIn (waiting up to ${options.signInTimeout}s for browser OAuth "User logged in")`);
    const signInReportPath = join(outDir, 'ac3-step-signin.json');
    const signInLogs = join(outDir, 'logs-signin');
    const signInRun = runNode(
      DRIVER_CLI,
      driverArgsFor({
        calls: [{ tool: 'FabSignIn', args: {} }], engine, uproject,
        reportPath: signInReportPath, logsDir: signInLogs,
        timeout: options.timeout, callTimeout: options.callTimeout,
      }),
      (options.timeout + 60) * 1000,
    );
    const signInDoc = signInRun.json ?? readJson(signInReportPath);
    if (signInDoc) driverRuns.push(signInDoc);
    const signInRec = (signInDoc?.records ?? []).find((r) => r?.tool === 'FabSignIn') ?? null;
    const signInState = signInRec?.state ?? 'no-record';
    const signInPid = signInDoc?.editor?.staysOpen ? (signInDoc?.editor?.pid ?? null) : null;
    const signInLogPath = join(signInLogs, 'fab-driver-editor.log');
    const readLog = deps.readSignInLog ?? (() => readText(signInLogPath));
    let loggedIn = false;
    let timedOut = false;
    let signInClose = { closed: true, method: 'none' };

    if (signInState === 'sign-in-browser-opened' && signInPid) {
      const signInDeadline = now() + options.signInTimeout * 1000;
      try {
        for (;;) {
          if (hasSignInCompleted(readLog())) { loggedIn = true; break; }
          if (now() >= signInDeadline) { timedOut = true; break; }
          await sleep(2000);
        }
        if (loggedIn) {
          say('  FabSignIn: "User logged in" seen in editor log; waiting 3s for EOS PersistentAuth flush...');
          await sleep(3000);
        }
      } finally {
        signInClose = closeEditor(signInPid);
        say(`  closed FabSignIn editor (PID ${signInPid}): ${signInClose.closed} via ${signInClose.method}`);
      }
    } else if (signInPid) {
      signInClose = closeEditor(signInPid);
    }

    signInSummary = {
      ran: true, state: signInState, loggedIn, timedOut,
      editorClosed: signInClose.closed, closeMethod: signInClose.method,
    };

    if (!loggedIn) {
      const reason = timedOut
        ? `FabSignIn timed out after ${options.signInTimeout}s waiting for browser authorization`
        : `FabSignIn did not complete browser sign-in (state=${signInState})`;
      return finalize({ status: 'not-signed-in', blockedReason: reason, exitCode: EXIT.notOk, signIn: signInSummary, step1 });
    }

    say('ac3 step 1/5 (retry): SearchFabMyLibrary after FabSignIn');
    step1 = runLibrarySearch('logs-step1-retry');
    say(`  step 1 retry result: ${step1.state}${step1.error ? ` (${step1.error})` : ''}`);
  }

  if (step1.state === 'not-signed-in') {
    say('  OWNER ACTION NEEDED: Fab account is not signed in. Open Unreal Editor, run `Fab.Login` (or sign in via the Fab tab, or pass `--sign-in`), then re-run fab_ac3.mjs.');
    return finalize({
      status: 'not-signed-in',
      blockedReason: 'Fab account is not signed in (SearchFabMyLibrary returned not-signed-in)',
      exitCode: EXIT.notOk,
      signIn: signInSummary,
      step1,
    });
  }
  if (!step1.ok) {
    return finalize({
      status: 'failed',
      blockedReason: `Step 1 SearchFabMyLibrary did not succeed: ${step1.state}`,
      exitCode: EXIT.notOk,
      signIn: signInSummary,
      step1,
    });
  }
  if (options.rehearsal) {
    say('  --rehearsal stops after Step 1 (no install run).');
    return finalize({ status: 'rehearsal-signed-in', exitCode: EXIT.ok, signIn: signInSummary, step1 });
  }

  // Step 2: GetFabListingDetails + SearchFabMyLibrary + InstallFabListing
  say(`ac3 step 2/5: InstallFabListing (${options.listingId}, ${options.assetFormat})`);
  const step2ReportPath = join(outDir, 'ac3-step2-install.json');
  const step2Logs = join(outDir, 'logs-step2');
  const step2Run = runNode(
    DRIVER_CLI,
    driverArgsFor({
      calls: buildStep2Calls(options), engine, uproject, mcp: options.mcp,
      reportPath: step2ReportPath, logsDir: step2Logs,
      timeout: options.timeout, callTimeout: options.callTimeout,
    }),
    (options.timeout + 60) * 1000,
  );
  const step2Doc = step2Run.json ?? readJson(step2ReportPath);
  if (step2Doc) driverRuns.push(step2Doc);
  const step2 = classifyStep2(step2Doc);
  say(`  step 2 result: install=${step2.installState}, details=${step2.detailsState}, library=${step2.libraryState}, staysOpen=${step2.editorStaysOpen}`);

  if (!step2.handedToEditor) {
    if (step2.editorStaysOpen && step2.editorPid) closeEditor(step2.editorPid);
    return finalize({
      status: 'blocked',
      blockedReason: `Step 2 InstallFabListing stopped with state ${step2.installState}`,
      exitCode: EXIT.notOk,
      signIn: signInSummary, step1, step2,
    });
  }

  // Step 3: Poll fab_readback --no-editor until landed + settled, then close kept editor.
  // In --mcp mode, GenericAssetImporter.cpp:144 sets UAssetImportTask::bSave = false, leaving imported
  // /Game/Fab/<Title> assets dirty in memory until saved; when AssetTools is registered, poll find_assets
  // and call save_assets on ONLY the newly imported /Game/Fab/... paths once they stabilize across two polls.
  say(`ac3 step 3/5: polling fab_readback --no-editor (up to ${options.pollSeconds}s, settle ${options.settleSeconds}s)`);
  const deadlineMs = now() + options.pollSeconds * 1000;
  const settleMs = options.settleSeconds * 1000;
  let polls = 0;
  let firstLandedAtMs = null;
  let lastChangedAtMs = null;
  let lastSignature = null;
  let lastRecord = null;
  let decision = { action: 'wait' };
  let closeResult = { closed: true, method: 'none' };
  const useMcpAssetTools = Boolean(
    options.mcp && (
      deps.findFabAssets
      || (Array.isArray(step2Doc?.adapter?.registeredToolsets) && step2Doc.adapter.registeredToolsets.includes(ASSET_TOOLS_TOOLSET))
    ),
  );
  const pkgOf = (p) => String(p).split('.')[0];
  const beforeFabPkgs = new Set(
    Object.keys(step2Doc?.readback?.before?.files ?? {}).filter((p) => p.startsWith('/Game/Fab/')).map(pkgOf),
  );
  const savedFabPaths = new Set();
  let lastFoundSig = null;

  try {
    for (;;) {
      polls += 1;
      if (useMcpAssetTools) {
        const found = await findFabAssets({ mcpUrl: options.mcp, folderPath: '/Game/Fab' });
        if (found.ok) {
          const newPaths = found.paths.filter((p) => !beforeFabPkgs.has(pkgOf(p)) && !savedFabPaths.has(p));
          if (newPaths.length > 0) {
            const foundSig = JSON.stringify(newPaths);
            if (foundSig === lastFoundSig) {
              const saved = await saveFabAssets({ mcpUrl: options.mcp, assetPaths: newPaths });
              if (saved.ok) {
                for (const p of saved.paths) savedFabPaths.add(p);
                lastFoundSig = null;
                say(`  flushed ${saved.paths.length} /Game/Fab asset(s) to disk via MCP AssetTools.save_assets`);
              } else {
                say(`  MCP AssetTools.save_assets failed: ${saved.error ?? 'unknown error'}`);
              }
            } else {
              lastFoundSig = foundSig;
            }
          } else {
            lastFoundSig = null;
          }
        }
      }
      const pollArgs = ['--project', uproject, '--install-record', step2ReportPath, '--engine', engine, '--no-editor'];
      const pollRun = runNode(READBACK_CLI, pollArgs, 60000);
      lastRecord = pollRun.json;
      decision = step3PollDecision({
        record: lastRecord, nowMs: now(), firstLandedAtMs, lastChangedAtMs, lastSignature, deadlineMs, settleMs,
      });
      firstLandedAtMs = decision.firstLandedAtMs;
      lastChangedAtMs = decision.lastChangedAtMs;
      lastSignature = decision.lastSignature;
      if (decision.action === 'settled' || decision.action === 'timeout') break;
      await sleep(options.pollInterval * 1000);
    }
  } finally {
    if (!options.mcp && step2.editorStaysOpen && step2.editorPid) {
      closeResult = closeEditor(step2.editorPid);
      say(`  closed kept editor (PID ${step2.editorPid}): ${closeResult.closed} via ${closeResult.method}`);
    }
  }

  const step3 = {
    ran: true,
    polls,
    state: lastRecord?.state ?? 'no-record',
    landedCount: Array.isArray(lastRecord?.landedPaths) ? lastRecord.landedPaths.length : 0,
    settled: decision.action === 'settled',
    timedOut: decision.action === 'timeout',
    editorClosed: closeResult.closed,
    closeMethod: closeResult.method,
  };
  say(`  step 3 result: polls=${step3.polls}, state=${step3.state}, landed=${step3.landedCount}, settled=${step3.settled}`);

  if (!step3.settled) {
    return finalize({
      status: 'failed',
      blockedReason: `Step 3 timed out after ${options.pollSeconds}s waiting for content to land (last state: ${step3.state})`,
      exitCode: EXIT.notOk,
      signIn: signInSummary, step1, step2, step3,
    });
  }

  // Step 4: Editor fab_readback + ledger
  say('ac3 step 4/5: fab_readback (editor facts + ledger)');
  const step4OutPath = join(outDir, 'ac3-readback.json');
  const step4Logs = join(outDir, 'logs-step4');
  const step4Args = [
    '--project', uproject, '--install-record', step2ReportPath, '--engine', engine,
    '--ledger', ...(ledgerPath ? [ledgerPath] : []),
    '--out', step4OutPath, '--logs', step4Logs, '--timeout', String(options.timeout),
  ];
  const step4Run = runNode(READBACK_CLI, step4Args, (options.timeout + 60) * 1000);
  const step4Doc = step4Run.json ?? readJson(step4OutPath);
  const rb = step4Doc?.readback ?? step4Doc;
  const step4 = {
    ran: true,
    exitCode: step4Run.status,
    state: rb?.state ?? null,
    factsRead: rb?.factsRead ?? null,
    factsNotReadReason: rb?.factsNotReadReason ?? null,
    landedCount: Array.isArray(rb?.landedPaths) ? rb.landedPaths.length : 0,
    classes: rb?.classes ?? {},
    meshCount: Array.isArray(rb?.meshes) ? rb.meshes.length : 0,
    materialCount: Array.isArray(rb?.materials) ? rb.materials.length : 0,
    ledgerAction: step4Doc?.ledger?.action ?? null,
  };
  say(`  step 4 result: exit=${step4.exitCode}, state=${step4.state}, factsRead=${step4.factsRead}, ledger=${step4.ledgerAction}`);

  if (step4.exitCode !== 0) {
    return finalize({
      status: 'failed',
      blockedReason: `Step 4 fab_readback exited ${step4.exitCode} (state=${step4.state}, factsRead=${step4.factsRead})`,
      exitCode: EXIT.notOk,
      signIn: signInSummary, step1, step2, step3, step4,
    });
  }

  // Step 5: fab_audit
  say('ac3 step 5/5: fab_audit');
  const step5Args = ['--project', uproject, '--visibility', options.visibility];
  if (ledgerPath) step5Args.push('--ledger', ledgerPath);
  if (creditsPath) step5Args.push('--credits', creditsPath);
  const step5Run = runNode(AUDIT_CLI, step5Args, 60000);
  const step5Doc = step5Run.json;
  const step5OutPath = join(outDir, 'ac3-audit.json');
  if (step5Run.stdout) writeFileSync(step5OutPath, step5Run.stdout);
  const step5 = {
    ran: true,
    exitCode: step5Run.status,
    visibility: step5Doc?.visibility?.value ?? null,
    gitState: step5Doc?.git?.state ?? null,
    summary: step5Doc?.summary ?? null,
    findingCodes: Array.isArray(step5Doc?.findings) ? step5Doc.findings.map((f) => `${f.severity}:${f.code}`) : [],
  };
  say(`  step 5 result: exit=${step5.exitCode}, summary=${JSON.stringify(step5.summary)}`);

  const overallOk = step5.exitCode === 0;
  return finalize({
    status: overallOk ? 'pass' : 'failed',
    blockedReason: overallOk ? null : `Step 5 fab_audit exited ${step5.exitCode}`,
    exitCode: overallOk ? EXIT.ok : EXIT.notOk,
    signIn: signInSummary, step1, step2, step3, step4, step5,
  });
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  const result = await runAc3(process.argv.slice(2));
  if (result.receipt) process.stdout.write(`${JSON.stringify(result.receipt, null, 2)}\n`);
  process.exit(result.exitCode);
}
