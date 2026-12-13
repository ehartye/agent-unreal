# Fab delivery, settings and C++ build diagnosis

This reference covers how Fab delivers each content type to disk, Megascans and format settings, the local cache and console commands, Launcher Fab Library, Quixel Bridge status, and the UE 5.8 C++ build-break diagnosis.

## Delivery routes and landing paths

- [documented] **Code plugins (`distributionMethod: "code_plugin"`):** `FPluginInstallWorkflow` downloads via BuildPatchServices to either the project's `Plugins/Marketplace/<Name>/` (`bInstallToEngine = false`) or the engine's `Engine/Plugins/Marketplace/<Name>/` (`bInstallToEngine = true`), then mounts the plugin and shows a restart prompt (`Engine/Plugins/Fab/Source/Fab/Private/Workflows/PluginInstallWorkflow.cpp:34-43, 68-96, 111-120`).
- [documented] `InstallFabListing` always passes `bInstallToEngine = false` so agent installs land in the project's `Plugins/Marketplace/` directory rather than mutating the shared engine install (`Engine/Plugins/Fab/Source/Fab/Private/FabToolset.cpp:1284-1292`).
- [general] Code-plugin C++ implications: a project plugin does not activate until the editor restarts, and a hidden `-RenderOffScreen` editor cannot click the restart notification. Community reports note that C++ plugins rarely auto-upgrade across major/minor engine versions and may require recompilation or a compatible version from the seller.
- [documented] **Unreal Engine asset packs (`distributionMethod: "asset_pack"`):** `FPackImportWorkflow` downloads a BuildPatchServices manifest directly into `FPaths::ProjectDir()` (not restricted to `/Game/Fab`) and prompts if imported assets depend on disabled plugins (`Engine/Plugins/Fab/Source/Fab/Private/Workflows/PackImportWorkflow.cpp:36-38, 68-99`).
- [documented] **GLB, glTF, FBX and converted-files:** `FGenericImportWorkflow` downloads to `<CacheLocation>/<AssetId>`, extracts `.zip` archives (`.rar` is unsupported and triggers a manual-extract dialog), sanitizes the title and imports via Interchange into `/Game/Fab/<sanitized title>` (`Engine/Plugins/Fab/Source/Fab/Private/Workflows/GenericImportWorkflow.cpp:33, 60-97, 219-245`).
- [documented] **Megascans glTF zips:** When `assetFormat` is `gltf` and the download is a `.zip`, `InstallFabListing` checks listing detail to detect Quixel/Megascans and routes to `FQuixelImportWorkflow`, which downloads to `<CacheLocation>/<AssetId>` and uses `UInterchangeMegascansPipeline` (`FabToolset.cpp:1316-1352`, `Workflows/QuixelImportWorkflow.cpp:28-30, 83`).
- [documented] **MetaHuman (`assetFormat: "metahuman"`):** `FMetaHumanImportWorkflow` downloads to `<CacheLocation>/<AssetId>` and imports files via `IAssetTools::Get().ImportAssets(ImportFiles, "/Game/Fab/MetaHuman")` (`Engine/Plugins/Fab/Source/Fab/Private/Workflows/MetaHumanImportWorkflow.cpp:31, 58-68`). For scripting MetaHuman Character presets, cloud auto-rigging and `build_meta_human`, hand off to `unreal-metahuman`.

## Megascans settings, DefaultFab.ini and preferred format

- [documented] **Megascans quality tier:** `UFabSettings::PreferredQualityTier` defaults to `Medium` and accepts `Low`, `Medium`, `High` or `Raw` (`Engine/Plugins/Fab/Source/Fab/Private/FabSettings.h:36-42, 87`).
- [documented] **Megascans material parents (`DefaultFab.ini`):** `UMegascansMaterialParentSettings` (`UCLASS(Config=Fab, meta=(DisplayName="Fab Megascans"))`) maps each `EMegascanMaterialType` (`Base`, `BaseMasked`, `BaseFuzz`, `BaseTransmission`, `Glass`, `Surface`, `SurfaceMasked`, `SurfaceFuzz`, `SurfaceTransmission`, `Fabric`, `FabricMasked`, `Decal`, `Plant`, `PlantBillboard`) to a `StandardMaterial` and `VTMaterial` pair (`Engine/Plugins/Fab/Source/Fab/Private/Pipelines/InterchangeMegascansPipeline.h:51-102`). Shipped defaults live in `Engine/Plugins/Fab/Config/DefaultFab.ini:1-2` under `[/Script/Fab.MegascansMaterialParentSettings]`.
- [documented] **Preferred default format:** `UFabSettings::PreferredDefaultFormat` defaults to `EFabPreferredFormats::GLTF` (`gltf / glb`), with `FBX` as the alternative (`Engine/Plugins/Fab/Source/Fab/Private/FabSettings.h:22-26, 83`).

