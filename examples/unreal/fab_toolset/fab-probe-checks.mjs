// Pure parts of fab_probe.mjs: the probe allowlist, the scratch project, the cursor-chain check and the receipt builder that keeps
// seller-written text, cursors and machine paths out of the committed receipt. The plan document, its digest and the launch
// arguments are fab-driver-plan.mjs (shared with fab_driver.mjs) and are re-exported here. No Unreal, no file system, no network.
import { TOOLSET, TOOL_NAMES, makeRecord, resolveTool, summarizeSearchPage, validateCall } from './fab-driver-checks.mjs';
import { buildStampedPlan, decodedValue } from './fab-driver-plan.mjs';
import { pluginEntry } from '../native-build.mjs';
import { ascii, presence, sanitize, scrub } from './receipt-sanitize.mjs';

export { PLAN_SCHEMA, REPORT_SCHEMA, VALIDATED_BY, decodedValue, launchArgs, planDigest } from './fab-driver-plan.mjs';

export const PROJECT = 'FabProbe';
export const RECEIPT_SCHEMA = 'agent-unreal-fab-toolset-probe@1';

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

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The two probe requests: page 1, and page 2 with the same arguments and the cursor taken from page 1 when the driver runs it. */
export function probeRequests({ keywords = 'rock', count = 3 } = {}) {
  const args = { keywords, count };
  return [{ tool: 'SearchFabListings', args }, { tool: 'SearchFabListings', args: { ...args }, cursorFrom: 0 }];
}

/** The probe's plan document: buildStampedPlan with the probe allowlist. { ok, refused, plan }; plan is null unless ok. */
export function buildProbePlan(requests, { allowlist = PROBE_ALLOWLIST } = {}) {
  return buildStampedPlan(requests, { allowlist, label: 'probe' });
}

/** The scratch project's .uproject: no modules (nothing to compile) and the probe plugins enabled. */
export function projectFile(plugins = PLUGINS) {
  return { FileVersion: 3, EngineAssociation: '5.8', Category: '', Description: '', Modules: [], Plugins: plugins.map(pluginEntry) };
}

/** A cursor reduced to whether it was there and how long it was; never its value (receipt-sanitize.mjs presence). */
export const redactCursor = presence;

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
  // Page 1 must hold listings, each with its id: without ids the overlap check below could not tell two pages apart.
  const page1 = calls[0]?.page;
  if (calls[0] && !(page1 && page1.resultCount >= 1)) reasons.push('page 1 returned no listings');
  for (const [n, p] of [[1, page1], [2, calls[1]?.page]]) {
    if (p && p.listingIds.length !== p.resultCount) reasons.push(`page ${n}: ${p.resultCount - p.listingIds.length} of ${p.resultCount} results carry no listingId`);
  }
  if (page1 && !page1.hasNextCursor) reasons.push('page 1 returned no nextCursor');
  if (!chain.length || !chain.every((l) => l.matches)) reasons.push('page 2 did not use page 1\'s nextCursor');
  // A cursor the engine ignored would return page 1 again: the chain proves the cursor was sent, this that it moved the page. Page 2
  // must hold at least one listing, and none of page 1's.
  const page2 = calls[1]?.page;
  if (calls[1] && !(page2 && page2.resultCount >= 1)) reasons.push('page 2 returned no listings');
  const shared = overlap(calls[0]?.page?.listingIds, page2?.listingIds);
  if (shared.length) reasons.push(`page 2 repeated ${shared.length} of page 1's listings`);
  return { pass: reasons.length === 0, reasons };
}

/** Listing ids two pages share. */
export function overlap(a, b) {
  const set = new Set(a ?? []);
  return (b ?? []).filter((id) => set.has(id));
}

/**
 * The committed receipt. `meta` holds what the runner read outside the editor (date, engine, Fab, toolchain-free launch line,
 * cleanup). Only whitelisted fields are copied from the report; every string in the result (scrub) is made ASCII and machine paths
 * become placeholders.
 */
