// pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_probe.mjs --engine "C:/Program Files/Epic Games/UE_5.8"
//   [--logs <dir>] [--receipt <file>] [--keywords rock] [--count 3] [--timeout 1200] [--date YYYY-MM-DD] [--keep]
// Native probe of Epic's Fab toolset through fab_driver.py. It writes a throwaway project with no modules in a new OS-temp folder
// (PythonScriptPlugin, EditorScriptingUtilities, ToolsetRegistry, Fab), builds a two-call plan with fab-probe-checks.mjs
// (SearchFabListings page 1, then page 2 on page 1's nextCursor; the allowlist refuses every other tool), starts the editor with
// -ExecCmds="py fab_driver.py", waits for it to quit, and turns the driver's raw report into a sanitised receipt (default:
// fab-toolset-probe-receipt.json next to this file). No sign-in, no install, no network call from Node: the searches are the
// toolset's own anonymous requests inside the editor. The raw report, the plan and the editor log go to --logs (default: a new
// OS-temp folder); they hold seller-written text and machine paths, so do not commit them. Windows only; not part of
// node scripts/check.mjs (the pure parts are tested there). Exit 0 when the receipt shows AC2 passing, 1 when it does not,
// 2 on a usage error or a refused plan.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { PROJECT, buildProbePlan, buildReceipt, launchArgs, leakedSellerText, probeRequests, projectFile } from './fab-probe-checks.mjs';
import { editorEnv } from './fab-driver-plan.mjs';
import { machineTermsIn } from './receipt-sanitize.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const engine = flag('--engine') || process.env.UE_ROOT;
const usage = 'usage: node fab_probe.mjs --engine <UE_5.8 folder> [--logs <dir>] [--receipt <file>] [--keywords <text>] [--count 1-24] [--timeout <seconds>] [--date YYYY-MM-DD] [--keep]';
if (!engine) { console.error(usage); process.exit(2); }
const keep = args.includes('--keep');
const timeoutSeconds = Number(flag('--timeout') || 1200);
const here = import.meta.dirname;
const repoRoot = resolve(here, '..', '..', '..');
const receiptPath = resolve(flag('--receipt') || join(here, 'fab-toolset-probe-receipt.json'));
const logs = resolve(flag('--logs') || mkdtempSync(join(tmpdir(), 'fab-probe-logs-')));
mkdirSync(logs, { recursive: true });
const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const readJson = (p) => { try { return JSON.parse(readText(p)); } catch { return undefined; } };
const enginePath = (...p) => join(engine, 'Engine', ...p);
const editor = enginePath('Binaries', 'Win64', 'UnrealEditor.exe');
for (const p of [editor, enginePath('Plugins', 'Fab', 'Fab.uplugin'), enginePath('Plugins', 'Experimental', 'ToolsetRegistry', 'ToolsetRegistry.uplugin')]) {
  if (!existsSync(p)) { console.error(`not found: ${p}`); process.exit(2); }
}

// The plan: refused here, before any editor starts, if any request is off the allowlist or fails validateCall.
const count = flag('--count') === undefined ? 3 : Number(flag('--count'));
const built = buildProbePlan(probeRequests({ keywords: flag('--keywords') || 'rock', count }));
if (!built.ok) { console.error(`plan refused:\n${built.refused.map((r) => `  request ${r.index}: ${r.errors.join('; ')}`).join('\n')}`); process.exit(2); }

