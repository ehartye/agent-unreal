---
type: llm
---
PASS if the answer explains (a) yielding at least 1 editor tick after loading a map before reading a loaded PCG component cached output, and treating the spaced `PCG Component` name as a valid engine component identity rather than rejecting spaces, and (b) using Quartz (`UQuartzSubsystem` / clock handles) with MetaSounds for sample- and beat-accurate musical scheduling plus Audio Modulation (Control Buses / Control Bus Mixes) for stem ducking instead of custom `Tick` or `FTimerHandle` beat timers. FAIL if it misses the 1-tick PCG readiness delay or endorses `Tick`/`FTimerHandle` for beat-accurate music scheduling.
