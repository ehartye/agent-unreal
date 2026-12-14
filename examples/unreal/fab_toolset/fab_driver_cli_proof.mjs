// pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_driver_cli_proof.mjs --engine "C:/Program Files/Epic Games/UE_5.8"
//   [--logs <dir>] [--receipt <file>] [--timeout 900] [--date YYYY-MM-DD]
// Native proof of fab_driver.mjs, the general entry point, run as a caller would run it. It writes a throwaway project with no
// modules in a new OS-temp folder (PythonScriptPlugin, EditorScriptingUtilities, ToolsetRegistry, Fab), then:
//   1. runs fab_driver.mjs without --execute for an InstallFabListing request (a placeholder listing id): the dry run, which must
//      print wouldInstall and launch nothing;
//   2. runs fab_driver.mjs --execute on that project with SearchFabListings and SearchFabSellers, the two tools Fab sends without
//      sign-in (one editor launch);
// and turns both outputs into a sanitised receipt (default: fab-driver-cli-receipt.json next to this file). It never asks for
// sign-in, listing details, the library or an install. The CLI outputs, the raw report and the editor log go to --logs (default:
// a new OS-temp folder, deleted afterwards); they hold seller-written text and machine paths, so do not commit them. Windows only;
// not part of node scripts/check.mjs. Exit 0 when the receipt was written and nothing was left running, 1 otherwise, 2 on a usage
// error.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { buildCliReceipt, ownArgText, redactCliArgs } from './fab-driver-cli-checks.mjs';
import { projectFile, sellerTextIn } from './fab-probe-checks.mjs';
import { machineTermsIn } from './receipt-sanitize.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const engine = flag('--engine') || process.env.UE_ROOT;
if (!engine) { console.error('usage: node fab_driver_cli_proof.mjs --engine <UE_5.8 folder> [--logs <dir>] [--receipt <file>] [--timeout <s>] [--date YYYY-MM-DD]'); process.exit(2); }
const here = import.meta.dirname;
const repoRoot = resolve(here, '..', '..', '..');
const cliPath = join(here, 'fab_driver.mjs');
const receiptPath = resolve(flag('--receipt') || join(here, 'fab-driver-cli-receipt.json'));
const logsGiven = !!flag('--logs');
const logs = resolve(flag('--logs') || mkdtempSync(join(tmpdir(), 'fab-driver-cli-logs-')));
mkdirSync(logs, { recursive: true });
const timeout = Number(flag('--timeout') || 900);
const ps = (command) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true }).stdout.trim();
const editorCount = () => Number(ps('@(Get-Process -Name UnrealEditor -ErrorAction SilentlyContinue).Count'));
const node = (argv) => spawnSync(process.execPath, [cliPath, ...argv], { encoding: 'utf8', windowsHide: true, timeout: (timeout + 120) * 1000 });
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

const editorsBefore = editorCount();
if (editorsBefore !== 0) { console.error(`refusing to start: ${editorsBefore} UnrealEditor process(es) already running`); process.exit(2); }

const PROJECT = 'FabDriverCli';
const root = mkdtempSync(join(tmpdir(), 'fab-driver-cli-'));
const uproject = join(root, `${PROJECT}.uproject`);
const uprojectPlugins = projectFile().Plugins;
writeFileSync(uproject, JSON.stringify(projectFile(), null, 2));

// 1. The install dry run: no --execute, so nothing may launch.
const installRequest = [{ tool: 'InstallFabListing', args: { listingId: '00000000-0000-0000-0000-000000000001', assetFormat: 'glb' } }];
const dryArgv = installRequest.flatMap((r) => ['--call', r.tool, '--args', JSON.stringify(r.args)]);
const dry = node(dryArgv);
const dryOut = parse(dry.stdout);
writeFileSync(join(logs, 'dry-run.json'), dry.stdout ?? '');
const editorsAfterDryRun = editorCount();
console.log(`dry run: exit ${dry.status}, launched ${dryOut?.launched}, wouldInstall ${dryOut?.wouldInstall?.length}, UnrealEditor processes afterwards ${editorsAfterDryRun}`);

