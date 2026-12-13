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

## Not yet tested natively (documented or pending owner run)

- [general] **Owner-run signed-in end-to-end flow (AC3):** `SearchFabMyLibrary`, `GetFabListingDetails`, `InstallFabListing` against live Fab, the keep-open install editor lifecycle, real Fab install read-back, real ledger entry and audit on that project have NOT been run natively. All signed-in tool descriptions in this skill stay `[documented]` (source-backed) until an owner-run AC3 receipt is recorded.
- [general] **Epic MCP server route (`ModelContextProtocol`):** `decodeResult` accepts MCP payloads, but native probes ran via the editor Python `ToolsetRegistry.execute_tool` route only.
- [general] **UEFN Fortnite 43.10 Fab Toolset:** Documented from Epic's release notes only (`[documented]`); no UEFN toolset call has been run in this repository.
- [general] **Other platforms and engine builds:** Linux, Mac, source-built UE 5.8 engines, Fab 0.0.22, and real `gh repo view` visibility calls have not been run here.
