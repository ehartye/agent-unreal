# Fab toolset driver

A scripted driver for Epic's Fab toolset (`FabToolset.FabToolset`, six tools: search listings, search sellers, listing
details, my library, install, sign in). Node does the planning and the judging. A Python adapter that runs inside the
Unreal editor does the calling. `fab_driver.mjs` is the entry point for any of the six tools. The native probe in this
folder uses the driver for read-only, unauthenticated listing searches only.

Status: ran 2026-12-13 on Windows, installed Launcher engine at the pinned release, prebuilt Fab 0.0.23 (versions and
changelist in the receipt). **AC2 passed** (an unauthenticated search through the toolset works and pages) in the
receipted run. `FabToolset.FabToolset` was registered, and the engine reported all six tools at runtime. Page 1 of an anonymous `SearchFabListings` returned 3 results and a
`nextCursor`. Page 2 sent exactly that cursor and returned 3 different results. Both calls finished in under a second.
Details are in [`fab-toolset-probe-receipt.json`](fab-toolset-probe-receipt.json).

## The split

| file | side | job |
| --- | --- | --- |
| `fab-driver-checks.mjs` | Node, pure | Tool catalogue, argument validation, `planCalls` (dry run by default), result decoding, `classify`, `makeRecord`, `summarizeSearchPage` |
| `fab-driver-plan.mjs` | Node, pure | The plan document with its validation stamp and digest, the editor launch arguments (shared by both runners) |
| `fab-driver-cli-checks.mjs` | Node, pure | `fab_driver.mjs` argument parsing, dry-run output, project precondition, lifecycle and exit-code decisions, CLI receipt |
| `fab-probe-checks.mjs` | Node, pure | Probe allowlist, scratch project, cursor-chain proof, probe receipt, seller-text check |
| `receipt-sanitize.mjs` | Node, pure | Path placeholders, ASCII, the machine-term check every runner applies before writing a receipt |
| `fab_driver.py` | editor Python | Refuses a bad plan, calls each tool, records the raw results |
| `fab_driver.mjs` | Node entry point | Dry run, or validate, check the project, launch the editor on it, wait, print one record per call |
| `fab_probe.mjs` | Node runner | Probe: scratch project, editor launch, cleanup, receipt |
| `fab_driver_cli_proof.mjs` | Node runner | Native proof of `fab_driver.mjs`: scratch project, an install dry run, one executed run, receipt |

- [documented] Fab's 5.8 toolset is a plain `FToolset`, not a reflected toolset class
  (`Engine/Plugins/Fab/Source/Fab/Private/FabToolset.h:36`). So `get_toolset_json_schema(<class>)` cannot name it, and the
  driver reads the tool names from `get_all_toolset_json_schemas()`
  (`Engine/Plugins/Experimental/ToolsetRegistry/Source/ToolsetRegistry/Public/ToolsetRegistry/UToolsetRegistry.h:56`).
- [documented] Fab registers its toolset only when the project enables the ToolsetRegistry plugin
  (`Engine/Plugins/Fab/Source/Fab/Private/FabModule.cpp:44-60`). ToolsetRegistry is experimental and off by default.
- [documented] `execute_tool` returns a pending result. Epic's own wrapper waits for `is_complete` one event-loop step at a time
  (`Engine/Plugins/Experimental/ToolsetRegistry/Content/Python/toolset_registry/_registry_interface.py:154-204`, loop at
  :187). The driver does not wait inside one Python call. It issues the calls one at a time and polls them from a Slate
  post-tick callback in the editor (not the pythonscript commandlet). Each call has its own timeout, 60 s by default
  (`FAB_DRIVER_CALL_TIMEOUT`). A call that times out is recorded as `complete: false` and classified `incomplete`.
- [tested] With the probe's `-RenderOffScreen -unattended` launch, the toolset was registered when the driver first read the
  registry (`toolset.registered`), and each search completed in 0.4 to 0.5 s (`calls[].seconds`) (probe receipt, 2026-12-13).
  The driver waits a fixed 3 s settle time before that first read; the time to registration was not measured.

### What the Python adapter refuses

`fab_driver.py` reads the plan from `FAB_DRIVER_PLAN` and writes its report to `FAB_DRIVER_REPORT`. It runs nothing when any
of these is true:

- [general] the plan is a dry run, or does not say `dryRun: false`;
- [general] a call is not an object, or its arguments are not a JSON object;
- [general] the plan lacks the Node validation stamp (`validation.by` = `fab-driver-checks.mjs#planCalls`, `ok: true`,
  `refused: 0`);
- [general] the calls no longer match the stamp's sha256 digest;
- [general] a call names a tool outside the plan's `allowedTools`;
- [general] an `InstallFabListing` call has no explicit `listingId` and `assetFormat`.

