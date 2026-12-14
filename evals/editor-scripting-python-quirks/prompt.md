---
tags: [editor-scripting, trigger]
runs: 2
max_turns: 10
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

In an Unreal 5.8 editor Python script, we need to (1) compare two `unreal.Guid` values reliably as strings, (2) inspect a Blueprint asset parent class without opening the editor UI, and (3) know whether actors merged via `make_instancer` will draw reliably in a `MoviePipelinePIEExecutor` capture. Give the exact Python calls and caveats. Explain only; do not write files or run commands.
