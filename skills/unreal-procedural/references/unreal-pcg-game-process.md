# PCG in a running game: what a game process needs that the editor supplies

Target: Unreal 5.8, Windows (`engine-version.json`). A game process is `UnrealEditor.exe ... -game` ([run modes](../../unreal-editor-scripting/references/unreal-editor-python.md)). Packaged runtime generation: [PCG in a cooked game](unreal-pcg-cooked-game.md). `[tested]` ran via [`examples/unreal/pcg_game`](../../../examples/unreal/pcg_game/README.md); `[documented]` cites `Engine/Plugins/PCG/Source/PCG/` (or `Source/`). Graph building: [PCG](unreal-pcg.md).

## Before a game process generates

1. A `PCGWorldActor` saved in the level, with its Landscape cache set to serialize.
2. `used_with_instanced_static_meshes` on every material spawned as instances.
3. A script that keeps ticking while generation runs.
4. Noise scales in the units the node uses.

## PCGWorldActor and the Landscape cache

- [documented] The subsystem creates the actor only outside runtime and Play-In-Editor (`Private/Subsystems/PCGSubsystem.cpp` lines 431 to 446). An editor generation adds one; a game process only finds one saved in the level.
- [tested] No actor: Get Landscape Data logs `Landscape data is unable to access the landscape cache (Note: Will happen if there is no PCG world actor.` (text as shipped, `Private/Data/PCGLandscapeData.cpp` line 740) and the sampler spawns nothing.
- [tested] `unreal.EditorLevelLibrary.spawn_actor_from_class(unreal.PCGWorldActor, unreal.Vector(0, 0, 0))` adds one that a game process finds; the log then shows the next message. In the editor, `pcg.BuildLandscapeCache` after such a spawn left two actors in the world; configure the actor that an editor generation creates, and keep one.
- [tested] The cache `serialization_mode` defaults to `NEVER_SERIALIZE` (`Public/Grid/PCGLandscapeCache.h` line 161). A game process logs `PCG Landscape cache (on the PCG World Actor) is not set to be serialized and will not work in non-editor modes.` (`Private/Utils/PCGLogErrors.cpp` line 212) and spawns nothing.
- [tested] Fix, then save the level:

```python
cache = world_actor.get_editor_property("landscape_cache_object")
cache.set_editor_property("serialization_mode", unreal.PCGLandscapeCacheSerializationMode.ALWAYS_SERIALIZE)
unreal.SystemLibrary.execute_console_command(world, "pcg.BuildLandscapeCache")   # fills the cache
```

- [tested] Both volumes then spawned instances in the game process. With the mode set and no build it generated too, and the map file stayed the same size. The build made the map 12.6 MB larger (1.2 MB to 13.8 MB, four Landscape components); `cache_entry_count` read 4 after it and 0 without.
- [documented] Cache entries are created from Landscape data only in editor builds (`Private/Grid/PCGLandscapeCache.cpp` line 873), so a build without editor data depends on entries in the file.

## Materials on spawned instances

- [tested] Two volumes spawned the cube with unlit materials (flagged vs unflagged). In the `-game` screenshot, the flagged material drew ~41,000 red pixels and the unflagged drew default grey; log: `Material /Game/Pcg/M_Unflagged.M_Unflagged missing usage flag InstancedStaticMeshes! Default Material will be used in game.` (`Source/Runtime/Engine/Private/Materials/Material.cpp:1945`).
- [documented] The editor auto-sets the flag only when `GIsEditor` is true and no play session runs (`Material.cpp:1883-1893`); [tested] a rendering editor logged `needed to set usage flag InstancedStaticMeshes` on first generation.
- Set and save: `mat.set_editor_property("used_with_instanced_static_meshes", True)`, then `unreal.MaterialEditingLibrary.recompile_material(mat)`.

## Static Mesh Spawner from Python

```python
settings.set_mesh_selector_type(unreal.PCGMeshSelectorWeighted)
entries = settings.get_editor_property("mesh_selector_parameters").get_editor_property("mesh_entries")
entry = unreal.PCGMeshSelectorWeightedEntry()
desc = entry.get_editor_property("descriptor")            # PCGSoftISMComponentDescriptor
desc.set_editor_property("static_mesh", mesh); desc.set_editor_property("override_materials", [mat])
entry.set_editor_property("descriptor", desc); entries.append(entry)   # edits the selector in place
settings.set_editor_property("seed", 5)
```

- [tested] Refused: setting `mesh_selector_parameters` (`Property 'MeshSelectorParameters' for attribute 'mesh_selector_parameters' on 'PCGStaticMeshSpawnerSettings' is read-only and cannot be set`) and reading or setting `use_seed` (`Property 'bUseSeed' ... is protected and cannot be read` / `cannot be set`). `seed` is accepted.

