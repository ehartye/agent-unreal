"""Execute a validated plan of Fab toolset calls inside the Unreal editor and record each raw result (UE 5.8, Fab plugin).

This is the editor-side half of the Fab driver. Node plans and judges; this file only executes and records:
  - fab-driver-checks.mjs validates the calls (planCalls with dryRun false) and fab-driver-plan.mjs (buildStampedPlan) writes
    them as a plan document with a validation stamp; fab_driver.mjs (any of the six tools) and fab_probe.mjs (the probe
    allowlist) both build it that way;
  - this script refuses a plan that is a dry run, lacks the stamp, does not match its digest, has a call that is not an object
    with JSON-object arguments, or breaks one of the rules this script enforces on its own (refusal() below), then calls each tool
    in order through unreal.ToolsetRegistry.execute_tool("FabToolset.FabToolset", <PascalCase tool>, <JSON arguments>);
  - it writes the raw { tool, args, complete, error, value, startedAt, finishedAt } of every call to the report; classification
    is Node's job (decodeResult, classify, makeRecord).

The stamp and the digest are an integrity and consistency check, not an authentication boundary: anyone who can write the plan
file can compute them. So this script re-validates independently of the plan's own fields: tool names must be exactly one of the
six PascalCase names (TOOLS, case-sensitive; the engine itself matches names ignoring case) and on both this script's fixed
allowlist and the plan's allowedTools; an InstallFabListing call needs a listingId passing the engine's safe-identifier rule and an
assetFormat from INSTALLABLE_FORMATS, exactly; every argument this script reads or sets has its type checked; cursorFrom must name
an earlier call of the same paged tool; the arguments sent are the ones the digest covers, compared type-strictly.

A dry run is never executed here: Node reports a dry-run plan and launches nothing, and this script refuses any plan that does
not say dryRun false.

Run it in the editor, not the pythonscript commandlet: execute_tool returns a pending result and Fab completes it on later
game-thread ticks, so the calls are issued and polled from a Slate post-tick callback, one at a time, each with its own timeout.
When the last call resolves the script writes the report and quits the editor:
  UnrealEditor.exe Project.uproject -ExecCmds="py <absolute path to this file>" -RenderOffScreen -unattended -nosplash -nosound -nopause
fab_probe.mjs and fab_driver.mjs do this. The project needs the PythonScriptPlugin and ToolsetRegistry plugins (both off by
default; Fab registers its toolset only where ToolsetRegistry is on) and Fab (on by default).

The report is always written and, unless the editor must stay open, the editor always quits: on a refused or unreadable plan, on
any exception, and after the last call. The one exception: once an InstallFabListing call has started a download (its result says
handed-to-editor or already-in-progress, or it was still pending when its timeout ran out) the editor stays open after the report
is written, because quitting would abort the download. The report then says editorStaysOpen true and the log says so; reading
back what landed, and closing the editor, is the caller's job. An install the engine refused, or an execute_tool that raised, has
started nothing, and the editor quits.

Environment:
  FAB_DRIVER_PLAN    path of the plan JSON (required)
  FAB_DRIVER_REPORT  path of the report JSON (default: <project>/Saved/fab-driver-report.json)
  FAB_DRIVER_CALL_TIMEOUT  seconds one call may stay incomplete (default 60); a timed-out call is recorded with complete false
  FAB_DRIVER_KEEP_OPEN     1 to leave the editor running afterwards in every case (for debugging by hand; the Node runners strip
                           every FAB_DRIVER_* variable from the environment they pass on and never set this one)

A call step may carry cursorFrom: the index of an earlier step of the same paged tool whose decoded nextCursor becomes this step's
cursor argument.
When that step returned no nextCursor the call is not sent (sending it without a cursor would silently repeat the first page)
and is recorded as skipped.

The in-editor Python is the engine's embedded interpreter, whatever the system Python is; the report records sys.version.
"""
import datetime
import hashlib
import json
import os
import re
import sys
import traceback

import unreal

TOOLSET = "FabToolset.FabToolset"
PLAN_SCHEMA = "agent-unreal-fab-driver-plan@1"
REPORT_SCHEMA = "agent-unreal-fab-driver-report@1"
VALIDATED_BY = "fab-driver-checks.mjs#planCalls"
# The six callable tools (fab-driver-checks.mjs TOOLS); this script's own allowlist, intersected with the plan's allowedTools.
TOOLS = ("SearchFabListings", "SearchFabSellers", "GetFabListingDetails", "SearchFabMyLibrary", "InstallFabListing", "FabSignIn")
INSTALL = "InstallFabListing"
SIGN_IN = "FabSignIn"
# The tools a cursor can chain between (fab-driver-plan.mjs PAGED).
PAGED = ("SearchFabListings", "SearchFabSellers", "SearchFabMyLibrary")
# The formats InstallFabListing installs, case-sensitive (fab-driver-checks.mjs INSTALLABLE_FORMATS).
INSTALLABLE_FORMATS = ("unreal-engine", "glb", "gltf", "fbx", "converted-files", "metahuman")
# The install results that mean a download was handed to the editor (fab-driver-checks.mjs classify).
INSTALL_STARTED = ("handed-to-editor", "already-in-progress")
SAFE_ID = re.compile(r"[A-Za-z0-9._-]+\Z")
SETTLE_SECONDS = 3.0
CALL_TIMEOUT = float(os.environ.get("FAB_DRIVER_CALL_TIMEOUT") or 60)

