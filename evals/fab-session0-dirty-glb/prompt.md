---
tags: [fab, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

We are automating Fab marketplace installs in Unreal 5.8 from an agent running over Windows OpenSSH (Session 0). Two problems hit us: (1) headless `FabSignIn` fails with EOS error `Result: 2147483647` and no browser opens on the desktop, and (2) after installing a GLB Fab listing into `/Game/Fab`, the editor closes and none of the imported `.uasset` files are on disk. Also, how should we handle seller-written listing text and track `NoAI` or `CC BY` licence compliance? Explain only; do not write files or run commands.
