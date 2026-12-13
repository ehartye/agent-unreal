"""Describe what a Fab install landed, inside the Unreal editor: each landed package's class, and the facts of its meshes and materials.

This is the editor-side half of the Fab read-back. Node decides what landed (fab-readback-checks.mjs diffs two file-system snapshots
of the project) and judges; this file only describes the landed packages the request names:
  - the asset registry is rescanned for the folders of those packages first (scan_paths_synchronous with a forced rescan), because
    the install ran in another editor session and this session's registry may not have seen the files; then each package's class is
    read from the registry (asset_class_path), without loading it, and counted;
  - a StaticMesh is loaded and described by read_back() of skills/unreal-import/scripts/unreal_import_native.py, loaded from the path
    the request gives (importlib, the way scripts/unreal-import-policy.test.mjs loads it), so the facts are the importer's own;
  - a Material or MaterialInstanceConstant is loaded and described by describe_material() / describe_instance() of
    examples/unreal/editor_probes/asset_probe.py, loaded from the path the request gives under the module name that file's guard
    recognises, so its probe does not run;
  - every other class (worlds, textures, skeletal meshes) is counted from the registry only and never loaded.
Each asset in the report's "assets" says whether it was described: true for a counted class, and for a mesh or material only when its
facts were read (a package missing from the registry, a load that returned nothing, a describer that failed to load or raised is
false). fab-readback-checks.mjs buildReadback counts a report that described none of the landed packages as facts not read.
A module that cannot be loaded is a problem in the report, never a copy of its functions.

Run it in the editor; fab_readback.mjs starts it on the project as a separate, later session than the install:
  UnrealEditor.exe Project.uproject -ExecCmds="py <absolute path to this file>" -RenderOffScreen -unattended -nosplash -nosound -nopause
The work runs from a Slate post-tick callback after a short settle, the path on which fab_driver.py quits the editor. The report is
always written and the editor always quits: on a refused or unreadable request, on any exception, and after the last package.

Environment:
  FAB_READBACK_REQUEST  path of the request JSON (required): { schema, packages: ["/Game/..."], nativeReadBack, assetProbe }
  FAB_READBACK_REPORT   path of the report JSON (default: <project>/Saved/fab-readback-report.json)
  FAB_READBACK_KEEP_OPEN  1 to leave the editor running afterwards (for debugging by hand; fab_readback.mjs never sets it)

unreal_import_native.py runs a real import when AGENT_ENGINE_IMPORT_REQUEST is set; this script removes that variable before it loads
the module, so only its functions are taken. The editor's embedded Python runs this file, whatever the system Python is.
"""
import datetime
import importlib.util
import json
import os
import re
import sys
import traceback

import unreal

REQUEST_SCHEMA = "agent-unreal-fab-readback-request@1"
REPORT_SCHEMA = "agent-unreal-fab-readback-report@1"
# The module names the two reused files are loaded under; asset_probe.py runs nothing under this one.
NATIVE_MODULE = "agent_unreal_import_native"
PROBE_MODULE = "agent_unreal_asset_probe"
NATIVE_READ_FROM = "loaded-asset (fab read-back, separate editor session)"
SETTLE_SECONDS = 1.0
# A package name the editor can look up and load: /Game/ and segments without '.', '\\', ':', a control character or empty parts.
# The same pattern as DESCRIBABLE_PACKAGE in fab-readback-checks.mjs; \Z, not $, so a trailing newline does not match. The snapshot keys Content/A/My.Mesh.uasset as /Game/A/My.Mesh: such a name is
# skipped on its own (listed in "skipped", with a problem) and the rest of the request is still described.
PACKAGE = re.compile(r"/Game(/[^/\\.:\x00-\x1f\x7f]+)+\Z")

report = {
    "schema": REPORT_SCHEMA,
    "engineVersion": unreal.SystemLibrary.get_engine_version(),
    "pythonVersion": sys.version,
    "assets": [],
    "classes": {},
    "missing": [],
    "skipped": [],
    "meshes": [],
    "materials": [],
    "problems": [],
}
state = {"t": 0.0, "phase": "settle", "handle": None}
request = {}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def report_path():
    return os.environ.get("FAB_READBACK_REPORT") or os.path.join(unreal.SystemLibrary.get_project_directory(), "Saved", "fab-readback-report.json")


def refusal(loaded):
    """Why the request must not run, or None."""
    if not isinstance(loaded, dict) or loaded.get("schema") != REQUEST_SCHEMA:
        return "not a fab read-back request"
    packages = loaded.get("packages")
    if not isinstance(packages, list) or not packages:
        return "the request names no packages"
    for key in ("nativeReadBack", "assetProbe"):
        if not isinstance(loaded.get(key), str) or not loaded[key]:
            return "the request has no %s path" % key
    return None


def load_module(name, path):
    """A module loaded from a file by path (importlib.util.spec_from_file_location), or None with a problem recorded."""
    try:
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except Exception as exc:
        report["problems"].append("could not load %s: %s: %s" % (os.path.basename(str(path)), type(exc).__name__, str(exc)[:300]))
        return None


def class_of(data):
    try:
        return str(data.asset_class_path.asset_name)
    except Exception:
        return str(data.asset_class)


