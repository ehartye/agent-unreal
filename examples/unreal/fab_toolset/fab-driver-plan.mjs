// The plan contract between Node and fab_driver.py, shared by the native probe (fab_probe.mjs) and the general entry point
// (fab_driver.mjs): the stamped plan document the Python adapter executes, its digest, the editor launch arguments and the decode of
// one raw result. Pure: no Unreal, no file system, no network.
import { createHash } from 'node:crypto';
import { TOOLSET, TOOL_NAMES, planCalls, resolveTool } from './fab-driver-checks.mjs';

export const PLAN_SCHEMA = 'agent-unreal-fab-driver-plan@1';
export const REPORT_SCHEMA = 'agent-unreal-fab-driver-report@1';
/** The stamp fab_driver.py looks for; it refuses a plan without it. */
export const VALIDATED_BY = 'fab-driver-checks.mjs#planCalls';

/** The tools a cursor can chain between: the paged ones. */
const PAGED = new Set(['SearchFabListings', 'SearchFabSellers', 'SearchFabMyLibrary']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The digest both sides compute over the executable calls: JSON of [tool, input, cursorFrom] per call (fab_driver.py plan_digest). */
export function planDigest(calls) {
  const canonical = JSON.stringify(calls.map((c) => [c.tool, c.input, c.cursorFrom ?? null]));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * The plan document fab_driver.py executes. Every request must name a tool on `allowlist` (aliases resolve first, so
 * "fab_sign_in" is checked like "FabSignIn"); the rest goes through planCalls with dryRun false. A request may carry cursorFrom:
 * the index of an earlier call of the same paged tool whose nextCursor the driver passes as this call's cursor. allowedTools in
 * the document is the allowlist, which the adapter checks again. `label` names the allowlist in refusals.
 * Returns { ok, refused, plan }; plan is null unless ok, so a refused request can never reach the editor.
 */
export function buildStampedPlan(requests, { allowlist = TOOL_NAMES, label = 'plan' } = {}) {
  const refused = [];
  if (!Array.isArray(requests) || requests.length === 0) return { ok: false, refused: [{ index: null, errors: ['requests must be a non-empty array'] }], plan: null };
  requests.forEach((r, index) => {
    const resolved = resolveTool(isObject(r) ? r.tool : undefined);
    if (!resolved) return;
    if (!allowlist.includes(resolved.name)) refused.push({ index, requested: r.tool, errors: [`${resolved.name} is not on the ${label} allowlist (${allowlist.join(', ')})`] });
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

/**
 * The editor's environment: the caller's, minus every FAB_DRIVER_* variable it carries (the adapter's controls, such as
 * FAB_DRIVER_KEEP_OPEN, are the runner's to set, never inherited; Windows names compare ignoring case), plus the runner's own
 * `set` (variables whose value is undefined are left out).
 */
export function editorEnv(base, set = {}) {
  const env = Object.fromEntries(Object.entries(base ?? {}).filter(([k]) => !/^FAB_DRIVER_/i.test(k)));
  for (const [k, v] of Object.entries(set)) if (v !== undefined && v !== null) env[k] = String(v);
  return env;
}

/** The tool's decoded JSON value from a raw Python result (value -> returnValue), or null. */
export function decodedValue(raw) {
  try {
    const outer = JSON.parse(raw?.value);
    const inner = JSON.parse(outer?.returnValue);
    return isObject(inner) ? inner : null;
  } catch { return null; }
}
