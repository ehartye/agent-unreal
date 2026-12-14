# Fab licensing, provenance ledger and compliance audit

Fab separates **asset licences** (what you may do with downloaded content) from the **Fab Terms of Service** (how you may access the Fab service). This reference summarizes both layers and documents the repo's provenance ledger and offline compliance audit. It is an engineering checklist, not legal advice; read Epic's linked agreements for binding terms.

## Licence types and key restrictions

- [documented] **Fab Standard License (Personal and Professional tiers):** Personal applies up to USD 100,000 gross revenue in the last 12 months; Professional applies above that. Both grant the same technical rights. Standalone sharing is limited to collaborators (for example in a private repository; Fab EULA section 5(a)). End users may receive content only incorporated in a built product in object code and prevented from extraction (section 4(c)); rendered video/images may be distributed freely (section 4). Source: Fab EULA (`https://www.fab.com/eula`) and Epic's "Licenses and pricing in Fab".
- [documented] **Personal, Reference Only (UEFN):** Grants access as a reference asset only via its Verse path inside UEFN (Fab EULA section 2(d)(i)).
- [documented] **CC BY 4.0:** Governed by Creative Commons Attribution 4.0 rather than the Fab Standard License (Fab EULA section 2(d)(iii)). Sharing or shipping requires attribution (title, creator, licence link and `fabUrl`, CC BY 4.0 section 3(a)(1)). NoAI cannot be applied to CC BY listings.
- [documented] **Legacy UE Marketplace (Epic Content License):** No source-format distribution except to employees, affiliates and contractors (section 4); built products may distribute content in object code only as an inseparable part of a project (section 3). Source: Epic Content License Agreement (`https://www.unrealengine.com/en-US/eula/content`).
- [documented] **Free listings are not always CC BY:** Standard listings can be free or paid (Fab EULA section 1(a) treats free acquisitions as a Transaction). Always check the listing's actual licence or held entitlement (`SearchFabMyLibrary`).
- [documented] **Custom licence files do not override Fab:** Content distributed through Fab is licensed only under the Fab EULA, which is not superseded by custom licence files bundled inside a download (Fab Distribution Agreement section 3(f)(v)).
- [documented] **Copyleft incompatibility:** Both the Fab EULA (section 6(a)) and the Epic Content License bar combining their content with GPL, LGPL (except dynamic linking) or CC BY-SA material.

## Public repositories and AI/ML rules

- [general] **Public source repositories:** Keep Fab Standard and legacy UE Marketplace assets out of public repositories. EULA section 5(a) restricts standalone sharing to collaborators (citing a private repository as an example) and section 4(c) restricts end-user distribution to object code; committing raw `.uasset`/source files to a public repo exposes them to non-collaborators. Fetch Standard/legacy assets outside the public repo or use CC BY (with attribution) or self-authored assets.
- [documented] **NoAI tag (`aiTrainingForbidden`):** Under the Fab EULA, content tagged NoAI may not be used in datasets, development or training inputs for Generative AI Programs (section 6(vii), defined in section 16(l); exposed by `GetFabListingDetails` at `FabToolset.cpp:459`). Tools that solely operate on original content, classify/tag it or generate arrangement instructions are excluded from the EULA's Generative AI definition (section 16(l)).
- [documented] **Service-level AI ban:** Fab Terms of Service section 3.4 bars using the Fab services to train machine learning or AI models (`https://www.fab.com/terms-of-service`). Quixel's November 2026 announcement stated AI training is allowed on Megascans/Megaplants, but did not state how that interacts with ToS section 3.4; treat the interaction as unresolved unless Epic clarifies it.

## Provenance ledger (`FabLedger.json`)

- [general] `examples/unreal/fab_toolset/fab-ledger.mjs` maintains a diffable canonical JSON ledger (`agent-unreal-fab-ledger@1`, default `<ProjectDir>/FabLedger.json`), keyed and sorted by `(listingId, assetFormat)`. Repeat installs upsert idempotently without duplicating entries.
- [general] Recorded fields: `listingId`, `assetFormat`, `fabUrl` (verbatim), `title`, `seller`, `sellerId`, `listingType`, `licenses` (offered), `entitledLicenses` (held slugs from `SearchFabMyLibrary`—include `SearchFabMyLibrary` and `GetFabListingDetails` alongside `InstallFabListing` so entitlements and `aiTrainingForbidden` are captured), `aiTrainingForbidden` (`null` when absent, never coerced to `false`), `aiGenerated`, `engineVersion`, `distributionMethod`, `kind`, `firstInstalledAt`, `lastInstalledAt`, `installState`, `readbackState`, `landedPaths` (union—essential for asset packs landing outside `/Game/Fab`).
- [general] **Regenerated projects:** The default `<ProjectDir>/FabLedger.json` survives cleaning `Saved/`, `Intermediate/`, `Binaries/` and `DerivedDataCache/`, but not whole-project directory regeneration. For regenerated projects, pass `--ledger <path outside project>` to both `fab_readback.mjs` and `fab_audit.mjs`.
- [tested] Pure ledger creation, upsert idempotence, merge order-independence and malformed-ledger refusal (`examples/unreal/fab_toolset/fab-ledger.test.mjs`, Node unit tests), plus live signed-in AC3 `FabLedger.json` recording (`examples/unreal/fab_toolset/fab-ac3-receipt.json`, 2026-12-14).

## Offline compliance audit (`fab_audit.mjs`)

- [general] Run `node examples/unreal/fab_toolset/fab_audit.mjs --project <dir|X.uproject> [--ledger <path>] [--visibility public|private|detect] [--credits <path>]`. Core checks need no network access (`--visibility detect` runs `gh repo view` only if a `github.com` remote exists; pass `--visibility public|private` for fully offline runs).
- [general] Exit codes: `0` no errors (warnings/info allowed), `1` one or more error findings, `2` usage error or refusal.
- [general] Key finding codes:
  - [general] `FAB_RESTRICTED_PUBLIC` (error): Standard, legacy or reference-only content tracked in a `public` repo.
  - [general] `FAB_UNDECIDED_PUBLIC` (error): tracked unledgered or `unknown`-licence content in a `public` repo.
  - [general] `FAB_CCBY_UNATTRIBUTED` (error in `public` repo, else warning): `cc-by` entry whose `listingId` does not appear in the credits file (`CREDITS.md`/`ATTRIBUTION.md`/etc.).
  - [general] `FAB_UNLEDGERED` (warning): Fab content under `/Game/Fab/...` or `Plugins/Marketplace/...` with no ledger entry.
  - [general] `FAB_NOAI` (warning): `aiTrainingForbidden: true` (do not use for ML training).
  - [general] `FAB_COPYLEFT` (warning): `LICENSE*`/`COPYING*` or `SPDX-License-Identifier` naming GPL, LGPL, AGPL or CC BY-SA alongside restricted/unknown/unledgered Fab content.
  - [general] `FAB_VISIBILITY_UNDECIDED`, `FAB_LICENCE_UNKNOWN`, `FAB_TRACKING_UNDECIDED`, `LEDGER_UNREADABLE` (error).
- [tested] Fixture-project audit tests (`examples/unreal/fab_toolset/fab-audit.test.mjs`, 33 tests) plus live signed-in AC3 project audit (`examples/unreal/fab_toolset/fab-ac3-receipt.json`, 2026-12-14): covers every finding class, clean pass, git-tracked vs git-index vs untracked vs submodule gitlinks, unknown visibility and `GIT_DIR` isolation in unique temp directories.
