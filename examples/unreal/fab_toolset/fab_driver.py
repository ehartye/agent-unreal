"""Execute a validated plan of Fab toolset calls inside the Unreal editor and record each raw result (UE 5.8, Fab plugin).

This is the editor-side half of the Fab driver. Node plans and judges; this file only executes and records:
  - fab-driver-checks.mjs validates the calls (planCalls with dryRun false) and fab-driver-plan.mjs (buildStampedPlan) writes
    them as a plan document with a validation stamp; fab_driver.mjs (any of the six tools) and fab_probe.mjs (the probe
    allowlist) both build it that way;
  - this script refuses a plan that is a dry run, lacks the stamp, does not match its digest, names a tool outside the plan's
    allowedTools, has a call that is not an object with JSON-object arguments, or asks InstallFabListing to run without
    listingId and assetFormat, then calls each tool in order through
    unreal.ToolsetRegistry.execute_tool("FabToolset.FabToolset", <PascalCase tool>, <JSON arguments>);
  - it writes the raw { tool, args, complete, error, value, startedAt, finishedAt } of every call to the report; classification
    is Node's job (decodeResult, classify, makeRecord).

A dry run is never executed here: Node reports a dry-run plan and launches nothing, and this script refuses any plan that does
not say dryRun false.

Run it in the editor, not the pythonscript commandlet: execute_tool returns a pending result and Fab completes it on later
game-thread ticks, so the calls are issued and polled from a Slate post-tick callback, one at a time, each with its own timeout.
When the last call resolves the script writes the report and quits the editor:
  UnrealEditor.exe Project.uproject -ExecCmds="py <absolute path to this file>" -RenderOffScreen -unattended -nosplash -nosound -nopause
fab_probe.mjs and fab_driver.mjs do this. The project needs the PythonScriptPlugin and ToolsetRegistry plugins (both off by
default; Fab registers its toolset only where ToolsetRegistry is on) and Fab (on by default).

The report is always written and, unless the editor must stay open, the editor always quits: on a refused or unreadable plan, on
any exception, and after the last call. The one exception: once an InstallFabListing call has been issued the editor stays open
after the report is written, because the call only hands a download to the editor and quitting would abort it. The report then
says editorStaysOpen true and the log says so; reading back what landed, and closing the editor, is the caller's job.

Environment:
  FAB_DRIVER_PLAN    path of the plan JSON (required)
  FAB_DRIVER_REPORT  path of the report JSON (default: <project>/Saved/fab-driver-report.json)
  FAB_DRIVER_CALL_TIMEOUT  seconds one call may stay incomplete (default 60); a timed-out call is recorded with complete false
  FAB_DRIVER_KEEP_OPEN     1 to leave the editor running afterwards in every case

A call step may carry cursorFrom: the index of an earlier step whose decoded nextCursor becomes this step's cursor argument.
When that step returned no nextCursor the call is not sent (sending it without a cursor would silently repeat the first page)
and is recorded as skipped.

The in-editor Python is the engine's embedded interpreter, whatever the system Python is; the report records sys.version.
"""
import datetime
import hashlib
import json
import os
import sys
import traceback

import unreal

TOOLSET = "FabToolset.FabToolset"
PLAN_SCHEMA = "agent-unreal-fab-driver-plan@1"
REPORT_SCHEMA = "agent-unreal-fab-driver-report@1"
VALIDATED_BY = "fab-driver-checks.mjs#planCalls"
SETTLE_SECONDS = 3.0
CALL_TIMEOUT = float(os.environ.get("FAB_DRIVER_CALL_TIMEOUT") or 60)

report = {
    "schema": REPORT_SCHEMA,
    "engineVersion": unreal.SystemLibrary.get_engine_version(),
    "pythonVersion": sys.version,
    "toolset": TOOLSET,
    "calls": [],
}
state = {"t": 0.0, "phase": "settle", "step": 0, "pending": None, "issued_at": 0.0, "handle": None, "install_issued": False}
plan = {}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def report_path():
    return os.environ.get("FAB_DRIVER_REPORT") or os.path.join(unreal.SystemLibrary.get_project_directory(), "Saved", "fab-driver-report.json")


