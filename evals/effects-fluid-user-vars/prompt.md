---
tags: [effects, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In Unreal 5.8 editor Python, we copied Epic `Grid3D_Flip_Pool` Niagara fluid template to a project asset and called `set_variable_float` on a `NiagaraComponent` in a headless commandlet, but the overrides did not persist over the template defaults. Also, when we use `NiagaraToolsets` (`AddEmitter`) on a template-made system, the added emitter emits 0 particles even though `GetSystemCompileState` says `UpToDate`. Explain why both happen and the exact fix for each. Explain only; do not write files or run commands.
