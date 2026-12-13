// Pure parts of fab_driver.mjs, the general entry point for Epic's Fab toolset, and of fab_driver_cli_proof.mjs, its native proof:
// command-line parsing, the dry-run output, the project-plugin precondition, the lifecycle decision for install plans, the
// per-call records, the exit code and the sanitised receipt. No Unreal, no file system, no network.
import { TOOL_NAMES, isSuccess, makeRecord, planCalls, resolveTool, summarizeSearchPage } from './fab-driver-checks.mjs';
import { ascii, presence, sanitize, scrub } from './receipt-sanitize.mjs';

export const RUN_SCHEMA = 'agent-unreal-fab-driver-run@1';
export const DRY_RUN_SCHEMA = 'agent-unreal-fab-driver-dry-run@1';
export const CLI_RECEIPT_SCHEMA = 'agent-unreal-fab-driver-cli@1';

/** Exit codes: every record ok; ran but not every record ok (or no report); refused before anything was launched. */
export const EXIT = Object.freeze({ ok: 0, notAllOk: 1, refused: 2 });

/** The plugins the caller's project must enable itself: both are off by default and the driver cannot run without them. */
export const REQUIRED_PROJECT_PLUGINS = Object.freeze(['PythonScriptPlugin', 'ToolsetRegistry']);

export const USAGE = [
  'usage: node fab_driver.mjs --call <Tool> [--args <json object>] [--call <Tool> [--args <json>] ...]',
  '         [--execute --engine <UE root> --project <path/to/Project.uproject>] [--report <file>] [--timeout <seconds>]',
  '         [--call-timeout <seconds>] [--logs <dir>]',
  `  Tools: ${TOOL_NAMES.join(', ')} (or their snake_case aliases).`,
  '  Without --execute: a dry run. Prints the validated plan as JSON and launches nothing.',
].join('\n');

const VALUE_FLAGS = new Set(['--engine', '--project', '--call', '--args', '--report', '--timeout', '--call-timeout', '--logs']);
const SWITCHES = new Set(['--execute']);

/**
 * Parses the command line (process.argv.slice(2)). Each --call starts a request; the --args right after it (optional, default
 * {}) is that request's JSON arguments. Returns { ok, errors, options: { engine, project, execute, report, timeout, callTimeout,
 * logs }, requests: [{ tool, args }] }. Arguments that are JSON but not an object are passed on, so validateCall refuses them
 * with its own message.
 */
export function parseCliArgs(argv) {
  const errors = [];
  const options = { engine: null, project: null, execute: false, report: null, timeout: 600, callTimeout: 60, logs: null };
  const requests = [];
  const list = Array.isArray(argv) ? argv : [];
  let lastWasCall = false;
  for (let i = 0; i < list.length; i += 1) {
    const flag = list[i];
    if (SWITCHES.has(flag)) { options.execute = true; lastWasCall = false; continue; }
    if (!VALUE_FLAGS.has(flag)) { errors.push(`unknown argument ${JSON.stringify(flag)}`); lastWasCall = false; continue; }
    const value = list[i + 1];
    if (value === undefined) { errors.push(`${flag} needs a value`); break; }
    i += 1;
    if (flag === '--call') { requests.push({ tool: value, args: {} }); lastWasCall = true; continue; }
    if (flag === '--args') {
      if (!lastWasCall) { errors.push('--args must follow its --call'); continue; }
      try { requests[requests.length - 1].args = JSON.parse(value); } catch { errors.push(`--args for ${requests[requests.length - 1].tool} is not JSON: ${value}`); }
      lastWasCall = false;
      continue;
    }
    lastWasCall = false;
    if (flag === '--timeout' || flag === '--call-timeout') {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) errors.push(`${flag} must be a positive number of seconds, not ${JSON.stringify(value)}`);
      else options[flag === '--timeout' ? 'timeout' : 'callTimeout'] = n;
      continue;
    }
    options[flag.slice(2)] = value;
  }
  if (!requests.length) errors.push('at least one --call is required');
  if (options.execute && !options.engine) errors.push('--execute needs --engine <UE root>');
  if (options.execute && !options.project) errors.push('--execute needs --project <path/to/Project.uproject>');
  return { ok: errors.length === 0, errors, options, requests };
}

/** The dry-run output: the validated plan (planCalls, dryRun on), reported; nothing launched, nothing executed. */
export function dryRunOutput(requests) {
  const plan = planCalls(requests);
  return {
    schema: DRY_RUN_SCHEMA, mode: 'dry-run', launched: false,
    ok: plan.ok, dryRun: plan.dryRun, calls: plan.calls, wouldInstall: plan.wouldInstall, suppressed: plan.suppressed, refused: plan.refused,
    exitCode: plan.ok ? EXIT.ok : EXIT.refused,
  };
}

