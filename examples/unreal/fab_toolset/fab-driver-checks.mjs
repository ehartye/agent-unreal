// Pure logic for driving Epic's Fab toolset (FabToolset.FabToolset 1.0): no Unreal, no file system, no network, no dependencies.
//   - the six tools: callable PascalCase name, the snake_case alias Epic's descriptions use, sign-in need, argument spec
//   - validateCall: refuses unknown tools, unknown keys, wrong types, values the engine would refuse or silently ignore
//   - planCalls: the ordered call plan; a dry run executes nothing and reports calls, wouldInstall, suppressed and refused
//   - decodeResult: the Python adapter's { complete, error, value } and an MCP call_tool result, returnValue decoded twice
//   - classify / isSuccess: one state from a closed set, matched against the engine's own literal strings
//   - makeRecord / summarizeSearchPage: machine-readable receipts with no seller-written text
//
// Every engine citation below is a path under Engine/Plugins of a UE 5.8 install (Fab plugin 0.0.23) and a line number in it.
// Short forms: FT = Fab/Source/Fab/Private/FabToolset.cpp, FTJ = .../FabToolsetJson.cpp, FCC = .../FabCatalogClient.cpp,
// FCP = .../FabCatalogParser.cpp, FCT = .../FabCatalogTypes.h, TR = Experimental/ToolsetRegistry/Source/ToolsetRegistry/Private/ToolsetRegistry,
// MCP = Experimental/ModelContextProtocol/Source.

/** FT:19-20. */
export const TOOLSET = 'FabToolset.FabToolset';
export const TOOLSET_VERSION = '1.0';

/** The formats install_fab_listing installs, case-sensitive (FTJ:519-525, list FTJ:573-583). */
export const INSTALLABLE_FORMATS = Object.freeze(['unreal-engine', 'glb', 'gltf', 'fbx', 'converted-files', 'metahuman']);

/** Every asset format a search filter takes (FTJ:45-78, IsKnownAssetFormat); the filter is trimmed and lowercased first (FTJ:592-597). */
export const KNOWN_ASSET_FORMATS = Object.freeze([
  'uefn', 'uefn-source', 'unreal-engine', 'unity', 'fbx', 'glb', 'gltf', 'converted-files', 'metahuman', 'blender', 'usd', 'usdz', 'obj',
  'maya', '3ds-max', 'z-brush', 'cinema-4d', 'texture-set', 'additional-files',
]);

// Sort words. The engine maps them case-insensitively and turns an unknown word into an empty sort, which asks the route for its
// default order with nothing to say so (FT:44-47, FT:89, FT:126). That silent fallback is why an unknown word is refused here.
/** ResolveListingSort, FT:49-90. */
export const LISTING_SORTS = Object.freeze(['relevance', 'newest', 'rating', 'title', 'oldest', 'title-desc', 'last-updated']);
/** ResolveLibrarySort, FT:93-127: the library has no "rating". */
export const LIBRARY_SORTS = Object.freeze(['newest', 'oldest', 'relevance', 'title', 'title-desc', 'last-updated']);

/** GetInstallKind, FTJ:527-541 (compared ignoring case); anything else, complete_project included, is refused (FT:1068-1075). */
export const DISTRIBUTION_METHODS = Object.freeze(['asset_pack', 'code_plugin']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** IsSafeIdentifier, FTJ:420-451: non-empty, [A-Za-z0-9._-] only, no leading or trailing '.', no '..'. */
export function isSafeIdentifier(id) {
  if (typeof id !== 'string' || id === '') return false;
  if (id.startsWith('.') || id.endsWith('.') || id.includes('..')) return false;
  return /^[A-Za-z0-9._-]+$/.test(id);
}

/** IsIsoDate, FTJ:453-473: exactly YYYY-MM-DD and a day the calendar has (ParseIso8601 rejects 2026-02-30). */
export function isIsoDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [y, m, d] = text.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= days;
}

