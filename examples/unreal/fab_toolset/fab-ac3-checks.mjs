// Pure parts of fab_ac3.mjs, the single-command owner-run AC3 runner (and unauthenticated rehearsal):
// argument parsing, output-path refusal, step request builders, step classification, polling stability state machine,
// and sanitized ASCII receipt construction. No Unreal, no file system, no network.
import { isSuccess, validateCall } from './fab-driver-checks.mjs';
import { outputPathFormProblem, outputPathProblem } from './fab-driver-cli-checks.mjs';
import { validateMcpUrl } from './fab-mcp-client.mjs';
import { scrub } from './receipt-sanitize.mjs';

export const AC3_RECEIPT_SCHEMA = 'agent-unreal-fab-ac3@1';

/** Exit codes: complete pass; ran but blocked/not-signed-in/failed; usage or pre-flight refusal before launching. */
export const EXIT = Object.freeze({ ok: 0, notOk: 1, refused: 2 });

export const USAGE = [
  'usage: node fab_ac3.mjs --engine <UE root> --project <path/to/Project.uproject> --out <evidence dir>',
  '         [--listing-id <id> --asset-format <fmt> [--engine-version <v>] [--distribution-method <m>]',
  '          [--title <t>] [--file-id <id>]] [--library-keywords <q>] [--library-count <1-24>]',
  '         [--visibility public|private|detect] [--ledger <path>] [--credits <path>]',
  '         [--receipt <file>] [--mcp <http://127.0.0.1:port/mcp>] [--poll-seconds <s>] [--poll-interval <s>] [--settle-seconds <s>]',
  '         [--sign-in [--sign-in-timeout <s>]] [--timeout <s>] [--call-timeout <s>] [--date YYYY-MM-DD] [--rehearsal]',
].join('\n');

const VALUE_FLAGS = new Set([
  '--engine', '--project', '--out', '--receipt', '--mcp',
  '--listing-id', '--asset-format', '--engine-version', '--distribution-method', '--title', '--file-id',
  '--library-keywords', '--library-count',
  '--visibility', '--ledger', '--credits',
  '--poll-seconds', '--poll-interval', '--settle-seconds', '--sign-in-timeout',
  '--timeout', '--call-timeout', '--date',
]);
const SWITCHES = new Set(['--rehearsal', '--sign-in']);
const VISIBILITIES = new Set(['public', 'private', 'detect']);
const POSITIVE_NUMBERS = new Set(['--poll-seconds', '--poll-interval', '--sign-in-timeout', '--timeout', '--call-timeout']);

/** Log line emitted by FabAuthentication.cpp:452 once EOS AccountPortal OAuth completes. */
export const SIGN_IN_LOG_MARKER = 'User logged in';
export const hasSignInCompleted = (logText) => typeof logText === 'string' && logText.includes(SIGN_IN_LOG_MARKER);

const toCamel = (flag) => flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/**
 * Parses argv (process.argv.slice(2)). Validates flag syntax, numeric bounds, visibility, and (unless --rehearsal)
 * that --listing-id and --asset-format are present and form a valid InstallFabListing call.
 */
export function parseAc3Args(argv) {
  const errors = [];
  const seen = new Set();
  const options = {
    engine: null, project: null, out: null, receipt: null, mcp: null,
    listingId: null, assetFormat: null, engineVersion: null, distributionMethod: null, title: null, fileId: null,
    libraryKeywords: null, libraryCount: 5,
    visibility: 'detect', ledger: null, credits: null,
    pollSeconds: 300, pollInterval: 5, settleSeconds: 10,
    signIn: false, signInTimeout: 300,
    timeout: 600, callTimeout: 60, date: null, rehearsal: false,
  };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const flag = list[i];
    if (SWITCHES.has(flag)) {
      if (seen.has(flag)) { errors.push(`${flag} is given twice`); continue; }
      seen.add(flag);
      if (flag === '--rehearsal') options.rehearsal = true;
      else if (flag === '--sign-in') options.signIn = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      errors.push(flag.startsWith('--') ? `unknown argument ${JSON.stringify(flag.split('=')[0])}` : `unexpected argument at position ${i + 1}`);
      continue;
    }
    if (seen.has(flag)) errors.push(`${flag} is given twice`);
    seen.add(flag);
    const value = list[i + 1];
    if (value === undefined || value.startsWith('--')) { errors.push(`${flag} needs a value`); continue; }
    i += 1;
    if (value === '') { errors.push(`${flag} "" is empty: give a value or leave the flag out`); continue; }
    if (flag === '--visibility') {
      if (!VISIBILITIES.has(value)) errors.push('--visibility must be public, private or detect');
      else options.visibility = value;
      continue;
    }
    if (flag === '--library-count') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 24) errors.push(`--library-count must be an integer 1..24, not ${JSON.stringify(value)}`);
      else options.libraryCount = n;
      continue;
    }
    if (POSITIVE_NUMBERS.has(flag)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) errors.push(`${flag} must be a positive number, not ${JSON.stringify(value)}`);
      else options[toCamel(flag)] = n;
      continue;
    }
    if (flag === '--settle-seconds') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) errors.push(`--settle-seconds must be a non-negative number, not ${JSON.stringify(value)}`);
      else options.settleSeconds = n;
      continue;
    }
    if (flag === '--date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) errors.push('--date must be YYYY-MM-DD');
      else options.date = value;
      continue;
    }
    options[toCamel(flag)] = value;
  }

  if (!options.engine) errors.push('--engine is required');
  if (!options.project) errors.push('--project is required');
  if (!options.out) errors.push('--out is required');
  if (options.mcp !== null) {
    const checked = validateMcpUrl(options.mcp);
    if (!checked.ok) errors.push(checked.error);
  }

  if (!options.rehearsal) {
    if (!options.listingId) errors.push('--listing-id is required (unless --rehearsal)');
    if (!options.assetFormat) errors.push('--asset-format is required (unless --rehearsal)');
    if (options.listingId && options.assetFormat) {
      const installArgs = buildInstallArgs(options);
      const checked = validateCall('InstallFabListing', installArgs);
      if (!checked.ok) errors.push(...checked.errors);
    }
  }
  return { ok: errors.length === 0, errors, options };
}