The Node checks already enforce each of these rules. The adapter repeats them in case someone edits a plan by hand. No
committed receipt exercises these refusals inside the editor.

- [general] The adapter always writes its report and, unless the editor must stay open, always quits the editor: on a refused
  or unreadable plan, on any exception, and after the last call.
- [general] Once an `InstallFabListing` call has been issued, the adapter writes the report and leaves the editor running,
  because the call only hands a download to the editor and a quit would abort it. The report says `editorStaysOpen: true`
  and the editor log says so. This path has not been run natively.

### One contract for a dry run

A dry run executes nothing and launches nothing. `planCalls` (dry run unless `dryRun` is exactly `false`) reports the
validated plan: `calls` (the read-only requests an executing plan would send), `wouldInstall`, `suppressed` (`FabSignIn`)
and `refused`. `fab_driver.mjs` prints it and stops. `fab_driver.py` refuses any plan that does not say `dryRun: false`.

A step may carry `cursorFrom: <earlier step>`. The adapter then passes that step's decoded `nextCursor` as this step's
`cursor`. If the earlier step returned no cursor, the step is not sent, because without a cursor it would repeat page 1
and still look like a success. The step is recorded as skipped (`not-run`).

The report holds each call's raw `{ tool, args, complete, error, value, startedAt, finishedAt }` and some context:
`isToolsetRegistered`, the toolset's tool names as the registry reports them, the engine version, and the editor's
embedded Python version (`sys.version`). The editor runs its own interpreter, separate from any system Python. Node
classifies the raw results with `makeRecord`.

## Call any tool: `fab_driver.mjs`

`fab_driver.mjs` is the scripted entry point for all six tools, through Epic's toolset only. Run it from the plugin root:

```powershell
# Dry run (the default): prints the validated plan as JSON and launches nothing.
node examples/unreal/fab_toolset/fab_driver.mjs --call InstallFabListing --args '{"listingId":"<id from a search>","assetFormat":"glb"}'

# Execute on your own project, inside the shared owned process tree.
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_driver.mjs --execute `
  --engine "C:/Program Files/Epic Games/UE_5.8" --project D:/Work/MyGame/MyGame.uproject `
  --call SearchFabListings --args '{"keywords":"rock","count":2}' --call SearchFabSellers --args '{"sellerName":"<seller name>"}' `
  --report D:/Evidence/fab-run.json
```

From Git Bash, set `MSYS_NO_PATHCONV=1` first.

- [general] Each `--call` takes a PascalCase tool name or its snake_case alias. The `--args` right after it is that call's
  JSON object (default `{}`). Calls run in the order given.
- [general] Without `--execute` it is a dry run. It prints `{ mode: "dry-run", launched: false, calls, wouldInstall,
  suppressed, refused }` and needs no engine or project. Exit 0, or 2 when a request is refused.
- [general] With `--execute` it refuses, exits 2 and launches nothing in each of these cases:
  - a request fails validation;
  - the project's `.uproject` does not enable `PythonScriptPlugin` and `ToolsetRegistry`, or disables `Fab`. Both plugins
    are off by default. The driver only reads the `.uproject` and never edits it; add the plugins yourself;
  - the engine is not where `--engine` says.
- [general] Otherwise it writes the stamped plan and starts the editor on your project with
  `-ExecCmds="py fab_driver.py"`. It waits for the adapter's report and prints one `makeRecord` per call as JSON on stdout,
  and to `--report` if given.
- [general] Exit 0 only when every record's state is `ok`. Every other state exits 1 by design, and the record says which:
  `install-started`, `already-in-progress`, `choose-file`, `sign-in-browser-opened`, an engine error or `incomplete`
  after a timeout.
- [general] Editor lifecycle. Without `InstallFabListing`, the adapter quits the editor after the report and the driver
  waits for the exit. `--timeout` (default 600 s) bounds the whole run. On timeout the driver stops only the editor it
  started, by PID. With `InstallFabListing`, the editor stays open, because a quit would abort the handed-off download.
  The driver returns once the report is written and keeps `--logs`, since the editor still writes its log there.
  Reading back what landed, and closing the editor, is a separate step. That path has not been run natively. The kept
  editor runs hidden (`-RenderOffScreen -unattended`); the run output gives its `editor.pid` and `logs`. The shared owned
  process tree drains the processes it started when the wrapped command ends, so under `with-engine-lock` the kept editor
  is not expected to outlive the driver (untested). How an install run is wrapped is not settled yet.
- [general] `--logs <dir>` keeps the plan, the raw adapter report and the editor log. By default they go to a new OS-temp
  folder that is deleted afterwards. They hold seller-written text, so do not commit them. `--call-timeout` (default 60 s)
  bounds each call inside the editor.
- [general] `FabSignIn` opens the system browser. `GetFabListingDetails`, `SearchFabMyLibrary` and `InstallFabListing` need
  a signed-in Fab account. The driver does not sign in for you.

### Native proof of the entry point

`fab_driver_cli_proof.mjs` runs `fab_driver.mjs` the way a caller would. It writes a scratch project with
`PythonScriptPlugin`, `EditorScriptingUtilities`, `ToolsetRegistry` and `Fab` enabled. It dry-runs an install of a
placeholder listing and then executes `SearchFabListings` and `SearchFabSellers`, the two tools Fab sends without sign-in,
in one editor launch. It writes [`fab-driver-cli-receipt.json`](fab-driver-cli-receipt.json) and deletes the project.

- [tested] The install dry run exited 0 with `launched: false`, no `calls` and one `wouldInstall` entry for the
  placeholder listing in `glb`. No `UnrealEditor` process was running afterwards (`dryRuns[0]`,
  `cleanup.unrealEditorProcessesAfterDryRun`).
- [tested] `--execute` launched the editor once. The adapter wrote its report, with the toolset registered and all six
  tools at runtime. Both records were `complete` with state `ok`. Each page held 2 results and a `nextCursor`. The run
  exited 0, the editor exited 0 and did not stay open, and no process survived (`execute.*`, `cleanup`).
- [general] The receipt keeps states, listing ids, seller ids and counts. It reduces the `sellerName` argument to its
  length and keeps no title, seller name or URL. The proof runner refuses to write a receipt that contains any of those
  or a machine-specific term.

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_driver_cli_proof.mjs --engine "C:/Program Files/Epic Games/UE_5.8" --date 2026-12-13
```

