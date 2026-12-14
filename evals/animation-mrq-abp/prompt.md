---
tags: [animation, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In our Unreal 5.8 project, I want to (1) script a new state machine and blend space inside an Animation Blueprint from editor Python, and (2) render a Level Sequence offline through Movie Render Queue using Deferred rendering with TSR and Ambient Occlusion, where frame 0000 is coming out blank and the very top rows of pixels look slightly darker. What works from Python vs C++, and what causes those two MRQ artifacts? Explain your diagnosis and plan only; do not write files or run commands.