export function buildReceipt({ report, meta = {}, replacements = [] }) {
  const calls = (Array.isArray(report?.calls) ? report.calls : []).map((c) => receiptCall(c, { replacements }));
  const chain = cursorChain(report);
  const tools = runtimeTools(report?.schemaToolNames);
  const verdict = judgeProbe({ report, calls, chain, tools });
  const p1 = calls[0]?.page, p2 = calls[1]?.page;
  // scrub: every string in the receipt (arguments, listing ids and types, meta, launch line) is sanitised and made ASCII.
  return scrub({
    schema: RECEIPT_SCHEMA,
    date: meta.date ?? null,
    engine: {
      pinned: meta.pinned ?? null, buildVersion: meta.buildVersion ?? null, editorExeProductVersion: meta.exeVersion ?? null,
      reportedByEditor: report?.engineVersion ?? null, distribution: meta.distribution ?? null,
    },
    fab: { version: meta.fabVersion ?? null, enabledByDefault: meta.fabEnabledByDefault ?? null },
    route: 'python-toolset-registry',
    routeDetail: 'unreal.ToolsetRegistry.execute_tool from fab_driver.py, polled from a Slate post-tick callback in the editor',
    launch: meta.launch ?? [],
    project: { location: '<tmp>\\fab-probe-<random>', uprojectPlugins: projectFile().Plugins, modules: 0 },
    embeddedPython: report?.pythonVersion ?? null,
    registryAvailable: report?.registryAvailable ?? null,
    toolset: {
      name: TOOLSET, registered: report?.isToolsetRegistered === true, version: report?.schemaToolsetVersion ?? null,
      toolNamesAtRuntime: tools.reported, resolveToSixTools: tools.sameSix, schemaSource: 'unreal.ToolsetRegistry.get_all_toolset_json_schemas()',
    },
    allowlist: [...PROBE_ALLOWLIST],
    planDigest: report?.planDigest ?? null,
    calls,
    cursorChain: chain.map((l) => ({ ...l })),
    pages: { page1ResultCount: p1?.resultCount ?? null, page2ResultCount: p2?.resultCount ?? null, sharedListingIds: overlap(p1?.listingIds, p2?.listingIds).length },
    ac2: verdict,
    cleanup: meta.cleanup ?? null,
  }, replacements);
}

/**
 * The fields that carry seller-written or Fab page text: every string field FabToolsetJson.cpp writes from listing, seller, file
 * or page data (titles, seller names, descriptions, category names, file names, links), plus tags should a page carry them. Ids,
 * statuses, formats and the engine's own fixed messages are not seller text.
 */
export const SELLER_TEXT_KEYS = Object.freeze(['title', 'seller', 'sellerName', 'description', 'category', 'fileName', 'tags', 'fabUrl', 'url', 'thumbnailUrl', 'profileUrl']);

/**
 * Every string of 3 or more characters under a SELLER_TEXT_KEYS field (at any depth below it) anywhere in `values` (decoded tool
 * results), except those
 * equal (ignoring case) to a string in `exclude`: the caller's own text, such as a search keyword a title happens to equal.
 */
export function sellerTextIn(values, { exclude = [] } = {}) {
  const keys = new Set(SELLER_TEXT_KEYS);
  const skip = new Set(exclude.filter((v) => typeof v === 'string').map((v) => v.toLowerCase()));
  const out = new Set();
  const walk = (v, key) => {
    if (typeof v === 'string') { if (keys.has(key) && v.length >= 3 && !skip.has(v.toLowerCase())) out.add(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, key); return; }
    // Everything nested under a seller-text field is seller text too (the engine writes those fields as strings; a nested shape
    // such as seller: { name } would still be the seller's).
    if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, keys.has(key) ? key : k);
  };
  for (const v of values ?? []) walk(v, null);
  return [...out];
}

/**
 * Every seller-written string in the raw report's pages: what the probe receipt must not contain. A string equal to one of the
 * probe's own argument values (a title that is just the keyword) is the probe's text, not the seller's, and is left out. The
 * runner checks the written receipt against the rest.
 */
export function sellerStrings(report) {
  const calls = Array.isArray(report?.calls) ? report.calls : [];
  const own = calls.flatMap((c) => Object.values(isObject(c.args) ? c.args : {}));
  return sellerTextIn(calls.map((c) => decodedValue(c)), { exclude: own });
}

/** The seller strings that appear in the receipt text (case-insensitive); empty when it is clean. */
export function leakedSellerText(receiptText, report) {
  const lower = String(receiptText).toLowerCase();
  return sellerStrings(report).filter((t) => lower.includes(t.toLowerCase()));
}
