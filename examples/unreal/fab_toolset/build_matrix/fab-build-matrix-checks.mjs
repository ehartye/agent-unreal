// Pure parts of fab_build_matrix.mjs: the plugin configurations, reading a Build.bat log and a UBT target receipt, the per-build
// verdict and the sanitiser that keeps machine paths out of the committed receipt. No Unreal, no file system.
import { pluginEntry } from '../../native-build.mjs';

export const PROJECT = 'FabMatrix';
export const MODULE = 'FabMatrixProbe';

/**
 * The plugin configurations. `plugins` goes to writeCodeProject; `expectEditor` is the plugin set UBT must report in the Editor
 * target receipt (BuildPlugins) for the build to count as having applied that configuration.
 */
export const CONFIGS = [
  { id: 'a', label: 'control: Fab disabled', plugins: [{ name: 'Fab', enabled: false }], expectEditor: { Fab: false, ToolsetRegistry: false } },
  { id: 'b', label: 'Fab enabled, ToolsetRegistry enabled', plugins: [{ name: 'Fab', enabled: true }, { name: 'ToolsetRegistry', enabled: true }],
    expectEditor: { Fab: true, ToolsetRegistry: true } },
  { id: 'c', label: 'Fab enabled, ToolsetRegistry disabled', plugins: [{ name: 'Fab', enabled: true }, { name: 'ToolsetRegistry', enabled: false }],
    expectEditor: { Fab: true, ToolsetRegistry: false } },
  { id: 'd', label: 'defaults: no plugin entries (Fab on by default, ToolsetRegistry off by default)', plugins: [],
    expectEditor: { Fab: true, ToolsetRegistry: false } },
];

/** The uproject Plugins block a configuration writes. */
export function pluginBlock(config) {
  return config.plugins.map(pluginEntry);
}

/** Selects configurations by id ("a,c"); every id must exist. */
export function selectConfigs(only) {
  if (!only) return CONFIGS;
  const ids = String(only).split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !CONFIGS.some((c) => c.id === id));
  if (unknown.length) throw new Error(`unknown configuration ${unknown.join(', ')}; known: ${CONFIGS.map((c) => c.id).join(', ')}`);
  return CONFIGS.filter((c) => ids.includes(c.id));
}

