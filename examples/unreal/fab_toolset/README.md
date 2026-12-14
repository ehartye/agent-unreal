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
| `fab-readback-checks.mjs` | Node, file system | Project snapshots, their diff, the landing roots of each install kind, the read-back record, the rehearsal receipt facts |
| `fab_readback.py` | editor Python | Rescans the asset registry, counts landed classes, describes meshes and materials, quits |
| `fab_readback.mjs` | Node entry point | Read back what an install landed, optionally record it in the ledger |
| `fab-ledger.mjs` | Node, file system | The provenance ledger: strict parser, canonical writer, entry builder, merge |
| `fab_readback_proof.mjs` | Node runner | Native rehearsal of the read-back and ledger with engine sample content, receipt |
| `fab-audit-checks.mjs` | Node, file system and git | The licence audit: Fab content inventory, ledger coverage, git tracking, repository visibility, licence classes, copyleft scan, findings |
| `fab_audit.mjs` | Node entry point | Audit one project's Fab content for licence compliance; read-only |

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
- [general] A plan with an `InstallFabListing` call also carries `readback.before`: a snapshot of the project's `Content`
  packages, its plugins and the engine's `Marketplace` plugins, with sizes and modification times and no absolute path. The
  driver takes it after every refusal above and before it starts the editor, so nothing the install writes can be in it.
  A read-only plan has no `readback` key. `fab_readback.mjs` reads the snapshot from this output.
