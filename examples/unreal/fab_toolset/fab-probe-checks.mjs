// Pure parts of fab_probe.mjs and the Node side of fab_driver.py: the probe allowlist, the plan document the Python driver
// executes (with its validation stamp), the editor launch arguments, the cursor-chain check and the receipt builder that keeps
// seller-written text, cursors and machine paths out of the committed receipt. No Unreal, no file system, no network.
import { createHash } from 'node:crypto';
import { TOOLSET, TOOL_NAMES, makeRecord, planCalls, resolveTool, summarizeSearchPage, validateCall } from './fab-driver-checks.mjs';
import { pluginEntry } from '../native-build.mjs';
import { sanitize } from './build_matrix/fab-build-matrix-checks.mjs';

export const PROJECT = 'FabProbe';
export const PLAN_SCHEMA = 'agent-unreal-fab-driver-plan@1';
export const REPORT_SCHEMA = 'agent-unreal-fab-driver-report@1';
export const RECEIPT_SCHEMA = 'agent-unreal-fab-toolset-probe@1';
/** The stamp fab_driver.py looks for; it refuses a plan without it. */
export const VALIDATED_BY = 'fab-driver-checks.mjs#planCalls';

/**
 * The plugins the scratch project enables. Fab is enabled by default (Fab.uplugin EnabledByDefault) and listed anyway, so the
 * project does not depend on that default. ToolsetRegistry is what makes Fab register its toolset (FabModule.cpp:44-60).
 */
export const PLUGINS = Object.freeze(['PythonScriptPlugin', 'EditorScriptingUtilities', 'ToolsetRegistry', 'Fab']);

/**
 * The only tools the native probe may call: the anonymous listing search. Everything else is refused before a plan exists:
 * FabSignIn opens a browser and changes the account, InstallFabListing downloads, and GetFabListingDetails and SearchFabMyLibrary
 * go through the signed-in client (fab-driver-checks.mjs TOOLS.requiresSignIn). SearchFabSellers is anonymous but not needed.
 */
export const PROBE_ALLOWLIST = Object.freeze(['SearchFabListings']);

