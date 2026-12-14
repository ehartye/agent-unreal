---
tags: [native, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

When packaging our native C++ Unreal 5.8 Windows game through the shared launcher (`unreal-run`), the very first cook mutates files in the repository so source-identity checks report drift afterwards, on a machine without shared Zen/DDC network access the cook stalls trying remote DDC, and short-lived cook helper processes appear during process-tree drain. How do we handle first-cook mutations, offline Installed Build DDC flags, and finite cook helper ownership safely? Explain only; do not write files or run commands.
