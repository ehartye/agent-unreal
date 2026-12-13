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

- [general] the plan file is missing or not JSON, or the JSON is not a plan object (`null`, a list);
- [general] the plan is a dry run, or does not say `dryRun: false`;
- [general] a call is not an object, or its arguments are not a JSON object, or its `input` and `args` differ (compared
  type-strictly, so `1` is not `true`);
- [general] the plan lacks the Node validation stamp (`validation.by` = `fab-driver-checks.mjs#planCalls`, `ok: true`,
  `refused: 0`);
- [general] the calls no longer match the stamp's sha256 digest;
- [general] a tool name is not exactly one of the six PascalCase names (case-sensitive; aliases and qualified names are
  refused), or is not on both the adapter's own list of the six and the plan's `allowedTools`;
- [general] an `InstallFabListing` call has no `listingId` that passes the engine's safe-identifier rule (`[A-Za-z0-9._-]`,
  no leading, trailing or doubled `.`), or no `assetFormat` that is exactly one of `unreal-engine`, `glb`, `gltf`, `fbx`,
  `converted-files`, `metahuman`;
- [general] a `cursorFrom` does not name an earlier call of the same paged tool (`SearchFabListings`, `SearchFabSellers`,
  `SearchFabMyLibrary`), or the call also passes its own `cursor`.

The stamp and its digest are an integrity and consistency check, not an authentication boundary. Anyone who can write the
plan file can compute them. So the adapter re-validates the rules above itself, independently of what the plan says about
itself. The Node checks enforce the same rules before a plan exists. `fab-driver.test.mjs` runs `fab_driver.py` under the
system Python against a stand-in `unreal` module that only records calls, and checks each refusal and the lifecycle below.
The tests look for `python3` first (the POSIX name; GitHub's ubuntu-latest images ship it), then `python` (the usual Windows
name), and use the first that runs Python 3, so a Windows Store alias stub is passed over. They skip, and say so, only where
neither does. No committed receipt exercises these refusals inside the editor.

- [general] The adapter always writes its report and, unless the editor must stay open, always quits the editor: on a refused
  or unreadable plan, on any exception, and after the last call.
- [general] The editor stays open only once an `InstallFabListing` call has started a download: its result says
  `handed-to-editor` or `already-in-progress`, or it was still pending when its timeout ran out. A quit would abort that
  download. The report then says `editorStaysOpen: true` and the editor log says so. An install the engine refused, a
  `choose-file` answer, or an `execute_tool` that raised started nothing, and the editor quits. This path has not been run
  natively.
- [general] `FAB_DRIVER_KEEP_OPEN=1` keeps the editor open in every case, for debugging by hand. Both Node runners drop every
  `FAB_DRIVER_*` variable from the environment they pass to the editor and set only the ones they need.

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
- [general] It refuses, exits 2 and writes nothing when `--report` or `--logs` points at the project's `.uproject` (or, for
  `--report`, any `.uproject` file), at the project folder itself (`--logs`), or inside the project's `Content`, `Config`,
  `Source` or `Plugins` folder, or when `--report` names an existing file that is not an earlier output of this driver, or
  `--logs` names an existing file. Containment is judged on where the path really goes: the deepest existing part of both
  paths is resolved with `fs.realpathSync.native`, which follows links and junctions and expands 8.3 short names. Paths
  compare ignoring case on Windows. A path in a form that hides where it goes is refused before anything reads it: a
  `\\?\` or `\\.\` path, any UNC path (`\\server\...` or `//server/...`), a `:` beyond the drive letter (an alternate data
  stream such as `P.uproject:x`), and a name ending in `.` or a space anywhere in the path (Windows drops them).
- [general] With `--execute` it refuses, exits 2 and launches nothing in each of these cases:
  - a request fails validation;
  - the project's `.uproject` does not enable `PythonScriptPlugin` and `ToolsetRegistry` for the Win64 editor, or disables
    `Fab`. Both plugins are off by default. Only a literal `"Enabled": true` counts. A platform or target allow list that
    leaves out `Win64` or `Editor`, or a deny list that names them, counts as disabled. Field names and platform names
    compare ignoring case, as the engine's reader and `FString ==` do; target names compare exactly, as the engine parses them.
    A project with `"DisableEnginePluginsByDefault": true` (or any value but false or 0) must list `Fab` as enabled too,
    since the engine then turns default-on engine plugins off. A plugin listed twice is refused as ambiguous. The driver
    only reads the `.uproject` and never edits it; add the plugins yourself;
  - the engine is not where `--engine` says;
  - the path of `fab_driver.py` contains a space or a comma, which `-ExecCmds` would split. Keep the plugin checkout on a
    path without either.