- [general] Editor lifecycle. The adapter quits the editor after the report and the driver waits for the exit, unless an
  `InstallFabListing` call actually handed a download to the editor (the report's `editorStaysOpen`). `--timeout`
  (default 600 s) bounds the whole run. On timeout the driver stops only the editor it started, by PID. When the editor
  stays open, the driver returns once the report is written and keeps `--logs`, since the editor still writes its log there.
  Reading back what landed, and closing the editor, is a separate step ([Read back what landed](#read-back-what-landed)).
  That path has not been run natively. The kept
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

## Read back what landed

`InstallFabListing` hands a download to the editor and returns. Its result names no landed path, and the toolset has no
install-finished signal: the status is never "installed"
(`Engine/Plugins/Fab/Source/Fab/Private/FabToolsetJson.cpp:892-893`,
`Engine/Plugins/Fab/Source/Fab/Private/FabToolset.cpp:586-590`). So `fab_readback.mjs` compares two file-system snapshots of
the project, the one the driver took before the install and one taken now, and judges the difference against the folders
Epic's own import workflows write to. It is a separate, later step, with its own editor session.

The install half of this flow is owner-run and untested: no signed-in install has been run, and how the install run is
wrapped is not settled (see the lifecycle above: under `with-engine-lock` the kept editor is not expected to outlive the
driver, which would abort the download). The commands show the intended shape.

```powershell
# 1. The install run. Include a GetFabListingDetails call for the same listing (only it reports the NoAI flags and the
#    offered licences with prices) and a SearchFabMyLibrary call that finds it (only it reports the licences you hold).
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_driver.mjs --execute `
  --engine "C:/Program Files/Epic Games/UE_5.8" --project D:/Work/MyGame/MyGame.uproject `
  --call GetFabListingDetails --args '{"listingId":"<id>"}' `
  --call SearchFabMyLibrary --args '{"keywords":"<words from the title>"}' `
  --call InstallFabListing --args '{"listingId":"<id>","assetFormat":"glb"}' --report D:/Evidence/fab-install.json

# 2. Let the download and import finish. The kept editor runs hidden: poll with
#    fab_readback.mjs ... --no-editor (file system only, nothing launched) until the state is landed, then stop the
#    editor by the editor.pid in the run output.

# 3. Read back what landed (one more editor session) and record it in the project's ledger.
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_readback.mjs `
  --project D:/Work/MyGame/MyGame.uproject --install-record D:/Evidence/fab-install.json `
  --engine "C:/Program Files/Epic Games/UE_5.8" --ledger
```

- [general] `--install-record` takes the driver's run output (it must hold exactly one `InstallFabListing` call) or one
  call record. The before snapshot comes from the run output's `readback.before`; `--before <file>` wins over it, and
  `--snapshot-only --out <file>` takes one by hand before an install made some other way.
- [general] The editor step starts only when content landed. It runs `fab_readback.py` with `-ExecCmds`, rescans the asset
  registry for the landed folders (the files were written by another session), counts each landed package's class, and
  describes static meshes with the importer's own `read_back` (`skills/unreal-import/scripts/unreal_import_native.py`) and
  materials and material instances with `examples/unreal/editor_probes/asset_probe.py`. Both are loaded from their files,
  never copied. `--no-editor` skips this step; `--logs <dir>` keeps the request, the editor's report and its log.
- [general] It refuses (exit 2, nothing launched or written) under the rules the driver applies to `--report` and `--logs`:
  `--out`, `--ledger` and `--logs` may not be the `.uproject` or any `.uproject` file, or lie inside the project's
  `Content`, `Config`, `Source` or `Plugins` folder; device, UNC and alternate-data-stream forms are refused; containment is
  judged on where the path really goes. `--out` replaces only an earlier output of `fab_readback.mjs`; `--out` may not be
  the `--ledger` or the `--before` file; the nearest existing folder above `--out` and `--logs` must be a folder,
  not a file. A flag given an empty value (`--ledger ""`, `--out ""`, `--before ""`, `--engine ""`, `--logs ""`) is
  refused, never read as absent; `--ledger` with no value at all still means `<ProjectDir>/FabLedger.json`.
- [general] A `--before` file must hold a snapshot: `null`, `false` or anything else is refused (exit 2), never read as
  "no snapshot", and so is a snapshot whose `takenAt` is later than now (it cannot be from before the install).
- [general] Write order: `--out` is staged first (its folder made, a temp file created beside it), then the ledger is
  written, then the output replaces `--out` through a rename. An `--out` the system refuses therefore leaves the ledger
  as it was.
- [general] Exit codes, the first row that applies:

  | exit | when |
  | --- | --- |
  | 2 | A usage error or a refused output or ledger (nothing on stdout); or the ledger could not be read or written after the read-back, such as a read-only file on Windows or a full disk (the file is left as it was, and the output is printed with `ledger.action: "refused"` and the error); or any other failure, such as an `--out` the system refused or an unexpected error (an `agent-unreal-fab-readback-error@1` object is printed: `{ schema, error: { code, message }, output }`, where `output` is what would have been printed, or `null`). Never a bare crash. |
  | 1 | `nothing-landed` or `not-inventoried`; or a `landed` read-back the ledger did not record (`not-recorded`, such as an `incomplete` install call). |
  | 3 | `landed` with content under `/Game`, `--no-editor` not given, and the editor facts were not read (`factsRead: false`: the editor did not start, timed out, wrote no report, refused the request or raised). The record and the ledger entry are still written: the landed paths come from the snapshots, not the editor. Read back again to get the facts. |
  | 0 | `landed` and, with `--ledger`, the install is in the ledger; the editor facts were read, or `--no-editor` was given, or nothing landed under `/Game` (a plugin). |
- [general] Run it with the install's editor closed. The read-back session needs the project to itself, and under
  `with-engine-lock` the kept install editor is not expected to outlive the driver anyway (see the lifecycle above). It
  cannot tell a finished import from a running one.

### The record

`agent-unreal-fab-readback@1`, printed on stdout with no absolute path (editor text has machine paths replaced):

```text
{ schema, listingId, assetFormat, kind, completionSignal: "none",
  snapshots: { before: { takenAt, files } | null, after: { takenAt, files } },
  state, expectedRoots: [ { root, rule, source } ], landedPaths: [ ... ], roots: [ { root, category, added, changed } ],
  added, changed, removed, classes: { <Class>: n } | null, meshes: [ <read_back record> ] | null,
  materials: [ <material facts> ] | null, factsRead: true | false, factsNotReadReason: "<why>" | null, problems: [ ... ] }
```

With `--ledger` the output is `{ schema: "agent-unreal-fab-readback-run@1", readback: <record>, ledger: { action, path,
entry | reason | error } }`, where `path` shows the project folder as `<project>`. `action` is `created`, `updated`,
`unchanged`, `not-recorded` (with `reason`) or `refused` (with `error`, a `LedgerError` message such as
`LEDGER_WRITE: FabLedger.json could not be written and is left as it was: EPERM (rename)`).

| state | means |
| --- | --- |
| `landed` | At least one added or changed file lies under a root this install writes to. A reinstall to the same paths shows as changed. |
| `nothing-landed` | Both snapshots exist and nothing attributable changed. Never final: with no completion signal, the import may still be running. Read back again later. |
| `not-inventoried` | No after snapshot; or no before snapshot and no folder whose name the install fixes holds files; or the install call started no download (`choose-file`, an engine error). |

- [general] Without a before snapshot only a generic import is attributable, because only its folder is named after the
  install's title. Its files are reported as added, with a problem saying an earlier install of the same title could not be
  told apart. Plugins, Megascans, MetaHuman and asset packs are `not-inventoried` without one.
- [general] Changes outside the install's roots are listed in `added`/`changed`/`removed` with their category (`other`
  for a non-Fab folder) and a problem, never counted as landed. For a generic import the root is exact: a file under any
  other `/Game/Fab/<Name>` is another install's, listed as `fab-generic` with a problem naming the folder, never in
  `landedPaths`, with or without a before snapshot.
- [general] A `.uplugin` directly in `Plugins/` is listed by its file, never as the bare folder: Fab never installs there,
  and the engine then searches no deeper, so no other project plugin loads
  (`Engine/Source/Runtime/Projects/Private/PluginManager.cpp:1177-1210`).
- [documented] Only `Plugins/Marketplace/<Name>/<Name>.uplugin` (or the engine's `Engine/Plugins/Marketplace/<Name>/...`)
  is a Fab plugin install: the plugin workflow moves the folder holding the `.uplugin` to `Marketplace/<its name>`
  (`Engine/Plugins/Fab/Source/Fab/Private/Workflows/PluginInstallWorkflow.cpp:186-216`). Any other plugin that changed
  (`Plugins/Own`, a deeper `Plugins/Marketplace/A/B`) is listed with category `other` and a problem, never landed.
- [documented] Folder names compare with ASCII case folding, as the engine compares package paths: `FName` is
  case-insensitive (`Engine/Source/Runtime/Core/Public/UObject/NameTypes.h:629`), lower-casing with `TChar::ToLower`,
  which changes ASCII letters only (`Engine/Source/Runtime/Core/Public/Misc/Char.h:85-91`). So files in an existing
  `Content/Fab/rock_pile` are the landing of a `Rock Pile` install, and an existing `Content/fab` is the Fab root. Paths
  are reported with their case on disk.
- [documented] File extensions match in any case. `.uasset` and `.umap` as package files; `.uplugin` as Fab's plugin
  workflow finds it (`Workflows/PluginInstallWorkflow.cpp:171-177` compares with `FString ==`, which ignores case), so
  such a plugin lands. The engine's own plugin search matches `.uplugin` exactly
  (`Engine/Source/Runtime/Projects/Private/PluginManager.cpp:1159-1162`), so a landed `Fp.UPLUGIN` gets a problem saying
  the editor will not find it.
- [documented] A generic import whose title is `Materials`, `Megascans` or `MetaHuman` lands in that shared Fab folder
  (the folder is named after the title alone, `Workflows/GenericImportWorkflow.cpp:221-224`): with or without a before
  snapshot it is `landed`, with a problem that another install's files there cannot be told apart.
- [general] A file with no package name (`Content/X/.uasset`, `Content/X/..uasset`) is left out of every snapshot and
  counted in its `skipped` list, so a stray file never makes the driver's snapshot unusable. A changed file whose landed
  path the ledger would refuse (a plugin folder named `*.uplugin`, a control character) is never attributed, with a
  problem, so a landed read-back always fits the ledger.
- [general] A before snapshot taken after the after snapshot is flagged as a problem in the record (the CLI refuses
  such a `--before` up front).
- [general] `factsRead` is `true` only when `fab_readback.py` wrote a report that was neither refused nor ended by an
  exception, and that described at least one of the landed packages it was asked about: a mesh or material whose facts
  were read, or another class counted from the registry (each asset in the report says `described`). A report that
  described none (every package missing from the registry, both describers failed to load, every load returned
  nothing) is `factsRead: false`, and the CLI exits 3. A partial description stays `true` and names the undescribed
  packages in a problem. Otherwise `factsNotReadReason` says why (`--no-editor`, the editor did not start, nothing
  landed under `/Game`).
- [general] A landed file whose name is no loadable package (`Content/A/My.Mesh.uasset`, keyed `/Game/A/My.Mesh`: `.` is
  not allowed in a package name) stays in `landedPaths` with a problem, and is not sent to the editor. `fab_readback.py`
  skips any such name on its own (listed in its report's `skipped`) and describes the rest.
- [general] Content files map to packages: `<Project>/Content/A/B.uasset` (or `.umap`) is `/Game/A/B`. Plugins are listed by
  their folder (`Plugins/Marketplace/<Name>`); engine plugins engine-relative (`Engine/Plugins/Marketplace/<Name>`).

### Landing roots

Paths under `Engine/Plugins/Fab/Source/Fab/Private/` of a UE 5.8 install (Fab 0.0.23).

| install | root | category | source |
| --- | --- | --- | --- |
| `glb`, `fbx`, `converted-files`, `gltf` | `/Game/Fab/<SanitizeFolderName(title)>` | `fab-generic` | `Workflows/GenericImportWorkflow.cpp:221-224`, `Utilities/AssetUtils.cpp:16-27`; the title is the result's (`FabToolset.cpp:1279`), cleaned by `FabToolsetJson.cpp:476-517` and trimmed with the C runtime's `iswspace` set (U+180E is trimmed, U+FEFF is not) |
| `gltf` (Megascans zip) | `/Game/Fab/Megascans/<SubType>/<Name>_<Id>/<Tier>` | `fab-megascans` | `Workflows/QuixelImportWorkflow.cpp:325` |
| `gltf` (Megascans shared materials) | `/Game/Fab/Materials` | `fab-materials` | `Workflows/QuixelImportWorkflow.cpp:143-150`, `:224` |
| `metahuman` | `/Game/Fab/MetaHuman` | `fab-metahuman` | `Workflows/MetaHumanImportWorkflow.cpp:60` |
| `unreal-engine` asset pack | `/Game/<first folder of the pack>` | `asset-pack` | `Workflows/PackImportWorkflow.cpp:36`, `:294-301` |
| `unreal-engine` code plugin | `Plugins/Marketplace/<Name>` (the toolset installs to the project) | `project-plugin` | `Workflows/PluginInstallWorkflow.cpp:42`, `:186-216`; `FabToolset.cpp:1284-1291` |
| code plugin, engine install | `Engine/Plugins/Marketplace/<Name>` | `engine-plugin` | `Workflows/PluginInstallWorkflow.cpp:34-38` |

- [documented] Only the generic import names its folder after the install
  (`Engine/Plugins/Fab/Source/Fab/Private/Workflows/GenericImportWorkflow.cpp:221-224`). A `gltf` result does not say whether it took the
  Megascans route, so all three `gltf` roots are expected. An asset pack is attributed by exclusion: any added or changed
  top-level `/Game` folder outside `/Game/Fab` counts, including anything else saved there meanwhile.

## Provenance ledger

`--ledger` records each install in a per-project JSON file, so a licence audit can later say where every Fab asset came
from. `fab-ledger.mjs` owns the format.

- [general] Location: `<ProjectDir>/FabLedger.json` by default, beside the `.uproject`: at the project root, outside
  `Saved`, `Intermediate`, `Content`, `DerivedDataCache` and `Binaries`, so it can be committed with the project. Any other
  path may be given (`--ledger <file>`); its folder must exist. A project that is deleted whole and regenerated needs a path
  outside it (see below).
- [general] Format (`agent-unreal-fab-ledger@1`): `{ "schema", "entries": [ ... ] }`, UTF-8 without a byte order mark, LF,
  2-space JSON, one trailing newline, keys in a fixed order, entries sorted by `(listingId, assetFormat)` on UTF-16 code
  units. Identical input gives a byte-identical file; an `unchanged` result writes nothing. CRLF line ends are accepted on
  read (a git checkout may produce them); a byte order mark is refused. No absolute path is stored. A number JavaScript
  cannot hold exactly (`1e400`, a 20-digit integer, a decimal with more digits than a double keeps) is refused as
  malformed, and a licence value carrying one is refused on input: a rewrite never changes a number silently.
- [general] Key: `(listingId, assetFormat)`. A repeat install updates its entry, never duplicates it; another format of the
  same listing is its own entry.
- [general] Entry fields: `listingId`, `assetFormat`, `fabUrl`, `title`, `seller`, `sellerId`, `listingType`, `licenses`,
  `entitledLicenses`, `aiTrainingForbidden`, `aiGenerated`, `engineVersion`, `distributionMethod`, `kind`,
  `firstInstalledAt`, `lastInstalledAt`, `installState`, `readbackState`, `landedPaths`, `absent`, `sources`
  (`{ <field>: { tool, at } }` for every known fact: the tool whose record supplied the value, and `at`, the
  `finishedAt` of the install it was recorded with). Timestamps name real calendar dates (`2026-02-30` is refused).
- [general] Two licence fields, because the tools report two different things under the name `licenses`:
  - `licenses` is what the listing offers: `{ source, value }` from `GetFabListingDetails` (each licence with `free` and,
    signed in, its price) or else `SearchFabListings` (name and id).
  - `entitledLicenses` is what the signed-in user holds: `{ source: "SearchFabMyLibrary", value: [<slug>, ...] }`, the
    slugs exactly as the library returns them from the user's entitlement, or `null` (named in `absent`) when no library
    record of the listing was in the run. It never comes from another tool.

  A licence audit should prefer `entitledLicenses` when it is present: an offered licence is not one you bought.
- [general] Absent means absent: a field no tool reported is `null` and named in `absent`. `aiTrainingForbidden: null` is
  "not reported", never "false". `fabUrl` is kept exactly as returned, never built or normalised.
- [general] Merge: the merged entry depends only on the set of installs recorded, never on the order or grouping in which
  they arrive (commutative, associative, idempotent; the tests try every order and grouping of five conflicting
  installs). Each fact, listing facts and the install's `engineVersion`, `distributionMethod` and `kind` alike, is the
  known value that ranks highest by its `sources` entry: the more authoritative tool first (details, then library, then
  search, then the install's display title), then the later `at`, then the value's JSON text. So a later search never
  displaces details, later details do, and a fact no later install reported is kept with its own `at`.
  `lastInstalledAt` and `installState` are the latest install's; `firstInstalledAt` is the earliest. The same instant
  written two ways (`Z`, `+00:00`) is ordered by its text, so every order still gives the same bytes.
- [general] Read-back merge: `landedPaths` is the union of every path any recorded read-back attributed to the key, and
  `readbackState` is the strongest state any of them reached (`landed`, then `nothing-landed`, then `not-inventoried`).
  So a later read-back that found nothing (the import may still be running, or the before snapshot was retaken) never
  clears landed paths, and the result does not depend on the order read-backs arrive in. `landedPaths` is provenance, not
  an inventory of what is on disk now; the latest read-back's own state is in the output's `readback.state`.
- [general] Refusals leave the file byte-identical: text that is not JSON, a byte order mark, another schema, unknown or
  missing keys, a duplicate key, an absolute or escaping landed path, a `sources` entry that is not `{ tool, at }` with a
  tool its field may come from and an `at` between `firstInstalledAt` and `lastInstalledAt`, an impossible date, an
  inexact number. A folder, and a symbolic link to nothing, are refused as a ledger path. A read or write the system
  refuses (a read-only file on Windows, a full disk) is a `LedgerError` (`LEDGER_READ`, `LEDGER_WRITE`) naming the
  system error code, with the file as it was and no temp file left. There is no lock: two processes recording into one
  ledger at once can lose an update.
- [general] A ledger path that is a symbolic link (or lies under a linked folder) is written through: the temp file goes
  beside the link's target and replaces it, so the link stays a link.
- [general] An entry is written only for an install record that handed a download to the editor (`install-started`,
  `already-in-progress`). For any other state (`choose-file`, an engine error, `incomplete`) the output says
  `not-recorded` with the reason, the file is not touched and the exit code is 1, even when the read-back found files. A
  `nothing-landed` read-back of a new key is recorded with `readbackState: "nothing-landed"` and no landed paths; a later
  `landed` read-back of the same install raises it to `landed`.

Which tool supplies which field (paths under `Engine/Plugins/Fab/Source/Fab/Private/FabToolsetJson.cpp`):

| field | `GetFabListingDetails` | `SearchFabMyLibrary` | `SearchFabListings` | `InstallFabListing` |
| --- | --- | --- | --- | --- |
| `fabUrl` | `:1064-1067`, when non-empty | `:1099-1102`, when non-empty | `:383-386`, when non-empty | - |
| `title`, `seller`, `listingType` | `:1017-1019` | `:1094-1096` | `:368-370` | `title` only, the display title (`:890`, `:917`) |
| `sellerId` | - | `:1104-1108`, when non-empty | `:373-376`, when non-empty | - |
| `licenses` (offered) | `[{ name, licenseId, free, price? }]` (`:232-252`) | - | `[{ name, licenseId }]` (`:206-224`) | - |
| `entitledLicenses` (held) | - | slug strings of the entitlement (`:1109`; `FabCatalogParser.cpp:747-756`) | - | - |
| `aiTrainingForbidden`, `aiGenerated` | always sent (`:1076-1077`) | - | - | - |
| `engineVersion`, `kind` | - | - | - | result (`:886-889`, `:896-897`) or arguments |

- [documented] The NoAI flags come only from `GetFabListingDetails`
  (`Engine/Plugins/Fab/Source/Fab/Private/FabToolsetJson.cpp:1076-1077`); a search or library item that carries such a
  key is not taken. Put a details call for the same listing in the
  install run (as in the example above); `--ledger` passes every record of the run to the ledger. Without it the flags stay
  `null`. Likewise `entitledLicenses` needs a `SearchFabMyLibrary` call whose results include the listing.
- [general] For the licence audit, reuse the parser instead of reading the JSON by hand: `parseLedger(text)` (pure) or
  `readLedger(path)` from `fab-ledger.mjs` return the canonical entries or throw `LedgerError` with a reason.
  `fab_audit.mjs` does that; see [Licence audit](#licence-audit).

### Regenerated projects

The importer has no protected-output mechanism. Its outputs and receipts under `Saved/` and `Content/Generated/` are lost
when a project is deleted and regenerated, and it advises a persistent project beside the repository instead
([`skills/unreal-import/references/unreal-import-regenerated-projects.md`](../../../skills/unreal-import/references/unreal-import-regenerated-projects.md),
first two points). The ledger does not change that; it only keeps itself out of the way:

- [general] The default file sits at the project root, outside `Saved`, `Intermediate`, `DerivedDataCache` and
  `Binaries`, so it survives a clean of those folders and can be tracked by git with the project. It does not survive a
  regeneration that deletes the whole project, as the importer's reference describes: there, pass `--ledger <path outside
  the project>`.
- [general] It holds no absolute path, so it stays valid when the project moves or is recreated elsewhere.
- [general] A caller-given `--ledger` path outside the project, for example beside the repository, survives the project
  being deleted and recreated; the next install of the same key updates it.
- [general] An unrecognised or malformed file at the ledger path is refused, never overwritten.

### Native rehearsal, without Fab

`fab_readback_proof.mjs` rehearses the read-back and the ledger on a real editor without signing in, calling Fab or
downloading anything. It writes a scratch project in OS temp with `PythonScriptPlugin` and `EditorScriptingUtilities`, builds a
synthetic driver run output (a `GetFabListingDetails` and `InstallFabListing` pair with a placeholder listing id and invented
results, made with the driver's own `buildStampedPlan`, `readbackBefore` and `runRecords`), and takes the before snapshot. A
setup editor session then duplicates engine-shipped content (`/Engine/BasicShapes/Cube`, `BasicShapeMaterial`,
`BasicShapeMaterial_Inst`) into `/Game/Fab/ReadbackRehearsal` and saves it, standing in for the install's import. Then it runs
`fab_readback.mjs --ledger` (editor session 2), the same read-back again with `--no-editor`, and a read-back whose `--before`
is a snapshot of now, once into the same ledger and once into a fresh one. Every section of [`fab-readback-receipt.json`](fab-readback-receipt.json) that describes what landed says
"rehearsal: engine sample content placed by script, not a Fab install".

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_readback_proof.mjs --engine "C:/Program Files/Epic Games/UE_5.8" --date 2026-12-13
```

The committed receipt came from this command with `--logs <dir>` added, to keep the raw run file, outputs, ledgers and
editor logs (not committed). The first run exited 1: a Slate tick re-entered while the setup script duplicated assets and
started the work twice, so the cube was not recorded as created. The setup script now ignores a re-entered tick. The
receipt was regenerated in one run after the read-back gained `factsRead`, the ledger gained `entitledLicenses` and the
read-back merge rule changed, and once more after `sources` gained `at` (the receipt shows each source's tool and whether
its `at` is the install's own time, never a timestamp). The receipt's `engine.buildVersion` (from
`Engine/Build/Build.version`) names a patch one lower than both editors report, with the same changelist; we infer that it
is one build from the matching changelist, without checking the binaries (`engine.buildVersionNote`).

- [tested] Read-back in a separate editor session: state `landed`, exit 0, `factsRead: true`, the three packages as
  `landedPaths` under the expected `/Game/Fab/ReadbackRehearsal`, classes `StaticMesh`, `Material` and
  `MaterialInstanceConstant` one each, no problems. The before snapshot came from the run file's `readback.before`
  (`landed.readback`).
- [tested] The mesh facts are the importer's `read_back` record with every field readable (Nanite, UV precision, CPU
  access, collision, material slots, vertex colours, UV channels, vertex count, bounds), and the material facts are
  `asset_probe.py`'s (`blend_mode`, `shading_model`, `two_sided`, usage flags; an instance's `parent` and scalar
  parameters). Both modules were loaded from their files (`landed.readback.meshes`, `.materials`, `landed.editorReport`).
- [tested] The CLI wrote the ledger in a real second editor session: an entry with every current field, created with
  `readbackState: "landed"` and the three landed paths. The repeat said `unchanged` and left the file byte-identical
  (`landed.ledger`, `repeat`). The listing facts in it (`fabUrl`, the NoAI flags, `licenses`) were copied from the
  rehearsal's synthetic `GetFabListingDetails` payload, so the rehearsal shows only that they pass through the CLI; how
  each is chosen and kept is covered by unit tests over synthetic payloads (`fab-ledger.test.mjs`), not by an engine's
  answer.
- [tested] The same install read back with before equal to after, into the same ledger: state `nothing-landed`, exit 1,
  ledger `unchanged` and byte-identical, the entry still `landed` with its three paths (`rereadIntoSameLedger`).
- [tested] With before equal to after into a fresh ledger: state `nothing-landed`, exit 1, no classes read
  (`factsRead: false`), and a ledger entry with `readbackState: "nothing-landed"` and no landed paths (`nothingLanded`).
- [tested] Embedded Python 3.11.8 in both sessions. The scratch project was deleted and no process naming it, and no
  `UnrealEditor` process, was left (`cleanup`).
- [general] Not shown by the rehearsal: Fab's own import (folder naming from a real title, Megascans, MetaHuman, asset
  packs, plugins), timing against a running download, and a signed-in `GetFabListingDetails`. A read-back of a real
  signed-in install is the owner's to run.

## Licence audit

`fab_audit.mjs` reads a project and its ledger and reports, per Fab listing, under which licence the content is held,
whether git tracks it and whether the repository is public. It flags the combinations that need a decision. It is a
checklist, not legal advice: it cites Epic's documents and leaves the reading of them to you.

```sh
node examples/unreal/fab_toolset/fab_audit.mjs --project <dir | path/to/X.uproject> [--ledger <path>] \
  [--visibility public|private|detect] [--credits <path>]
```

- [general] `--project` is a folder holding exactly one `.uproject`, or the `.uproject` itself. `--ledger` defaults to
  `<ProjectDir>/FabLedger.json`. `--credits` defaults to the first of `CREDITS.md`, `CREDITS.txt`, `CREDITS`,
  `ATTRIBUTION.md`, `ATTRIBUTION.txt` at the project root (any case).
- [general] It prints one JSON document (`agent-unreal-fab-audit@1`) to stdout and a one-line summary to stderr. It writes
  nothing anywhere. The output holds no absolute path: the project is named by its folder name, the ledger and credits
  files by their project-relative name, or by their file name when they are outside the project. Text that comes from input
  data (ledger titles and licence names, copyleft markers read from files) has any absolute path replaced by `<project>` or
  `<path>`. Refusals on stderr name only a flag or a file name, never the path given.
- [general] Exit codes: `0` no error finding (warnings and info allowed); `1` at least one error finding; `2` a usage error
  or refusal, with nothing on stdout. Refusals are an unknown or repeated argument, a flag without a value or with an empty
  one, a missing project, a folder with no `.uproject` or several, a `--visibility` other than the three values, a
  `--ledger` that is a folder or not a file, a `--credits` that is not a file, and an unexpected failure.
- [general] Output fields: `project`, `uproject`, `ledger` (`location` `project` or `outside-project`, `name`, `exists`,
  `entries`, `error`), `git` (`state` `tracked`, `not-a-checkout` or `unavailable`), `visibility`, `credits.file`, `content`
  (one row per root: `root`, `category`, `files`, `trackedFiles`, `untrackedFiles`, `indexOnlyFiles`, the ledger `entries`
  covering it),
  `entries` (per ledger entry: `key` `listingId:assetFormat`, `title`, `licence`, `aiTrainingForbidden`, `present`,
  `files`, `trackedFiles`), `copyleft`, `findings` (sorted by severity, then code, then subject), `summary`, `exitCode`.
  Tracked counts are `null` when git could not be run.

### What counts as Fab content

- [general] Every file of any extension under `Content/<fab>`, grouped by the landing roots of
  [Landing roots](#landing-roots) (`/Game/Fab/<Name>`, `/Game/Fab/Megascans`, `/Game/Fab/Materials`,
  `/Game/Fab/MetaHuman`; a file directly in `Content/Fab` groups under `/Game/Fab`). `Content/A/B.ext` is the package
  `/Game/A/B`.
- [general] Every file under `Plugins/<marketplace>/<X>/`, grouped by `Plugins/Marketplace/<X>`.
- [general] Each ledger landed path outside those two, inspected where it points: `/Game/X` is the folder `Content/X` or
  the file `Content/X.uasset` or `.umap`; `Plugins/...` is that folder. An asset pack outside `/Game/Fab` is therefore only
  seen through the ledger. `Engine/Plugins/...` is outside the project and not inspected.
- [general] Folder names compare with ASCII case folding, as the engine compares package paths, so `Content/fab` is the Fab
  root too. The disk walk does not follow links or junctions, and skips any `.git` entry.
- [general] The git index fills what the walk cannot see. Every path `git ls-files` lists under the same roots, matched by
  the same rules, is added when the walk did not find it, and counted in `indexOnlyFiles`. This covers a folder that is a
  junction or link, a file deleted from disk but still staged, a sparse checkout, and a name whose non-ASCII case differs
  on disk (ASCII folding keeps `Ä` and `ä` apart). Such files are tracked by definition. A landed path that only the index
  holds is not reported absent.
- [general] Git for Windows indexes the files under a junction as ordinary files, so they appear one by one. Where git
  stores a link itself (a symbolic link with `core.symlinks`), the link is one index entry, keyed like a file
  (`Content/Fab/Rock` is `/Game/Fab/Rock`). No landed path of a file covers it, so it is reported as unledgered tracked
  content.
- [general] A file is covered by a ledger entry when its package path (or plugin path) equals one of the entry's landed
  paths or lies under it. Coverage is one way: a landed path under the file does not count. The shared
  `/Game/Fab/Materials` folder of Megascans is covered only where an entry lists it.

### Git and visibility

- [general] Tracked means listed by `git ls-files` run in the project folder (which may be a subfolder of the repository),
  so staged files count. Paths are listed with `--full-name` and the folder's `git rev-parse --show-prefix` is stripped.
  Outside a work tree nothing is tracked (`NOT_A_CHECKOUT`). When git cannot be run or fails (for example on a corrupt
  index), tracking is unknown (`GIT_UNAVAILABLE`) and no finding that depends on it is raised. `FAB_TRACKING_UNDECIDED`
  says what could not be decided instead.
- [general] Git runs without the variables `git rev-parse --local-env-vars` names (`GIT_DIR`, `GIT_WORK_TREE`,
  `GIT_INDEX_FILE`, `GIT_PREFIX`, `GIT_COMMON_DIR` and the rest), so a hook that exports `GIT_DIR` (as in a linked
  worktree) does not change which repository or paths git reports. Messages are forced to English (`LC_ALL=C`).
- [general] Visibility is `{ value, method, detail }`, value `public`, `private`, `internal` or `unknown`:
  - `declared`: `--visibility public` or `private`, taken as given; nothing is detected.
  - `detect` (the default): not a checkout, or no remote whose host is exactly `github.com` (`https://github.com/...`,
    `git@github.com:...`, `ssh://git@github.com/...`), gives `unknown` without running anything else.
  - `gh`: with a `github.com` remote, `gh repo view --json visibility` in the project folder (15 s timeout, no prompts).
    `PUBLIC`, `PRIVATE` and `INTERNAL` map to their values. No `gh`, a failure or a timeout gives `unknown` with a
    one-line reason. This is the audit's only network use.
- [general] `internal` and `unknown` are both undecided for the public-repository rule. Pass `--visibility` to decide.

### Licence classes

| class | from entitlement slugs (held) | from offered display names | group |
| --- | --- | --- | --- |
| `standard` | `personal`, `professional` | `Personal`, `Professional` | restricted |
| `legacy` | `legacy-uem` | - | restricted |
| `reference-only` | `uefn-reference-only` | - | restricted |
| `cc-by` | `cc-by` | `CC-BY` | permissive |
| `cc0` | `cc-0` | `CC0` | permissive |
| `unknown` | any other slug | any other name, or a mix of classes | - |

- [documented] The slugs are the Fab toolset's own (`Engine/Plugins/Fab/Source/Fab/Private/FabToolset.cpp:398`, `:543`).
  `FabCatalogTypes.h:184` in the same folder names the display names `Personal`, `Professional` and `CC-BY`; `CC0` is the
  audit's own mapping for the CC0 licence.
- [general] Basis `entitled`, preferred: the ledger's `entitledLicenses` (what you hold) holds at least one slug. Any
  `cc-0` gives `cc0`; else any `cc-by` gives `cc-by`, since a CC BY licence lets you share under it; else any unknown slug
  gives `unknown`; else the restricted class, citing `legacy` before `standard` before `reference-only`.
- [general] Basis `offered`: no entitlement is recorded, so the listing's offered `licenses` are used. Names compare
  case-insensitively, ignoring spaces, hyphens and underscores. The class is decided only when every offered licence is in
  one class (all restricted kinds count as one family). A mix, such as Personal and CC-BY, or a name the audit does not know,
  is `unknown`: which licence you hold is not recorded. Run `SearchFabMyLibrary` in the install run.
- [general] Basis `none`: the entry records no licence, so the class is `unknown`.

### Findings

| code | severity | when |
| --- | --- | --- |
| `FAB_RESTRICTED_PUBLIC` | error | restricted content, at least one covered file tracked, visibility `public` |
| `FAB_UNDECIDED_PUBLIC` | error | tracked files in a public repository whose licence is undecided: unledgered files, or an entry of class `unknown` |
| `FAB_CCBY_UNATTRIBUTED` | error when tracked in a public repository, else warning | a `cc-by` entry no credits line attributes |
| `LEDGER_UNREADABLE` | error | the ledger is malformed or cannot be read; the audit continues with every file unledgered |
| `FAB_VISIBILITY_UNDECIDED` | warning | tracked restricted, unknown or unledgered content and visibility `unknown` or `internal` |
| `FAB_UNLEDGERED` | warning | per root, files covered by no ledger entry (provenance unknown) |
| `FAB_LICENCE_UNKNOWN` | warning | per entry of class `unknown`, with its basis and why |
| `FAB_NOAI` | warning | `aiTrainingForbidden` is `true` |
| `FAB_COPYLEFT` | warning | a copyleft file in a project that holds restricted, unknown or unledgered Fab content |
| `GIT_UNAVAILABLE` | warning | git could not be run or could not read the checkout |
| `FAB_TRACKING_UNDECIDED` | warning | git unavailable, the project holds restricted, unknown or unledgered Fab content, and visibility is not `private` |
| `FAB_NOAI_UNKNOWN` | info | `aiTrainingForbidden` is `null`: not reported, which is not the same as `false` |
| `LEDGER_MISSING` | info | no ledger file |
| `LEDGER_PATH_ABSENT` | info | a landed path with nothing on disk or in the git index |
| `LEDGER_OUTSIDE_PROJECT` | info | an `Engine/Plugins/...` landed path, not inspected |
| `NOT_A_CHECKOUT` | info | the project is not in a git work tree |
| `FAB_SUBMODULE` | info | a submodule at, in or containing a Fab root or a ledger landed path: its files count as untracked here; audit its repository separately |

- [general] Licence findings are raised only for entries whose content is in the project. An entry with nothing on disk or in the git index
  gets `LEDGER_PATH_ABSENT` and nothing else.
- [documented] `FAB_RESTRICTED_PUBLIC`: Fab EULA section 5(a) limits sharing Content on its own to collaborators, for
  example through a private repository. A public repository makes it available to anyone, so the audit treats it as
  beyond that limit; it does not claim the EULA names public repositories. Legacy content cites the Epic Content License, section 4.
  Reference-only content cites Fab EULA section 2(d)(i), access as a reference asset only, together with section 5(a).
- [documented] `FAB_NOAI`: the Fab EULA bars using such content as datasets, development or training inputs for Generative
  AI Programs (section 6, General Restrictions (vii); the term is defined in section 16(l)). The Fab Terms of Service,
  section 3.4, also bar using the Services to train machine learning.
- [documented] `FAB_COPYLEFT` cites Fab EULA section 6(a) and asks you to check the file against it; the audit does not
  interpret that section.

### Attribution (CC BY)

- [general] An entry is attributed when some line of the credits file contains its `listingId` verbatim. No credits file
  means every `cc-by` entry is unattributed.
- [documented] Write that line to carry the title, the creator, "CC BY 4.0" with a link to the licence, and the listing's
  `fabUrl`, as CC BY 4.0 section 3(a)(1) asks. The audit checks only the `listingId`.

### Copyleft detection and its limits

- [general] The audit walks the whole project without following links. It skips the top-level `Saved`, `Intermediate`,
  `Binaries` and `DerivedDataCache` folders and every `.git` and `node_modules` folder.
- [general] Licence files are files named `LICENSE*`, `LICENCE*` or `COPYING*` (for example `COPYING.LESSER`,
  `LICENSE.txt`, `LICENSE-GPL`). The audit reads up to 64 KiB of each and flags a GNU GPL, LGPL or AGPL title,
  `Attribution-ShareAlike`, or `CC BY-SA`.
- [general] SPDX: files ending `.h .hpp .c .cc .cpp .cs .py .js .mjs .ts .uplugin .ini .md .txt`, at most 1 MiB. The audit
  reads the first 8 KiB and flags an `SPDX-License-Identifier:` whose expression names a `GPL-`, `LGPL-`, `AGPL-` or
  `CC-BY-SA-` identifier. The expression is reported as written.
- [general] Limits: binary assets are not read. Dependencies outside the project tree are not seen. An expression with
  `OR` is reported, not resolved. Whether dynamic linking keeps an LGPL library apart from the content is not decided.
  A licence file that only mentions the GPL (the MPL-2.0 text does) is flagged too: read the file. REUSE-style
  `LICENSES/<id>.txt` names are not licence-file names here, so those files are found only through SPDX tags.

### What the audit does not decide

- [general] It does not decide whether a use is allowed. It does not read the licence text, check the conditions that
  separate the Personal and Professional tiers, or check what a build or package ships. History is out of scope: content once
  committed and later removed is still in the repository. Only the `listingId` of a credits line is checked, as a substring
  of the line.
- [general] Tracking is read from the index. Content removed with `git rm --cached` but still in `HEAD` or older commits is
  not seen. Content in a submodule or nested checkout counts as untracked: the outer repository holds only a gitlink, and the
  inner repository's visibility may differ. Gitlinks (mode 160000 in `git ls-files --stage`) are never taken as files; a
  submodule that touches Fab content is named in a `FAB_SUBMODULE` info finding.
- [general] Visibility detection recognises `github.com` remotes only; `ssh.github.com` (SSH over port 443) and other hosts
  give `unknown`. With several remotes, `gh` reports its default repository, which may not be the one you push to: pass
  `--visibility` when that matters.
- [general] It trusts the ledger. Content imported by hand, or installed without `--ledger`, shows only as unledgered.

### Citations

- Fab Standard License (EULA): https://www.fab.com/eula
- Fab Terms of Service: https://www.fab.com/terms-of-service
- Epic Content License (legacy Unreal Engine Marketplace): https://www.unrealengine.com/en-US/eula/content
- Licenses and pricing in Fab: https://dev.epicgames.com/documentation/en-us/fab/licenses-and-pricing-in-fab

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
for the dry run, for each refusal that stops before launch, and with a stand-in engine whose editor cannot start, to show the
before snapshot in the output of an install plan and not of a read-only one. `fab-readback.test.mjs` covers the snapshots,
roots and states, the read-back CLI with `--no-editor` end to end into the ledger (a driver run built by the CLI's own
functions, placeholder files landing, a repeat that leaves the ledger byte-identical), its refusals, `fab_readback.py` under
the system Python against a stand-in `unreal` module, and the committed rehearsal receipt. `fab-ledger.test.mjs` covers the
ledger format, merge and refusals. `fab-audit.test.mjs` runs the licence audit on synthetic projects in throwaway git
repositories (placeholder files, ledgers built by `fab-ledger.mjs`, copyleft markers written at run time) through the CLI and
its exported functions; it never asks `gh` about a real repository. `fab-ac3.test.mjs` covers the AC3 orchestrator's pre-flight
refusals, `--rehearsal` / `not-signed-in` exit 1, non-ok install stops, polling + editor close + read-back + ledger + audit
happy path, receipt sanitisation and the committed rehearsal receipt. `receipt-sanitize.test.mjs` checks the shared sanitiser. All of them run as part of
`node scripts/check.mjs`.

## Owner-run AC3 workflow

`fab_ac3.mjs` is the single-command runner for the signed-in AC3 evidence run (library search, explicit install, read-back,
provenance ledger and licence-compliance audit) and its unauthenticated `--rehearsal`. Wrapping `fab_ac3.mjs` as the one
command inside `with-engine-lock.ps1` keeps the shared Job alive while Step 2's kept editor finishes downloading and Step 3
polls `fab_readback.mjs --no-editor`, then closes that editor before Step 4's editor read-back and Step 5's audit.

### Unauthenticated rehearsal

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_ac3.mjs `
  --engine "C:/Program Files/Epic Games/UE_5.8" `
  --project "<temp-dir>/Ac3Rehearsal.uproject" `
  --out "<temp-evidence-dir>" `
  --receipt examples/unreal/fab_toolset/fab-ac3-rehearsal-receipt.json `
  --rehearsal
```

- [general] `--rehearsal` runs Step 1 (`SearchFabMyLibrary`) only and never installs. When the editor is not signed in, it
  classifies `not-signed-in` as itself, writes a sanitised ASCII receipt (`agent-unreal-fab-ac3@1`, `status: "not-signed-in"`),
  prints sign-in instructions (`Fab.Login` / Fab tab) to stderr and exits `1`.
- [tested] Rehearsed on UE 5.8 (`fab-ac3-rehearsal-receipt.json`): `SearchFabMyLibrary` ran through `FabToolset.FabToolset`,
  returned `not-signed-in` with exit `1`, and left zero surviving `UnrealEditor` processes after cleanup.

### Signed-in owner run

Sign in to Fab inside Unreal Editor first (`Fab.Login` or the Fab tab), close the editor, and run one command against a
scratch UE 5.8 project whose `.uproject` enables `PythonScriptPlugin`, `ToolsetRegistry` and `Fab` (with `--out` outside the
project folder):

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/fab_ac3.mjs `
  --engine "C:/Program Files/Epic Games/UE_5.8" `
  --project "<path/to/Scratch.uproject>" `
  --out "<evidence-dir-outside-project>" `
  --listing-id "<free-listing-uuid>" `
  --asset-format glb `
  --visibility private `
  --poll-seconds 300
```

- [general] For `unreal-engine` listings, also pass `--engine-version UE_5.8 --distribution-method asset_pack` (or
  `code_plugin`). Optional `--title`, `--file-id`, `--library-keywords`, `--ledger` and `--credits` are forwarded to the
  underlying steps.
- [general] Flow: pre-flight (refuses exit `2` on invalid flags, `--out`/`--receipt` inside the project folder, missing
  project plugins or missing engine) -> Step 1 `SearchFabMyLibrary` (stops exit `1` on `not-signed-in` or error) -> Step 2
  `GetFabListingDetails` + `SearchFabMyLibrary` + `InstallFabListing` (stops exit `1` on `choose-file`, `not-owned`,
  `eula-not-accepted`, `already-in-progress` or error) -> Step 3 polls `fab_readback.mjs --no-editor` until `landed` and
  unchanged for `--settle-seconds` (default 10 s), then closes the kept editor -> Step 4 `fab_readback.mjs --ledger` ->
  Step 5 `fab_audit.mjs`.
- [general] Raw reports and editor logs stay in `--out` (do not commit them). The sanitised ASCII receipt
  (`--receipt`, default `<out>/fab-ac3-receipt.json`) strips machine paths and refuses to write if any seller-written string
  or machine term leaks into it.
- [tested] **Loopback MCP route (`--mcp http://127.0.0.1:8000/mcp`):** On a Windows SSH / Session 0 host where a spawned
  headless editor cannot read the desktop user's EOS keychain (`Result: 2147483647` / `EOS_UnexpectedError`) or open a
  browser on the interactive desktop, start a signed-in desktop editor with
  `-ModelContextProtocolStartServer` (Epic's default port is `8000`; override with `-ModelContextProtocolPort=<N>`) and
  pass `--mcp http://127.0.0.1:8000/mcp` to `fab_driver.mjs --execute` or `fab_ac3.mjs`. Only loopback HTTP URLs
  (`127.0.0.1`, `localhost`, `[::1]`) with an explicit port are accepted; `fab-mcp.test.mjs` covers URL refusal,
  `Mcp-Session-Id` handshake, tool search, cursor chaining, SSE framing, `AssetTools` save-flushing and CLI `--mcp`
  execution against a loopback mock server.
- [tested] **Dirty-in-memory generic import (`GenericAssetImporter.cpp:144`):** `FFabGenericImporter::ImportAsset` sets
  `UAssetImportTask::bSave = false`, leaving imported `/Game/Fab/<Title>` assets dirty in editor memory until saved via
  `editor_toolset.toolsets.asset.AssetTools.save_assets` over MCP (passing only the newly imported `/Game/Fab/...`
  paths, never `[]`) or Python `EditorAssetLibrary`. In `--mcp` mode, `fab_ac3.mjs` Step 3 polls `AssetTools.find_assets`
  under `/Game/Fab` and calls `save_assets` on stabilized new paths so `Content/Fab/.../*.uasset` flushes to disk before
  `fab_readback.mjs` and `fab_audit.mjs`.
- [tested] **Signed-in AC3 pass (`fab-ac3-receipt.json`, `fab-ac3-asset-pack-receipt.json`, 2026-12-14):** Ran end-to-end
  over `http://127.0.0.1:8000/mcp` (`SearchFabMyLibrary`, `GetFabListingDetails`, `InstallFabListing` `glb`
  `handed-to-editor` + MCP `AssetTools.save_assets` flush of 11 `/Game/Fab` assets + `fab_readback` `factsRead: true` +
  `FabLedger.json` + `fab_audit` exit `0`, plus UE 5.8 `asset_pack` landing 401 assets and triggering `warning:FAB_NOAI`).

## Not covered

- [general] Unexercised `InstallFabListing` error branches (`choose-file`, `not-owned`, `eula-not-accepted`,
  `already-in-progress`) natively; the Python-route keep-open install editor lifecycle; the timeout path of
  `fab_driver.mjs` (stopping the editor it started with `taskkill /T /F`), which no native run has hit; Linux and Mac; a
  source-built engine; and `fab_audit.mjs`'s `gh` visibility lookup against a real remote repository.

See [`build_matrix/README.md`](build_matrix/README.md) for whether enabling Fab with or without ToolsetRegistry breaks a C++
project build.
