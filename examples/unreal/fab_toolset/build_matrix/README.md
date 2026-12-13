# Does the Fab plugin break C++ project builds? A native build matrix

An unverified report says the FabToolset code in Fab 0.0.22 and later breaks C++ project builds on the pinned Unreal 5.8
release (`engine-version.json`). The Fab
plugin is enabled by default and has one Editor module, `Fab`. Its `Fab.Build.cs` adds `ToolsetRegistry` as a private module
dependency on every platform except Mac, and on Win64 it delay-loads `UnrealEditor-ToolsetRegistry.dll`. `Fab.uplugin` does
not declare the ToolsetRegistry plugin as a dependency. That plugin is experimental, EditorOnly, NoRedist and off by default.
Unreal Build Tool (`UEBuildTarget.ValidatePlugin`) can warn that "Plugin 'Fab' does not list plugin 'ToolsetRegistry' as a
dependency". `fab_build_matrix.mjs` checks whether this combination stops a project from building.

Status: ran 2026-12-13 on Windows: an installed Launcher engine at the pinned release (its `Build.version` names an
earlier patch and changelist than `UnrealEditor.exe` reports; the receipt records both), prebuilt Fab 0.0.23, Visual Studio 2022 (MSVC and Windows SDK
versions in the receipt), Win64 Development. **Not reproduced.** For all four plugin configurations, the Development Editor target
and the Development Game target built with Unreal Build Tool exit code 0. Each build compiled `FabMatrixProbe.cpp` and
linked `UnrealEditor-FabMatrixProbe.dll` (Editor) or `FabMatrix.exe` (Game). In each Editor build, the target receipt's
`BuildPlugins` list showed the requested plugin set. The UHT manifest showed the matching module graph: the `Fab` module
was in the graph for b, c and d, and the `ToolsetRegistry` module was in it only for b. So with ToolsetRegistry off (c and
the defaults, d), the project built with the Fab module in its graph and without ToolsetRegistry. No build logged the
undeclared-dependency warning or any other line naming Fab or ToolsetRegistry. That fits UBT not adding the private
dependencies of the prebuilt Fab module to the graph; this matrix observed it but did not trace it in UBT. In the
receipted run each build took 32 to 34 s. Details are in [`fab-build-matrix-receipt.json`](fab-build-matrix-receipt.json).

## The configurations

Each configuration gets its own fresh code project in a new OS-temp folder. The project has one Runtime module,
`module/FabMatrixProbe`, with one `.cpp` file that does not reference Fab.

| id | uproject `Plugins` block | expected in the Editor receipt's `BuildPlugins` |
| --- | --- | --- |
| a | `Fab` `Enabled:false` (control) | neither |
| b | `Fab` `Enabled:true`, `ToolsetRegistry` `Enabled:true` | Fab, ToolsetRegistry |
| c | `Fab` `Enabled:true`, `ToolsetRegistry` `Enabled:false` | Fab only |
| d | no entries (engine defaults) | Fab only |

A build counts as `built` only when all of these hold:

- Unreal Build Tool exits 0 and logs `Result: Succeeded`.
- The log has a compile line for the module `.cpp` and a link line for the binary, and the binary exists.
- For the Editor target, the receipt's `BuildPlugins` list matches the table above. So does the module list in
  `Intermediate/Build/Win64/FabMatrixEditor/FabMatrixEditor.uhtmanifest`, which shows whether the `Fab` and
  `ToolsetRegistry` modules were in the module graph.

A nonzero exit code is `failed`, which would reproduce the report. Anything else is `inconclusive`, including a timeout and a
build with no exit code at all (the process did not start, or was killed). The receipt records each build's raw exit code,
the plugin block and the sanitised action lines.

The Game receipt also lists Fab, and for b also ToolsetRegistry, in `BuildPlugins`, because the plugins are enabled.
Neither module is in the Game target's UHT manifest, since both are Editor modules.

## What this does not cover

- Fab and ToolsetRegistry are prebuilt in this engine. The matrix covers the project build: plugin resolution, the module
  graph (the Fab module is in it) and the project's compile and link. It does not compile or link Fab itself.
- Not tested:
  - a source-built engine, where Fab is compiled and the missing ToolsetRegistry binaries would matter;
  - Linux and Mac;
  - Fab 0.0.22;
  - DebugGame, Debug and Shipping configurations;
  - packaging (BuildCookRun);
  - a project module that calls into Fab;
  - loading the editor with these plugin sets.

## Rerun

From the plugin root, with no editor running. The builds run one at a time inside the
[shared owned process tree](../../engine_lock/README.md):

```powershell
pwsh -NoProfile -File examples/unreal/engine_lock/with-engine-lock.ps1 node examples/unreal/fab_toolset/build_matrix/fab_build_matrix.mjs --engine "C:/Program Files/Epic Games/UE_5.8" --logs D:/Evidence/fab-build-matrix --date 2026-12-13
```

The runner takes these options:

- `--only a,c` selects configurations.
- `--no-game` skips the Game target.
- `--keep` keeps the projects.
- `--compiler` and `--sdk` override the toolchain it discovers.
- `--receipt` writes the receipt somewhere other than this folder.

Full Build.bat output and the UBT `-Log` files are kept under `--logs`, unsanitised. Do not commit them. The runner deletes
each project and then checks that no process still names a project folder. Paths go through the shared sanitiser
(`../receipt-sanitize.mjs`). The runner refuses to write a receipt that still names this machine (home folder, user name or
host name) and exits 1 without writing it. Otherwise it exits 0 when every build left complete evidence and 1 when any build
is inconclusive. A failing build is a finding, so it does not set the exit code.

`node --test examples/unreal/fab_toolset/build_matrix/fab-build-matrix.test.mjs` checks the pure parts without an engine. It
also checks that the committed receipt has all four configurations built on both targets with exit 0, and a finding that
starts with `not reproduced`. It runs as part of `node scripts/check.mjs`.