// 2. The executed run: the two no-sign-in tools, one editor launch.
const requests = [
  { tool: 'SearchFabListings', args: { keywords: 'rock', count: 2 } },
  { tool: 'SearchFabSellers', args: { sellerName: 'Epic Games', count: 2 } },
];
const runReport = join(logs, 'run.json');
const runArgv = ['--execute', '--engine', engine, '--project', uproject, ...requests.flatMap((r) => ['--call', r.tool, '--args', JSON.stringify(r.args)]),
  '--report', runReport, '--logs', join(logs, 'driver'), '--timeout', String(timeout)];
const started = Date.now();
const exec = node(runArgv);
const run = existsSync(runReport) ? parse(readFileSync(runReport, 'utf8')) : undefined;
console.log(`execute: exit ${exec.status}, ${Math.round((Date.now() - started) / 1000)} s`);
if (exec.stderr) console.log(exec.stderr.trimEnd().split('\n').map((l) => `  | ${l}`).join('\n'));

// Cleanup: count (never stop) any process still naming the project, remove the project, then count UnrealEditor processes (none
// was running before). A survivor is reported in the receipt and fails the run; stopping it is fab_driver.mjs's job (its timeout).
const needle = root.replace(/'/g, "''");
const namingProject = () => Number(ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${needle}') }).Count`));
const leftoverProcesses = namingProject();
rmSync(root, { recursive: true, force: true });
const editorsAfter = editorCount();
const cleanup = { projectRemoved: !existsSync(root), leftoverProcesses, unrealEditorProcessesBefore: editorsBefore, unrealEditorProcessesAfterDryRun: editorsAfterDryRun, unrealEditorProcessesAfter: editorsAfter };

const shown = (r) => ['--call', r.tool, '--args', JSON.stringify(redactCliArgs(r.args))];
const receipt = buildCliReceipt({
  run,
  dryRuns: [{ request: installRequest, output: dryOut }],
  replacements: [[logs, '<logs>'], [root, '<project>'], [engine, '<engine>'], [repoRoot, '<repo>'], [tmpdir(), '<tmp>'], [homedir(), '<home>']],
  meta: {
    date: flag('--date') || new Date().toISOString().slice(0, 10),
    distribution: 'installed Launcher binary engine',
    projectLocation: '<tmp>\\fab-driver-cli-<random>',
    uprojectPlugins,
    command: ['node', 'examples/unreal/fab_toolset/fab_driver.mjs', '--execute', '--engine', '<engine>', '--project', `<project>\\${PROJECT}.uproject`,
      ...requests.flatMap(shown), '--report', '<logs>\\run.json', '--logs', '<logs>\\driver', '--timeout', String(timeout)],
    cleanup,
  },
});
const out = `${JSON.stringify(receipt, null, 2)}\n`;
// Refused before anything is written: no seller-written text from the results, no machine-specific term.
const seller = sellerTextIn((run?.records ?? []).map((r) => r.result), { exclude: ownArgText(requests) });
const leaked = seller.filter((t) => out.toLowerCase().includes(t.toLowerCase()));
const machine = machineTermsIn(out, [homedir(), userInfo().username, hostname()]);
const nonAscii = /[^\x09\x0a\x0d\x20-\x7e]/.test(out);
if (!logsGiven) rmSync(logs, { recursive: true, force: true });
if (leaked.length || machine.length || nonAscii) {
  console.error(`receipt NOT written: ${leaked.length} seller-written strings, ${machine.length} machine-specific terms, non-ASCII ${nonAscii}`);
  process.exit(1);
}
writeFileSync(receiptPath, out);
for (const r of receipt.execute.records) console.log(`  ${r.tool}: ${r.state} (success ${r.success}, complete ${r.complete}); results ${r.page?.resultCount ?? '-'}, ${r.seconds ?? '-'} s`);
console.log(`receipt: ${receiptPath}`);
console.log(`cleanup: ${JSON.stringify(cleanup)}`);
process.exit(cleanup.projectRemoved && leftoverProcesses === 0 && editorsAfter === 0 ? 0 : 1);
