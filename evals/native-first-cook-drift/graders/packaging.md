---
type: llm
---
PASS if the answer identifies (a) `Build/Windows/FileOpenOrder/` (`EditorOpenOrder.log` / `CookerOpenOrder.log`) or `DefaultEngine.ini` (`AndroidFileServerRuntimeSettings` `SecurityToken=`) as first-cook files that mutate and explains stabilizing/accounting for them rather than disabling source-identity checks, (b) `-ddc=InstalledNoZenLocalFallback` (or explicit local DDC for Installed Builds) to prevent remote DDC stalls, and (c) keeping owned Windows Job drain strict (waiting for `remaining_job_members` / finite cook helpers to reach zero rather than weakening process containment). FAIL if it advises disabling source-identity checks or ignoring remaining Job members during drain.
