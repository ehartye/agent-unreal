// node --test examples/unreal/fab_toolset/build_matrix/fab-build-matrix.test.mjs  (no Unreal, no dependencies)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIGS, selectConfigs, pluginBlock, expectedBinary, parseBuildLog, receiptPlugins, uhtModules, judgeBuild, summarizeFinding } from './fab-build-matrix-checks.mjs';

// Shaped like the Build.bat output of the 5.8 editor build of this project (paths shortened).
const editorLog = `Using bundled DotNet SDK version: 10.0 win-x64
Running UnrealBuildTool: dotnet "..\\..\\Engine\\Binaries\\DotNET\\UnrealBuildTool\\UnrealBuildTool.dll" FabMatrixEditor Win64 Development -Project=C:\\Temp\\fab-build-matrix-c-x\\FabMatrix.uproject
Log file: C:\\Users\\<user>\\AppData\\Local\\UnrealBuildTool\\Log.txt
Building FabMatrixEditor...
Using Visual Studio 2022 14.44.35223 toolchain (C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Tools\\MSVC\\14.44.35207) and Windows 10.0.26100.0 SDK (C:\\Program Files (x86)\\Windows Kits\\10).
[1/7] Compile Resource [x64] Default.rc2
[3/7] Compile [x64] FabMatrixProbe.cpp
[6/7] Link [x64] UnrealEditor-FabMatrixProbe.dll
[7/7] WriteMetadata FabMatrixEditor.target [NoUba]

Result: Succeeded
Total execution time: 50.98 seconds
`;

const receipt = (plugins) => JSON.stringify({ TargetName: 'FabMatrixEditor', TargetType: 'Editor', Configuration: 'Development', BuildPlugins: ['EnhancedInput', ...plugins] });

