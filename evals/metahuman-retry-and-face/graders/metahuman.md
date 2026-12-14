---
type: llm
---
PASS if the answer covers (a) installing the separate MetaHuman Creator core data via the Epic Games Launcher plus interactive user Epic/MetaHuman Cloud sign-in (never handling user credentials in script), (b) passing `blocking = True` (and `report_progress = False`) on cloud auto-rig/texture calls, (c) retrying a failed `build_meta_human` once with the same pipeline (such as `OPTIMIZED`, noting `CINEMATIC` was not established to succeed) and reading back the landed Blueprint, and (d) animating facial expressions with `CTRL_expressions_*` float curves on the Face component (`Face_Archetype_Skeleton`). FAIL if it misses the `build_meta_human` retry rule or misses `CTRL_expressions_*`.
