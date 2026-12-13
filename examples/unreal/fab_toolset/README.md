# Fab toolset driver

A scripted driver for Epic's Fab toolset (`FabToolset.FabToolset`, six tools: search listings, search sellers, listing
details, my library, install, sign in). Node does the planning and the judging. A Python adapter that runs inside the
Unreal editor does the calling. The native probe in this folder uses the driver for read-only, unauthenticated listing
searches only.

Status: ran 2026-12-13 on Windows, installed Launcher engine at the pinned release, prebuilt Fab 0.0.23 (versions and
changelist in the receipt). **AC2 passed** (an unauthenticated search through the toolset works and pages) on all three
runs. `FabToolset.FabToolset` was registered, and
the engine reported all six tools at runtime. Page 1 of an anonymous `SearchFabListings` returned 3 results and a
`nextCursor`. Page 2 sent exactly that cursor and returned 3 different results. Both calls finished in under a second.
Details are in [`fab-toolset-probe-receipt.json`](fab-toolset-probe-receipt.json).

## The split

| file | side | job |
| --- | --- | --- |
| `fab-driver-checks.mjs` | Node, pure | Tool catalogue, argument validation, `planCalls` (dry run by default), result decoding, `classify`, `makeRecord`, `summarizeSearchPage` |
| `fab-probe-checks.mjs` | Node, pure | Probe allowlist, the plan document with its validation stamp, launch arguments, cursor-chain proof, receipt builder and sanitiser |
| `fab_driver.py` | editor Python | Refuses a bad plan, calls each tool, records the raw results |
| `fab_probe.mjs` | Node runner | Scratch project, editor launch, cleanup, receipt |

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
- [tested] With the probe's `-RenderOffScreen -unattended` launch, the toolset was registered 3 s after `-ExecCmds` ran the
  script, when the driver first reads the registry. Each search completed in about 0.5 s (receipt, 2026-12-13).

### What the Python adapter refuses

`fab_driver.py` reads the plan from `FAB_DRIVER_PLAN` and writes its report to `FAB_DRIVER_REPORT`. It runs nothing when any
of these is true:

- [general] the plan is a dry run, or does not say `dryRun: false`;
- [general] the plan lacks the Node validation stamp (`validation.by` = `fab-driver-checks.mjs#planCalls`, `ok: true`,
  `refused: 0`);
- [general] the calls no longer match the stamp's sha256 digest;
- [general] a call names a tool outside the plan's `allowedTools`;
- [general] an `InstallFabListing` call has no explicit `listingId` and `assetFormat`.

The Node checks already enforce each of these rules. The adapter repeats them in case someone edits a plan by hand.

On 2026-12-13, a one-off check that is not committed gave the adapter a dry-run plan inside the editor. The adapter wrote
`refused`, sent no call and quit the editor.

A step may carry `cursorFrom: <earlier step>`. The adapter then passes that step's decoded `nextCursor` as this step's
`cursor`. If the earlier step returned no cursor, the step is not sent, because without a cursor it would repeat page 1
and still look like a success. The step is recorded as skipped (`not-run`).

The report holds each call's raw `{ tool, args, complete, error, value, startedAt, finishedAt }` and some context:
`isToolsetRegistered`, the toolset's tool names as the registry reports them, the engine version, and the editor's
embedded Python version (`sys.version`). The editor runs its own interpreter, separate from any system Python. Node
classifies the raw results with `makeRecord`.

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
engine. It runs as part of `node scripts/check.mjs`.

## Not covered

- [general] Signed-in tools (library, listing details, install) and sign-in itself; the MCP route
  (`ModelContextProtocol` plugin), which `decodeResult` also accepts but the probe did not use; Linux and Mac; a
  source-built engine.

See [`build_matrix/README.md`](build_matrix/README.md) for whether enabling Fab with or without ToolsetRegistry breaks a C++
project build.