/** The platform and target the driver launches: the Win64 editor. */
const PLATFORM = 'Win64';
const TARGET = 'Editor';

/**
 * Whether a .uproject plugin entry turns its plugin on for the Win64 editor, the way FPluginReferenceDescriptor reads it
 * (Runtime/Projects/Private/PluginReferenceDescriptor.cpp: IsEnabledForPlatform, IsEnabledForTarget, and the deprecated list
 * names it still falls back to). Only a literal `"Enabled": true` counts; a platform or target allow list without Win64 / Editor,
 * HasExplicitPlatforms with no Win64, or a deny list naming them, turns it off. { enabled, why }.
 */
export function pluginEntryEnabled(entry) {
  if (entry?.Enabled !== true) return { enabled: false, why: `"Enabled" is ${JSON.stringify(entry?.Enabled ?? null)}, not true` };
  const list = (name, legacy) => {
    const v = Array.isArray(entry[name]) ? entry[name] : Array.isArray(entry[legacy]) ? entry[legacy] : [];
    return v.filter((x) => typeof x === 'string');
  };
  const platformAllow = list('PlatformAllowList', 'WhitelistPlatforms');
  if ((entry.HasExplicitPlatforms === true || platformAllow.length) && !platformAllow.includes(PLATFORM)) return { enabled: false, why: `its platform allow list leaves out ${PLATFORM}` };
  if (list('PlatformDenyList', 'BlacklistPlatforms').includes(PLATFORM)) return { enabled: false, why: `its platform deny list names ${PLATFORM}` };
  const targetAllow = list('TargetAllowList', 'WhitelistTargets');
  if (targetAllow.length && !targetAllow.includes(TARGET)) return { enabled: false, why: `its target allow list leaves out ${TARGET}` };
  if (list('TargetDenyList', 'BlacklistTargets').includes(TARGET)) return { enabled: false, why: `its target deny list names ${TARGET}` };
  return { enabled: true, why: null };
}

/**
 * The project precondition, from the text of the caller's .uproject (never edited): it must parse, enable PythonScriptPlugin and
 * ToolsetRegistry explicitly (both off by default) and not disable Fab (on by default) for the Win64 editor (pluginEntryEnabled).
 * Plugin names compare ignoring case, as the engine does; a plugin listed twice is refused as ambiguous.
 * { ok, errors, plugins: { name: enabled } }.
 */
export function checkProject(uprojectText) {
  let project;
  try { project = JSON.parse(String(uprojectText ?? '').replace(/^\uFEFF/, '')); } catch { return { ok: false, errors: ['the .uproject is not JSON'], plugins: {} }; }
  if (project === null || typeof project !== 'object' || Array.isArray(project)) return { ok: false, errors: ['the .uproject is not a JSON object'], plugins: {} };
  const entries = Array.isArray(project.Plugins) ? project.Plugins : [];
  const errors = [];
  const find = (name) => {
    const hits = entries.filter((p) => p && typeof p.Name === 'string' && p.Name.toLowerCase() === name.toLowerCase());
    if (hits.length > 1) errors.push(`the project lists ${name} ${hits.length} times; which entry applies is ambiguous, so keep one`);
    return hits;
  };
  const plugins = {};
  for (const name of REQUIRED_PROJECT_PLUGINS) {
    const hits = find(name);
    const state = hits.length === 1 ? pluginEntryEnabled(hits[0]) : { enabled: false, why: null };
    plugins[name] = state.enabled;
    if (hits.length === 1 && !state.enabled) errors.push(`the project does not enable ${name} for the ${PLATFORM} editor: ${state.why} (this driver never edits your .uproject)`);
    else if (!hits.length) errors.push(`the project does not enable ${name}; add { "Name": "${name}", "Enabled": true } to its Plugins (this driver never edits your .uproject)`);
  }
  const fab = find('Fab');
  const fabState = fab.length === 1 ? pluginEntryEnabled(fab[0]) : { enabled: fab.length === 0, why: null };
  plugins.Fab = fabState.enabled;
  if (fab.length === 1 && !fabState.enabled) errors.push(`the project disables Fab (${fabState.why}); Fab must be enabled for its toolset to exist`);
  return { ok: errors.length === 0, errors, plugins };
}

/**
 * Whether the editor may stay open after the plan: only a plan with an InstallFabListing call, because that call hands a download
 * to the editor and a quit would abort it. The runner starts such an editor detached; whether it really stays open is the
 * adapter's call (report.editorStaysOpen), made only once the install was handed off (fab_driver.py).
 */
export function keepsEditorOpen(plan) {
  return Array.isArray(plan?.calls) && plan.calls.some((c) => resolveTool(c?.tool)?.name === 'InstallFabListing');
}

/**
 * Whether the runner should leave the editor running: the plan may install (keepsEditorOpen) and the adapter's report says it kept
 * the editor open. A refused, failed or never-issued install makes the adapter quit, and then the runner waits for the exit.
 */
