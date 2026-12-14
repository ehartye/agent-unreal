---
tags: [verify, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

We are authoring a declarative verification suite for `scripts/unreal-verify.mjs` in Unreal 5.8. Two questions: (1) we have a `rejected_replay` step that stops during prevalidation before runtime observation (`environment: null`), and a teammate wants to strip `requested` runtime conditions from a real gameplay check so its unqualified `regression.json` passes `--verify-receipt`; (2) another run reported `launcher_pre_dispatch_refusal` in `diagnostics` even though `unreal-run status` later showed `idle`. Explain the qualification rules for both cases. Explain only; do not write files or run commands.
