---
tags: [import, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

We are importing a multi-material GLB prop from Git Bash on Windows into an Unreal 5.8 project using the guarded importer. We want to assign different Unreal materials to named mesh slots (`Body` and `Glass`), verify that embedded glTF textures were actually imported and not silently dropped, and keep guarded import reuse valid across runs. What destination path rule, policy fields, read-back fields, and Git Bash path precaution apply? Explain only; do not write files or run commands.
