---
tags: [architecture, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

We are auditing an Unreal 5.8 C++ codebase. Several `.Build.cs` files set `bEnforceIWYU = true` to enforce include-what-you-use and catch circular module dependencies, and a teammate proposed writing a custom C++ static singleton manager to hold match-wide replicated score and a per-world spatial index. Review both choices against Epic 5.8 architecture guidance. Explain your review and plan only; do not write files or run commands.