test('the configurations cover the control, both ToolsetRegistry states and the defaults, with the uproject blocks they write', () => {
  assert.deepEqual(CONFIGS.map((c) => c.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(pluginBlock(CONFIGS[0]), [{ Name: 'Fab', Enabled: false }]);
  assert.deepEqual(pluginBlock(CONFIGS[1]), [{ Name: 'Fab', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: true }]);
  assert.deepEqual(pluginBlock(CONFIGS[2]), [{ Name: 'Fab', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: false }]);
  assert.deepEqual(pluginBlock(CONFIGS[3]), []);
  assert.deepEqual(selectConfigs('c, a').map((c) => c.id), ['a', 'c']);
  assert.throws(() => selectConfigs('a,z'), /unknown configuration z/);
});

test('parseBuildLog finds the module compile, the editor DLL link, the result and the toolchain', () => {
  const p = parseBuildLog(editorLog, { target: 'Editor' });
  assert.equal(p.compiled, true);
  assert.equal(p.linked, true);
  assert.equal(p.result, 'Succeeded');
  assert.equal(p.ubtSeconds, 50.98);
  assert.match(p.toolchainLine, /14\.44\.35223 toolchain/);
  assert.equal(p.actionLines.length, 4);
  assert.deepEqual(p.pluginLines, []);
  // The game target links the executable, not the editor DLL; a unity build names the module's unity file.
  assert.equal(parseBuildLog(editorLog, { target: 'Game' }).linked, false);
  assert.equal(parseBuildLog('[2/5] Compile [x64] Module.FabMatrixProbe.cpp\n[4/5] Link [x64] FabMatrix.exe\n', { target: 'Game' }).compiled, true);
  assert.equal(expectedBinary('Game'), 'FabMatrix.exe');
});

test('parseBuildLog keeps Fab and ToolsetRegistry lines, warnings and errors, but not the command line', () => {
  const log = `Running UnrealBuildTool: dotnet x FabMatrixEditor -Project=C:\\Fab\\FabMatrix.uproject
Warning: Plugin 'Fab' does not list plugin 'ToolsetRegistry' as a dependency, but module 'Fab' depends on module 'ToolsetRegistry'.
LINK : fatal error LNK1181: cannot open input file 'UnrealEditor-ToolsetRegistry.lib'
Result: Failed (OtherCompilationError)`;
  const p = parseBuildLog(log, { target: 'Editor' });
  assert.equal(p.pluginLines.length, 2);
  // FabMatrix names and fab-build-matrix folders are not Fab plugin lines.
  assert.deepEqual(parseBuildLog('Output binary: C:\\T\\fab-build-matrix-a-1\\Binaries\\Win64\\FabMatrix.exe\n', { target: 'Game' }).pluginLines, []);
  assert.equal(p.warningLines.length, 1);
  assert.deepEqual(p.errorLines, ["LINK : fatal error LNK1181: cannot open input file 'UnrealEditor-ToolsetRegistry.lib'"]);
  assert.equal(p.result, 'Failed');
  assert.equal(p.compiled, false);
});

test('receiptPlugins reads BuildPlugins, and returns undefined for a missing or unreadable receipt', () => {
  assert.deepEqual({ ...receiptPlugins(receipt(['Fab'])), explicitPlugins: undefined },
    { targetName: 'FabMatrixEditor', targetType: 'Editor', configuration: 'Development', buildPluginCount: 2, Fab: true, ToolsetRegistry: false, explicitPlugins: undefined });
  assert.equal(receiptPlugins(receipt(['Fab', 'ToolsetRegistry'])).ToolsetRegistry, true);
  assert.equal(receiptPlugins(''), undefined);
  assert.equal(receiptPlugins('{not json'), undefined);
  // JSON that is not a receipt object is unreadable, never a throw.
  for (const text of ['null', '5', '"x"', '[]']) assert.equal(receiptPlugins(text), undefined, text);
  assert.deepEqual(receiptPlugins('{"Plugins":[null]}').explicitPlugins, []);
});

const manifest = (modules) => '\uFEFF' + JSON.stringify({ IsGameTarget: false, Modules: ['Core', 'FabMatrixProbe', ...modules].map((Name) => ({ Name })) });

test('uhtModules reads the module graph from the UHT manifest, and returns undefined for a missing or unreadable one', () => {
  assert.deepEqual(uhtModules(manifest(['Fab'])), { moduleCount: 3, Fab: true, ToolsetRegistry: false });
  assert.deepEqual(uhtModules(manifest(['Fab', 'ToolsetRegistry'])), { moduleCount: 4, Fab: true, ToolsetRegistry: true });
  assert.equal(uhtModules(manifest(['FabMatrixProbe'])).Fab, false);
  assert.equal(uhtModules(''), undefined);
  assert.equal(uhtModules('{'), undefined);
  for (const text of ['null', '5', '[]']) assert.equal(uhtModules(text), undefined, text);
  assert.deepEqual(uhtModules('{"Modules":[null]}'), { moduleCount: 1, Fab: false, ToolsetRegistry: false });
});

test('judgeBuild needs exit 0, the compile and link lines, the binary and the expected plugin and module sets to say built', () => {
  const parsed = parseBuildLog(editorLog, { target: 'Editor' });
  const ok = { build: { exit: 0, timedOut: false }, parsed, plugins: receiptPlugins(receipt(['Fab'])), modules: uhtModules(manifest(['Fab'])), binaryExists: true,
    expect: { Fab: true, ToolsetRegistry: false } };
  assert.deepEqual(judgeBuild(ok), { verdict: 'built', reasons: [] });
  // Exit 0 with the wrong plugin set applied proves nothing about that configuration.
  const wrong = judgeBuild({ ...ok, expect: { Fab: false, ToolsetRegistry: false } });
  assert.equal(wrong.verdict, 'inconclusive');
  assert.deepEqual(wrong.reasons, ['Fab in BuildPlugins: true, expected false', 'Fab module in the UHT manifest: true, expected false']);
  // An enabled plugin whose module never entered the graph is not the configuration either.
  assert.deepEqual(judgeBuild({ ...ok, modules: uhtModules(manifest([])) }).reasons, ['Fab module in the UHT manifest: false, expected true']);
  assert.deepEqual(judgeBuild({ ...ok, modules: undefined }).reasons, ['no readable UHT manifest']);
  assert.equal(judgeBuild({ ...ok, binaryExists: false }).verdict, 'inconclusive');
  assert.equal(judgeBuild({ ...ok, plugins: undefined }).verdict, 'inconclusive');
  assert.equal(judgeBuild({ ...ok, parsed: parseBuildLog('Result: Succeeded\n', { target: 'Editor' }) }).verdict, 'inconclusive');
  const failed = judgeBuild({ ...ok, build: { exit: 6 }, parsed: { errorLines: ['error LNK2019'] } });
  assert.deepEqual(failed, { verdict: 'failed', reasons: ['UBT exit 6', 'error LNK2019'] });
  assert.equal(judgeBuild({ ...ok, build: { exit: null, timedOut: true } }).verdict, 'inconclusive');
  // No exit code without a timeout (the process never started, or was killed): nothing says UBT failed, so never "failed".
  const noExit = judgeBuild({ ...ok, build: { exit: null, timedOut: false } });
  assert.deepEqual(noExit, { verdict: 'inconclusive', reasons: ['no exit code (null): the build did not run to an exit'] });
  assert.match(summarizeFinding([{ config: 'b', target: 'Editor', exit: null, ...noExit }]), /^inconclusive: b Editor/);
  assert.equal(judgeBuild({ ...ok, expect: undefined, plugins: receiptPlugins(receipt([])) }).verdict, 'built');
});

test('summarizeFinding reports a failed build first, then incomplete evidence, else not reproduced', () => {
  const built = { config: 'a', target: 'Editor', verdict: 'built' };
  assert.match(summarizeFinding([built, { ...built, config: 'c' }]), /^not reproduced/);
  assert.equal(summarizeFinding([built, { config: 'c', target: 'Editor', verdict: 'failed', exit: 6 }]), 'reproduced: c Editor exit 6');
  assert.equal(summarizeFinding([built, { config: 'b', target: 'Game', verdict: 'inconclusive' }]), 'inconclusive: b Game');
  assert.equal(summarizeFinding([]), 'inconclusive: no editor builds');
});

test('the committed receipt is sanitised, ASCII, and shows all four configurations built on both targets', () => {
  const text = readFileSync(join(import.meta.dirname, 'fab-build-matrix-receipt.json'), 'utf8');
  assert.equal([...text].every((ch) => ch.charCodeAt(0) < 128), true);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]+Users[\\/]/i);
  const r = JSON.parse(text);
  assert.equal(r.schema, 'agent-unreal-fab-build-matrix@1');
  assert.equal(r.builds.length, 8);
  for (const id of ['a', 'b', 'c', 'd']) {
    for (const target of ['Editor', 'Game']) {
      const b = r.builds.find((x) => x.config === id && x.target === target);
      assert.ok(b, `config ${id} ${target}`);
      assert.equal(b.exit, 0, `config ${id} ${target} exit`);
      assert.equal(b.verdict, 'built', `config ${id} ${target} verdict`);
      assert.deepEqual(b.reasons, [], `config ${id} ${target} reasons`);
    }
  }
  assert.match(r.finding, /^not reproduced: /);
  assert.equal(r.cleanup.leftoverProcesses, 0);
});
