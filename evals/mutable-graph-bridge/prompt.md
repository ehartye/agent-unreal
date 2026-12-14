---
tags: [mutable, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

We want runtime swappable hats and outfit parts on one character in Unreal 5.8 using Mutable (`CustomizableObject`) instead of writing a custom skeletal mesh merger, and we want an agent to author the Mutable graph and compile it from a script (including headless `-nullrhi`). What can editor Python do on its own vs what requires an editor C++ bridge, what usage/component class does Epic recommend in 5.8, and how should compile calls be bounded? Explain only; do not write files or run commands.