- [general] "Never edits" is about the `.uproject`. The editor itself still writes the project's `Saved` and
  `Intermediate` folders, as any editor launch does.
- [general] Otherwise it writes the stamped plan and starts the editor on your project with
  `-ExecCmds="py fab_driver.py"`. It waits for the adapter's report and prints one `makeRecord` per call as JSON on stdout,
  and to `--report` if given.
- [general] Exit 0 only when every record's state is `ok` and the editor exited 0. Every other state exits 1 by design, and
  the record says which: `install-started`, `already-in-progress`, `choose-file`, `sign-in-browser-opened`, an engine error
  or `incomplete` after a timeout. A run that timed out, an editor that failed to start, and an editor that exited
  non-zero also exit 1, even when every record is `ok`. So does an adapter report that carries `refused` or `error` at
  all, even empty.
- [general] The output (stdout and `--report`) holds absolute paths and the full results, seller-written text included. Do
  not commit it.
- [general] Editor lifecycle. The adapter quits the editor after the report and the driver waits for the exit, unless an
  `InstallFabListing` call actually handed a download to the editor (the report's `editorStaysOpen`). `--timeout`
  (default 600 s) bounds the whole run. On timeout the driver stops only the editor it started, by PID. When the editor
  stays open, the driver returns once the report is written and keeps `--logs`, since the editor still writes its log there.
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
  length and keeps no title, seller name or URL. Every string in it is sanitised and made ASCII. The proof runner refuses
  to write a receipt that contains any of those or a machine-specific term.

The committed receipt came from this command; `--timeout 600` is passed on to `fab_driver.mjs` and recorded in the
receipt's `execute.command`:

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_driver_cli_proof.mjs --engine "C:/Program Files/Epic Games/UE_5.8" --timeout 600 --date 2026-12-13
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
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_probe.mjs --engine "C:/Program Files/Epic Games/UE_5.8" --timeout 1200 --date 2026-12-13
```

The committed receipt came from this command (the default `--logs`, a new OS-temp folder).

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
- placeholders (`<engine>`, `<project>`, `<repo>`, `<logs>`, `<tmp>`) in place of machine paths, and `<home>` for any other
  user's home folder the sanitiser finds: drive paths (`Users`, `Documents and Settings`, admin shares), UNC paths, POSIX
  homes and the `/c/`, `/mnt/c/` and `/cygdrive/c/` mounts, with any separators, percent-encoded once or more. The name
  is the whole path segment, spaces included.

Every string in the receipt is sanitised and made ASCII. The runner refuses to write a receipt that contains any title,
seller name, description or URL from the raw pages, or a machine-specific term. AC2 also needs page 1 to hold at least one
result and every result on both pages to carry a `listingId`. It exits 0 when AC2 passes with no leftover process, 1
otherwise, and 2 on a usage error or a refused plan.

`node --test examples/unreal/fab_toolset/fab-probe.test.mjs` checks the pure parts and the committed receipt without an
engine. `fab-driver-cli.test.mjs` checks the entry point's pure parts and its committed receipt. It also runs the CLI itself
for the dry run and for each refusal that stops before launch. `receipt-sanitize.test.mjs` checks the shared sanitiser. All
of them run as part of `node scripts/check.mjs`.

## Not covered

- [general] Signed-in tools (library, listing details, install) and sign-in itself, natively; the install path's
  keep-open lifecycle; the timeout path of `fab_driver.mjs` (stopping the editor it started with `taskkill /T /F`), which
  no native run has hit; the MCP route
  (`ModelContextProtocol` plugin), which `decodeResult` also accepts but the probe did not use; Linux and Mac; a
  source-built engine.

See [`build_matrix/README.md`](build_matrix/README.md) for whether enabling Fab with or without ToolsetRegistry breaks a C++
project build.