/**
 * Why --out or --receipt must not be used, or null. Enforces outputPathFormProblem, outputPathProblem,
 * AND forbids placing AC3 evidence outputs anywhere inside the project folder (not just Content/Config/Source/Plugins).
 */
export function ac3OutputProblem({ path, uproject = null, kind = 'logs', existing = null, flag = '--out', ignoreCase = process.platform === 'win32' }) {
  const form = outputPathFormProblem(path, flag);
  if (form) return form;
  const base = outputPathProblem({
    path, uproject, kind, existing,
    overwritable: [AC3_RECEIPT_SCHEMA],
    ignoreCase,
  });
  if (base) return base;
  if (uproject) {
    const norm = (p) => { const t = String(p).replace(/[\\/]+/g, '/').replace(/\/$/, ''); return ignoreCase ? t.toLowerCase() : t; };
    const target = norm(path);
    const root = norm(uproject).replace(/\/[^/]*$/, '');
    if (target === root || target.startsWith(`${root}/`)) {
      return `${flag} must be outside the project folder so raw evidence never pollutes the project tree`;
    }
  }
  return null;
}

/** Arguments for InstallFabListing from parsed options. */
export function buildInstallArgs(options) {
  const args = { listingId: options.listingId, assetFormat: options.assetFormat };
  if (options.engineVersion) args.engineVersion = options.engineVersion;
  if (options.distributionMethod) args.distributionMethod = options.distributionMethod;
  if (options.title) args.title = options.title;
  if (options.fileId) args.fileId = options.fileId;
  return args;
}

/** Step 1 requests: SearchFabMyLibrary. */
export function buildStep1Calls(options) {
  const args = { count: options.libraryCount ?? 5 };
  if (options.libraryKeywords) args.keywords = options.libraryKeywords;
  return [{ tool: 'SearchFabMyLibrary', args }];
}

/** Step 2 requests: GetFabListingDetails + SearchFabMyLibrary + InstallFabListing. */
export function buildStep2Calls(options) {
  const libArgs = { count: 24 };
  if (options.libraryKeywords) libArgs.keywords = options.libraryKeywords;
  else if (options.title) libArgs.keywords = options.title;
  return [
    { tool: 'GetFabListingDetails', args: { listingId: options.listingId } },
    { tool: 'SearchFabMyLibrary', args: libArgs },
    { tool: 'InstallFabListing', args: buildInstallArgs(options) },
  ];
}

/**
 * Classifies Step 1 (SearchFabMyLibrary) from a fab_driver.mjs run output.
 * Extracts only structural counts and states (never seller titles, URLs, or cursors).
 */
