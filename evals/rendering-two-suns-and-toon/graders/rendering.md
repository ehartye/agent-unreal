---
type: llm
---
PASS if the answer explains (a) calling `set_forward_shading_priority(1)` on the primary sun `DirectionalLightComponent` while leaving the moon at `0` so there is no tie for highest `ForwardShadingPriority` (noting direct Python attribute assignment is read-only, a `Static` registered light ignores the setter, and `AtmosphereSunLightIndex` 0 and 1 support sun and moon), (b) capturing on-screen viewport messages with `Shot showui` because high-resolution screenshot (`take_high_res_screenshot`) omits UI and on-screen messages, and (c) using Substrate (`Substrate Toon`, experimental opt-in) for cel/toon shading on meshes. FAIL if it misses `ForwardShadingPriority` / `set_forward_shading_priority` or misses Substrate Toon.