/** The tools a cursor can chain between: the paged ones. */
const PAGED = new Set(['SearchFabListings', 'SearchFabSellers', 'SearchFabMyLibrary']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The two probe requests: page 1, and page 2 with the same arguments and the cursor taken from page 1 when the driver runs it. */
export function probeRequests({ keywords = 'rock', count = 3 } = {}) {
  const args = { keywords, count };
  return [{ tool: 'SearchFabListings', args }, { tool: 'SearchFabListings', args: { ...args }, cursorFrom: 0 }];
}

/** The digest both sides compute over the executable calls: JSON of [tool, input, cursorFrom] per call. */
export function planDigest(calls) {
  const canonical = JSON.stringify(calls.map((c) => [c.tool, c.input, c.cursorFrom ?? null]));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * The plan document fab_driver.py executes. Every request must name an allowlisted tool (aliases resolve first, so
 * "fab_sign_in" is refused like "FabSignIn"); the rest goes through planCalls with dryRun false. A request may carry
 * cursorFrom: the index of an earlier call of the same paged tool whose nextCursor the driver passes as this call's cursor.
 * Returns { ok, refused, plan }; plan is null unless ok, so a refused request can never reach the editor.
 */
export function buildProbePlan(requests, { allowlist = PROBE_ALLOWLIST } = {}) {
  const refused = [];
  if (!Array.isArray(requests) || requests.length === 0) return { ok: false, refused: [{ index: null, errors: ['requests must be a non-empty array'] }], plan: null };
  requests.forEach((r, index) => {
    const resolved = resolveTool(isObject(r) ? r.tool : undefined);
    if (!resolved) return;
    if (!allowlist.includes(resolved.name)) refused.push({ index, requested: r.tool, errors: [`${resolved.name} is not on the probe allowlist (${allowlist.join(', ')})`] });
    if (r.cursorFrom !== undefined) {
      const from = r.cursorFrom;
      const prev = Number.isInteger(from) && from >= 0 && from < index ? resolveTool(requests[from]?.tool) : null;
      if (!prev) refused.push({ index, requested: r.tool, errors: [`cursorFrom must name an earlier request, not ${JSON.stringify(from)}`] });
      else if (prev.name !== resolved.name || !PAGED.has(resolved.name)) refused.push({ index, requested: r.tool, errors: [`cursorFrom must name an earlier ${resolved.name} call of a paged tool`] });
      if (isObject(r.args) && Object.prototype.hasOwnProperty.call(r.args, 'cursor')) refused.push({ index, requested: r.tool, errors: ['a request with cursorFrom must not also pass cursor'] });
    }
  });
  const planned = planCalls(requests.map((r) => (isObject(r) ? { tool: r.tool, args: r.args } : r)), { dryRun: false });
  refused.push(...planned.refused);
  // planCalls with dryRun false puts every valid request in calls; anything else (wouldInstall, suppressed) means a dry run slipped in.
  if (planned.dryRun !== false || planned.wouldInstall.length || planned.suppressed.length) refused.push({ index: null, errors: ['the plan is not an executing plan'] });
  if (refused.length) return { ok: false, refused, plan: null };
  const calls = planned.calls.map((c) => {
    const step = { index: c.index, tool: c.tool, args: c.args, input: c.input };
    if (requests[c.index].cursorFrom !== undefined) step.cursorFrom = requests[c.index].cursorFrom;
    return step;
  });
  return {
    ok: true,
    refused: [],
    plan: {
      schema: PLAN_SCHEMA, toolset: TOOLSET, dryRun: false, allowedTools: [...allowlist], calls,
      validation: { by: VALIDATED_BY, ok: true, refused: 0, digest: planDigest(calls) },
    },
  };
}

/**
 * The editor launch: the editor (not the pythonscript commandlet), so the driver's Slate post-tick callback sees the tool results
 * complete on later game-thread ticks. -ExecCmds splits its value on commas and the "py" command on spaces, so the script path
 * may contain neither.
 */
export function launchArgs({ uproject, script, log }) {
  const forward = String(script).replace(/\\/g, '/');
  if (/[\s,]/.test(forward)) throw new Error(`the driver path may not contain spaces or commas (-ExecCmds would split it): ${forward}`);
  return [uproject, `-ExecCmds=py ${forward}`, `-abslog=${log}`, '-RenderOffScreen', '-unattended', '-nosplash', '-nosound', '-nopause', '-notraceserver'];
}

/** The scratch project's .uproject: no modules (nothing to compile) and the probe plugins enabled. */
export function projectFile(plugins = PLUGINS) {
  return { FileVersion: 3, EngineAssociation: '5.8', Category: '', Description: '', Modules: [], Plugins: plugins.map(pluginEntry) };
}

/** The tool's decoded JSON value from a raw Python result (value -> returnValue), or null. */
export function decodedValue(raw) {
  try {
    const outer = JSON.parse(raw?.value);
    const inner = JSON.parse(outer?.returnValue);
    return isObject(inner) ? inner : null;
  } catch { return null; }
}

/** A cursor reduced to whether it was there and how long it was; never its value. */
export function redactCursor(cursor) {
  return typeof cursor === 'string' && cursor !== '' ? { present: true, length: cursor.length } : { present: false };
}

/** Arguments for the receipt: as sent, with the cursor redacted. */
export function redactArgs(args) {
  if (!isObject(args)) return null;
  const out = { ...args };
  if (Object.prototype.hasOwnProperty.call(out, 'cursor')) out.cursor = redactCursor(out.cursor);
  return out;
}

/**
 * Whether each call with cursorFrom sent exactly the nextCursor its source call returned. Computed from the raw report, so the
 * receipt can carry the proof without the cursor (no hash either: a short cursor's hash is easy to reverse).
 * [{ step, from, sourceHadCursor, sent, matches }].
 */
export function cursorChain(report) {
  const calls = Array.isArray(report?.calls) ? report.calls : [];
  return calls.filter((c) => c.cursorFrom !== undefined && c.cursorFrom !== null).map((c) => {
    const source = calls.find((s) => s.index === c.cursorFrom);
    const next = decodedValue(source)?.nextCursor;
    const sent = c.args?.cursor;
    const matches = typeof next === 'string' && next !== '' && sent === next;
    return {
      step: c.index, from: c.cursorFrom, sourceHadCursor: typeof next === 'string' && next !== '', sent: typeof sent === 'string' && sent !== '',
      matches,
    };
  });
}

/** The toolset's tool names from get_all_toolset_json_schemas output, as reported, and whether they are exactly the six. */
export function runtimeTools(schemaToolNames) {
  const names = Array.isArray(schemaToolNames) ? schemaToolNames.filter((n) => typeof n === 'string') : [];
  const resolved = names.map((n) => resolveTool(n)?.name ?? null);
  const sameSix = resolved.length === TOOL_NAMES.length && TOOL_NAMES.every((t) => resolved.includes(t));
  return { reported: names, resolved, sameSix };
}

const ascii = (s) => String(s).replace(/[^\x20-\x7e]/g, '?');

/** One call for the receipt: state from makeRecord, structure from summarizeSearchPage, never the page itself. */
export function receiptCall(raw, { replacements = [] } = {}) {
  if (raw?.skipped) {
    return {
      step: raw.index, tool: raw.tool, arguments: redactArgs(raw.args), cursorFromStep: raw.cursorFrom ?? null, executed: false, skipped: ascii(raw.skipped),
      complete: false, error: null, state: 'not-run', success: false, timedOut: false, seconds: null, page: null,
    };
  }
  const record = makeRecord({ tool: raw?.tool, args: raw?.args, raw: { complete: raw?.complete === true, error: raw?.error ?? '', value: raw?.value ?? '' } });
  const summary = summarizeSearchPage(record.result);
  // After the fact: the injected cursor was not part of the validated plan.
  const executedArgsValid = validateCall(raw?.tool, raw?.args ?? {}).ok;
  const started = Date.parse(raw?.startedAt), finished = Date.parse(raw?.finishedAt);
  return {
    step: raw?.index ?? null, tool: record.tool, arguments: redactArgs(raw?.args), cursorFromStep: raw?.cursorFrom ?? null, executed: true,
    executedArgsValid, complete: record.complete,
    error: record.error === null ? null : ascii(sanitize(record.error, replacements)).slice(0, 400),
    problem: record.problem, state: record.state, success: record.success, timedOut: raw?.timedOut === true,
    seconds: Number.isFinite(started) && Number.isFinite(finished) ? Math.round((finished - started) / 100) / 10 : null,
    page: summary && { resultCount: summary.resultCount, listingIds: summary.listingIds, hasNextCursor: summary.hasNextCursor, listingTypes: summary.listingTypes },
  };
}

/**
 * AC2 (milestone acceptance: an anonymous search through the toolset works and pages): the toolset registered with its six tools,
 * every search succeeded, and page 2 sent page 1's cursor and got other listings. { pass, reasons }.
 */
export function judgeProbe({ report, calls, chain, tools }) {
  const reasons = [];
  if (!report) return { pass: false, reasons: ['no driver report'] };
  if (report.refused) reasons.push(`driver refused the plan: ${ascii(report.refused)}`);
  if (report.error) reasons.push('driver raised an exception');
  if (report.isToolsetRegistered !== true) reasons.push('FabToolset.FabToolset not registered');
  if (!tools.sameSix) reasons.push(`runtime tool names are not the six: ${tools.reported.join(', ') || 'none'}`);
  if (calls.length < 2) reasons.push(`${calls.length} search calls recorded, expected 2`);
  for (const c of calls) {
    if (!c.success) reasons.push(`step ${c.step} ${c.tool}: ${c.state}`);
    if (c.executed && !c.executedArgsValid) reasons.push(`step ${c.step}: executed arguments fail validateCall`);
  }
  if (calls[0] && calls[0].page && !calls[0].page.hasNextCursor) reasons.push('page 1 returned no nextCursor');
  if (!chain.length || !chain.every((l) => l.matches)) reasons.push('page 2 did not use page 1\'s nextCursor');
  // A cursor the engine ignored would return page 1 again: the chain proves the cursor was sent, this that it moved the page.
  const ids1 = calls[0]?.page?.listingIds, ids2 = calls[1]?.page?.listingIds;
  if (ids1?.length && ids2?.length && JSON.stringify(ids1) === JSON.stringify(ids2)) reasons.push('page 2 repeated page 1\'s listings');
  return { pass: reasons.length === 0, reasons };
}

/** Listing ids two pages share. */
export function overlap(a, b) {
  const set = new Set(a ?? []);
  return (b ?? []).filter((id) => set.has(id));
}

/**
 * The committed receipt. `meta` holds what the runner read outside the editor (date, engine, Fab, toolchain-free launch line,
 * cleanup). Only whitelisted fields are copied from the report; every string is made ASCII and machine paths become placeholders.
 */
export function buildReceipt({ report, meta = {}, replacements = [] }) {
  const s = (v) => (typeof v === 'string' ? ascii(sanitize(v, replacements)) : v ?? null);
  const calls = (Array.isArray(report?.calls) ? report.calls : []).map((c) => receiptCall(c, { replacements }));
  const chain = cursorChain(report);
  const tools = runtimeTools(report?.schemaToolNames);
  const verdict = judgeProbe({ report, calls, chain, tools });
  const p1 = calls[0]?.page, p2 = calls[1]?.page;
  return {
    schema: RECEIPT_SCHEMA,
    date: meta.date ?? null,
    engine: {
      pinned: meta.pinned ?? null, buildVersion: meta.buildVersion ?? null, editorExeProductVersion: meta.exeVersion ?? null,
      reportedByEditor: s(report?.engineVersion), distribution: meta.distribution ?? null,
    },
    fab: { version: meta.fabVersion ?? null, enabledByDefault: meta.fabEnabledByDefault ?? null },
    route: 'python-toolset-registry',
    routeDetail: 'unreal.ToolsetRegistry.execute_tool from fab_driver.py, polled from a Slate post-tick callback in the editor',
    launch: (meta.launch ?? []).map(s),
    project: { location: '<tmp>\\fab-probe-<random>', uprojectPlugins: projectFile().Plugins, modules: 0 },
    embeddedPython: s(report?.pythonVersion),
    registryAvailable: report?.registryAvailable ?? null,
    toolset: {
      name: TOOLSET, registered: report?.isToolsetRegistered === true, version: s(report?.schemaToolsetVersion),
      toolNamesAtRuntime: tools.reported.map(s), resolveToSixTools: tools.sameSix, schemaSource: 'unreal.ToolsetRegistry.get_all_toolset_json_schemas()',
    },
    allowlist: [...PROBE_ALLOWLIST],
    planDigest: report?.planDigest ?? null,
    calls,
    cursorChain: chain.map((l) => ({ ...l })),
    pages: { page1ResultCount: p1?.resultCount ?? null, page2ResultCount: p2?.resultCount ?? null, sharedListingIds: overlap(p1?.listingIds, p2?.listingIds).length },
    ac2: verdict,
    cleanup: meta.cleanup ?? null,
  };
}

/**
 * Every seller-written string in the raw report's pages (titles, seller names, descriptions, urls): what the receipt must not
 * contain. A string equal to one of the probe's own argument values (a title that is just the keyword) is the probe's text, not
 * the seller's, and is left out. The runner checks the written receipt against the rest.
 */
export function sellerStrings(report) {
  const out = new Set();
  const keys = new Set(['title', 'seller', 'sellerName', 'description', 'fabUrl', 'url', 'thumbnailUrl']);
  const calls = Array.isArray(report?.calls) ? report.calls : [];
  const own = new Set(calls.flatMap((c) => Object.values(isObject(c.args) ? c.args : {})).filter((v) => typeof v === 'string').map((v) => v.toLowerCase()));
  const walk = (v, key) => {
    if (typeof v === 'string') { if (keys.has(key) && v.length >= 3 && !own.has(v.toLowerCase())) out.add(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, key); return; }
    if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  for (const c of calls) walk(decodedValue(c), null);
  return [...out];
}

/** The seller strings that appear in the receipt text (case-insensitive); empty when it is clean. */
export function leakedSellerText(receiptText, report) {
  const lower = String(receiptText).toLowerCase();
  return sellerStrings(report).filter((t) => lower.includes(t.toLowerCase()));
}