// What the engine and Fab say about themselves, outside the editor.
const buildVersion = readJson(enginePath('Build', 'Build.version')) ?? {};
const exeVersion = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item '${editor}').VersionInfo.ProductVersion`],
  { encoding: 'utf8', windowsHide: true }).stdout.trim();
const pinned = readJson(join(repoRoot, 'engine-version.json'))?.unreal;
const fab = readJson(enginePath('Plugins', 'Fab', 'Fab.uplugin')) ?? {};

const root = mkdtempSync(join(tmpdir(), 'fab-probe-'));
const uproject = join(root, `${PROJECT}.uproject`);
writeFileSync(uproject, JSON.stringify(projectFile(), null, 2));
const planPath = join(logs, 'fab-driver-plan.json');
const reportPath = join(logs, 'fab-driver-report.json');
const logPath = join(logs, 'fab-probe-editor.log');
rmSync(reportPath, { force: true });
writeFileSync(planPath, JSON.stringify(built.plan, null, 2));
const script = join(here, 'fab_driver.py');
const launch = launchArgs({ uproject, script, log: logPath });
console.log(`Fab toolset probe: engine ${buildVersion.MajorVersion}.${buildVersion.MinorVersion}.${buildVersion.PatchVersion} (exe ${exeVersion}), Fab ${fab.VersionName}`);
console.log(`  project ${root}; logs in ${logs}`);
console.log(`  plan: ${built.plan.calls.map((c) => `${c.tool} ${c.input}${c.cursorFrom !== undefined ? ` + cursor from step ${c.cursorFrom}` : ''}`).join('; ')}`);

const started = Date.now();
const run = spawnSync(editor, launch, {
  env: editorEnv(process.env, { FAB_DRIVER_PLAN: planPath, FAB_DRIVER_REPORT: reportPath }),
  stdio: 'ignore', timeout: timeoutSeconds * 1000, windowsHide: true,
});
const seconds = Math.round((Date.now() - started) / 1000);
console.log(`  editor: exit ${run.status}${run.error ? ` (${run.error.message})` : ''}, ${seconds} s`);

// Stop anything still started with this project (and nothing else), then remove the project and look for survivors. The query's own
// PowerShell names the folder too, so it is excluded by PID.
const needle = root.replace(/'/g, "''");
const ps = (command) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true }).stdout.trim();
ps(`Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${needle}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`);
if (!keep) rmSync(root, { recursive: true, force: true });
const leftovers = Number(ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${needle}') }).Count`));

const report = readJson(reportPath);
const replacements = [[logs, '<logs>'], [root, '<project>'], [engine, '<engine>'], [repoRoot, '<repo>'], [tmpdir(), '<tmp>'], [homedir(), '<home>']];
const receipt = buildReceipt({
  report,
  replacements,
  meta: {
    date: flag('--date') || new Date().toISOString().slice(0, 10),
    pinned: pinned && `${pinned.version} (CL ${pinned.changelist})`,
    buildVersion: `${buildVersion.MajorVersion}.${buildVersion.MinorVersion}.${buildVersion.PatchVersion} (CL ${buildVersion.Changelist}, CompatibleChangelist ${buildVersion.CompatibleChangelist})`,
    exeVersion,
    distribution: 'installed Launcher binary engine',
    fabVersion: fab.VersionName,
    fabEnabledByDefault: fab.EnabledByDefault,
    launch: ['<engine>\\Engine\\Binaries\\Win64\\UnrealEditor.exe', ...launch],
    cleanup: { editorExit: run.status, editorSeconds: seconds, timedOut: run.error?.code === 'ETIMEDOUT', projectRemoved: keep ? false : !existsSync(root), kept: keep, leftoverProcesses: leftovers },
  },
});
const out = JSON.stringify(receipt, null, 2) + '\n';
const leaked = report ? leakedSellerText(out, report) : [];
const machine = machineTermsIn(out, [homedir(), userInfo().username, hostname()]);
if (leaked.length || machine.length) {
  console.error(`receipt NOT written: it would carry ${leaked.length} seller-written strings and ${machine.length} machine-specific terms`);
  process.exit(1);
}
writeFileSync(receiptPath, out);
for (const c of receipt.calls) {
  console.log(`  step ${c.step} ${c.tool}: ${c.state}${c.error ? ` (${c.error})` : ''}; results ${c.page?.resultCount ?? '-'}, nextCursor ${c.page?.hasNextCursor ?? '-'}, ${c.seconds ?? '-'} s`);
}
console.log(`  toolset registered ${receipt.toolset.registered}; runtime tools: ${receipt.toolset.toolNamesAtRuntime.join(', ') || 'none'}; Python ${receipt.embeddedPython}`);
console.log(`  cursor chain: ${JSON.stringify(receipt.cursorChain)}`);
console.log(`AC2 ${receipt.ac2.pass ? 'PASS' : 'FAIL'}${receipt.ac2.reasons.length ? `: ${receipt.ac2.reasons.join('; ')}` : ''}`);
console.log(`receipt: ${receiptPath}`);
console.log(`cleanup: project removed ${receipt.cleanup.projectRemoved}, leftover processes ${leftovers}`);
process.exit(receipt.ac2.pass && leftovers === 0 ? 0 : 1);
