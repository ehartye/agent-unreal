// pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/build_matrix/fab_build_matrix.mjs --engine "C:/Program Files/Epic Games/UE_5.8"
//   [--logs <dir>] [--receipt <file>] [--only a,b,c,d] [--no-game] [--keep] [--compiler 14.44.35223] [--sdk 10.0.26100.0] [--date YYYY-MM-DD]
// Checks whether the Fab plugin (Editor module Fab, which depends on the ToolsetRegistry module of a plugin it does not declare)
// breaks a C++ project build. For each plugin configuration in fab-build-matrix-checks.mjs it writes a fresh code project with
// one Runtime module (module/FabMatrixProbe) in its own OS-temp folder, builds the Development Editor target and then the
// Development Game target with Epic's Build.bat (recording UBT's raw exit code), and reads the target receipt and the UHT manifest
// UBT writes to see which plugins were enabled and which of their modules were in the target's module graph. Builds run one at a time. Raw logs go to --logs (default: a new OS-temp folder) and are not
// sanitised; the receipt (default: fab-build-matrix-receipt.json next to this file) is. Windows only; not part of
// node scripts/check.mjs (the pure checks are tested there). Exit 0 when every build left complete evidence, 1 when one is
// inconclusive, 2 on a usage error. A failing build is a recorded finding, not an exit code.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { discoverToolchain, writeCodeProject, buildEditor, buildGame } from '../../native-build.mjs';
import { PROJECT, MODULE, selectConfigs, expectedBinary, parseBuildLog, receiptPlugins, uhtModules, judgeBuild, summarizeFinding } from './fab-build-matrix-checks.mjs';
import { machineTermsIn, sanitize } from '../receipt-sanitize.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const engine = flag('--engine') || process.env.UE_ROOT;
const usage = 'usage: node fab_build_matrix.mjs --engine <UE_5.8 folder> [--logs <dir>] [--receipt <file>] [--only a,b,c,d] [--no-game] [--keep] [--compiler <x.y.z>] [--sdk <10.0.n.n>] [--date YYYY-MM-DD]';
if (!engine) { console.error(usage); process.exit(2); }
let configs;
try { configs = selectConfigs(flag('--only')); } catch (e) { console.error(e.message); process.exit(2); }
const keep = args.includes('--keep');
const withGame = !args.includes('--no-game');
const here = import.meta.dirname;
const repoRoot = resolve(here, '..', '..', '..', '..');
const receiptPath = resolve(flag('--receipt') || join(here, 'fab-build-matrix-receipt.json'));
const logs = resolve(flag('--logs') || mkdtempSync(join(tmpdir(), 'fab-build-matrix-logs-')));
mkdirSync(logs, { recursive: true });
const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const readJson = (p) => { try { return JSON.parse(readText(p)); } catch { return undefined; } };

const enginePath = (...p) => join(engine, 'Engine', ...p);
for (const p of [enginePath('Build', 'BatchFiles', 'Build.bat'), enginePath('Plugins', 'Fab', 'Fab.uplugin')]) if (!existsSync(p)) { console.error(`not found: ${p}`); process.exit(2); }