export function expectsEditorOpen(plan, report) {
  return keepsEditorOpen(plan) && report?.editorStaysOpen === true;
}

/**
 * One makeRecord per planned call, in plan order, from the adapter's raw report. A call missing from the report (refused plan,
 * crash, timeout), or a report entry whose tool is not the planned one, has no result and records as incomplete; an entry that
 * says it timed out or got no result is never complete; a skipped step records as not-run.
 */
export function runRecords(plan, report) {
  const raws = Array.isArray(report?.calls) ? report.calls : [];
  return (Array.isArray(plan?.calls) ? plan.calls : []).map((c) => {
    const raw = raws.find((r) => r && r.index === c.index && r.tool === c.tool);
    if (raw?.skipped) return { ...makeRecord({ tool: c.tool, args: c.args, dryRun: true }), dryRun: false, skipped: String(raw.skipped) };
    const complete = raw?.complete === true && raw.timedOut !== true && raw.noResult !== true;
    return makeRecord({
      tool: c.tool,
      args: raw?.args ?? c.args,
      raw: raw ? { complete, error: raw.error ?? '', value: raw.value ?? '' } : undefined,
      startedAt: raw?.startedAt ?? null,
      finishedAt: raw?.finishedAt ?? null,
    });
  });
}

/**
 * The exit code of an executed run: 0 only when the editor started, did not time out and either exited 0 or was legitimately left
 * open (`editor.staysOpen`: an install handed off), and the adapter wrote a report, refused nothing, raised nothing and every record
 * is ok. install-started, already-in-progress, choose-file and sign-in-browser-opened are not ok (isSuccess), so a run holding one
 * exits 1 by design; the record's state says which. `editor` is { exit, timedOut, spawnError, staysOpen } from the runner.
 */
export function runExitCode({ report, records, editor }) {
  if (!editor || editor.spawnError || editor.timedOut === true) return EXIT.notAllOk;
  if (editor.exit === null || editor.exit === undefined) { if (editor.staysOpen !== true) return EXIT.notAllOk; }
  else if (editor.exit !== 0) return EXIT.notAllOk;
  if (!report || report.refused || report.error) return EXIT.notAllOk;
  if (!Array.isArray(records) || !records.length) return EXIT.notAllOk;
  return records.every((r) => isSuccess(r?.state)) ? EXIT.ok : EXIT.notAllOk;
}

/** The previous outputs of this driver a --report path may overwrite. */
export const REPORT_SCHEMAS = Object.freeze([RUN_SCHEMA, DRY_RUN_SCHEMA]);

/** The project folders the driver must never write into. */
const PROJECT_FOLDERS = Object.freeze(['Content', 'Config', 'Source', 'Plugins']);

/**
 * Why `--report` (kind 'report', a file) or `--logs` (kind 'logs', a folder) must not be used, or null. `path` and `uproject` are
 * absolute (path.resolve); `existing` is what is there now: null when nothing is, else { isDirectory, text } (text: the file's
 * contents, for a file). Refused: the .uproject itself or any .uproject file, anything inside the project's Content, Config, Source
 * or Plugins folder, a report path that is a folder or an existing file that is not a previous driver output (REPORT_SCHEMAS), and
 * a logs path that is an existing file. Paths compare ignoring case and slash style (Windows). Pure: the caller reads the disk.
 */
export function outputPathProblem({ path, uproject = null, kind, existing = null }) {
  const norm = (p) => String(p).replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  const flag = kind === 'logs' ? '--logs' : '--report';
  const target = norm(path);
  if (kind === 'report' && target.endsWith('.uproject')) return `${flag} may not be a .uproject file: ${path}`;
  if (uproject) {
    if (target === norm(uproject)) return `${flag} is the project's .uproject; the driver never writes the project file`;
    const root = norm(uproject).replace(/\/[^/]*$/, '');
    for (const folder of PROJECT_FOLDERS) {
      const inside = `${root}/${folder.toLowerCase()}`;
      if (target === inside || target.startsWith(`${inside}/`)) return `${flag} is inside the project's ${folder} folder; write it outside Content, Config, Source and Plugins`;
    }
  }
  if (!existing) return null;
  if (kind === 'logs') return existing.isDirectory ? null : `${flag} names an existing file, not a folder: ${path}`;
  if (existing.isDirectory) return `${flag} names an existing folder: ${path}`;
  let previous;
  try { previous = JSON.parse(String(existing.text ?? '').replace(/^\uFEFF/, '')); } catch { previous = null; }
  if (!REPORT_SCHEMAS.includes(previous?.schema)) return `${flag} names an existing file that is not an earlier output of this driver; refusing to overwrite it: ${path}`;
  return null;
}