/** The binary UBT links for the project module: the editor DLL, or the game executable (monolithic). */
export function expectedBinary(target, { project = PROJECT, module = MODULE } = {}) {
  return target === 'Editor' ? `UnrealEditor-${module}.dll` : `${project}.exe`;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Reads a Build.bat log. Returns what the verdict needs: whether UBT compiled the module's .cpp and linked the expected binary,
 * the result line, the toolchain line and every line naming the Fab plugin (the word Fab, case-sensitive, so not FabMatrix or a
 * fab-build-matrix folder) or ToolsetRegistry, plus warning and error lines.
 */
export function parseBuildLog(text, { target, project = PROJECT, module = MODULE } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const binary = expectedBinary(target, { project, module });
  const compileRe = new RegExp(`^\\[\\d+/\\d+\\] Compile \\[x64\\] (${escape(module)}\\.cpp|Module\\.${escape(module)}\\.cpp)\\s*$`);
  const linkRe = new RegExp(`^\\[\\d+/\\d+\\] Link \\[x64\\] ${escape(binary)}\\s*$`);
  const compileLine = lines.find((l) => compileRe.test(l));
  const linkLine = lines.find((l) => linkRe.test(l));
  const result = lines.map((l) => /^Result: (\w+)/.exec(l)?.[1]).filter(Boolean).pop();
  const seconds = lines.map((l) => /^Total execution time: ([\d.]+) seconds/.exec(l)?.[1]).filter(Boolean).pop();
  return {
    compiled: !!compileLine,
    linked: !!linkLine,
    compileLine,
    linkLine,
    result,
    ubtSeconds: seconds === undefined ? undefined : Number(seconds),
    toolchainLine: lines.find((l) => /^Using Visual Studio \d+ [\d.]+ toolchain/.test(l)),
    actionLines: lines.filter((l) => /^\[\d+\/\d+\] /.test(l)),
    pluginLines: lines.filter((l) => /(?<![\w-])Fab(?![\w-])|ToolsetRegistry/.test(l) && !/^(Running UnrealBuildTool|Log file|Command line):/.test(l)),
    warningLines: lines.filter((l) => /\bwarning\b/i.test(l)),
    errorLines: lines.filter((l) => /\berror\b/i.test(l) && !/^Result:/.test(l)),
  };
}

/** Reads a UBT target receipt (<Name>Editor.target / <Name>.target JSON): which of Fab and ToolsetRegistry are in BuildPlugins. */
export function receiptPlugins(receiptText) {
  if (!receiptText) return undefined;
  let receipt;
  try { receipt = JSON.parse(receiptText); } catch { return undefined; }
  const build = Array.isArray(receipt.BuildPlugins) ? receipt.BuildPlugins : [];
  const explicit = Array.isArray(receipt.Plugins) ? receipt.Plugins : [];
  return {
    targetName: receipt.TargetName,
    targetType: receipt.TargetType,
    configuration: receipt.Configuration,
    buildPluginCount: build.length,
    Fab: build.includes('Fab'),
    ToolsetRegistry: build.includes('ToolsetRegistry'),
    explicitPlugins: explicit.filter((p) => p.Name === 'Fab' || p.Name === 'ToolsetRegistry'),
  };
}

/**
 * Reads the UHT manifest UBT writes for the target (Intermediate/Build/Win64/<Target>/<Target>.uhtmanifest): the modules in the
 * target's module graph that UHT saw, so whether the Fab and ToolsetRegistry modules were part of this build's graph.
 */
export function uhtModules(manifestText) {
  if (!manifestText) return undefined;
  let manifest;
  try { manifest = JSON.parse(String(manifestText).replace(/^\uFEFF/, '')); } catch { return undefined; }
  const names = (Array.isArray(manifest.Modules) ? manifest.Modules : []).map((m) => m?.Name);
  return { moduleCount: names.length, Fab: names.includes('Fab'), ToolsetRegistry: names.includes('ToolsetRegistry') };
}

/**
 * The verdict for one build. 'built' needs exit 0, "Result: Succeeded", the module .cpp compiled, the binary linked and on disk and,
 * when `expect` is given, both the receipt's plugin set and the UHT manifest's module set (`modules`) matching it. 'failed' is a nonzero exit (the finding to report). Anything else is
 * 'inconclusive': the build may have passed without proving it compiled this configuration.
 */
export function judgeBuild({ build, parsed, plugins, modules, binaryExists, expect }) {
  const reasons = [];
  if (!build || build.timedOut) return { verdict: 'inconclusive', reasons: [build ? 'timed out' : 'no build'] };
  if (build.exit !== 0) return { verdict: 'failed', reasons: [`UBT exit ${build.exit}`, ...(parsed?.errorLines ?? []).slice(0, 5)] };
  if (parsed?.result !== 'Succeeded') reasons.push(`result line ${parsed?.result ?? 'missing'}`);
  if (!parsed?.compiled) reasons.push('no compile line for the module .cpp');
  if (!parsed?.linked) reasons.push('no link line for the module binary');
  if (!binaryExists) reasons.push('linked binary not on disk');
  if (!plugins) reasons.push('no readable target receipt');
  else if (expect) {
    for (const [name, want] of Object.entries(expect)) if (plugins[name] !== want) reasons.push(`${name} in BuildPlugins: ${plugins[name]}, expected ${want}`);
    if (!modules) reasons.push('no readable UHT manifest');
    else for (const [name, want] of Object.entries(expect)) if (modules[name] !== want) reasons.push(`${name} module in the UHT manifest: ${modules[name]}, expected ${want}`);
  }
  return { verdict: reasons.length ? 'inconclusive' : 'built', reasons };
}

/**
 * Replaces machine paths with placeholders. `replacements` is [[path, placeholder], ...]; longer paths should come first. Each
 * path is matched case-insensitively in backslash and forward-slash form. A final pass replaces any remaining
 * <drive>:\Users\<name> prefix with <home>.
 */
export function sanitize(text, replacements = []) {
  let out = String(text ?? '');
  for (const [path, placeholder] of replacements) {
    if (!path) continue;
    const trimmed = String(path).replace(/[\\/]+$/, '');
    for (const form of new Set([trimmed.replace(/\//g, '\\'), trimmed.replace(/\\/g, '/')])) {
      out = out.replace(new RegExp(escape(form), 'gi'), placeholder);
    }
  }
  return out.replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/g, '<home>');
}

/** One line of finding text from the per-build verdicts. */
export function summarizeFinding(results) {
  const editor = results.filter((r) => r.target === 'Editor');
  const failed = results.filter((r) => r.verdict === 'failed');
  const inconclusive = results.filter((r) => r.verdict === 'inconclusive');
  if (failed.length) return `reproduced: ${failed.map((r) => `${r.config} ${r.target} exit ${r.exit}`).join(', ')}`;
  if (inconclusive.length || !editor.length) return `inconclusive: ${inconclusive.map((r) => `${r.config} ${r.target}`).join(', ') || 'no editor builds'}`;
  return 'not reproduced: every configuration compiled and linked the project module with the expected plugin set';
}