// What the engine and Fab say about themselves.
const buildVersion = readJson(enginePath('Build', 'Build.version')) ?? {};
const exeVersion = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item '${enginePath('Binaries', 'Win64', 'UnrealEditor.exe')}').VersionInfo.ProductVersion`],
  { encoding: 'utf8', windowsHide: true }).stdout.trim();
const pinned = readJson(join(repoRoot, 'engine-version.json'))?.unreal;
const fab = readJson(enginePath('Plugins', 'Fab', 'Fab.uplugin')) ?? {};
const fabBuildCs = readText(enginePath('Plugins', 'Fab', 'Source', 'Fab', 'Fab.Build.cs'));
const toolsetRegistry = readJson(enginePath('Plugins', 'Experimental', 'ToolsetRegistry', 'ToolsetRegistry.uplugin')) ?? {};
const toolchain = discoverToolchain({ compiler: flag('--compiler'), sdk: flag('--sdk') });
if (!toolchain.compiler || !toolchain.sdk) { console.error(`BLOCKER: no C++ toolchain found (compiler ${toolchain.compiler}, SDK ${toolchain.sdk})`); process.exit(2); }
console.log(`Fab build matrix: engine ${buildVersion.MajorVersion}.${buildVersion.MinorVersion}.${buildVersion.PatchVersion} (Build.version CL ${buildVersion.Changelist}, exe ${exeVersion}), Fab ${fab.VersionName}`);
console.log(`  toolchain: compiler ${toolchain.compiler}, SDK ${toolchain.sdk} (${toolchain.notes.join('; ')}); logs in ${logs}`);

const results = [];
const roots = [];
for (const config of configs) {
  const root = mkdtempSync(join(tmpdir(), `fab-build-matrix-${config.id}-`));
  roots.push(root);
  const uproject = writeCodeProject({ root, name: PROJECT, plugins: config.plugins, modules: [{ name: MODULE, type: 'Runtime', sourceDir: join(here, 'module', MODULE) }] });
  const writtenPlugins = readJson(uproject)?.Plugins;
  const replacements = [[logs, '<logs>'], [root, '<project>'], [engine, '<engine>'], [tmpdir(), '<tmp>'], [repoRoot, '<repo>'], [homedir(), '<home>']];
  const targets = withGame ? ['Editor', 'Game'] : ['Editor'];
  for (const target of targets) {
    const base = `${config.id}-${target.toLowerCase()}`;
    const logPath = join(logs, `${base}.log`);
    const ubtLog = join(logs, `${base}-ubt.txt`);
    const run = target === 'Editor' ? buildEditor : buildGame;
    const build = await run({ engine, uproject, name: PROJECT, toolchain, logPath, extraArgs: [`-Log=${ubtLog}`] });
    const text = readText(logPath);
    const parsed = parseBuildLog(text, { target });
    const receiptFile = join(root, 'Binaries', 'Win64', target === 'Editor' ? `${PROJECT}Editor.target` : `${PROJECT}.target`);
    const plugins = receiptPlugins(readText(receiptFile));
    const binaryExists = existsSync(join(root, 'Binaries', 'Win64', expectedBinary(target)));
    // UBT's own -Log file: the undeclared-dependency warning and module resolution would show up here even when Build.bat is quiet.
    const ubtPluginLines = readText(ubtLog).split(/\r?\n/).filter((l) => /does not list plugin|ToolsetRegistry/.test(l));
    const ubtTarget = target === 'Editor' ? `${PROJECT}Editor` : PROJECT;
    const modules = uhtModules(readText(join(root, 'Intermediate', 'Build', 'Win64', ubtTarget, `${ubtTarget}.uhtmanifest`)));
    const judged = judgeBuild({ build, parsed, plugins, modules, binaryExists, expect: target === 'Editor' ? config.expectEditor : undefined });
    const s = (l) => sanitize(l, replacements);
    results.push({
      config: config.id, label: config.label, target: target, ubtTarget,
      configuration: 'Development', platform: 'Win64', pluginBlock: writtenPlugins,
      exit: build.exit, timedOut: build.timedOut, seconds: build.seconds, ubtSeconds: parsed.ubtSeconds, result: parsed.result,
      compileLine: parsed.compileLine, linkLine: parsed.linkLine, binaryOnDisk: binaryExists,
      uhtManifestModules: modules,
      receiptPlugins: plugins && { Fab: plugins.Fab, ToolsetRegistry: plugins.ToolsetRegistry, buildPluginCount: plugins.buildPluginCount, explicitPlugins: plugins.explicitPlugins },
      actionLines: parsed.actionLines.map(s), pluginLines: parsed.pluginLines.map(s).slice(0, 20), ubtLogPluginLines: ubtPluginLines.map(s).slice(0, 20),
      warningLines: parsed.warningLines.map(s).slice(0, 20), errorLines: parsed.errorLines.map(s).slice(0, 20),
      toolchainLine: parsed.toolchainLine && s(parsed.toolchainLine),
      verdict: judged.verdict, reasons: judged.reasons,
    });
    console.log(`  ${config.id} ${target}: exit ${build.exit}, ${build.seconds} s, ${judged.verdict}${judged.reasons.length ? ` (${judged.reasons.join('; ')})` : ''};` +
      ` BuildPlugins Fab=${plugins?.Fab} ToolsetRegistry=${plugins?.ToolsetRegistry}; UHT modules Fab=${modules?.Fab} ToolsetRegistry=${modules?.ToolsetRegistry}`);
  }
  if (!keep) rmSync(root, { recursive: true, force: true });
}

// No build process may outlive the run: look for any process whose command line names one of the project folders (this query's
// own PowerShell names them too, so it is excluded by PID).
const leftovers = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
  `@(Get-CimInstance Win32_Process | Where-Object { $c = $_.CommandLine; $_.ProcessId -ne $PID -and $c -and (${roots.map((r) => `$c.Contains('${r.replace(/'/g, "''")}')`).join(' -or ')}) }).Count`],
  { encoding: 'utf8', windowsHide: true }).stdout.trim();
const removed = roots.every((r) => !existsSync(r));

const finding = summarizeFinding(results);
const toolchainLine = results.find((r) => r.toolchainLine)?.toolchainLine;
const receipt = {
  schema: 'agent-unreal-fab-build-matrix@1',
  date: flag('--date') || new Date().toISOString().slice(0, 10),
  engine: {
    pinned: pinned && `${pinned.version} (CL ${pinned.changelist})`,
    buildVersion: `${buildVersion.MajorVersion}.${buildVersion.MinorVersion}.${buildVersion.PatchVersion} (CL ${buildVersion.Changelist}, CompatibleChangelist ${buildVersion.CompatibleChangelist})`,
    editorExeProductVersion: exeVersion,
    distribution: 'installed Launcher binary engine',
  },
  fab: {
    version: fab.VersionName, enabledByDefault: fab.EnabledByDefault, modules: (fab.Modules ?? []).map((m) => `${m.Name} (${m.Type}, ${m.LoadingPhase})`),
    declaresToolsetRegistry: (fab.Plugins ?? []).some((p) => p.Name === 'ToolsetRegistry'),
    buildCsPrivateDependencyOnToolsetRegistry: /PrivateDependencyModuleNames\.Add\("ToolsetRegistry"\)/.test(fabBuildCs),
    buildCsWin64DelayLoad: /PublicDelayLoadDLLs\.Add\("UnrealEditor-ToolsetRegistry"/.test(fabBuildCs),
    prebuilt: existsSync(enginePath('Plugins', 'Fab', 'Binaries', 'Win64', 'UnrealEditor-Fab.dll')),
  },
  toolsetRegistry: { enabledByDefault: toolsetRegistry.EnabledByDefault, editorOnly: toolsetRegistry.EditorOnly, noRedist: toolsetRegistry.NoRedist,
    prebuilt: existsSync(enginePath('Plugins', 'Experimental', 'ToolsetRegistry', 'Binaries', 'Win64', 'UnrealEditor-ToolsetRegistry.dll')) },
  toolchain: { compiler: toolchain.compiler, windowsSdk: toolchain.sdk, ubtToolchainLine: toolchainLine, note: toolchain.notes.map((n) => sanitize(n)).join('; ') },
  project: { name: PROJECT, module: `${MODULE} (Runtime, one .cpp)`, location: '<tmp>\\fab-build-matrix-<config>-<random>', buildEntry: '<engine>\\Engine\\Build\\BatchFiles\\Build.bat' },
  builds: results,
  finding,
  scope: {
    tested: [`installed Launcher binary engine with prebuilt Fab ${fab.VersionName}`, `Visual Studio 2022 MSVC ${toolchain.compiler}, Windows SDK ${toolchain.sdk}`,
      'Win64 only', `Development ${withGame ? 'Editor and Game targets' : 'Editor target'}`, 'a project module that does not reference Fab'],
    notTested: ['a source-built engine (Fab compiled from source)', 'Linux and Mac', 'Fab 0.0.22', 'DebugGame, Debug and Shipping configurations',
      'packaging (BuildCookRun)', 'a project module that calls into Fab', 'loading the editor with these plugin sets'],
  },
  cleanup: { projectsRemoved: keep ? false : removed, kept: keep, leftoverProcesses: Number(leftovers) },
};
const raw = JSON.stringify(receipt, null, 2) + '\n';
const out = raw.replace(/[^\x00-\x7f]/g, '?');
console.log(`finding: ${finding}`);
console.log(`cleanup: projects removed ${receipt.cleanup.projectsRemoved}, leftover processes ${receipt.cleanup.leftoverProcesses}${keep ? `, kept ${roots.join(', ')}` : ''}`);
// Refused before anything is written: a receipt that still names this machine never reaches the repository.
const machine = machineTermsIn(out, [homedir(), userInfo().username, hostname()]);
if (machine.length) {
  console.error(`receipt NOT written: it would carry ${machine.length} machine-specific terms`);
  process.exit(1);
}
writeFileSync(receiptPath, out);
console.log(`receipt: ${receiptPath}`);
process.exit(results.some((r) => r.verdict === 'inconclusive') ? 1 : 0);
