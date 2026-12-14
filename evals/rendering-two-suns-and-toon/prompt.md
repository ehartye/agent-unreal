---
tags: [rendering, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In Unreal 5.8, our level has both a sun and a moon (`DirectionalLight` actors) and the viewport prints an orange warning: `Multiple directional lights are competing to be the single one used for forward shading, translucent, water or volumetric fog`. Also, we want a stylized cel/toon shading model directly on character and environment meshes (not Niagara particles). How do we fix the competing directional lights from Python (including mobility/setter caveats and capturing on-screen messages in offscreen PIE screenshots), and which 5.8 material system provides a built-in Toon shading model on meshes? Explain only; do not write files or run commands.
