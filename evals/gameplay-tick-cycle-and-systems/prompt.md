---
tags: [gameplay, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In Unreal 5.8 C++, calling `GetCharacterMovement()->AddTickPrerequisiteActor(this)` on our `ACharacter` logs tick-prerequisite cycle warnings every frame. Separately, a developer wants to write a custom tick-polling C++ manager so NPCs can reserve, walk to, and use world benches and workstations with cooldowns. Fix the tick-cycle bug properly without suppressing warnings, and name the built-in Unreal 5.8 systems that replace the custom workstation manager. Explain only; do not write files or run commands.