def plan_digest(calls):
    """Same as planDigest in fab-probe-checks.mjs: sha256 of the JSON of [tool, input, cursorFrom] per call."""
    canonical = json.dumps([[c.get("tool"), c.get("input"), c.get("cursorFrom")] for c in calls], separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def refusal(loaded):
    """Why the plan must not run, or None. Defence in depth: Node already refused all of this."""
    if not isinstance(loaded, dict) or loaded.get("schema") != PLAN_SCHEMA:
        return "not a fab driver plan"
    if loaded.get("dryRun") is not False:
        return "the plan is a dry run (or does not say dryRun false); nothing is executed"
    validation = loaded.get("validation")
    if not isinstance(validation, dict) or validation.get("by") != VALIDATED_BY or validation.get("ok") is not True or validation.get("refused") != 0:
        return "the plan lacks the Node validation stamp"
    if loaded.get("toolset") != TOOLSET:
        return "the plan names another toolset"
    calls = loaded.get("calls")
    if not isinstance(calls, list) or not calls:
        return "the plan has no calls"
    for i, call in enumerate(calls):
        if not isinstance(call, dict):
            return "call %d is not an object" % i
    if validation.get("digest") != plan_digest(calls):
        return "the plan's calls do not match its validation digest"
    allowed = loaded.get("allowedTools")
    if not isinstance(allowed, list) or not allowed or not all(isinstance(t, str) for t in allowed):
        return "the plan has no allowedTools"
    for i, call in enumerate(calls):
        tool = call.get("tool")
        if not isinstance(tool, str) or tool not in allowed:
            return "call %d: %r is not in allowedTools" % (i, tool)
        if not isinstance(call.get("input"), str):
            return "call %d: input is not a string" % i
        try:
            args = json.loads(call["input"])
        except ValueError:
            return "call %d: input is not JSON" % i
        if not isinstance(args, dict) or not isinstance(call.get("args"), dict):
            return "call %d: arguments are not a JSON object" % i
        if args != call["args"]:
            return "call %d: input and args differ" % i
        if tool == "InstallFabListing" and not (args.get("listingId") and args.get("assetFormat")):
            return "call %d: InstallFabListing needs an explicit listingId and assetFormat" % i
        index = call.get("index")
        if not isinstance(index, int) or isinstance(index, bool) or index != i:
            return "call %d: index is %r, expected %d" % (i, index, i)
        source = call.get("cursorFrom")
        if source is not None and not (isinstance(source, int) and not isinstance(source, bool) and 0 <= source < i):
            return "call %d: cursorFrom must name an earlier call" % i
    return None


def decoded_value(entry):
    """The tool's JSON object from a raw result (value, then its returnValue), or None."""
    try:
        inner = json.loads(json.loads(entry.get("value") or "")["returnValue"])
        return inner if isinstance(inner, dict) else None
    except (TypeError, ValueError, KeyError):
        return None


def record_registry():
    report["registryAvailable"] = bool(unreal.ToolsetRegistry.is_available())
    report["isToolsetRegistered"] = bool(unreal.ToolsetRegistry.is_toolset_registered(TOOLSET))
    # Fab's 5.8 toolset is a plain FToolset, not a UToolsetDefinition class, so get_toolset_json_schema(<class>) cannot name it;
    # the registry's full schema list can.
    schemas = json.loads(unreal.ToolsetRegistry.get_all_toolset_json_schemas() or "[]")
    report["registeredToolsets"] = sorted(s.get("name") for s in schemas if isinstance(s, dict) and s.get("name"))
    fab = next((s for s in schemas if isinstance(s, dict) and s.get("name") == TOOLSET), None)
    report["schemaToolsetVersion"] = fab.get("version") if fab else None
    report["schemaToolNames"] = [t.get("name") for t in (fab or {}).get("tools", []) if isinstance(t, dict)]


def issue(call):
    args = dict(call["args"])
    entry = {"index": call.get("index"), "tool": call["tool"], "args": args}
    source = call.get("cursorFrom")
    if source is not None:
        entry["cursorFrom"] = source
        previous = next((c for c in report["calls"] if c.get("index") == source), None)
        cursor = (decoded_value(previous) or {}).get("nextCursor") if previous else None
        if not isinstance(cursor, str) or not cursor:
            entry["skipped"] = "step %s returned no nextCursor" % source
            report["calls"].append(entry)
            return
        args["cursor"] = cursor
    entry["startedAt"] = now()
    if call["tool"] == "InstallFabListing":
        # Set before the call: from here a download may have been handed to the editor, so it must not quit.
        state["install_issued"] = True
    state["pending"] = (entry, unreal.ToolsetRegistry.execute_tool(TOOLSET, call["tool"], json.dumps(args)))
    state["issued_at"] = state["t"]


def poll():
    entry, result = state["pending"]
    if result is not None and result.is_complete:
        entry["complete"] = True
        entry["error"] = str(result.get_editor_property("error"))
        entry["value"] = str(result.get_editor_property("value"))
    elif result is None or state["t"] - state["issued_at"] > CALL_TIMEOUT:
        entry["complete"] = False
        entry["error"] = ""
        entry["value"] = ""
        entry["timedOut"] = result is not None
        if result is None:
            entry["noResult"] = True
    else:
        return
    entry["finishedAt"] = now()
    report["calls"].append(entry)
    state["pending"] = None


def finish():
    """Write the report and, unless the editor must stay open, quit it. Runs once; the quit happens even if the write fails."""
    if state["phase"] == "done":
        return
    state["phase"] = "done"
    keep_open = os.environ.get("FAB_DRIVER_KEEP_OPEN") == "1" or state["install_issued"]
    report["editorStaysOpen"] = bool(keep_open)
    try:
        if state["handle"] is not None:
            unreal.unregister_slate_post_tick_callback(state["handle"])
            state["handle"] = None
        report["finishedAt"] = now()
        path = report_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=2)
        unreal.log("[fab_driver] wrote " + path)
    except Exception:
        unreal.log_error("[fab_driver] could not write the report: " + traceback.format_exc()[-1500:])
    finally:
        if state["install_issued"]:
            unreal.log("[fab_driver] the editor stays open: InstallFabListing handed a download to it, and quitting would abort it")
        if not keep_open:
            unreal.SystemLibrary.execute_console_command(None, "QUIT_EDITOR")


