# Fab verification status

This page separates what was run natively in this repository on Unreal Engine 5.8 (Windows, Launcher install, prebuilt Fab 0.0.23) from what is backed only by unit tests, engine source or Epic documentation.

## Tested natively (autonomous, no sign-in)

- [tested] **Toolset discovery and two-page anonymous search (AC2):** `examples/unreal/fab_toolset/fab-toolset-probe-receipt.json` (2026-12-13). `FabToolset.FabToolset` registered when `ToolsetRegistry` was enabled, reported all six PascalCase tools at runtime, returned 3 results and an opaque `nextCursor` on page 1 of `SearchFabListings`, and returned 3 disjoint results when chaining that cursor on page 2.
- [tested] **Scripted driver CLI dry-run and unauthenticated execute:** `examples/unreal/fab_toolset/fab-driver-cli-receipt.json` (2026-12-13). Dry-run refused nothing on a valid install plan, launched zero editors and reported `wouldInstall`; `--execute` ran `SearchFabListings` and `SearchFabSellers` in one editor launch and exited cleanly with zero surviving processes.
- [tested] **C++ build-break matrix (R9):** `examples/unreal/fab_toolset/build_matrix/fab-build-matrix-receipt.json` (2026-12-13). Scratch C++ projects across four plugin configs (Fab off, Fab + ToolsetRegistry, Fab without ToolsetRegistry, defaults) all built `Development Editor` and `Development Game` targets with exit 0.
- [tested] **Read-back and ledger native rehearsal:** `examples/unreal/fab_toolset/fab-readback-receipt.json` (2026-12-13). Placed engine sample content into `/Game/Fab` via script with a synthetic install record (no Fab network call, no sign-in); read-back reported `landed`, `factsRead: true` (StaticMesh and Material facts), created and idempotently preserved `FabLedger.json`, and exited 1 on `nothing-landed`.

## Tested in the dependency-free merge lane (Node unit tests)

- [tested] Driver argument validation, dry-run refusal, Python/MCP decoding and ~35 error-state classifications: `examples/unreal/fab_toolset/fab-driver.test.mjs`, `fab-driver-cli.test.mjs`, `fab-probe.test.mjs`.
- [tested] Project snapshotting, landing-root classification, read-back record generation and ledger create/upsert/merge/malformed-refusal: `examples/unreal/fab_toolset/fab-readback.test.mjs`, `fab-ledger.test.mjs`.
- [tested] Compliance audit across all finding classes (public-repo restricted/undecided, unledgered, NoAI, CC BY attribution, copyleft, git-tracked vs index vs untracked vs submodules, unknown visibility): `examples/unreal/fab_toolset/fab-audit.test.mjs`.
- [tested] Receipt sanitization (path placeholders, ASCII, machine-term checks): `examples/unreal/fab_toolset/receipt-sanitize.test.mjs`.

## Tested natively (signed-in AC3 over Epic MCP server)

- [tested] **Epic MCP server route and Session 1 `FabSignIn`:** Loopback Streamable HTTP (`http://127.0.0.1:8000/mcp`) with `list_toolsets`, `describe_toolset` and `call_tool` against an interactive Session 1 editor signed in via `FabSignIn` (`browser-opened` OAuth).
- [tested] **Signed-in AC3 `glb` install, read-back, ledger and audit (`fab-ac3-receipt.json`, 2026-12-14):** `SearchFabMyLibrary`, `GetFabListingDetails`, `InstallFabListing` (`glb`, `handed-to-editor`), MCP `AssetTools.save_assets` flush of 11 `/Game/Fab` assets (`GenericAssetImporter.cpp:144` `bSave = false`), editor `fab_readback` (`factsRead: true`, 2 meshes, 6 materials), `FabLedger.json` update and `fab_audit` (exit `0`, 0 errors/warnings).
- [tested] **Signed-in AC3 UE 5.8 `asset_pack` install (`fab-ac3-asset-pack-receipt.json`, 2026-12-14):** `InstallFabListing` (`unreal-engine`, `UE_5.8`, `asset_pack`) landed 401 assets outside `/Game/Fab`, read back (`factsRead: true`, 38 meshes, 126 materials), created `FabLedger.json`, and `fab_audit` exited `0` with `warning:FAB_NOAI` on the NoAI-tagged listing.

## Not yet tested natively (documented or unexercised branches)

- [general] **Unexercised `InstallFabListing` error branches:** `choose-file`, `not-owned`, `eula-not-accepted` and `already-in-progress` remain `[documented]` (source-backed) and unit-tested (`fab-driver.test.mjs`, `fab-ac3.test.mjs`), not triggered natively.
- [general] **Python-route keep-open install lifecycle:** Native signed-in AC3 ran over the Epic MCP server route (`--mcp`); the headless Python-route keep-open install editor close path is unit-tested only.
- [general] **UEFN Fortnite 43.10 Fab Toolset:** Documented from Epic's release notes only (`[documented]`); no UEFN toolset call has been run in this repository.
- [general] **Other platforms and engine builds:** Linux, Mac, source-built UE 5.8 engines, Fab 0.0.22, `code_plugin` installs and real `gh repo view` visibility calls have not been run here.

## Known operational caveats and open items

- [general] **Session 0 EOS keychain error (`Result: 2147483647`) and browser isolation:** Non-interactive Session 0 launches (such as SSH or service sessions) hit EOS keychain and browser-isolation errors (`Result: 2147483647`) when invoking `FabSignIn`. Workaround: start an interactive Session 1 editor with `-ModelContextProtocolStartServer`, complete OAuth in the desktop session, and run tool calls against the `--mcp` loopback endpoint (`http://127.0.0.1:8000/mcp`); automated Session 1 helper support remains open.
- [general] **`fab_driver.mjs` non-auto-flush open item:** Unlike `fab_ac3.mjs --mcp`, `fab_driver.mjs` and the keep-open Python install route do not automatically save dirty `/Game/Fab` packages after async `InstallFabListing` (`bSave = false`); callers must explicitly save `/Game/Fab` before closing the editor for `fab_readback.mjs` to see `.uasset` files on disk until an auto-flush post-install hook is implemented and verified natively.