/** Argument keys whose values are seller text or a cursor: reduced to presence and length in a receipt. */
const REDACTED_ARGS = new Set(['cursor', 'sellerName', 'sellers', 'excludedSellers', 'title']);

/** Arguments for a receipt: as sent, with seller names, titles and cursors reduced to { present, length } (presence). */
export function redactCliArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = REDACTED_ARGS.has(k) ? presence(v) : v;
  return out;
}

/** The argument values a receipt may carry verbatim (everything but the redacted keys): text the caller wrote, not a seller. */
export function ownArgText(requests) {
  return (requests ?? []).flatMap((r) => Object.entries(r?.args && typeof r.args === 'object' ? r.args : {})
    .filter(([k, v]) => !REDACTED_ARGS.has(k) && typeof v === 'string').map(([, v]) => v));
}

const seconds = (a, b) => {
  const s = Date.parse(a), f = Date.parse(b);
  return Number.isFinite(s) && Number.isFinite(f) ? Math.round((f - s) / 100) / 10 : null;
};

/** One record for the receipt: state, completion and page structure; never the result itself. Every string in it is scrubbed. */
export function receiptRecord(record, { replacements = [] } = {}) {
  const page = summarizeSearchPage(record?.result);
  return scrub({
    tool: record?.tool ?? null, alias: record?.alias ?? null, arguments: redactCliArgs(record?.arguments),
    route: record?.route ?? null, complete: record?.complete === true,
    error: typeof record?.error === 'string' ? ascii(sanitize(record.error, replacements)).slice(0, 400) : null,
    problem: record?.problem ?? null, state: record?.state ?? null, success: record?.success === true,
    seconds: seconds(record?.startedAt, record?.finishedAt),
    page: page && { resultCount: page.resultCount, listingIds: page.listingIds, sellerIds: page.sellerIds, hasNextCursor: page.hasNextCursor, listingTypes: page.listingTypes },
  }, replacements);
}

/** A dry run for the receipt: what would run and install, with seller text in arguments redacted. */
export function receiptDryRun(request, output) {
  return {
    request: (request ?? []).map((r) => ({ tool: r.tool, args: redactCliArgs(r.args) })),
    exitCode: output?.exitCode ?? null, launched: output?.launched ?? null, ok: output?.ok ?? null, dryRun: output?.dryRun ?? null,
    calls: (output?.calls ?? []).map((c) => ({ index: c.index, tool: c.tool, arguments: redactCliArgs(c.args) })),
    wouldInstall: output?.wouldInstall ?? [], suppressed: output?.suppressed ?? [], refused: output?.refused ?? [],
  };
}

/**
 * The committed receipt of the CLI's native proof: one executed run (fab_driver.mjs --execute output, `run`) and any dry runs
 * ([{ request, output }]). `meta` is what the proof runner saw outside the CLI (date, cleanup, the command shape). Results are
 * reduced to receiptRecord, and the whole receipt then goes through scrub: every string in it (arguments, precondition errors,
 * dry-run refusals, listing ids and types, meta) is sanitised and made ASCII.
 */
export function buildCliReceipt({ run, dryRuns = [], meta = {}, replacements = [] }) {
  const records = (run?.records ?? []).map((r) => receiptRecord(r, { replacements }));
  return scrub({
    schema: CLI_RECEIPT_SCHEMA,
    date: meta.date ?? null,
    engine: { reportedByEditor: run?.adapter?.engineVersion ?? null, buildVersion: run?.engineInfo?.buildVersion ?? null, distribution: meta.distribution ?? null },
    fab: { version: run?.engineInfo?.fabVersion ?? null },
    route: 'python-toolset-registry',
    entryPoint: 'examples/unreal/fab_toolset/fab_driver.mjs',
    project: { location: meta.projectLocation ?? null, uprojectPlugins: meta.uprojectPlugins ?? null, precondition: run?.precondition ?? null },
    execute: {
      command: meta.command ?? [],
      exitCode: run?.exitCode ?? null,
      planDigest: run?.planDigest ?? null,
      editor: run?.editor ? { launched: run.editor.launched === true, exit: run.editor.exit ?? null, seconds: run.editor.seconds ?? null, timedOut: run.editor.timedOut === true, staysOpen: run.editor.staysOpen === true } : null,
      adapter: {
        reportWritten: !!run?.adapter, refused: run?.adapter?.refused ?? null, raisedError: !!run?.adapter?.error,
        registered: run?.adapter?.isToolsetRegistered === true, toolNamesAtRuntime: run?.adapter?.schemaToolNames ?? [],
        editorStaysOpen: run?.adapter?.editorStaysOpen ?? null, embeddedPython: run?.adapter?.pythonVersion ?? null,
      },
      records,
    },
    dryRuns: dryRuns.map((d) => receiptDryRun(d.request, d.output)),
    cleanup: meta.cleanup ?? null,
  }, replacements);
}
