---
type: llm
---
PASS if the answer gives (a) `guid.to_string()` for stable `unreal.Guid` string comparison, (b) `unreal.BlueprintEditorLibrary.get_blueprint_parent_class(bp)` to inspect a Blueprint parent class from Python, and (c) warns that `make_instancer` instanced actors can fail to draw under `MoviePipelinePIEExecutor`. FAIL if it misses `to_string()`, misses `get_blueprint_parent_class`, or claims `make_instancer` draws reliably in `MoviePipelinePIEExecutor` without caveat.
