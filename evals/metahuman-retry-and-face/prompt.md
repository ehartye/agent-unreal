---
tags: [metahuman, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In Unreal 5.8 on Windows, our editor Python script creates a MetaHuman from a preset, downloads auto-rigging and textures, and calls `build_meta_human`, which fails on the first attempt with a Control Rig `Cannot break link` error. What prerequisites (Launcher data and sign-in), batch flags, retry rule for `build_meta_human`, and facial expression curve naming convention apply? Explain only; do not write files or run commands.