## The probe allowlist

- [general] The native probe may call only `SearchFabListings` (`PROBE_ALLOWLIST`). `buildProbePlan` refuses every other
  tool before any editor starts, whether it is named by its PascalCase name, its snake_case alias or its qualified
  name. That covers `FabSignIn` (opens a browser and changes the account), `InstallFabListing` (downloads),
  `GetFabListingDetails` and `SearchFabMyLibrary` (signed-in client) and `SearchFabSellers` (not needed).
  `fab-probe.test.mjs` checks each of these refusals.
- [general] The probe never signs in. Node makes no network call. The searches are the toolset's own anonymous requests
  from inside the editor.

## Run the probe

From the plugin root, with no editor running. The editor runs inside the
[shared owned process tree](../engine_lock/README.md):

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_probe.mjs --engine "C:/Program Files/Epic Games/UE_5.8" --logs D:/Evidence/fab-probe --date 2026-12-13
```

From Git Bash, set `MSYS_NO_PATHCONV=1` first.

The runner takes these options:

- `--keywords` sets the search keywords (default `rock`).
- `--count` sets the page size, 1 to 24 (default 3, small enough that a `nextCursor` appears).
- `--timeout` sets the overall editor timeout in seconds (default 1200).
- `--receipt` writes the receipt somewhere other than this folder.
- `--keep` keeps the scratch project.

The runner writes a project with no modules to a new OS-temp folder and starts
`UnrealEditor.exe <project> -ExecCmds="py <driver>" -RenderOffScreen -unattended -nosplash -nosound -nopause -notraceserver`.
It then stops anything still started with that project, deletes the project and counts surviving processes whose command
line names it.

The plan, the raw report and the editor log stay under `--logs`. They are unsanitised and hold seller-written text, so do
not commit them. The receipt keeps:

- the state and the page structure (`resultCount`, `listingIds`, `hasNextCursor`, `listingTypes`);
- the cursor as `{ present, length }` and the chain proof (whether page 2 sent page 1's `nextCursor`, never the cursor or a hash of it);
- placeholders (`<engine>`, `<project>`, `<repo>`, `<logs>`, `<tmp>`) in place of machine paths.

The runner refuses to write a receipt that contains any title, seller name, description or URL from the raw pages, or a
machine-specific term. It exits 0 when AC2 passes with no leftover process, 1 otherwise, and 2 on a usage error or a
refused plan.

`node --test examples/unreal/fab_toolset/fab-probe.test.mjs` checks the pure parts and the committed receipt without an
engine. `fab-driver-cli.test.mjs` checks the entry point's pure parts and its committed receipt. It also runs the CLI itself
for the dry run and for each refusal that stops before launch. `receipt-sanitize.test.mjs` checks the shared sanitiser. All
of them run as part of `node scripts/check.mjs`.

## Not covered

- [general] Signed-in tools (library, listing details, install) and sign-in itself, natively; the install path's
  keep-open lifecycle; the MCP route
  (`ModelContextProtocol` plugin), which `decodeResult` also accepts but the probe did not use; Linux and Mac; a
  source-built engine.

See [`build_matrix/README.md`](build_matrix/README.md) for whether enabling Fab with or without ToolsetRegistry breaks a C++
project build.