export function classifyStep1(driverRun) {
  const records = Array.isArray(driverRun?.records) ? driverRun.records : [];
  const rec = records.find((r) => r?.tool === 'SearchFabMyLibrary') ?? null;
  if (!rec) {
    return {
      ran: Boolean(driverRun?.launched || driverRun?.route === 'mcp'), ok: false, state: 'no-record', signedIn: null,
      error: driverRun?.adapter?.error ?? driverRun?.adapter?.refused ?? 'no SearchFabMyLibrary record in driver output',
      resultCount: null, hasNextCursor: null, listingTypes: [],
      editorSeconds: driverRun?.editor?.seconds ?? null,
    };
  }
  const ok = isSuccess(rec.state);
  const results = Array.isArray(rec.result?.results) ? rec.result.results : [];
  const listingTypes = [...new Set(results.map((r) => r?.listingType).filter((x) => typeof x === 'string'))].sort();
  return {
    ran: true,
    ok,
    state: rec.state,
    signedIn: ok ? true : rec.state === 'not-signed-in' ? false : null,
    error: rec.error ?? null,
    resultCount: ok ? results.length : null,
    hasNextCursor: ok ? (typeof rec.result?.nextCursor === 'string' && rec.result.nextCursor.length > 0) : null,
    listingTypes,
    editorSeconds: driverRun?.editor?.seconds ?? null,
  };
}

/**
 * Classifies Step 2 (GetFabListingDetails + SearchFabMyLibrary + InstallFabListing) from a fab_driver.mjs run output.
 * Only installState === 'install-started' advances to Step 3; any other state (choose-file, not-owned, eula-not-accepted,
 * already-in-progress, not-signed-in, etc.) stops and is reported as itself.
 */
export function classifyStep2(driverRun) {
  const records = Array.isArray(driverRun?.records) ? driverRun.records : [];
  const byTool = (name) => records.find((r) => r?.tool === name) ?? null;
  const details = byTool('GetFabListingDetails');
  const library = byTool('SearchFabMyLibrary');
  const install = byTool('InstallFabListing');
  const installState = install?.state ?? 'no-record';
  const handedToEditor = installState === 'install-started';
  const beforeFiles = driverRun?.readback?.before?.files;
  return {
    ran: Boolean(driverRun?.launched || driverRun?.route === 'mcp'),
    detailsState: details?.state ?? 'no-record',
    libraryState: library?.state ?? 'no-record',
    installState,
    installError: install?.error ?? null,
    handedToEditor,
    editorStaysOpen: driverRun?.editor?.staysOpen === true,
    editorPid: driverRun?.editor?.pid ?? null,
    beforeFileCount: beforeFiles && typeof beforeFiles === 'object' ? Object.keys(beforeFiles).length : null,
  };
}

/** Deterministic signature of what a read-back record saw, for stability checking during polling. */
export function snapshotSignature(readbackRecord) {
  if (!readbackRecord || typeof readbackRecord !== 'object') return '';
  const landed = Array.isArray(readbackRecord.landedPaths) ? [...readbackRecord.landedPaths].sort() : [];
  const added = Array.isArray(readbackRecord.added) ? [...readbackRecord.added].sort() : [];
  const changed = Array.isArray(readbackRecord.changed) ? [...readbackRecord.changed].sort() : [];
  const removed = Array.isArray(readbackRecord.removed) ? [...readbackRecord.removed].sort() : [];
  return JSON.stringify({ state: readbackRecord.state ?? null, landed, added, changed, removed });
}

/**
 * Pure polling transition for Step 3. Waits until read-back reports state === 'landed' and the snapshot
 * signature stays unchanged for settleMs, or until deadlineMs is reached.
 */
export function step3PollDecision({ record, nowMs, firstLandedAtMs, lastChangedAtMs, lastSignature, deadlineMs, settleMs }) {
  const landed = record?.state === 'landed';
  if (landed) {
    const sig = snapshotSignature(record);
    if (firstLandedAtMs === null) {
      if (settleMs <= 0 || nowMs >= deadlineMs) {
        return { action: 'settled', firstLandedAtMs: nowMs, lastChangedAtMs: nowMs, lastSignature: sig };
      }
      return { action: 'wait', firstLandedAtMs: nowMs, lastChangedAtMs: nowMs, lastSignature: sig };
    }
    if (sig !== lastSignature) {
      if (nowMs >= deadlineMs) {
        return { action: 'settled', firstLandedAtMs, lastChangedAtMs: nowMs, lastSignature: sig };
      }
      return { action: 'wait', firstLandedAtMs, lastChangedAtMs: nowMs, lastSignature: sig };
    }
    if (nowMs - lastChangedAtMs >= settleMs || nowMs >= deadlineMs) {
      return { action: 'settled', firstLandedAtMs, lastChangedAtMs, lastSignature: sig };
    }
    return { action: 'wait', firstLandedAtMs, lastChangedAtMs, lastSignature: sig };
  }
  if (nowMs >= deadlineMs) {
    return { action: 'timeout', firstLandedAtMs, lastChangedAtMs, lastSignature };
  }
  return { action: 'wait', firstLandedAtMs, lastChangedAtMs, lastSignature };
}