/** FFabEngineVersion::Parse, FCT:49-78: "UE_" then major.minor, digits only, at most 4 per part, no leading zero (FabCatalogParserTest.cpp:1449-1460). */
export function isEngineVersion(text) {
  return typeof text === 'string' && /^UE_(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(text);
}

// Argument kinds. "string" fields the engine reads with TryGetStringField and "integer" with TryGetNumberField (FT:1431-1442): a field of
// the wrong type, or a key it does not read, is dropped without a word, so both are refused here rather than sent.
const str = (extra = {}) => ({ type: 'string', ...extra });
const int = (min, max) => ({ type: 'integer', min, max });
const bool = () => ({ type: 'boolean' });
const COUNT = int(1, 24); // schema minimum 1, maximum 24 (FT:392, FT:427, FT:537); the engine clamps past 24 silently (FT:146-149)
const RATING = int(0, 5); // FT:399, FT:546; refused out of range (FT:744-747, FT:933-936)
const FORMAT_FILTER = str({ check: 'formatList' }); // FT:737-740, FT:920-923
const FILTER = str(); // listingTypes, categories, sellers, excludedSellers, licenses, tags: passed through, the route names one it rejects (FT:764, FT:950-951)

/**
 * The six tools, in schema order (FT:1406-1411). Argument names and order are each tool's schema (FT:326-648) and its
 * ExecuteToolInternal branch (FT:1445-1505). requiresSignIn: the catalog client sends these through SendSignedInRequest
 * (FCC:712 listing detail, FCC:775 library, FCC:839 download info); the two searches send anonymously (FCC:648-650, FCC:886-888).
 * Sign-in itself opens the system browser (FT:637-646). Install starts a download (FT:1284-1296).
 */
export const TOOLS = Object.freeze({
  SearchFabListings: {
    alias: 'search_fab_listings', requiresSignIn: false, effect: 'read',
    args: {
      keywords: str(), sortBy: str({ oneOf: LISTING_SORTS, ignoreCase: true }), bFreeOnly: bool(), assetFormats: FORMAT_FILTER, count: COUNT,
      cursor: str(), listingTypes: FILTER, categories: FILTER, sellers: FILTER, excludedSellers: FILTER, licenses: FILTER,
      minAverageRating: RATING, tags: FILTER,
    },
  },
  SearchFabSellers: {
    alias: 'search_fab_sellers', requiresSignIn: false, effect: 'read',
    // 3 to 250 characters after trimming (FT:812-818).
    args: { sellerName: str({ required: true, check: 'sellerName' }), count: COUNT, cursor: str() },
  },
  GetFabListingDetails: {
    alias: 'get_fab_listing_details', requiresSignIn: true, effect: 'read',
    args: { listingId: str({ required: true, check: 'safeId' }) }, // FT:858-873
  },
  SearchFabMyLibrary: {
    alias: 'search_fab_my_library', requiresSignIn: true, effect: 'read',
    args: {
      keywords: str(), assetFormats: FORMAT_FILTER, sortBy: str({ oneOf: LIBRARY_SORTS, ignoreCase: true }), count: COUNT, cursor: str(),
      listingTypes: FILTER, categories: FILTER, sellers: FILTER, excludedSellers: FILTER, licenses: FILTER, tags: FILTER,
      addedSince: str({ check: 'isoDate' }), // FT:925-930
      minAverageRating: RATING,
    },
  },
  InstallFabListing: {
    alias: 'install_fab_listing', requiresSignIn: true, effect: 'download',
    args: {
      listingId: str({ required: true, check: 'safeId' }), // FT:997-1012
      assetFormat: str({ required: true, oneOf: INSTALLABLE_FORMATS }), // FT:1014-1020, case-sensitive
      engineVersion: str({ check: 'engineVersion' }), // FT:1026-1046
      distributionMethod: str({ oneOf: DISTRIBUTION_METHODS, ignoreCase: true }), // FT:1065-1075
      title: str(), // display only, sanitised by the engine (FT:1106-1110)
      fileId: str({ check: 'safeId' }), // FT:1092-1104
    },
  },
  FabSignIn: { alias: 'fab_sign_in', requiresSignIn: false, effect: 'browser', args: {} }, // no arguments (FT:635-648)
});

export const TOOL_NAMES = Object.freeze(Object.keys(TOOLS));

/**
 * The callable name for a PascalCase name, its snake_case alias (not callable: the registry knows only FT:22-27), or the schema's
 * toolset-qualified name (FT:252-255). { name, alias, requested } or null.
 */
export function resolveTool(requested) {
  if (typeof requested !== 'string') return null;
  const bare = requested.startsWith(`${TOOLSET}.`) ? requested.slice(TOOLSET.length + 1) : requested;
  for (const [name, spec] of Object.entries(TOOLS)) {
    if (bare === name || bare === spec.alias) return { name, alias: spec.alias, requested };
  }
  return null;
}

function checkValue(key, value, spec, errors) {
  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${key} must be true or false, not ${JSON.stringify(value)}`);
    return;
  }
  if (spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return errors.push(`${key} must be a whole number, not ${JSON.stringify(value)}`);
    if (value < spec.min || value > spec.max) errors.push(`${key} must be ${spec.min} to ${spec.max}, not ${value}`);
    return;
  }
  if (typeof value !== 'string') return errors.push(`${key} must be a string, not ${JSON.stringify(value)}`);
  // The engine reads an empty string as an absent field (FT:1431-1436), so an empty value is either a missing required one or noise.
  if (value === '') return errors.push(spec.required ? `${key} is required` : `${key} is empty; omit it instead`);
  if (spec.oneOf) {
    const hit = spec.ignoreCase ? spec.oneOf.includes(value.toLowerCase()) : spec.oneOf.includes(value);
    if (!hit) errors.push(`${key} must be one of ${spec.oneOf.join(', ')}, not ${JSON.stringify(value)}`);
  }
  if (spec.check === 'safeId' && !isSafeIdentifier(value)) {
    errors.push(`${key} must be a safe identifier copied from a result ([A-Za-z0-9._-], no leading, trailing or doubled '.'), not ${JSON.stringify(value)}`);
  }
  if (spec.check === 'isoDate' && !isIsoDate(value)) errors.push(`${key} must be a calendar date written YYYY-MM-DD, not ${JSON.stringify(value)}`);
  if (spec.check === 'engineVersion' && !isEngineVersion(value)) errors.push(`${key} must be written UE_<major>.<minor>, e.g. UE_5.6, not ${JSON.stringify(value)}`);
  if (spec.check === 'sellerName') {
    const length = value.trim().length;
    if (length < 3 || length > 250) errors.push(`${key} must be 3 to 250 characters after trimming, not ${length}`);
  }
  if (spec.check === 'formatList') {
    // ParseIntoArray culls empty entries, then each is trimmed and lowercased (FTJ:588-608).
    const unknown = value.split(',').map((f) => f.trim().toLowerCase()).filter((f) => f && !KNOWN_ASSET_FORMATS.includes(f));
    if (unknown.length) errors.push(`${key} names formats Fab does not recognise: ${unknown.join(', ')}`);
  }
}

// InstallFabListing's cross-field rules, as InstallFabListing applies them. Nothing is defaulted or inferred: the engine itself says
// distributionMethod "cannot be guessed or defaulted" (FT:1061-1064), and a wrong one unpacks a plugin into Content.
function checkInstall(args, errors) {
  const format = args.assetFormat;
  if (typeof format !== 'string' || !INSTALLABLE_FORMATS.includes(format)) return;
  const unreal = format === 'unreal-engine';
  if (unreal && !own(args, 'engineVersion')) errors.push('engineVersion is required for unreal-engine (FT:1026-1031)');
  if (unreal && !own(args, 'distributionMethod')) errors.push('distributionMethod is required for unreal-engine: asset_pack or code_plugin (FT:1065-1075)');
  if (unreal && own(args, 'fileId')) errors.push('fileId does not apply to unreal-engine, which never returns choose-file (FT:1089-1097)');
  // engineVersion is allowed on every format: an installOptions entry carries one for any format whose Fab data lists versions
  // (FTJ:679-682), callers are told to pass an option's fields unchanged (FT:569-572), and the engine ignores it outside
  // unreal-engine and metahuman (FT:1033-1036). distributionMethod is set only on an unreal-engine option (FTJ:642, FTJ:673), so on
  // another format it did not come from an option and is refused.
  if (!unreal && own(args, 'distributionMethod')) errors.push(`distributionMethod applies only to unreal-engine; omit it for ${format}`);
}

/**
 * Checks one call before anything is sent. { ok, tool: { name, alias, requested } | null, args, errors }.
 * args is a copy in schema order holding only the keys the caller gave; it is what the record and the JSON input carry.
 */
export function validateCall(tool, args = {}) {
  const resolved = resolveTool(tool);
  if (!resolved) {
    const shown = typeof tool === 'string' ? JSON.stringify(tool) : String(tool);
    return { ok: false, tool: null, args: null, errors: [`unknown tool ${shown}; use one of ${TOOL_NAMES.join(', ')} (or its snake_case alias)`] };
  }
  if (!isObject(args)) return { ok: false, tool: resolved, args: null, errors: ['arguments must be a JSON object'] };
  const spec = TOOLS[resolved.name].args;
  const errors = [];
  for (const key of Object.keys(args)) if (!own(spec, key)) errors.push(`${resolved.name} takes no argument ${JSON.stringify(key)}`);
  const clean = {};
  for (const [key, argSpec] of Object.entries(spec)) {
    if (!own(args, key) || args[key] === undefined) {
      if (argSpec.required) errors.push(`${key} is required`);
      continue;
    }
    checkValue(key, args[key], argSpec, errors);
    clean[key] = args[key];
  }
  if (resolved.name === 'InstallFabListing') checkInstall(clean, errors);
  return { ok: errors.length === 0, tool: resolved, args: clean, errors };
}

/**
 * The ordered plan for a list of { tool, args } requests.
 *
 * dryRun is on unless options.dryRun is exactly false, so a missing or mistyped flag cannot start a download.
 * A dry run executes nothing and launches nothing: it is the validated plan, reported. fab_driver.mjs prints it and stops without
 * starting an editor, and fab_driver.py refuses any plan that does not say dryRun false. In a dry run:
 *   - calls lists the requests that an executing plan would send: the four read-only tools.
 *   - InstallFabListing is never in calls. It yields a wouldInstall entry with the listing, format and the optional
 *     engineVersion, distributionMethod and fileId; the title is reduced to hasTitle, since it is seller text.
 *   - FabSignIn is never in calls either. It opens the system browser (FT:637-646) and changes the account state the
 *     run is observing; it lands in suppressed with that reason.
 * Only dryRun false puts every valid request, install and sign-in included, in calls.
 * A refused request is never planned, dry or not, and makes ok false; the caller should run nothing when ok is false.
 */
export function planCalls(requests, options = {}) {
  const dryRun = options.dryRun !== false;
  const plan = { dryRun, ok: true, calls: [], wouldInstall: [], suppressed: [], refused: [] };
  if (!Array.isArray(requests)) {
    plan.ok = false;
    plan.refused.push({ index: null, requested: null, errors: ['requests must be an array of { tool, args }'] });
    return plan;
  }
  requests.forEach((request, index) => {
    // A request that throws when read (a getter, a toString, a BigInt JSON cannot carry) is refused, never half-planned. Command-line
    // and runner requests come from JSON.parse or constants and cannot do this; a caller importing planCalls could.
    try { planOne(request, index); } catch (e) {
      plan.calls = plan.calls.filter((c) => c.index !== index);
      plan.wouldInstall = plan.wouldInstall.filter((c) => c.index !== index);
      plan.suppressed = plan.suppressed.filter((c) => c.index !== index);
      plan.refused.push({ index, requested: null, errors: [`the request could not be read: ${e?.message ?? 'unknown error'}`] });
    }
  });
  plan.ok = plan.refused.length === 0;
  return plan;

  function planOne(request, index) {
    const { tool, args } = isObject(request) ? request : {};
    const v = validateCall(tool, args ?? {});
    if (!v.ok) {
      plan.refused.push({ index, requested: typeof tool === 'string' ? tool : null, errors: v.errors });
      return;
    }
    const { name, alias } = v.tool;
    if (dryRun && name === 'InstallFabListing') {
      const entry = { index, tool: name, alias, listingId: v.args.listingId, assetFormat: v.args.assetFormat };
      for (const key of ['engineVersion', 'distributionMethod', 'fileId']) if (own(v.args, key)) entry[key] = v.args[key];
      entry.hasTitle = own(v.args, 'title');
      plan.wouldInstall.push(entry);
      return;
    }
    if (dryRun && name === 'FabSignIn') {
      plan.suppressed.push({ index, tool: name, alias, reason: 'dry run: FabSignIn opens the system browser and changes the signed-in account' });
      return;
    }
    plan.calls.push({ index, toolset: TOOLSET, tool: name, alias, args: v.args, input: JSON.stringify(v.args) });
  }
}

function decodeValueText(text) {
  if (typeof text !== 'string' || text === '') return { value: null, problem: 'empty' };
  let outer;
  try { outer = JSON.parse(text); } catch { return { value: null, problem: 'value is not JSON' }; }
  // FFabToolOutput: { "returnValue": "<the tool's JSON as a string>" } (FT:286-294, FT:1519-1521).
  if (!isObject(outer) || typeof outer.returnValue !== 'string') return { value: null, problem: 'value has no returnValue string' };
  let inner;
  try { inner = JSON.parse(outer.returnValue); } catch { return { value: null, problem: 'returnValue is not JSON' }; }
  if (!isObject(inner)) return { value: null, problem: 'returnValue is not a JSON object' };
  return { value: inner, problem: null };
}

/**
 * Normalises one raw result. Accepted shapes:
 *   - Python adapter: { complete, error, value } (is_complete is taken for complete), mirroring UToolCallAsyncResultString's
 *     bIsComplete, Error and Value (ToolCallAsyncResult.h:53, :66, ToolCallAsyncResultString.h:27). Error is empty unless it failed.
 *   - MCP call_tool: { content: [{ type: 'text', text }] } with isError: true on failure (MCP ModelContextProtocol/Public/
 *     ModelContextProtocolToolResults.h:71-78, 116-121; dispatch ModelContextProtocolEditor/Private/ModelContextProtocolToolsetRegistryAdapter.cpp:259-268).
 * Returns { route, complete, error, text, value, problem }. value is the tool's own JSON object, decoded from returnValue; it is
 * set only when complete with no error and both decodes gave a JSON object. problem says why value is null otherwise.
 */
export function decodeResult(raw) {
  const out = { route: null, complete: false, error: null, text: null, value: null, problem: null };
  if (raw === null || raw === undefined) return { ...out, problem: 'no result' };
  if (!isObject(raw)) return { ...out, problem: 'result is not an object' };
  if (Array.isArray(raw.content) || own(raw, 'isError')) {
    out.route = 'mcp';
    // An MCP tool result is sent once the call has finished, so whatever arrived is complete; a bad shape is malformed, not pending.
    out.complete = true;
    const texts = Array.isArray(raw.content) ? raw.content.filter((c) => isObject(c) && c.type === 'text' && typeof c.text === 'string').map((c) => c.text) : [];
    if (!texts.length) return { ...out, problem: 'MCP result has no text content' };
    // isError is a boolean in MCP; anything else ("true", 1, {}) is a malformed result, never a success.
    if (raw.isError !== undefined && raw.isError !== null && typeof raw.isError !== 'boolean') return { ...out, problem: 'isError is not a boolean' };
    if (raw.isError === true) return { ...out, error: texts.join('\n') };
    if (texts.length !== 1) return { ...out, problem: 'MCP result has more than one text item' };
    out.text = texts[0];
    return { ...out, ...decodeValueText(out.text) };
  }
  if (own(raw, 'complete') || own(raw, 'is_complete') || own(raw, 'value') || own(raw, 'error')) {
    out.route = 'python';
    const complete = own(raw, 'complete') ? raw.complete : raw.is_complete;
    if (complete !== true) return { ...out, problem: 'not complete' };
    out.complete = true;
    if (typeof raw.error === 'string' && raw.error !== '') return { ...out, error: raw.error };
    if (raw.error !== undefined && raw.error !== null && typeof raw.error !== 'string') return { ...out, problem: 'error is not a string' };
    out.text = typeof raw.value === 'string' ? raw.value : null;
    return { ...out, ...decodeValueText(raw.value) };
  }
  return { ...out, problem: 'unrecognised result shape' };
}

/** The closed set of states classify returns. Only ok is success; install-started means a download began, not that anything landed. */
export const STATES = Object.freeze([
  'ok', 'install-started', 'already-in-progress', 'choose-file', 'sign-in-browser-opened',
  'incomplete', 'malformed', 'not-run',
  'not-signed-in', 'sign-in-unavailable', 'sign-in-token-rejected', 'mature-sign-in-required',
  'not-owned', 'missing', 'ambiguous-not-available', 'eula-not-accepted', 'region-restricted', 'mature-restricted',
  'endpoint-disabled', 'seller-search-unavailable',
  'rate-limited', 'unreachable', 'server-error', 'refused', 'filters-rejected', 'download-rejected', 'unexpected-response', 'response-unreadable',
  'install-not-possible', 'install-not-started',
  'invalid-arguments', 'toolset-not-registered', 'registry-unavailable', 'unknown-tool', 'configuration-error',
  'unknown-error',
]);

/** True only for ok. install-started is a download handed to the editor (FTJ:888-894): whether it landed is a later read-back's call. */
export function isSuccess(state) {
  return state === 'ok';
}

// Error matchers, anchored only (exact, prefix, suffix or a whole-string regex): the engine appends server detail after a fixed text
// (FCC:168-170), puts server detail before one (FCC:219) and wraps another error (FTJ:868-872), so a substring match would let that
// foreign text pick the state. Checked in order; the first match wins. Order: exact and prefix matchers (fixed text at the start)
// first, then whole-string regexes, and the one suffix matcher last, so server detail appended after a fixed prefix can never
// reach a suffix and pick its state.
const ERROR_MATCHERS = [
  { state: 'not-signed-in', exact: 'Not signed in to Fab. Use fab_sign_in to sign in, then try again.', cite: 'FCC:43' },
  { state: 'sign-in-unavailable', exact: 'Fab sign-in is not available in this editor, so your Fab library, listing details and downloads cannot be reached from here.', cite: 'FCC:47' },
  { state: 'sign-in-unavailable', prefix: 'Fab sign-in cannot be started in this editor session, and calling fab_sign_in again will fail the same way.', cite: 'FT:1373-1377' },
  { state: 'sign-in-token-rejected', exact: 'Fab did not accept the sign-in token. Try again shortly, or check the custom auth token in Fab settings if one is set.', cite: 'FCC:392' },
  { state: 'configuration-error', exact: 'The Fab address in Fab settings is not https, so your Epic sign-in is not sent to it. Use an https address, or set a custom auth token for that backend.', cite: 'FCC:49' },
  { state: 'configuration-error', exact: 'No Fab environment is configured.', cite: 'FCC:621' },

  { state: 'unreachable', exact: 'Could not reach Fab. Check your network connection.', cite: 'FCC:45; sent when the request did not connect or hit its 30 s timeout (FCC:106, FCC:477, FCC:503)' },
  { state: 'rate-limited', exact: 'Too many requests to Fab. Wait a moment and try again.', cite: 'FCC:431' },
  { state: 'server-error', exact: 'Fab is not responding correctly. Try again shortly.', cite: 'FCC:436' },
  { state: 'unexpected-response', regex: /^Fab returned an unexpected response \(HTTP -?\d+\)\.$/, cite: 'FCC:439' },
  { state: 'refused', prefix: 'Fab refused the request (HTTP 403)', cite: 'FCC:417-418' },
  { state: 'filters-rejected', prefix: 'Fab rejected the search filters', cite: 'FCC:384-385' },
  { state: 'download-rejected', prefix: 'Fab rejected the download request', cite: 'FCC:204-205' },

  { state: 'endpoint-disabled', exact: 'This Fab tool is not available now. Tell the user, and do not call this tool again in this conversation. The other Fab tools are switched on separately and may still work.', cite: 'FCC:55-57' },
  { state: 'mature-restricted', exact: "This listing is mature (18+) content, and this account's age rating does not allow it. Tell the user it is not available to their account. Do not retry, and do not suggest changing a Fab setting.", cite: 'FCC:60-62' },
  { state: 'mature-sign-in-required', exact: 'This listing is mature (18+) content, and Fab shows its details only to a signed-in account. Use fab_sign_in to sign in, then try again, or ask the user to open the listing on fab.com.', cite: 'FCC:64-66' },
  { state: 'region-restricted', prefix: "Fab does not offer this listing in the user's region, so do not retry. Tell the user, and give them the listing's Fab page, where they may be able to get it. Fab's reason: ", cite: 'FCC:181-184' },
  { state: 'not-owned', exact: "You don't appear to own a license to this listing, or it cannot be downloaded in that format.", cite: 'FCC:228' },
  // Both 404 readings may carry " Fab says: <detail>" (FCC:168-170), hence prefixes.
  { state: 'ambiguous-not-available', prefix: 'Fab has no such download. The listing may not offer that format or engine version, you may not own the license to it, or this account may not have the agents API enabled.', cite: 'FCC:235-238' },
  { state: 'missing', prefix: 'Fab has no such listing, or this account does not have the agents API enabled.', cite: 'FCC:426' },
  { state: 'missing', prefix: 'Fab has no such listing, or it is not publicly visible.', cite: 'FCC:427' },
  { state: 'seller-search-unavailable', prefix: "Fab's seller search is not available: this Fab deployment may not have it yet, or this account does not have the agents API enabled.", cite: 'FCC:897-898' },

  // Fab answered with a body the parser could not use (FCP); distinct from malformed, which is the toolset's own value.
  { state: 'response-unreadable', exact: 'Fab returned a response that could not be read as JSON.', cite: 'FCP:386, FCP:665, FCP:838' },
  { state: 'response-unreadable', exact: "Fab's response did not contain a results list.", cite: 'FCP:392' },
  { state: 'response-unreadable', exact: "Fab's response did not describe a listing.", cite: 'FCP:674' },
  { state: 'response-unreadable', exact: "Fab's download response did not name the item it belongs to.", cite: 'FCP:853' },
  { state: 'response-unreadable', exact: 'Fab returned a download entry that could not be read.', cite: 'FCP:871' },
  { state: 'response-unreadable', regex: /^Unrecognised download type '.*' from Fab\.$/s, cite: 'FCP:457' },
  { state: 'response-unreadable', exact: 'Fab returned a download with no url.', cite: 'FCP:472' },
  { state: 'response-unreadable', exact: 'Fab returned a download location this editor will not fetch from.', cite: 'FCP:473' },
  { state: 'response-unreadable', exact: 'Fab returned a manifest download with no usable content source.', cite: 'FCP:503' },

  // The install could not proceed with this format or listing; nothing downloaded.
  { state: 'install-not-possible', exact: 'Fab returned no download for this format.', cite: 'FCP:862' },
  { state: 'install-not-possible', exact: 'Fab resolved this listing to files rather than to an Unreal Engine build, which this tool does not install.', cite: 'FT:1155-1156' },
  { state: 'install-not-possible', prefix: 'Fab resolved this MetaHuman format to an Unreal Engine build manifest rather than a file,', cite: 'FT:1189-1192' },
  { state: 'install-not-possible', prefix: 'Fab resolved this format to files the editor does not import (', cite: 'FT:1196-1199' },
  { state: 'install-not-possible', prefix: 'Fab listed several files for this format without ids to tell them apart,', cite: 'FT:1208-1210' },
  { state: 'install-not-possible', prefix: 'Nothing was installed.', cite: 'FTJ:827-832, FTJ:849-854, FTJ:857-861' },
  { state: 'install-not-possible', prefix: 'Nothing was installed: Fab could not be asked whether this gltf archive is Quixel Megascans content,', cite: 'FTJ:866-872' },
  { state: 'install-not-started', prefix: 'The editor did not start this install, and its log says why.', cite: 'FT:1302-1304' },

  // Shutdown and abandonment: no answer was obtained.
  { state: 'incomplete', exact: 'The editor shut down before this Fab request finished.', cite: 'FT:151; set by the FFabToolResult destructor (FT:655)' },
  { state: 'incomplete', exact: 'Fab is not available because the editor is shutting down. Do not retry this call.', cite: 'FT:32-33' },
  { state: 'incomplete', exact: 'Fab was shut down before the request completed.', cite: 'FCC:20' },
  { state: 'incomplete', exact: 'The Fab environment changed while this request was in progress. Try again.', cite: 'FCC:457, FCC:856' },

  // Argument refusals from the toolset and the catalog client.
  { state: 'invalid-arguments', prefix: 'An asset format in AssetFormats is not one Fab recognises.', cite: 'FT:137-140' },
  { state: 'invalid-arguments', prefix: 'MinAverageRating must be a whole number from 1 to 5,', cite: 'FT:142-144' },
  { state: 'invalid-arguments', prefix: 'SellerName must be 3 to 250 characters:', cite: 'FT:815-817' },
  { state: 'invalid-arguments', prefix: 'listingId is required.', cite: 'FT:860-862, FT:999-1001' },
  { state: 'invalid-arguments', prefix: 'listingId must be copied unchanged from a search', cite: 'FT:870-872, FT:1009-1011' },
  { state: 'invalid-arguments', prefix: 'addedSince must be a calendar date written YYYY-MM-DD,', cite: 'FT:927-929' },
  { state: 'invalid-arguments', prefix: 'assetFormat must be unreal-engine, glb, gltf, fbx, converted-files or metahuman,', cite: 'FT:1016-1019' },
  { state: 'invalid-arguments', prefix: 'engineVersion is required for unreal-engine.', cite: 'FT:1028-1030' },
  { state: 'invalid-arguments', prefix: 'engineVersion must be copied unchanged from an installOptions entry', cite: 'FT:1043-1045' },
  { state: 'invalid-arguments', regex: /^.* is newer than this editor's UE_\d+\.\d+, and content built for it would not load here\. Pass the engineVersion from the search result's installOptions instead\.$/s, cite: 'FT:1052-1057' },
  { state: 'invalid-arguments', prefix: 'distributionMethod must be asset_pack or code_plugin for unreal-engine,', cite: 'FT:1070-1074' },
  { state: 'invalid-arguments', regex: /^A code plugin must be built for this editor's UE_\d+\.\d+, and .* is older\. /s, cite: 'FT:1081-1086' },
  { state: 'invalid-arguments', prefix: 'fileId does not apply to unreal-engine,', cite: 'FT:1094-1096' },
  { state: 'invalid-arguments', prefix: 'fileId must be copied unchanged from a "choose-file" result,', cite: 'FT:1101-1103' },
  { state: 'invalid-arguments', exact: "That fileId is not one of this format's files. Call again without fileId to list them.", cite: 'FT:1220-1221' },
  { state: 'invalid-arguments', exact: 'No listing was specified.', cite: 'FCC:688' },
  { state: 'invalid-arguments', exact: 'That is not a Fab listing uid.', cite: 'FCC:51' },
  { state: 'invalid-arguments', exact: 'A listing and an asset format are both required.', cite: 'FCC:808' },
  { state: 'invalid-arguments', regex: /^Failed to serialize arguments JSON for (tool '.*'|toolset dispatch)\.$/s, cite: 'MCP ModelContextProtocolToolsetRegistryAdapter.cpp:59, :251' },

  // The registry and the MCP adapter: the toolset or tool is not there to call.
  { state: 'unknown-tool', regex: /^Unknown tool .*$/s, cite: 'FT:1509' },
  { state: 'unknown-tool', exact: 'Tool not found', cite: 'TR/Toolset.cpp:44' },
  { state: 'unknown-tool', regex: /^Tool '.*' not found$/s, cite: 'MCP ModelContextProtocolToolsetRegistryAdapter.cpp:291' },
  { state: 'unknown-tool', regex: /^Invalid tool descriptor: .*$/s, cite: 'MCP ModelContextProtocolToolsetRegistryAdapter.cpp:48' },
  { state: 'toolset-not-registered', regex: /^Toolset '.*' not found$/s, cite: 'TR/ToolsetRegistry.cpp:173, :209' },
  { state: 'toolset-not-registered', exact: 'Toolset not found', cite: 'TR/Toolset.cpp:38' },
  { state: 'registry-unavailable', exact: 'Editor is not available', cite: 'TR/ToolsetRegistrySubsystem.cpp:28' },
  { state: 'registry-unavailable', exact: 'ToolsetRegistrySubsystem subsystem is not available', cite: 'TR/ToolsetRegistrySubsystem.cpp:36' },
  { state: 'registry-unavailable', exact: 'ToolsetRegistry not available', cite: 'MCP ModelContextProtocolToolsetRegistryAdapter.cpp:41, :240' },

  // "<ToolName>: the input is not a JSON object." (FT:1426): the whole string, one of the six names, nothing before or after.
  { state: 'invalid-arguments', regex: /^(SearchFabListings|SearchFabSellers|GetFabListingDetails|SearchFabMyLibrary|InstallFabListing|FabSignIn): the input is not a JSON object\.$/, cite: 'FT:1426' },

  // Suffix, last: "<Fab's EULA detail> This cannot be accepted from here: ..." (FCC:216-220); the detail names an agreement (FCP:938-949).
  { state: 'eula-not-accepted', suffix: ' This cannot be accepted from here: to accept it, open the Fab plugin in the editor and choose Add to library or Download on any item, then try the install again.', cite: 'FCC:219' },
];

/** The matcher table, for receipts and tests: [{ state, kind, text, cite }]. */
export const ERROR_MATCHER_TABLE = Object.freeze(ERROR_MATCHERS.map((m) => {
  const kind = m.exact !== undefined ? 'exact' : m.prefix !== undefined ? 'prefix' : m.suffix !== undefined ? 'suffix' : 'regex';
  return Object.freeze({ state: m.state, kind, text: kind === 'regex' ? String(m.regex) : (m.exact ?? m.prefix ?? m.suffix), cite: m.cite });
}));

/** The state for one engine error string; unknown-error for anything not matched. Never success. */
export function classifyError(text) {
  if (typeof text !== 'string' || text === '') return 'unknown-error';
  for (const m of ERROR_MATCHERS) {
    if (m.exact !== undefined ? text === m.exact
      : m.prefix !== undefined ? text.startsWith(m.prefix)
        : m.suffix !== undefined ? text.endsWith(m.suffix) && text.length > m.suffix.length
          : m.regex.test(text)) return m.state;
  }
  return 'unknown-error';
}

const isPage = (v) => Array.isArray(v.results) && v.results.every(isObject) && (v.nextCursor === undefined || typeof v.nextCursor === 'string');

/**
 * The state of one decoded result (decodeResult's output) for one tool. A success value is checked against what that tool returns;
 * any other shape is malformed, never ok.
 */
export function classify(tool, decoded) {
  const resolved = resolveTool(tool);
  if (!isObject(decoded)) return 'malformed';
  // No result yet, or a Python result not complete, is incomplete; an object of no known shape is malformed.
  if (!decoded.complete) return decoded.route === null && decoded.problem !== 'no result' ? 'malformed' : 'incomplete';
  if (decoded.error !== null && decoded.error !== undefined) return classifyError(decoded.error);
  if (decoded.problem === 'empty') return 'incomplete';
  if (!isObject(decoded.value)) return 'malformed';
  if (!resolved) return 'malformed';
  const v = decoded.value;
  switch (resolved.name) {
    case 'SearchFabListings':
    case 'SearchFabSellers':
    case 'SearchFabMyLibrary':
      // { query, results, nextCursor? } (FTJ:989-1009, FTJ:1082-1149, FTJ:1152-1185).
      return typeof v.query === 'string' && isPage(v) ? 'ok' : 'malformed';
    case 'GetFabListingDetails':
      return typeof v.listingId === 'string' && v.listingId !== '' ? 'ok' : 'malformed'; // FTJ:1016
    case 'InstallFabListing':
      // Never "installed" (FT:586-590, FTJ:891-894).
      if (v.status === 'handed-to-editor') return 'install-started'; // FTJ:876-909
      if (v.status === 'already-in-progress') return 'already-in-progress'; // FTJ:912-924
      if (v.status === 'choose-file') {
        // FTJ:947-975: files, each { fileId, fileName }.
        const files = Array.isArray(v.files) && v.files.length > 0 && v.files.every((f) => isObject(f) && typeof f.fileId === 'string' && typeof f.fileName === 'string');
        return files ? 'choose-file' : 'malformed';
      }
      return 'malformed';
    case 'FabSignIn':
      return v.status === 'browser-opened' ? 'sign-in-browser-opened' : 'malformed'; // FTJ:978-986; sign-in itself is not confirmed
    default:
      return 'malformed';
  }
}

/**
 * One machine-readable record of a call, JSON-serialisable with a fixed key order. With dryRun true and no raw result the call was
 * not sent and the state is not-run.
 */
export function makeRecord({ tool, args, raw, startedAt = null, finishedAt = null, dryRun = false } = {}) {
  const resolved = resolveTool(tool);
  const notRun = dryRun === true && raw === undefined;
  const decoded = notRun ? null : decodeResult(raw);
  const state = notRun ? 'not-run' : classify(tool, decoded);
  return {
    toolset: TOOLSET,
    tool: resolved ? resolved.name : null,
    alias: resolved ? resolved.alias : null,
    requested: typeof tool === 'string' ? tool : null,
    arguments: isObject(args) ? { ...args } : null,
    dryRun: dryRun === true,
    startedAt,
    finishedAt,
    route: decoded ? decoded.route : null,
    complete: decoded ? decoded.complete : false,
    error: decoded && typeof decoded.error === 'string' ? decoded.error : null,
    result: decoded && isObject(decoded.value) ? decoded.value : null,
    problem: decoded ? decoded.problem : null,
    state,
    success: isSuccess(state),
  };
}

/**
 * The structure of one search page with no seller-written text: counts and ids only, built from a whitelist of fields
 * (listingId, sellerId, listingType, installable). Titles, sellers, descriptions and urls are never read. null for a non-page.
 */
export function summarizeSearchPage(value) {
  if (!isObject(value) || !isPage(value)) return null;
  const listingIds = [];
  const sellerIds = [];
  const listingTypes = {};
  let installable = 0;
  let notInstallable = 0;
  for (const r of value.results) {
    if (typeof r.listingId === 'string') listingIds.push(r.listingId);
    else if (typeof r.sellerId === 'string') sellerIds.push(r.sellerId); // seller pages: FTJ:1162
    if (typeof r.listingType === 'string') listingTypes[r.listingType] = (listingTypes[r.listingType] ?? 0) + 1;
    if (r.installable === true) installable += 1; // library pages: FTJ:1130
    else if (r.installable === false) notInstallable += 1;
  }
  return {
    resultCount: value.results.length,
    listingIds,
    sellerIds,
    hasNextCursor: typeof value.nextCursor === 'string' && value.nextCursor !== '',
    listingTypes,
    installable,
    notInstallable,
  };
}