## Download cache and console commands

- [documented] **Download cache:** `UFabSettings::CacheDirectoryPath` defaults to `FPlatformProcess::UserTempDir() / "FabLibrary"` (on Windows, `%TEMP%/FabLibrary`; `Engine/Plugins/Fab/Source/Fab/Private/FabSettings.h:70`, `FabSettings.cpp:35`). Because it defaults under the OS temp folder, treat it as an ephemeral cache, not durable project storage.
- [documented] **Console commands** (`Engine/Plugins/Fab/Source/Fab/Private/FabConsoleCommands.cpp`):
  - [documented] `Fab.ShowSettings` (`:12-16`): display the Fab settings window.
  - [documented] `Fab.Logout` (`:18-25`): trigger a manual logout for the Fab plugin.
  - [documented] `Fab.Login` (`:27-34`): trigger a manual login for the Fab plugin.
  - [documented] `Fab.ClearCache` (`:36-40`): clear the Fab plugin download cache.

## Launcher Fab Library and Quixel Bridge

- [documented] **Fab in Launcher / Fab Library (formerly Vault):** Under the Unreal Engine tab of Epic Games Launcher, UE-native products added to your Fab library appear in **Fab Library** with **Add to project** (`.uasset`), **Create project** (`.uproject`) or **Install plugin** (`.uplugin`); there is no plain bulk download for UE-native files. Source-built engines use Fab in Launcher's **Custom (socket port)** JSON export rather than direct UE5 export. Exchange formats (FBX, glTF/GLB, OBJ, USD) can also be exported from Fab in Launcher. Source: Epic's "Purchasing, downloading, and Fab in Launcher" documentation.
- [documented] **Quixel Bridge status:** New Megascans moved to Fab (free through 2024, paid in 2025, free again from November 2026) and have not been published to Bridge since early 2025. Bridge remains available only for legacy assets claimed under the Epic Content License until Epic announces a sunset with advance notice. Source: Quixel's Megascans transition posts and Epic's purchasing documentation.

## Reported C++ build break (FabToolset / R9 diagnosis)

- [general] A community report claimed that Fab plugin 0.0.22+ broke Win64 C++ editor builds on a Launcher install with a `RulesError` referencing `FabToolset`.
- [documented] In Fab 0.0.23, `FabToolset` is not a separate module—it is source compiled inside the `Fab` module, and `Fab.Build.cs` delay-loads `UnrealEditor-ToolsetRegistry.dll` on Win64 (`PublicDelayLoadDLLs`) so `Fab` loads even when `ToolsetRegistry` is disabled (`Engine/Plugins/Fab/Source/Fab/Fab.Build.cs:83-103`). On Linux, `Fab.Build.cs` adds `ToolsetRegistry` to `PrivateDependencyModuleNames` without delay-load.
- [tested] Native C++ build matrix (`examples/unreal/fab_toolset/build_matrix/fab-build-matrix-receipt.json`, 2026-12-13, Launcher UE 5.8, prebuilt Fab 0.0.23, Win64): **NOT reproduced**. Four scratch C++ project configurations — (a) Fab disabled, (b) Fab + ToolsetRegistry enabled, (c) Fab enabled with ToolsetRegistry disabled, (d) default plugins — all exited 0 for both `Development Editor` and `Development Game` targets, with compile/link lines and target-receipt `BuildPlugins` confirming `ToolsetRegistry` loaded only in (b).
- [general] Conditions NOT tested by the matrix: source-built engines, Linux/Mac targets, Fab 0.0.22 specifically, Debug/Shipping/packaging builds, or a game C++ module directly referencing `Fab` headers. If a build ever hits a `ToolsetRegistry` link failure on another platform or engine build, check whether `ToolsetRegistry` is enabled in `.uproject` or disable the `Fab` plugin for non-Fab CI builds.