/** Extracts seller-written strings from raw fab_driver.mjs run outputs so receipts can be checked for leaks. */
export function sellerStringsFromRuns(driverRuns) {
  const found = new Set();
  const add = (v) => { if (typeof v === 'string' && v.trim().length >= 3) found.add(v); };
  for (const run of driverRuns ?? []) {
    for (const rec of run?.records ?? []) {
      const r = rec?.result;
      if (!r || typeof r !== 'object') continue;
      for (const k of ['title', 'seller', 'sellerName', 'description', 'fabUrl', 'profileUrl']) {
        if (k === 'title' && typeof r.listingId === 'string' && r[k] === r.listingId) continue;
        add(r[k]);
      }
      for (const item of Array.isArray(r.results) ? r.results : []) {
        if (!item || typeof item !== 'object') continue;
        for (const k of ['title', 'seller', 'sellerName', 'description', 'fabUrl', 'profileUrl']) {
          if (k === 'title' && typeof item.listingId === 'string' && item[k] === item.listingId) continue;
          add(item[k]);
        }
      }
    }
  }
  return [...found];
}

/** Seller strings from raw runs that still appear in receiptText. Empty when clean. */
export function leakedSellerStrings(receiptText, driverRuns) {
  const hay = String(receiptText ?? '');
  return sellerStringsFromRuns(driverRuns).filter((s) => hay.includes(s));
}

/**
 * Builds the sanitized ASCII AC3 receipt (schema agent-unreal-fab-ac3@1).
 * Keeps only structural states, counts, and sanitized diagnostics — never seller text or machine paths.
 */
export function buildAc3Receipt({
  mode, route = 'python', date, engineInfo = null, listing = null,
  signIn = null, step1 = null, step2 = null, step3 = null, step4 = null, step5 = null,
  cleanup = null, status, blockedReason = null, exitCode, replacements = [],
}) {
  const raw = {
    schema: AC3_RECEIPT_SCHEMA,
    mode,
    route,
    date,
    status,
    blockedReason,
    exitCode,
    engine: engineInfo ? {
      buildVersion: engineInfo.buildVersion ?? null,
      fabVersion: engineInfo.fabVersion ?? null,
      embeddedPython: engineInfo.embeddedPython ?? null,
      toolsetRegistered: engineInfo.toolsetRegistered ?? null,
      toolCount: engineInfo.toolCount ?? null,
    } : null,
    listing: listing ? {
      listingId: listing.listingId ?? null,
      assetFormat: listing.assetFormat ?? null,
      engineVersion: listing.engineVersion ?? null,
      distributionMethod: listing.distributionMethod ?? null,
    } : null,
    steps: {
      ...(signIn ? {
        signIn: {
          ran: signIn.ran, state: signIn.state, loggedIn: signIn.loggedIn,
          timedOut: signIn.timedOut, editorClosed: signIn.editorClosed, closeMethod: signIn.closeMethod,
        },
      } : {}),
      librarySearch: step1 ? {
        ran: step1.ran, ok: step1.ok, state: step1.state, signedIn: step1.signedIn,
        error: step1.error, resultCount: step1.resultCount, hasNextCursor: step1.hasNextCursor,
        listingTypes: step1.listingTypes ?? [], editorSeconds: step1.editorSeconds ?? null,
      } : null,
      install: step2 ? {
        ran: step2.ran, detailsState: step2.detailsState, libraryState: step2.libraryState,
        installState: step2.installState, installError: step2.installError,
        handedToEditor: step2.handedToEditor, editorStaysOpen: step2.editorStaysOpen,
        beforeFileCount: step2.beforeFileCount,
      } : null,
      waitAndClose: step3 ? {
        ran: step3.ran, polls: step3.polls, state: step3.state, landedCount: step3.landedCount,
        settled: step3.settled, timedOut: step3.timedOut,
        editorClosed: step3.editorClosed, closeMethod: step3.closeMethod,
      } : null,
      readbackAndLedger: step4 ? {
        ran: step4.ran, exitCode: step4.exitCode, state: step4.state,
        factsRead: step4.factsRead, factsNotReadReason: step4.factsNotReadReason,
        landedCount: step4.landedCount, classes: step4.classes ?? {},
        meshCount: step4.meshCount ?? 0, materialCount: step4.materialCount ?? 0,
        ledgerAction: step4.ledgerAction ?? null,
      } : null,
      audit: step5 ? {
        ran: step5.ran, exitCode: step5.exitCode,
        visibility: step5.visibility ?? null, gitState: step5.gitState ?? null,
        summary: step5.summary ?? null, findingCodes: step5.findingCodes ?? [],
      } : null,
    },
    cleanup: cleanup ? {
      projectRemoved: cleanup.projectRemoved ?? null,
      leftoverProcesses: cleanup.leftoverProcesses ?? null,
    } : null,
  };
  return scrub(raw, replacements);
}
