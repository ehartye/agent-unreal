---
tags: [umg, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In Unreal 5.8, we want to (1) build a Widget Blueprint and bind an MVVM view model to a text block via Epic MCP toolsets, (2) script a widget animation track and keyframes via MCP or Python, (3) replace a custom C++ menu focus and gamepad stack with Epic built-in UI routing, and (4) capture an offscreen Play In Editor frame that actually includes the HUD/widget (our high-resolution screenshots leave the UI out). What works, what fails, and what exact order and setup are required? Explain only; do not write files or run commands.
