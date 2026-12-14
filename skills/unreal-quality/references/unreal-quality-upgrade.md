# Consumer engine-upgrade checklist

Everything here is `[general]` operational guidance for re-qualifying consumer repositories when the underlying Unreal Engine build changes. Bumping a version pin file alone never re-qualifies a consumer.

## 1. Separate version channels

- `[general]` Record all three version signals separately and label where each came from rather than assuming they match: `Engine/Build/Build.version` (which can remain stale after launcher updates), the editor executable version/changelist, and the runtime version string reported by the engine at startup.
- `[general]` Keep patch-level version literals out of plugin Markdown and prose; store the informational build pin in the dedicated pin file (`engine-version.json`) and cite only minor versions (such as `5.8`) in prose.

## 2. Inventory consumer pins and limits

- `[general]` Before accepting green results after an upgrade, list every consumer pin, target configuration, threshold, and budget limit in the consumer repository (pin files, suite manifests, frame-time/percentile budgets, memory/size caps, and test tolerances).
- `[general]` Verify that consumer launchers, build targets, and plugin descriptors match the upgraded engine build rather than silently falling back to cached or older binaries.

## 3. Re-check observers and scenarios

- `[general]` Re-run diagnostic observers, probes, and representative verification scenarios against the upgraded engine build; hand individual builds, captures, and profiles to [unreal-native](../../unreal-native/SKILL.md) and manifest-driven suite execution and receipt qualification to [unreal-verify](../../unreal-verify/SKILL.md).
- `[general]` Confirm that each scenario still exercises the intended engine path (for example, shader compilation, PSO precaching, capture timing, and refusal conditions) rather than passing vacuously on skipped or empty work.

## 4. Record signed margins and preserve failures

- `[general]` Record signed margins alongside pass/fail status (observed value minus threshold/budget, keeping the sign so regressions stay negative and visible) rather than summarizing only "pass" or "within tolerance".
- `[general]` Preserve failed, degraded, or unavailable observations honestly in the upgrade record and receipts so regressions remain traceable across builds.

## 5. Never widen bars silently

- `[general]` Do not silently widen budgets, relax thresholds, drop requested runtime conditions, or exclude newly failing checks to turn an upgraded build green.
- `[general]` If an owner decides to revise a budget or tolerance after reviewing signed margins and root causes, record the before/after thresholds and rationale explicitly as an owner decision.

Next: [quality audit](unreal-quality-audit.md) or [remediation plan](unreal-quality-remediation.md).
