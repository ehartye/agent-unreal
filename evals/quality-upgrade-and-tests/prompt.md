---
tags: [quality, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

Our Unreal 5.8 project just took an Epic Launcher engine update. Someone suggested updating our single pinned version string and widening two failing camera and frame-time thresholds so CI turns green, plus all 90 of our C++ tests are currently tagged `SmokeFilter` in a single custom runner. How should we structure a consumer engine-upgrade checklist and reorganize our test types and CI lanes? Explain only; do not write files or run commands.