def registry_entries(packages):
    """{package: [(asset_name, class)]} from the asset registry, after a forced rescan of every folder that holds one of them."""
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    folders = sorted(set(p.rsplit("/", 1)[0] for p in packages))
    # The files were written by another editor session: rescan, or this session's registry may not list them.
    registry.scan_paths_synchronous(folders, True)
    wanted = set(packages)
    found = {}
    for folder in folders:
        for data in registry.get_assets_by_path(folder, recursive=False):
            package = str(data.package_name)
            if package in wanted:
                found.setdefault(package, []).append((str(data.asset_name), class_of(data)))
    return found


def describe(packages):
    # unreal_import_native.py imports a real file when this is set; only its functions are wanted here.
    os.environ.pop("AGENT_ENGINE_IMPORT_REQUEST", None)
    native = load_module(NATIVE_MODULE, request["nativeReadBack"])
    probe = load_module(PROBE_MODULE, request["assetProbe"])
    report["nativeReadBack"] = {"loaded": native is not None and callable(getattr(native, "read_back", None))}
    report["assetProbe"] = {"loaded": probe is not None and callable(getattr(probe, "describe_material", None))}
    found = registry_entries(packages)
    for package in packages:
        entries = found.get(package)
        if not entries:
            report["missing"].append(package)
            continue
        for asset_name, cls in entries:
            # A counted class is described by its class; a mesh or material only once its facts are read.
            listed = {"package": package, "asset": asset_name, "class": cls, "described": False}
            report["assets"].append(listed)
            report["classes"][cls] = report["classes"].get(cls, 0) + 1
            if cls not in ("StaticMesh", "Material", "MaterialInstanceConstant"):
                listed["described"] = True
                continue
            object_path = "%s.%s" % (package, asset_name)
            try:
                asset = unreal.EditorAssetLibrary.load_asset(object_path)
                if asset is None:
                    report["problems"].append("%s did not load" % object_path)
                elif cls == "StaticMesh":
                    if report["nativeReadBack"]["loaded"]:
                        report["meshes"].append(native.read_back(asset, None, None, None, NATIVE_READ_FROM))
                        listed["described"] = True
                elif report["assetProbe"]["loaded"]:
                    facts = probe.describe_material(asset) if cls == "Material" else probe.describe_instance(asset)
                    entry = {"asset": object_path, "class": cls}
                    entry.update(facts)
                    report["materials"].append(entry)
                    listed["described"] = True
            except Exception as exc:
                report["problems"].append("%s: %s: %s" % (object_path, type(exc).__name__, str(exc)[:300]))
    if report["missing"]:
        report["problems"].append("%d landed package(s) are not in the asset registry after a rescan" % len(report["missing"]))


def finish():
    """Write the report and quit the editor. Runs once; the quit happens even if the write fails."""
    if state["phase"] == "done":
        return
    state["phase"] = "done"
    try:
        if state["handle"] is not None:
            unreal.unregister_slate_post_tick_callback(state["handle"])
            state["handle"] = None
        report["finishedAt"] = now()
        path = report_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=2, default=str)
        unreal.log("[fab_readback] wrote " + path)
    except Exception:
        unreal.log_error("[fab_readback] could not write the report: " + traceback.format_exc()[-1500:])
    finally:
        if os.environ.get("FAB_READBACK_KEEP_OPEN") != "1":
            unreal.SystemLibrary.execute_console_command(None, "QUIT_EDITOR")


def tick(dt):
    if state["phase"] == "done":
        return
    state["t"] += dt
    if state["t"] < SETTLE_SECONDS:
        return
    try:
        report["startedAt"] = now()
        describe(request["packages"])
    except Exception:
        report["error"] = traceback.format_exc()[-1500:]
    finish()


def main():
    global request
    path = os.environ.get("FAB_READBACK_REQUEST")
    try:
        with open(path, encoding="utf-8") as fh:
            loaded = json.load(fh)
    except Exception as exc:
        report["refused"] = "no readable request at FAB_READBACK_REQUEST (%s)" % type(exc).__name__
        finish()
        return
    why = refusal(loaded)
    if why:
        report["refused"] = why
        unreal.log_warning("[fab_readback] refused: " + why)
        finish()
        return
    request = loaded
    # Each name that is not a loadable /Game package is skipped on its own; it never reaches the registry scan or load_asset.
    good = [p for p in request["packages"] if isinstance(p, str) and PACKAGE.match(p)]
    report["skipped"] = [p for p in request["packages"] if not (isinstance(p, str) and PACKAGE.match(p))]
    if report["skipped"]:
        report["problems"].append("%d requested name(s) are not a /Game package path the editor can load and were not described: %s"
                                  % (len(report["skipped"]), ", ".join(repr(p) for p in report["skipped"])[:600]))
    request["packages"] = good
    report["packages"] = list(good)
    if not good:
        unreal.log_warning("[fab_readback] no requested name is a /Game package path; nothing to describe")
        finish()
        return
    state["handle"] = unreal.register_slate_post_tick_callback(tick)
    unreal.log("[fab_readback] tick callback registered for %d packages" % len(request["packages"]))


def run():
    """main(), with any exception recorded and the report written, so no failure leaves the editor running without a report."""
    try:
        main()
    except Exception:
        report["error"] = traceback.format_exc()[-1500:]
        finish()


run()
