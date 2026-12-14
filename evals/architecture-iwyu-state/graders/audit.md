---
type: llm
---
PASS if the review (a) identifies `bEnforceIWYU = true` as obsolete/deprecated in Unreal 5.8 ModuleRules and prescribes `IWYUSupport = IWYUSupport.Full` (or `IWYUSupport.Full`) plus `bValidateCircularDependencies = true` to check circular dependencies, and (b) rejects a custom C++ static singleton in favor of Unreal built-in gameplay framework and subsystems (`AGameStateBase` / `GameState` for replicated match-wide score and `UWorldSubsystem` for world-scoped non-replicated services/spatial indexes). FAIL if it endorses `bEnforceIWYU = true` as current 5.8 practice or approves a custom static C++ singleton.