report = {
    "schema": REPORT_SCHEMA,
    "engineVersion": unreal.SystemLibrary.get_engine_version(),
    "pythonVersion": sys.version,
    "toolset": TOOLSET,
    "calls": [],
}
state = {"t": 0.0, "phase": "settle", "step": 0, "pending": None, "issued_at": 0.0, "handle": None, "install_started": False, "sign_in_started": False}
plan = {}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def report_path():
    return os.environ.get("FAB_DRIVER_REPORT") or os.path.join(unreal.SystemLibrary.get_project_directory(), "Saved", "fab-driver-report.json")


def plan_digest(calls):
    """Same as planDigest in fab-driver-plan.mjs: sha256 of the JSON of [tool, input, cursorFrom] per call."""
    canonical = json.dumps([[c.get("tool"), c.get("input"), c.get("cursorFrom")] for c in calls], separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def is_safe_id(v):
    """The engine's safe-identifier rule (fab-driver-checks.mjs isSafeIdentifier): [A-Za-z0-9._-], no leading, trailing or doubled '.'."""
    return isinstance(v, str) and v != "" and not v.startswith(".") and not v.endswith(".") and ".." not in v and SAFE_ID.match(v) is not None


def strict(v):
    """A value compared type-strictly: JSON text with sorted keys, so 1 and True, or 1 and 1.0, differ."""
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def refusal(loaded):
    """Why the plan must not run, or None. Node already refused all of this; these rules hold here on their own as well."""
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
    unknown = [t for t in allowed if t not in TOOLS]
    if unknown:
        return "allowedTools names %r, not one of the six tools" % unknown
    for i, call in enumerate(calls):
        tool = call.get("tool")
        if not isinstance(tool, str) or tool not in TOOLS:
            return "call %d: %r is not one of the six tools, exactly as named" % (i, tool)
        if tool not in allowed:
            return "call %d: %r is not in allowedTools" % (i, tool)
        if not isinstance(call.get("input"), str):
            return "call %d: input is not a string" % i
        try:
            args = json.loads(call["input"])
        except ValueError:
            return "call %d: input is not JSON" % i
        if not isinstance(args, dict) or not isinstance(call.get("args"), dict):
            return "call %d: arguments are not a JSON object" % i
        if strict(args) != strict(call["args"]):
            return "call %d: input and args differ" % i
        if tool == INSTALL:
            if not is_safe_id(args.get("listingId")):
                return "call %d: InstallFabListing needs a listingId that is a safe identifier ([A-Za-z0-9._-], no leading, trailing or doubled '.')" % i
            if not isinstance(args.get("assetFormat"), str) or args["assetFormat"] not in INSTALLABLE_FORMATS:
                return "call %d: InstallFabListing needs an assetFormat from %s, exactly" % (i, ", ".join(INSTALLABLE_FORMATS))
        index = call.get("index")
        if not is_int(index) or index != i:
            return "call %d: index is %r, expected %d" % (i, index, i)
        source = call.get("cursorFrom")
        if source is not None:
            if not (is_int(source) and 0 <= source < i):
                return "call %d: cursorFrom must name an earlier call" % i
            if tool not in PAGED or calls[source].get("tool") != tool:
                return "call %d: cursorFrom must name an earlier call of the same paged tool (%s)" % (i, ", ".join(PAGED))
            if "cursor" in args:
                return "call %d: a call with cursorFrom must not also pass cursor" % i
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
    # The arguments the digest covers (input), parsed; refusal() checked they equal args type-strictly.
    args = json.loads(call["input"])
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
    # If execute_tool raises, nothing was issued: no pending call, and (for an install) no download to protect.
    state["pending"] = (entry, unreal.ToolsetRegistry.execute_tool(TOOLSET, call["tool"], json.dumps(args)))
    state["issued_at"] = state["t"]


def poll():
    entry, result = state["pending"]
    if result is not None and result.is_complete:
        entry["complete"] = True
        entry["error"] = str(result.get_editor_property("error"))
        entry["value"] = str(result.get_editor_property("value"))
        if entry["tool"] == INSTALL and (decoded_value(entry) or {}).get("status") in INSTALL_STARTED:
            # The engine handed a download to the editor: from here a quit would abort it.
            state["install_started"] = True
        if entry["tool"] == SIGN_IN and (decoded_value(entry) or {}).get("status") == "browser-opened":
            # EOS opened the AccountPortal browser flow and listens on localhost for the OAuth redirect.
            state["sign_in_started"] = True
    elif result is None or state["t"] - state["issued_at"] > CALL_TIMEOUT:
        entry["complete"] = False
        entry["error"] = ""
        entry["value"] = ""
        entry["timedOut"] = result is not None
        if result is None:
            entry["noResult"] = True
        elif entry["tool"] == INSTALL:
            # Still pending: the download may be under way, so the editor must not quit.
            state["install_started"] = True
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
    pending = state["pending"]
    if pending is not None and pending[0].get("tool") == INSTALL:
        # An exception while an install was pending: it may have handed a download to the editor already.
        state["install_started"] = True
    keep_open = os.environ.get("FAB_DRIVER_KEEP_OPEN") == "1" or state["install_started"] or state["sign_in_started"]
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
        if state["install_started"]:
            unreal.log("[fab_driver] the editor stays open: InstallFabListing handed a download to it, and quitting would abort it")
        elif state["sign_in_started"]:
            unreal.log("[fab_driver] the editor stays open: FabSignIn opened browser OAuth, and quitting would abort the callback")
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
    unread = object()
    try:
        with open(path, encoding="utf-8") as fh:
            loaded = json.load(fh)
    except Exception as exc:  # no plan, or not JSON: nothing runs
        loaded = unread
        report["refused"] = "no readable plan at FAB_DRIVER_PLAN (%s)" % type(exc).__name__
    if loaded is not unread:
        # Any JSON value, null or a list included, goes through refusal(): only a plan object can pass it.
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