def tick(dt):
    if state["phase"] == "done":
        return
    state["t"] += dt
    try:
        if state["phase"] == "settle":
            if state["t"] < SETTLE_SECONDS:
                return
            report["startedAt"] = now()
            record_registry()
            state["phase"] = "calls"
        if state["pending"] is not None:
            poll()
            if state["pending"] is not None:
                return
        if state["step"] >= len(plan["calls"]):
            finish()
            return
        call = plan["calls"][state["step"]]
        state["step"] += 1
        issue(call)
    except Exception:
        report["error"] = traceback.format_exc()[-1500:]
        finish()


def main():
    global plan
    path = os.environ.get("FAB_DRIVER_PLAN")
    try:
        with open(path, encoding="utf-8") as fh:
            loaded = json.load(fh)
    except Exception as exc:  # no plan, or not JSON: nothing runs
        loaded = None
        report["refused"] = "no readable plan at FAB_DRIVER_PLAN (%s)" % type(exc).__name__
    if loaded is not None:
        why = refusal(loaded)
        if why:
            report["refused"] = why
        else:
            plan = loaded
            report["planDigest"] = plan_digest(plan["calls"])
            report["allowedTools"] = list(plan["allowedTools"])
    if "refused" in report:
        unreal.log_warning("[fab_driver] refused: " + report["refused"])
        try:
            record_registry()
        except Exception:
            report["error"] = traceback.format_exc()[-1500:]
        finish()
        return
    state["handle"] = unreal.register_slate_post_tick_callback(tick)
    unreal.log("[fab_driver] tick callback registered for %d calls" % len(plan["calls"]))


def run():
    """main(), with any exception recorded and the report written, so no failure leaves the editor running without a report."""
    try:
        main()
    except Exception:
        report["error"] = traceback.format_exc()[-1500:]
        finish()

run()