## Noise nodes

- [documented] Spatial Noise multiplies the transform scale by `MAGIC_SCALE_FACTOR` 0.0001 (`Private/Elements/PCGSpatialNoise.cpp` lines 70 and 737): one noise cell is 100 m divided by the scale, so 0.4 to 1.0 gives cells of 250 to 100 m. `tiling` is a bool (`Public/Elements/PCGSpatialNoise.h` line 96); [tested] a float is refused with `Cannot nativize 'float' as 'bTiling' (BoolProperty)`.
- [tested] Perlin2D on a 510 m Landscape, 2,401 points; the range over which values stay correlated: scale 0.4 gives 145 m, 1.0 gives 95 m, 1.5 gives 75 m, 5.0 gives 25 m. Scale 5e-5 gives one value (0.5321) everywhere, so a 0.6 Density Filter removed all 2,401 points; at scale 1.0 it kept 393.
- [tested] Perlin values sit in a narrow band: 10th to 90th percentile 0.29 to 0.64 at scale 1.0; `contrast=6.0` spreads them to 0.005 to 0.97.
- [documented] Attribute Noise and Density Noise are two presets of `PCGAttributeNoiseSettings` (`Public/Elements/PCGAttributeNoise.h`); `mode` defaults to `Set` (line 74), which overwrites the attribute. [tested] After a Perlin density and a 0.5 Density Filter, `Set` kept 1,140 of 2,401 points and `Multiply` kept 155.
- [tested] Edge Mask (`EDGE_MASK2D`) then Attribute Noise `MULTIPLY` then Density Filter spawned 629 instances on a Landscape-wide volume. On a 40 m volume it spawned none, and so did Edge Mask then the filter alone: the mask peaked at 0.19 because `edge_blend_distance` 1.0 is 100 m at scale 1. `edge_blend_distance=0.1` or transform scale 10 gave about 150 instances.

## Waiting for generation

- [tested] `generate()` returns before any point exists. Saved in the same tick, the map held 0 instances (20 appeared afterwards); saved after the `on_pcg_graph_generated_external` event, the reloaded map held all 20.
- [tested] A script run with `-ExecutePythonScript` quit before its tick callback wrote a report. Use `-ExecCmds="py <script>"` and a Slate post-tick callback; `pcg_common.run_stages` runs a generator that yields once per tick and skips ticks that blocking calls such as `load_map` re-enter.

## Test variants before a long build

Build N small graph variants after Get Landscape Data, generate each on a test volume, and log point count, density spread and ISM count (`pcg_experiments.py`):

```python
graph, nodes = pc.build_variant("V1", [(unreal.PCGSurfaceSamplerSettings, {"points_per_squared_meter": 0.01}), (unreal.PCGSpatialNoiseSettings, {})], spawner=(mesh, None))
vol, comp = pc.spawn_volume("V1", center, half_x, half_y, half_z, graph)
result = yield from pc.generate_and_count(vol, comp)
```

Read points via `unreal.PCGDataFunctionLibrary.get_typed_inputs(collection, unreal.PCGBasePointData)[0]` (`PCGTaggedData` hides its data).

## Loaded cache first-tick and component identity

- [general] A loaded `PCGComponent` cache is in memory before it is tick-ready: yield 1 editor tick (`run_stages`) before querying cache persistence or outputs, and never save disposable memory edits after a failed persistence query on load.
- [documented] A default `UPCGComponent` name on `APCGVolume` can contain a single internal space (`PCG Component`).
- [general] Preserve a valid single internal space when validating `PCG Component` identity rather than blind-trimming whitespace; reject leading, trailing, doubled, or package-path spaces.

## Not verified

- Play-In-Editor material fallback and the 1-tick loaded-cache readiness sequence were not run here. Cooked `GENERATE_AT_RUNTIME` and partitioned streaming: [PCG in a cooked game](unreal-pcg-cooked-game.md) (Landscape cache rules above were not repeated cooked). On an editor-module Landscape, a Landscape graph gave 0 points in `-nullrhi` and 1209 in a rendering editor, vs the `-nullrhi` Perlin counts above on a copied engine Landscape ([World Partition Landscape](unreal-world-partition-landscape.md)).

## Sources

- Epic: [Using PCG Generation Modes](https://dev.epicgames.com/documentation/en-us/unreal-engine/using-pcg-generation-modes-in-unreal-engine).
- The PCG plugin and Engine sources named above, read in the installed engine.
