# Unreal import policy and read-back

Extends the [guarded Unreal import helper](unreal-import-reuse.md): same config file, closed-project and owned-destination rules, and the same `--inspect`, `--if-changed` and `--force`. A game with a regenerated project reads [regenerated projects](unreal-import-regenerated-projects.md) first. Helper behaviour is exercised by `tests/unreal-import-policy.test.mjs`; engine-side observations are from Windows, an earlier engine build, disposable fixtures only. They were not repeated on the pinned build.

- [general] All of this is optional. It lets a game state its import policy in the config instead of writing its own Editor script, and it proves each setting by reading it back from the saved asset. Without `meshes`, `options.nanite` and `options.vertexColors` nothing below runs and the request, native behavior and receipt are those of 0.12.0.

```json
{
  "source": "Art/Meshes/generated/kit/model.glb",
  "project": "MyGame.uproject",
  "engine": "C:/Program Files/Epic Games/UE_5.8",
  "destination": "/Game/Generated/Kit",
  "options": { "combineStaticMeshes": false, "importMaterials": false, "nanite": false, "vertexColors": "replace" },
  "meshes": [
    { "node": "Kit_Tower", "asset": "SM_Kit_Tower",
      "allowCpuAccess": true, "fullPrecisionUVs": true, "material": "/Game/Art/M_Flat",
      "collision": "complex-as-simple",
      "expect": { "boundsCm": { "min": [-100, -100, 0], "max": [100, 100, 500], "toleranceCm": 0.6 },
                  "maxVertices": 400, "vertexColors": true, "minUvChannels": 1 } },
    { "node": "Kit_Rotor", "asset": "SM_Kit_Rotor", "fullPrecisionUVs": true, "material": "/Game/Art/M_Flat" }
  ]
}
```

| Key | Effect | Engine property set |
|---|---|---|
| `options.vertexColors` `replace`, `ignore` or `override` | Vertex-colour import mode; `replace` makes the GLB's `COLOR_0` the mesh's vertex colours | `common_meshes_properties.vertex_color_import_option` = `IVCIO_*` |
| `options.nanite` boolean | Explicit Nanite on or off. The importer default is on, even for a very small mesh | `mesh_pipeline.build_nanite` |
| `options.combineStaticMeshes: false` | Keep several meshes in one GLB uncombined (a kit). The native script resolves the enum member defensively (`DO_NOT_COMBINE`, then `NONE`) and reports the name that worked in `policy.pipeline.combineStaticMeshes` | `combine_static_meshes_behavior` |
| `meshes[].asset` (required) | Requested asset name (`[A-Za-z][A-Za-z0-9_]*`). The mesh is renamed to `<destination>/<asset>`; no redirector was left in the native runs | `EditorAssetLibrary.rename_asset` |
| `meshes[].node` | Imported mesh to rename: exact name, else `node_` prefix; must match exactly one. Required when several meshes are listed; with one entry it may be omitted and the single imported StaticMesh is used | |
| `meshes[].allowCpuAccess` | CPU access, so game code can read vertex data back | `allow_cpu_access` |
| `meshes[].fullPrecisionUVs` | Full-precision UVs on every LOD (half precision lost up to 0.0078 on UVs that reach about 20) | `StaticMeshEditorSubsystem` LOD build settings `use_full_precision_u_vs` |
| `meshes[].material` | Existing `/Game/...` or `/Engine/...` material assigned to every slot (outside `destination`); mutually exclusive with `materialsBySlot` | `StaticMesh.set_material` |
| `meshes[].materialsBySlot` | Object mapping non-empty slot names to `/Game/...` or `/Engine/...` paths (outside `destination`); mutually exclusive with `material` on one mesh | `StaticMesh.set_material` by slot name |
| `meshes[].collision` `complex-as-simple` | Use render triangles as collision; also sets double-sided geometry unless `doubleSidedCollision` says otherwise | `collision_trace_flag` = `CTF_USE_COMPLEX_AS_SIMPLE`, `double_sided_geometry` |
| `meshes[].doubleSidedCollision` | Explicit double-sided collision (single-sided complex collision let downward rays pass through faces that a double-sided procedural mesh stopped) | `double_sided_geometry` |
| `meshes[].expect` | Non-mutating assertions: `boundsCm` (`min`, `max` cm, `toleranceCm` default 0.5), `maxVertices`, `nanite`, `fullPrecisionUVs`, `vertexColors`, `minUvChannels`, `minTextures` (non-negative integer), `collision`, `doubleSidedCollision` | |

- [general] **Read-back** (earlier build, not repeated on pinned build): after saving, the script reloads each mesh and reads Nanite, full-precision UVs, CPU access, collision trace flag, double-sidedness, material slots, `materialSlotsByName`/slot names, vertex colours, UV channels, vertex count and bounds (`cm`), recording `readFrom` (`reloaded-package` or `loaded-asset`) under `policy.meshes` and enum names under `policy.pipeline`. Whenever `readback` is active, `Texture2D` assets land in `report.textures` (`[{ asset, name }]`), and `importMaterials: true` ensures `material_pipeline.texture_pipeline.import_textures = True` (`InterchangeGenericTexturePipeline.h:32`).
- [general] **Verification & embedded textures:** In disposable native runs, a fresh Editor agreed with the receipt on saved flags, slots and vertex colours (not covered by repo tests). Every requested setting (`options.nanite`, per-mesh flags, `material`, `materialsBySlot`, `collision`, `doubleSidedCollision`), `expect` assertion (including `minTextures` against `report.textures.length`), positive vertex count and claimed-mesh coverage is checked. If `options.importMaterials` is true on a GLB with embedded images (`doc.images`) and `report.textures.length === 0`, the import fails automatically (`no Texture2D assets landed despite N embedded image(s)`).
- [tested] (node test, no engine) Mismatches fail with `IMPORT_EXPECTATIONS_FAILED` (including native structural errors such as missing slots or materials) after writing the receipt with `policy.failures` and clearing the pending journal. Failed receipts are never reusable under `--if-changed`; `--inspect` reports `needs-import` and `failures`.
- [general] **Identity & limits:** `options` (`vertexColors`, `nanite`) and `meshes` (including `expect`) belong to the reuse key; referenced `material`/`materialsBySlot` paths do not invalidate reuse (add their sources to `inputs` if needed). Only StaticMeshes are configured and read back; `importMaterials: true` still creates an imported material in `destination` even when slots are overridden. `StaticMesh` lacks Python `post_edit_change` (`modify()` + explicit save persist body-setup edits). Read-back proves saved asset settings, not rendering, cook or gameplay.

Skeletal materials (not configured by this helper):

- [tested] Mutating `get_editor_property("materials")[0].material_interface` silently does nothing; `set_editor_property("materials", [unreal.SkeletalMaterial(...)])` dirties and saves the slots (though rebuilt structs read `imported_material_slot_name` as `None`), or call C++ `set_skeletal_mesh_materials`: [Python to C++ bridge](../../unreal-editor-scripting/references/unreal-python-cpp-bridge.md#a-third-example-skeletal-mesh-material-slots).
- [tested] Commandlet `scan_paths_synchronous` is needed before `duplicate_asset`; `-nullrhi` reports 0 shader instructions while `-RenderOffScreen` compiles shaders. Read materials back or run with rendering.

Nanite behaviour and project settings: Nanite (`unreal-rendering` skill).
