// node --test examples/unreal/fab_toolset/fab-readback.test.mjs  (no Unreal, no network, no dependencies; the fab_readback.py tests also
// run the system python)
// Each test builds a throwaway project folder of placeholder files (a few bytes each, no Fab content) in a new OS-temp folder, and
// install records the way fab_driver.mjs makes them: makeRecord over a synthetic InstallFabListing result shaped as
// SerializeInstallStarted writes it (Engine/Plugins/Fab/Source/Fab/Private/FabToolsetJson.cpp:876-909). No engine has answered them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeRecord } from './fab-driver-checks.mjs';
import { RUN_SCHEMA, readbackBefore, runRecords } from './fab-driver-cli-checks.mjs';
import { IDS, installChooseFile, listingDetailWithProvenance, pythonError, pythonOk, wrap } from './fab-driver-fixtures.mjs';
import { buildStampedPlan } from './fab-driver-plan.mjs';
import { ENTRY_FIELDS, LEDGER_FILE_NAME, landedPathProblem, parseLedger } from './fab-ledger.mjs';
import {
  ENGINE_WHITESPACE, READBACK_RUN_SCHEMA, READBACK_SCHEMA, REHEARSAL_LABEL, REHEARSAL_SCHEMA, SNAPSHOT_SCHEMA, buildReadback, classifyRoot, diffSnapshots,
  expectedRoots, landedContent, landedPath, redactPaths, rehearsalFacts, sanitizeDisplayTitle, sanitizeFolderName, snapshotProblems, snapshotProject, underRoot,
} from './fab-readback-checks.mjs';

const CLI = join(import.meta.dirname, 'fab_readback.mjs');
const RECORD_KEYS = ['schema', 'listingId', 'assetFormat', 'kind', 'completionSignal', 'snapshots', 'state', 'expectedRoots', 'landedPaths',
  'roots', 'added', 'changed', 'removed', 'classes', 'meshes', 'materials', 'factsRead', 'factsNotReadReason', 'problems'];

/** A new empty project folder with a .uproject; removed after the test. */
function project(t, name = 'Proj') {
  const root = mkdtempSync(join(tmpdir(), 'fab-readback-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, `${name}.uproject`), '{"FileVersion":3,"Plugins":[{"Name":"PythonScriptPlugin","Enabled":true}]}');
  return { root, dir, uproject: join(dir, `${name}.uproject`) };
}
/** Writes a placeholder file (relative to `base`) and pins its mtime, so a later rewrite is seen as changed without waiting. */
function put(base, rel, bytes = 'x', when = new Date('2026-01-01T00:00:00Z')) {
  const p = join(base, ...rel.split('/'));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, bytes);
  utimesSync(p, when, when);
  return p;
}
const LATER = new Date('2026-02-01T00:00:00Z');

/** An InstallFabListing record as fab_driver.mjs prints it: handed-to-editor with kind and title (FTJ:876-909). */
function install(args, { title = 'Synthetic Crate 1.0', kind = 'content' } = {}) {
  const result = { listingId: args.listingId, assetFormat: args.assetFormat, title, status: 'handed-to-editor', kind, message: 'synthetic' };
  if (args.engineVersion) result.engineVersion = args.engineVersion;
  return makeRecord({ tool: 'InstallFabListing', args, raw: pythonOk(result) });
}
const GLB = () => install({ listingId: IDS.listing, assetFormat: 'glb', title: 'Synthetic Crate 1.0' });
const CRATE = `/Game/Fab/${sanitizeFolderName('Synthetic Crate 1.0')}`;

const noAbsolutePaths = (value, ...dirs) => {
  const json = JSON.stringify(value);
  for (const d of dirs) {
    assert.equal(json.includes(d), false, `${d} leaked`);
    assert.equal(json.includes(d.replace(/\\/g, '\\\\')), false, `${d} leaked (escaped)`);
  }
  // A drive letter that starts a word: not the s of https://.
  assert.equal(/(?<![A-Za-z])[A-Za-z]:[\\/]/.test(json) || /"\/(Users|home|tmp)\//.test(json), false, `an absolute path in ${json}`);
};

test('the folder sanitiser replaces every character the engine refuses in a package path, and / (AssetUtils.cpp:16-27)', () => {
  assert.equal(sanitizeFolderName('Synthetic Crate 1.0'), 'Synthetic_Crate_1_0');
  assert.equal(sanitizeFolderName('a/b\\c:d*e?f"g<h>i|j\'k,l.m&n!o~p@q#r(s)t{u}v[w]x=y;z^%$`'), 'a_b_c_d_e_f_g_h_i_j_k_l_m_n_o_p_q_r_s_t_u_v_w_x_y_z____');
  assert.equal(sanitizeFolderName('Caf\u00e9-Rock_2'), 'Caf\u00e9-Rock_2', 'other Unicode, - and _ are kept');
});

test('the display title is cleaned as the toolset cleans it before naming the folder (FabToolsetJson.cpp:476-517)', () => {
  assert.equal(sanitizeDisplayTitle('  Two \t Words\r\n', IDS.listing), 'Two Words');
  assert.equal(sanitizeDisplayTitle('\u0085\u2028 ', IDS.listing), IDS.listing, 'only control or line-break characters: the fallback');
  assert.equal(sanitizeDisplayTitle(undefined, IDS.listing), IDS.listing);
  assert.equal(sanitizeDisplayTitle('x'.repeat(130), IDS.listing).length, 120);
  assert.equal(sanitizeDisplayTitle(`${'x'.repeat(119)}\u{1F600}`, IDS.listing), 'x'.repeat(119), 'a surrogate pair is not split at the cap');
  // The engine's break ends the whole title: nothing after the dropped pair is appended in the last slot.
  assert.equal(sanitizeDisplayTitle(`${'x'.repeat(119)}\u{1F600}y`, IDS.listing), 'x'.repeat(119), 'the cap stops the title at a high surrogate');
  assert.equal(sanitizeDisplayTitle(`${'x'.repeat(118)}\u{1F600}y`, IDS.listing), `${'x'.repeat(118)}\u{1F600}`, 'a pair that fits is kept whole');
});

test('a project with no Content or Plugins folder snapshots empty, with no absolute path', (t) => {
  const p = project(t);
  const s = snapshotProject({ projectDir: p.dir });
  assert.equal(s.schema, SNAPSHOT_SCHEMA);
  assert.deepEqual(s.files, {});
  assert.equal(s.project, 'Proj');
  assert.deepEqual(s.scope, { content: true, projectPlugins: true, enginePlugins: false });
  assert.ok(!Number.isNaN(Date.parse(s.takenAt)));
  noAbsolutePaths(s, p.root);
});

test('the snapshot keys packages by /Game path, plugins by relative path, and ignores everything else', (t) => {
  const p = project(t);
  const engine = mkdtempSync(join(tmpdir(), 'fab-readback-engine-'));
  t.after(() => rmSync(engine, { recursive: true, force: true }));
  put(p.dir, 'Content/Props/SM_Box.uasset', 'abc');
  put(p.dir, 'Content/Maps/L_Test.umap');
  put(p.dir, 'Content/Props/readme.txt');
  put(p.dir, 'Plugins/Marketplace/SynthPlug/SynthPlug.uplugin', '{}');
  put(p.dir, 'Plugins/Marketplace/SynthPlug/Content/Inner/Inner.uplugin', '{}'); // inside a plugin: the engine stops at the first .uplugin
  put(p.dir, 'Plugins/Own/Nested/Deep/Deep.uplugin', '{}');
  put(engine, 'Engine/Plugins/Marketplace/EngPlug/EngPlug.uplugin', '{}');
  const s = snapshotProject({ projectDir: p.dir, engineDir: engine });
  assert.deepEqual(Object.keys(s.files), ['/Game/Maps/L_Test', '/Game/Props/SM_Box', 'Engine/Plugins/Marketplace/EngPlug/EngPlug.uplugin',
    'Plugins/Marketplace/SynthPlug/SynthPlug.uplugin', 'Plugins/Own/Nested/Deep/Deep.uplugin']);
  assert.deepEqual([s.files['/Game/Props/SM_Box'].size, s.files['/Game/Props/SM_Box'].ext, s.files['/Game/Maps/L_Test'].ext], [3, 'uasset', 'umap']);
  assert.equal(s.scope.enginePlugins, true);
  noAbsolutePaths(s, p.root, engine);
});

test('a link loop under Content is not followed', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Loop/SM_A.uasset');
  // A junction needs no privilege on Windows; elsewhere the type is ignored and a directory link is made.
  symlinkSync(join(p.dir, 'Content'), join(p.dir, 'Content', 'Loop', 'Back'), 'junction');
  assert.deepEqual(Object.keys(snapshotProject({ projectDir: p.dir }).files), ['/Game/Loop/SM_A']);
});

test('expected roots follow the engine workflow for each format and kind', () => {
  const roots = (r) => expectedRoots(r).map((x) => x.root);
  assert.deepEqual(roots(GLB()), [CRATE]);
  assert.deepEqual(roots(install({ listingId: IDS.listing, assetFormat: 'fbx' }, { title: 'Two  Words' })), ['/Game/Fab/Two_Words'], 'the display title collapses the double space first');
  assert.deepEqual(roots(install({ listingId: IDS.listing, assetFormat: 'converted-files' })), [CRATE]);
  assert.deepEqual(roots(install({ listingId: IDS.listing, assetFormat: 'gltf' })), [CRATE, '/Game/Fab/Megascans', '/Game/Fab/Materials']);
  assert.deepEqual(roots(install({ listingId: IDS.listing, assetFormat: 'metahuman' })), ['/Game/Fab/MetaHuman']);
  assert.deepEqual(roots(install({ listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.8', distributionMethod: 'asset_pack' })), ['/Game/<Pack>']);
  assert.deepEqual(roots(install({ listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.8', distributionMethod: 'code_plugin' }, { kind: 'plugin' })),
    ['Plugins/Marketplace', 'Engine/Plugins/Marketplace']);
  // No decoded result (the call timed out): the arguments still give the format; the folder falls back to the listing id.
  const timedOut = makeRecord({ tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat: 'glb' }, raw: { complete: false, error: '', value: '' } });
  assert.deepEqual(roots(timedOut), [`/Game/Fab/${IDS.listing}`]);
  const timedOutTitled = makeRecord({ tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat: 'fbx', title: ' Synthetic\nCrate 1.0 ' }, raw: { complete: false, error: '', value: '' } });
  assert.deepEqual(roots(timedOutTitled), [CRATE], 'the title the call sent, cleaned as FT:1110 cleans it');
  for (const r of expectedRoots(GLB())) assert.match(r.source, /GenericImportWorkflow|GIW:\d+/);
});

test('classifyRoot names the category and root folder of a path', () => {
  assert.deepEqual(classifyRoot('/Game/Fab/Crate/SM_Crate'), { category: 'fab-generic', root: '/Game/Fab/Crate' });
  assert.deepEqual(classifyRoot('/Game/Fab/Megascans/3D/Rock_x1/High/SM_Rock'), { category: 'fab-megascans', root: '/Game/Fab/Megascans' });
  assert.deepEqual(classifyRoot('/Game/Fab/Materials/M_Master'), { category: 'fab-materials', root: '/Game/Fab/Materials' });
  assert.deepEqual(classifyRoot('/Game/Fab/MetaHuman/MH_A'), { category: 'fab-metahuman', root: '/Game/Fab/MetaHuman' });
  assert.deepEqual(classifyRoot('/Game/Pack/Meshes/SM_A', { assetPack: true }), { category: 'asset-pack', root: '/Game/Pack' });
  assert.deepEqual(classifyRoot('/Game/Pack/Meshes/SM_A'), { category: 'other', root: '/Game/Pack' });
  assert.deepEqual(classifyRoot('Plugins/Marketplace/P/P.uplugin'), { category: 'project-plugin', root: 'Plugins/Marketplace/P' });
  assert.deepEqual(classifyRoot('Engine/Plugins/Marketplace/P/P.uplugin'), { category: 'engine-plugin', root: 'Engine/Plugins/Marketplace/P' });
});

test('nothing-landed needs both snapshots, says no completion signal, and is never claimed without a before snapshot', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Maps/L_Main.umap');
  const before = snapshotProject({ projectDir: p.dir });
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual(Object.keys(r), RECORD_KEYS);
  assert.deepEqual([r.schema, r.state, r.completionSignal, r.kind, r.listingId, r.assetFormat], [READBACK_SCHEMA, 'nothing-landed', 'none', 'content', IDS.listing, 'glb']);
  assert.deepEqual([r.landedPaths, r.added, r.changed, r.removed, r.roots], [[], [], [], [], []]);
  assert.deepEqual([r.snapshots.before.files, r.snapshots.after.files], [1, 1]);
  assert.deepEqual([r.classes, r.meshes, r.materials], [null, null, null]);
  assert.match(r.problems.join('\n'), /no completion signal/);
  const noBefore = buildReadback({ installRecord: GLB(), after: snapshotProject({ projectDir: p.dir }) });
  assert.equal(noBefore.state, 'not-inventoried');
  assert.equal(noBefore.snapshots.before, null);
  assert.equal(buildReadback({ installRecord: GLB(), before }).state, 'not-inventoried', 'no after snapshot');
});

test('a generic import landing in /Game/Fab/<Name> is landed; an unrelated change beside it is not counted', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Maps/L_Main.umap');
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'mesh');
  put(p.dir, `Content/${CRATE.slice(6)}/M_Crate.uasset`, 'mat');
  put(p.dir, 'Content/Maps/L_Main.umap', 'saved again', LATER);
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.equal(r.state, 'landed');
  assert.deepEqual(r.landedPaths, [`${CRATE}/M_Crate`, `${CRATE}/SM_Crate`]);
  assert.deepEqual(r.added, [`${CRATE}/M_Crate`, `${CRATE}/SM_Crate`]);
  assert.deepEqual(r.changed, ['/Game/Maps/L_Main'], 'the diff is reported whole');
  assert.deepEqual(r.roots, [{ root: '/Game/Fab/Synthetic_Crate_1_0', category: 'fab-generic', added: 2, changed: 0 }, { root: '/Game/Maps', category: 'other', added: 0, changed: 1 }]);
  assert.match(r.problems.join('\n'), /1 added or changed file\(s\) lie outside the roots/);
  noAbsolutePaths(r, p.root);
});

test('another /Game/Fab/<Name> folder is another install\'s: never landed for a generic import named after a different title', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Content/Fab/Other/X.uasset');
  const after = snapshotProject({ projectDir: p.dir });
  const r = buildReadback({ installRecord: GLB(), before, after });
  assert.deepEqual([r.state, r.landedPaths, r.added], ['nothing-landed', [], ['/Game/Fab/Other/X']]);
  assert.deepEqual(r.roots, [{ root: '/Game/Fab/Other', category: 'fab-generic', added: 1, changed: 0 }]);
  assert.match(r.problems.join('\n'), new RegExp(`files landed in /Game/Fab/Other, not in this install's ${CRATE}`));
  // Beside this install's own folder, only its own folder counts.
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const both = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([both.state, both.landedPaths], ['landed', [`${CRATE}/SM_Crate`]]);
  // Without a before snapshot the same holds: only the exact root is attributed.
  const blind = buildReadback({ installRecord: GLB(), after });
  assert.deepEqual([blind.state, blind.landedPaths], ['not-inventoried', []]);
  // A gltf keeps its Megascans and Materials roots, but not another generic folder.
  put(p.dir, 'Content/Fab/Megascans/3D/Rock_x1/High/SM_Rock.uasset');
  const gltf = buildReadback({ installRecord: install({ listingId: IDS.listing, assetFormat: 'gltf' }, { title: 'Rock' }), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual(gltf.landedPaths, ['/Game/Fab/Megascans/3D/Rock_x1/High/SM_Rock']);
});

test('only changes outside the install\'s roots leave it nothing-landed', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Maps/L_Main.umap');
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Content/Maps/L_Main.umap', 'saved again', LATER);
  put(p.dir, 'Content/Fab/MetaHuman/MH_Other.uasset'); // another kind of Fab install, not this glb
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.equal(r.state, 'nothing-landed');
  assert.deepEqual(r.landedPaths, []);
  assert.deepEqual(r.added, ['/Game/Fab/MetaHuman/MH_Other']);
});

test('a reinstall to the same paths counts as changed, not as nothing landed', (t) => {
  const p = project(t);
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'mesh');
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'mesh', LATER); // same size, re-imported later
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([r.state, r.added, r.changed, r.landedPaths], ['landed', [], [`${CRATE}/SM_Crate`], [`${CRATE}/SM_Crate`]]);
  assert.deepEqual(r.roots, [{ root: CRATE, category: 'fab-generic', added: 0, changed: 1 }]);
});

test('removed files are reported and do not make an install landed', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Old/SM_Gone.uasset');
  put(p.dir, 'Plugins/Marketplace/Gone/Gone.uplugin');
  const before = snapshotProject({ projectDir: p.dir });
  rmSync(join(p.dir, 'Content', 'Old'), { recursive: true });
  rmSync(join(p.dir, 'Plugins'), { recursive: true });
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([r.state, r.removed], ['nothing-landed', ['/Game/Old/SM_Gone', 'Plugins/Marketplace/Gone']]);
  assert.deepEqual(diffSnapshots(before, snapshotProject({ projectDir: p.dir })).removed, ['/Game/Old/SM_Gone', 'Plugins/Marketplace/Gone/Gone.uplugin']);
});

test('a Megascans gltf lands under /Game/Fab/Megascans with its shared materials', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Content/Fab/Megascans/3D/Synthetic_Rock_abc123/High/SM_Rock.uasset');
  put(p.dir, 'Content/Fab/Materials/MegascansMaterials/M_MS_Default.uasset');
  const r = buildReadback({ installRecord: install({ listingId: IDS.listing, assetFormat: 'gltf' }), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.equal(r.state, 'landed');
  assert.deepEqual(r.roots.map((x) => [x.root, x.category, x.added]), [['/Game/Fab/Materials', 'fab-materials', 1], ['/Game/Fab/Megascans', 'fab-megascans', 1]]);
  assert.equal(r.landedPaths.length, 2);
  // Without a before snapshot the shared Megascans folders cannot be attributed.
  assert.equal(buildReadback({ installRecord: install({ listingId: IDS.listing, assetFormat: 'gltf' }, { title: 'Rock' }), after: snapshotProject({ projectDir: p.dir }) }).state, 'not-inventoried');
});

test('a MetaHuman lands in /Game/Fab/MetaHuman, which without a before snapshot is not attributable', (t) => {
  const p = project(t);
  const mh = install({ listingId: IDS.listing, assetFormat: 'metahuman' });
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Content/Fab/MetaHuman/MH_Synthetic.uasset');
  const after = snapshotProject({ projectDir: p.dir });
  const r = buildReadback({ installRecord: mh, before, after });
  assert.deepEqual([r.state, r.landedPaths, r.roots[0].category], ['landed', ['/Game/Fab/MetaHuman/MH_Synthetic'], 'fab-metahuman']);
  const without = buildReadback({ installRecord: mh, after });
  assert.deepEqual([without.state, without.landedPaths], ['not-inventoried', []]);
});

test('an asset pack lands in /Game/<Pack>: landed with a before snapshot, not-inventoried without', (t) => {
  const p = project(t);
  const pack = install({ listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.8', distributionMethod: 'asset_pack' });
  put(p.dir, 'Content/Maps/L_Main.umap');
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Content/SyntheticPack/Meshes/SM_A.uasset');
  put(p.dir, 'Content/SyntheticPack/Maps/Demo.umap');
  const after = snapshotProject({ projectDir: p.dir });
  const r = buildReadback({ installRecord: pack, before, after });
  assert.deepEqual([r.state, r.kind], ['landed', 'content']);
  assert.deepEqual(r.roots, [{ root: '/Game/SyntheticPack', category: 'asset-pack', added: 2, changed: 0 }]);
  assert.deepEqual(r.landedPaths, ['/Game/SyntheticPack/Maps/Demo', '/Game/SyntheticPack/Meshes/SM_A']);
  const without = buildReadback({ installRecord: pack, after });
  assert.deepEqual([without.state, without.landedPaths, without.snapshots.before], ['not-inventoried', [], null]);
});

test('a code plugin lands in the project\'s or the engine\'s Plugins/Marketplace', (t) => {
  const p = project(t);
  const engine = mkdtempSync(join(tmpdir(), 'fab-readback-engine-'));
  t.after(() => rmSync(engine, { recursive: true, force: true }));
  const plugin = install({ listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.8', distributionMethod: 'code_plugin' }, { kind: 'plugin' });
  const before = snapshotProject({ projectDir: p.dir, engineDir: engine });
  put(p.dir, 'Plugins/Marketplace/SynthPlug/SynthPlug.uplugin', '{}');
  put(engine, 'Engine/Plugins/Marketplace/SynthEng/SynthEng.uplugin', '{}');
  const after = snapshotProject({ projectDir: p.dir, engineDir: engine });
  const r = buildReadback({ installRecord: plugin, before, after });
  assert.deepEqual([r.state, r.kind], ['landed', 'plugin']);
  assert.deepEqual(r.landedPaths, ['Engine/Plugins/Marketplace/SynthEng', 'Plugins/Marketplace/SynthPlug']);
  assert.deepEqual(r.roots.map((x) => [x.root, x.category]), [['Engine/Plugins/Marketplace/SynthEng', 'engine-plugin'], ['Plugins/Marketplace/SynthPlug', 'project-plugin']]);
  noAbsolutePaths(r, p.root, engine);
  // The plugin folder is named after its .uplugin, which the result does not give: no before snapshot, no attribution.
  assert.equal(buildReadback({ installRecord: plugin, after }).state, 'not-inventoried');
});

test('without a before snapshot, files under the generic /Game/Fab/<Name> are landed with a note that only the folder name ties them to the install', (t) => {
  const p = project(t);
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  put(p.dir, 'Content/Fab/Other/SM_Other.uasset');
  const r = buildReadback({ installRecord: GLB(), after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([r.state, r.landedPaths, r.snapshots.before], ['landed', [`${CRATE}/SM_Crate`], null]);
  assert.match(r.problems.join('\n'), /no before snapshot: .* only because the engine names that folder/);
});

test('a call that started no download is never landed, whatever changed; an incomplete one may be', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const after = snapshotProject({ projectDir: p.dir });
  const chooseFile = makeRecord({ tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat: 'fbx', title: 'Synthetic Crate 1.0' }, raw: pythonOk(installChooseFile()) });
  const refused = makeRecord({ tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat: 'glb', title: 'Synthetic Crate 1.0' }, raw: pythonError('Fab returned no download for this format.') });
  for (const record of [chooseFile, refused]) {
    for (const r of [buildReadback({ installRecord: record, before, after }), buildReadback({ installRecord: record, after })]) {
      assert.deepEqual([r.state, r.landedPaths], ['not-inventoried', []], record.state);
      assert.match(r.problems.join('\n'), new RegExp(`state is ${record.state}: that call started no download`));
    }
  }
  const incomplete = makeRecord({ tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat: 'glb', title: 'Synthetic Crate 1.0' }, raw: { complete: false, error: '', value: '' } });
  const r = buildReadback({ installRecord: incomplete, before, after });
  assert.deepEqual([incomplete.state, r.state, r.landedPaths], ['incomplete', 'landed', [`${CRATE}/SM_Crate`]]);
  assert.match(r.problems.join('\n'), /may or may not have started a download/);
});

test('editor text is redacted before it enters the record: no machine path survives', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const facts = {
    classes: { StaticMesh: 1 }, materials: [],
    meshes: [{ asset: `${CRATE}/SM_Crate.SM_Crate`, unreadable: { boundsCm: `failed reading ${join(p.dir, 'Saved', 'x.bin')}` } }],
    problems: [`could not load missing.py: FileNotFoundError: [Errno 2] No such file or directory: '${join(p.root, 'with space', 'missing.py')}'`,
      'a UNC one: \\\\server\\share\\file.txt', 'D:/Some Folder/elsewhere.py is gone'],
  };
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }), editorFacts: facts, redact: [[p.dir, '<project>']] });
  noAbsolutePaths(r, p.root);
  assert.match(r.meshes[0].unreadable.boundsCm, /failed reading <project>/);
  assert.equal(r.meshes[0].asset, `${CRATE}/SM_Crate.SM_Crate`, 'package paths are kept');
  assert.deepEqual(r.problems.filter((x) => x.startsWith('editor:')).map((x) => x.replace(/^.*?(<path>|<project>).*$/, '$1')), ['<path>', '<path>', '<path>']);
  assert.deepEqual(redactPaths({ n: 1, list: ['/Game/A/B', true] }), { n: 1, list: ['/Game/A/B', true] });
  assert.equal(redactPaths("missing '/tmp/fab-readback-test-123/with space/missing.py'"), "missing '<path>'");
});

test('editor facts fill classes, meshes and materials and carry their problems', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const after = snapshotProject({ projectDir: p.dir });
  const r = buildReadback({ installRecord: GLB(), before, after,
    editorFacts: { assets: [{ package: `${CRATE}/SM_Crate`, asset: 'SM_Crate', class: 'StaticMesh', described: true }], classes: { StaticMesh: 1 },
      meshes: [{ asset: `${CRATE}/SM_Crate.SM_Crate` }], materials: [], problems: ['one thing'] } });
  assert.deepEqual([r.classes, r.meshes.length, r.materials, r.problems.at(-1)], [{ StaticMesh: 1 }, 1, [], 'editor: one thing']);
  assert.deepEqual([r.factsRead, r.factsNotReadReason], [true, null]);
  // A refused report carries no facts; one that raised an exception is not a complete read; none at all says why.
  const refused = buildReadback({ installRecord: GLB(), before, after, editorFacts: { refused: 'the request names no packages', classes: { X: 1 } } });
  assert.deepEqual([refused.factsRead, refused.classes, refused.factsNotReadReason], [false, null, 'fab_readback.py refused the request: the request names no packages']);
  const raised = buildReadback({ installRecord: GLB(), before, after, editorFacts: { error: 'Traceback', classes: { StaticMesh: 1 } } });
  assert.deepEqual([raised.factsRead, raised.classes, raised.factsNotReadReason], [false, { StaticMesh: 1 }, 'fab_readback.py raised an exception']);
  assert.deepEqual([buildReadback({ installRecord: GLB(), before, after, factsNotRead: '--no-editor' }).factsNotReadReason], ['--no-editor']);
  assert.equal(buildReadback({ installRecord: GLB(), before, after: before }).factsNotReadReason, 'no landed content package to describe');
});

test('a landed file whose name is no loadable package stays landed but is not sent to the editor', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, `Content/${CRATE.slice(6)}/My.Mesh.uasset`);
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const r = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual(r.landedPaths, [`${CRATE}/My.Mesh`, `${CRATE}/SM_Crate`], 'keyed as the snapshot keys it');
  assert.deepEqual(landedContent(r), [`${CRATE}/SM_Crate`]);
  assert.match(r.problems.join('\n'), new RegExp(`${CRATE}/My\\.Mesh: not a package name the editor can load`));
  rmSync(join(p.dir, 'Content', ...CRATE.slice(6).split('/'), 'SM_Crate.uasset'));
  const only = buildReadback({ installRecord: GLB(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([only.state, landedContent(only), only.factsNotReadReason], ['landed', [], 'no landed content package has a name the editor can load']);
});

// ---------- the CLI, end to end, with --snapshot-only and --no-editor: nothing launches

const cli = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
};

test('CLI: --snapshot-only writes a before snapshot; --no-editor reads back landed content and exits 0', (t) => {
  const p = project(t);
  const runFile = join(p.root, 'run.json');
  writeFileSync(runFile, JSON.stringify({ schema: 'agent-unreal-fab-driver-run@1', mode: 'execute', records: [GLB()] }));
  const snap = join(p.root, 'out', 'before.json');
  const s = cli('--project', p.uproject, '--snapshot-only', '--out', snap);
  assert.equal(s.status, 0, s.stderr);
  const before = JSON.parse(readFileSync(snap, 'utf8'));
  assert.deepEqual([before.schema, before.files], [SNAPSHOT_SCHEMA, {}]);
  noAbsolutePaths(before, p.root);

  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const recordFile = join(p.root, 'out', 'record.json');
  const r = cli('--project', p.uproject, '--install-record', runFile, '--before', snap, '--no-editor', '--out', recordFile);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.json.state, r.json.landedPaths, r.json.classes], ['landed', [`${CRATE}/SM_Crate`], null]);
  assert.deepEqual([r.json.factsRead, r.json.factsNotReadReason], [false, '--no-editor']);
  assert.match(r.json.problems.join('\n'), /--no-editor/);
  assert.deepEqual(JSON.parse(readFileSync(recordFile, 'utf8')), r.json);
  noAbsolutePaths(r.json, p.root);
});

test('CLI: nothing-landed and not-inventoried exit 1; a single makeRecord file is accepted', (t) => {
  const p = project(t);
  const one = join(p.root, 'one.json');
  writeFileSync(one, JSON.stringify(GLB()));
  const snap = join(p.root, 'before.json');
  assert.equal(cli('--project', p.uproject, '--snapshot-only', '--out', snap).status, 0);
  const nothing = cli('--project', p.uproject, '--install-record', one, '--before', snap, '--no-editor');
  assert.deepEqual([nothing.status, nothing.json.state], [1, 'nothing-landed']);
  const blind = cli('--project', p.uproject, '--install-record', one, '--no-editor');
  assert.deepEqual([blind.status, blind.json.state], [1, 'not-inventoried']);
});

test('CLI: landed content whose editor facts were not read exits 3, and the ledger still records the landed install', (t) => {
  const p = project(t);
  // An "editor" the system cannot run: the spawn fails, no report is written, nothing Unreal runs.
  const engine = join(p.root, 'engine');
  mkdirSync(join(engine, 'Engine', 'Binaries', 'Win64'), { recursive: true });
  writeFileSync(join(engine, 'Engine', 'Binaries', 'Win64', 'UnrealEditor.exe'), 'not a program');
  const run = writeJson(join(p.root, 'run.json'), driverRun(p));
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'mesh', LATER);
  const logs = join(p.root, 'logs');
  const ledger = join(p.root, LEDGER_FILE_NAME);
  const r = cli('--project', p.uproject, '--install-record', run, '--engine', engine, '--logs', logs, '--ledger', ledger, '--timeout', '30');
  assert.equal(r.status, 3, r.stderr);
  const rb = r.json.readback;
  assert.deepEqual([rb.state, rb.factsRead, rb.classes, rb.landedPaths], ['landed', false, null, [`${CRATE}/SM_Crate`]]);
  assert.match(rb.factsNotReadReason, /the editor (did not start|wrote no read-back report)/);
  assert.match(r.stderr, /editor facts not read/);
  assert.deepEqual([r.json.ledger.action, r.json.ledger.entry.readbackState, r.json.ledger.entry.landedPaths], ['created', 'landed', [`${CRATE}/SM_Crate`]]);
  noAbsolutePaths(r.json, p.root);
  // --no-editor asks for no facts: the same read-back exits 0.
  assert.equal(cli('--project', p.uproject, '--install-record', run, '--no-editor').status, 0);
});

test('CLI: usage errors exit 2 and launch nothing', (t) => {
  const p = project(t);
  const runFile = join(p.root, 'run.json');
  writeFileSync(runFile, JSON.stringify({ schema: 'agent-unreal-fab-driver-run@1', records: [GLB()] }));
  const two = join(p.root, 'two.json');
  writeFileSync(two, JSON.stringify({ schema: 'agent-unreal-fab-driver-run@1', records: [GLB(), GLB()] }));
  const none = join(p.root, 'none.json');
  writeFileSync(none, JSON.stringify({ schema: 'agent-unreal-fab-driver-run@1', records: [makeRecord({ tool: 'SearchFabListings', args: {}, dryRun: true })] }));
  const badBefore = join(p.root, 'bad-before.json');
  writeFileSync(badBefore, JSON.stringify({ schema: SNAPSHOT_SCHEMA, takenAt: 'x', scope: {}, files: { 'C:/abs/A': { size: 1, mtimeMs: 1 } } }));
  const cases = [
    [[], /--project/],
    [['--project', p.uproject, '--bogus'], /unknown argument/],
    [['--project', p.uproject], /--install-record/],
    [['--project', join(p.dir, 'Missing.uproject'), '--install-record', runFile], /no \.uproject/],
    [['--project', p.uproject, '--snapshot-only'], /--snapshot-only needs --out/],
    [['--project', p.uproject, '--snapshot-only', '--out', join(p.dir, 'Content', 'snap.json')], /--out is inside the project's Content folder/],
    [['--project', p.uproject, '--install-record', join(p.root, 'missing.json')], /not readable JSON/],
    [['--project', p.uproject, '--install-record', two], /2 InstallFabListing calls/],
    [['--project', p.uproject, '--install-record', none], /no InstallFabListing call/],
    [['--project', p.uproject, '--install-record', runFile, '--before', badBefore], /not a snapshot/],
    [['--project', p.uproject, '--install-record', runFile, '--timeout', '0'], /--timeout/],
  ];
  for (const [args, pattern] of cases) {
    const r = cli(...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, pattern, args.join(' '));
    assert.equal(r.stdout, '', 'no record on a usage error');
  }
  assert.equal(existsSync(join(p.dir, 'Content', 'snap.json')), false);
  // Without --no-editor the editor step is checked up front, whether or not anything has landed yet.
  const engine = mkdtempSync(join(tmpdir(), 'fab-readback-engine-'));
  t.after(() => rmSync(engine, { recursive: true, force: true }));
  mkdirSync(join(engine, 'Engine'));
  for (const extra of [[], ['--engine', engine]]) {
    for (const landed of [false, true]) {
      if (landed) put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
      const r = cli('--project', p.uproject, '--install-record', runFile, ...extra);
      assert.equal(r.status, 2, `${extra.join(' ')} landed=${landed}: ${r.stderr}`);
      assert.match(r.stderr, extra.length ? /not found: .*UnrealEditor\.exe/ : /--engine/);
      rmSync(join(p.dir, 'Content'), { recursive: true, force: true });
    }
  }
});

test('CLI: a checkout path with a space or comma is refused before any editor, which -ExecCmds would split', (t) => {
  const p = project(t);
  const runFile = join(p.root, 'run.json');
  writeFileSync(runFile, JSON.stringify(GLB()));
  for (const name of ['with space', 'with,comma']) {
    const dir = join(p.root, name);
    mkdirSync(dir);
    for (const f of ['fab_readback.mjs', 'fab_readback.py', 'fab-readback-checks.mjs', 'fab-driver-plan.mjs', 'fab-driver-checks.mjs', 'fab-driver-cli-checks.mjs', 'fab-mcp-client.mjs', 'fab-ledger.mjs', 'receipt-sanitize.mjs']) {
      copyFileSync(join(import.meta.dirname, f), join(dir, f));
    }
    // The engine folder exists but has no editor: the script-path refusal must come first, so nothing could be spawned.
    const engine = join(p.root, 'engine');
    mkdirSync(join(engine, 'Engine'), { recursive: true });
    const r = spawnSync(process.execPath, [join(dir, 'fab_readback.mjs'), '--project', p.uproject, '--install-record', runFile, '--engine', engine],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /the path of fab_readback\.py may not contain spaces or commas/);
    // --no-editor launches nothing, so the path does not matter.
    assert.equal(spawnSync(process.execPath, [join(dir, 'fab_readback.mjs'), '--project', p.uproject, '--install-record', runFile, '--no-editor'], { windowsHide: true }).status, 1);
  }
});

test('a .uplugin directly in a plugins folder is other, listed by its file and never as the bare folder; landed plugin folders are ones the ledger takes', (t) => {
  const p = project(t);
  const engine = mkdtempSync(join(tmpdir(), 'fab-readback-engine-'));
  t.after(() => rmSync(engine, { recursive: true, force: true }));
  const plugin = install({ listingId: IDS.listing, assetFormat: 'unreal-engine', engineVersion: 'UE_5.8', distributionMethod: 'code_plugin' }, { kind: 'plugin' });
  const before = snapshotProject({ projectDir: p.dir, engineDir: engine });
  put(p.dir, 'Plugins/Loose.uplugin', '{}');
  put(engine, 'Engine/Plugins/Marketplace/Loose.uplugin', '{}');
  const r = buildReadback({ installRecord: plugin, before, after: snapshotProject({ projectDir: p.dir, engineDir: engine }) });
  assert.deepEqual(r.added, ['Engine/Plugins/Marketplace/Loose.uplugin', 'Plugins/Loose.uplugin']);
  assert.deepEqual([r.state, r.landedPaths], ['nothing-landed', []]);
  assert.deepEqual(r.roots.map((x) => x.category), ['other', 'other']);
  assert.match(r.problems.join('\n'), /directly in a plugins folder.*PluginManager\.cpp/);
  assert.equal(landedPath('Plugins/Loose.uplugin'), 'Plugins/Loose.uplugin');
  assert.equal(landedPath('Plugins/Marketplace/X/X.uplugin'), 'Plugins/Marketplace/X');
  // The ledger refuses what the read-back never lands, and takes what it does.
  for (const bare of ['Plugins', 'Engine/Plugins/Marketplace', 'Plugins/Loose.uplugin']) assert.ok(landedPathProblem(bare), bare);
  put(p.dir, 'Plugins/Marketplace/SynthPlug/SynthPlug.uplugin', '{}');
  // The loose files hid every plugin below them, as the engine's search does: remove them first.
  rmSync(join(p.dir, 'Plugins', 'Loose.uplugin'));
  rmSync(join(engine, 'Engine', 'Plugins', 'Marketplace', 'Loose.uplugin'));
  put(engine, 'Engine/Plugins/Marketplace/SynthEng/SynthEng.uplugin', '{}');
  const landed = buildReadback({ installRecord: plugin, before, after: snapshotProject({ projectDir: p.dir, engineDir: engine }) });
  assert.deepEqual(landed.landedPaths, ['Engine/Plugins/Marketplace/SynthEng', 'Plugins/Marketplace/SynthPlug']);
  for (const x of landed.landedPaths) assert.equal(landedPathProblem(x), null, x);
});

// ---------- end to end: a driver run file built by the CLI's own pure functions, then fab_readback.mjs --ledger

const STARTED_AT = '2026-03-01T10:00:00.000Z';
const FINISHED_AT = '2026-03-01T10:00:01.000Z';
/** The handed-to-editor result of a glb install (FTJ:876-909): the title names the import folder. */
const handedToEditor = (title = 'Synthetic Crate 1.0') => ({ listingId: IDS.listing, assetFormat: 'glb', title, status: 'handed-to-editor', kind: 'content', message: 'synthetic' });
/**
 * fab_driver.mjs --execute output for GetFabListingDetails + InstallFabListing, made the way fab_driver.mjs makes it: the stamped
 * plan (buildStampedPlan), the before snapshot (readbackBefore, taken now, before anything "lands"), and the records (runRecords) over
 * an adapter report shaped as fab_driver.py writes it, with synthetic tool values. No engine answered them.
 */
function driverRun(p, { installValue = handedToEditor(), assetFormat = 'glb', details = true, installRaw = {} } = {}) {
  const requests = [
    ...(details ? [{ tool: 'GetFabListingDetails', args: { listingId: IDS.listing } }] : []),
    { tool: 'InstallFabListing', args: { listingId: IDS.listing, assetFormat } },
  ];
  const { plan } = buildStampedPlan(requests);
  const values = { GetFabListingDetails: listingDetailWithProvenance(), InstallFabListing: installValue };
  const report = { calls: plan.calls.map((c) => ({
    index: c.index, tool: c.tool, args: c.args, complete: true, error: '', value: wrap(values[c.tool]), startedAt: STARTED_AT, finishedAt: FINISHED_AT,
    ...(c.tool === 'InstallFabListing' ? installRaw : {}),
  })) };
  return { schema: RUN_SCHEMA, mode: 'execute', launched: true, records: runRecords(plan, report), ...readbackBefore(plan, () => snapshotProject({ projectDir: p.dir })) };
}
const writeJson = (path, value) => { writeFileSync(path, JSON.stringify(value, null, 2)); return path; };

test('end to end: install run -> files land -> read-back --ledger records fabUrl, NoAI and landed paths; a repeat is unchanged and byte-identical', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Existing/SM_Old.uasset');
  const run = driverRun(p);
  assert.deepEqual(run.records.map((r) => r.state), ['ok', 'install-started']);
  assert.deepEqual(Object.keys(run.readback.before.files), ['/Game/Existing/SM_Old']);
  const runFile = writeJson(join(p.root, 'run.json'), run);
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'mesh', LATER);
  put(p.dir, `Content/${CRATE.slice(6)}/M_Crate.uasset`, 'material', LATER);

  const r = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /before snapshot from the run output/);
  assert.equal(r.json.schema, READBACK_RUN_SCHEMA);
  const rb = r.json.readback;
  assert.deepEqual([rb.schema, rb.state, rb.completionSignal, rb.snapshots.before.takenAt], [READBACK_SCHEMA, 'landed', 'none', run.readback.before.takenAt]);
  assert.deepEqual(rb.landedPaths, [`${CRATE}/M_Crate`, `${CRATE}/SM_Crate`]);
  assert.deepEqual([r.json.ledger.action, r.json.ledger.path], ['created', `<project>/${LEDGER_FILE_NAME}`]);
  noAbsolutePaths(r.json, p.root);

  const ledgerFile = join(p.dir, LEDGER_FILE_NAME);
  const text = readFileSync(ledgerFile, 'utf8');
  const [entry] = parseLedger(text).entries;
  const detail = listingDetailWithProvenance();
  assert.ok(text.includes(JSON.stringify(detail.fabUrl)), 'fabUrl byte-exact in the file');
  assert.equal(entry.fabUrl, detail.fabUrl);
  assert.deepEqual([entry.aiTrainingForbidden, entry.aiGenerated, entry.sources.aiTrainingForbidden], [true, false, { tool: 'GetFabListingDetails', at: FINISHED_AT }]);
  assert.deepEqual([entry.seller, entry.licenses.source, entry.licenses.value], ['Synthetic Seller', 'GetFabListingDetails', detail.licenses]);
  assert.deepEqual([entry.listingId, entry.assetFormat, entry.kind, entry.installState], [IDS.listing, 'glb', 'content', 'install-started']);
  assert.deepEqual([entry.firstInstalledAt, entry.lastInstalledAt], [FINISHED_AT, FINISHED_AT]);
  assert.deepEqual([entry.readbackState, entry.landedPaths], ['landed', rb.landedPaths]);
  assert.deepEqual(r.json.ledger.entry, entry);
  noAbsolutePaths(text, p.root);

  const again = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger', ledgerFile);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.json.ledger.action, 'unchanged');
  assert.equal(readFileSync(ledgerFile, 'utf8'), text, 'byte-identical');
  assert.deepEqual(readdirSync(p.dir).filter((n) => n.endsWith('.tmp')), []);

  // An explicit --before wins over the run's: a snapshot of now makes the same install nothing-landed. Into the same ledger it
  // changes nothing: a read-back that found nothing never clears the landed paths.
  const now = join(p.root, 'now.json');
  assert.equal(cli('--project', p.uproject, '--snapshot-only', '--out', now).status, 0);
  const reread = cli('--project', p.uproject, '--install-record', runFile, '--before', now, '--no-editor', '--ledger', ledgerFile);
  assert.equal(reread.status, 1, reread.stderr);
  assert.deepEqual([reread.json.readback.state, reread.json.ledger.action, reread.json.ledger.entry.readbackState, reread.json.ledger.entry.landedPaths],
    ['nothing-landed', 'unchanged', 'landed', rb.landedPaths]);
  assert.equal(readFileSync(ledgerFile, 'utf8'), text, 'byte-identical');
  // Into a ledger of its own it is recorded as nothing-landed.
  const other = join(p.root, 'other-ledger.json');
  const fresh = cli('--project', p.uproject, '--install-record', runFile, '--before', now, '--no-editor', '--ledger', other, '--out', join(p.root, 'out.json'));
  assert.equal(fresh.status, 1, fresh.stderr);
  assert.deepEqual([fresh.json.readback.state, fresh.json.ledger.action], ['nothing-landed', 'created']);
  const [nothing] = parseLedger(readFileSync(other, 'utf8')).entries;
  assert.deepEqual([nothing.readbackState, nothing.landedPaths, nothing.fabUrl], ['nothing-landed', [], detail.fabUrl]);
  assert.deepEqual(JSON.parse(readFileSync(join(p.root, 'out.json'), 'utf8')), fresh.json);
});

test('end to end: nothing-landed is recorded and later replaced by landed; an install that started nothing, or is incomplete, is not recorded', (t) => {
  const p = project(t);
  const runFile = writeJson(join(p.root, 'run.json'), driverRun(p));
  const r = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger');
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual([r.json.readback.state, r.json.ledger.action], ['nothing-landed', 'created']);
  assert.match(r.json.readback.problems.join('\n'), /no completion signal/);
  const [entry] = parseLedger(readFileSync(join(p.dir, LEDGER_FILE_NAME), 'utf8')).entries;
  assert.deepEqual([entry.readbackState, entry.landedPaths, entry.installState], ['nothing-landed', [], 'install-started']);
  // The import finishes later: the next read-back of the same install replaces the nothing-landed entry.
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'mesh', LATER);
  const later = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger');
  assert.equal(later.status, 0, later.stderr);
  assert.equal(later.json.ledger.action, 'updated');
  const [updated] = parseLedger(readFileSync(join(p.dir, LEDGER_FILE_NAME), 'utf8')).entries;
  assert.deepEqual([updated.readbackState, updated.landedPaths, updated.firstInstalledAt], ['landed', [`${CRATE}/SM_Crate`], FINISHED_AT]);

  // An install call that timed out is incomplete: it may have started a download, so files under its folder read back as landed,
  // but the ledger takes only an install that handed a download to the editor. Landed and not recorded exits 1, not 0.
  const u = project(t, 'Timed');
  const timedOut = writeJson(join(u.root, 'run.json'), driverRun(u, { installRaw: { complete: false, value: '', timedOut: true } }));
  const folder = sanitizeFolderName(IDS.listing); // no decoded result: the folder is named from the listing id (FT:1110 fallback)
  put(u.dir, `Content/Fab/${folder}/SM_X.uasset`, 'mesh', LATER);
  const inc = cli('--project', u.uproject, '--install-record', timedOut, '--no-editor', '--ledger');
  assert.equal(inc.status, 1, inc.stderr);
  assert.deepEqual([inc.json.readback.state, inc.json.ledger.action], ['landed', 'not-recorded']);
  assert.match(inc.json.ledger.reason, /incomplete/);
  assert.equal(existsSync(join(u.dir, LEDGER_FILE_NAME)), false);
  // Without --ledger the same read-back exits 0: landed.
  assert.equal(cli('--project', u.uproject, '--install-record', timedOut, '--no-editor').status, 0);

  // choose-file handed nothing to the editor (FTJ:947-975): the read-back is not-inventoried and the ledger is not written.
  const q = project(t, 'Other');
  const chooseFile = writeJson(join(q.root, 'run.json'), driverRun(q, { installValue: installChooseFile(), assetFormat: 'fbx' }));
  const c = cli('--project', q.uproject, '--install-record', chooseFile, '--no-editor', '--ledger');
  assert.equal(c.status, 1, c.stderr);
  assert.deepEqual([c.json.readback.state, c.json.ledger.action], ['not-inventoried', 'not-recorded']);
  assert.match(c.json.ledger.reason, /choose-file/);
  assert.equal(existsSync(join(q.dir, LEDGER_FILE_NAME)), false);
});

test('CLI --ledger, --out and --logs refusals exit 2 before any snapshot, write nothing and leave a ledger that is not one untouched', (t) => {
  const p = project(t);
  const run = driverRun(p);
  const runFile = writeJson(join(p.root, 'run.json'), run);
  const ledgerFile = join(p.dir, LEDGER_FILE_NAME);
  const base = ['--project', p.uproject, '--install-record', runFile, '--no-editor'];
  const refused = (args, pattern) => {
    const r = cli(...base, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, pattern, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  };
  for (const [bytes, why] of [['not json', /LEDGER_MALFORMED/], [`\uFEFF${JSON.stringify({ schema: 'agent-unreal-fab-ledger@1', entries: [] })}\n`, /byte order mark/],
    [JSON.stringify({ schema: 'someone-else@1' }), /not a ledger/]]) {
    writeFileSync(ledgerFile, bytes);
    refused(['--ledger'], why);
    assert.equal(readFileSync(ledgerFile, 'utf8'), bytes, 'left as it is');
    assert.deepEqual(readdirSync(p.dir).filter((n) => n.endsWith('.tmp')), []);
  }
  rmSync(ledgerFile);
  refused(['--ledger', join(p.dir, 'Content', 'FabLedger.json')], /--ledger is inside the project's Content folder/);
  refused(['--ledger', join(p.dir, 'Config', 'FabLedger.json')], /--ledger is inside the project's Config folder/);
  refused(['--ledger', p.uproject], /--ledger may not be a \.uproject file/);
  refused(['--ledger', join(p.root, 'missing', 'FabLedger.json')], /does not exist/);
  mkdirSync(join(p.root, 'adir'));
  refused(['--ledger', join(p.root, 'adir')], /existing folder/);
  refused(['--ledger', join(p.root, 'l.json'), '--out', join(p.root, 'l.json')], /--out and --ledger are the same file/);
  refused(['--out', runFile], /--out names an existing file that is not an earlier output of fab_readback\.mjs/);
  refused(['--out', join(p.dir, 'Source', 'r.json')], /--out is inside the project's Source folder/);
  refused(['--logs', runFile], /--logs names an existing file/);
  refused(['--out', p.uproject], /\.uproject/);
  // A record the ledger cannot take is refused before the read-back, not after: here a makeRecord without finishedAt.
  const single = writeJson(join(p.root, 'single.json'), GLB());
  const r = cli('--project', p.uproject, '--install-record', single, '--no-editor', '--ledger');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /the ledger cannot take this install record: .*finishedAt/);
  // The run's own before snapshot is checked like --before.
  const broken = writeJson(join(p.root, 'broken.json'), { ...run, readback: { before: { schema: SNAPSHOT_SCHEMA, files: {} } } });
  refused(['--install-record', broken], /before snapshot from the run output \(readback\.before\) is not a snapshot/);
  refused(['--snapshot-only', '--out', join(p.root, 's.json'), '--ledger'], /--snapshot-only takes no/);
  assert.equal(existsSync(ledgerFile), false);
  assert.deepEqual(readdirSync(p.dir).sort(), ['Proj.uproject'], 'nothing written in the project');
});

test('rehearsalFacts keeps states, paths, classes and fact fields for a receipt, and never editor free text', () => {
  // A home-folder path as editor text could carry it, assembled here so the repository's own path scan does not flag this file.
  const HOME_TEXT = ['C:', 'Users', 'someone', 'trace'].join('\\');
  const record = {
    schema: READBACK_SCHEMA, state: 'landed', completionSignal: 'none', listingId: IDS.listing, assetFormat: 'glb', kind: 'content',
    snapshots: { before: { takenAt: 't', files: 1 }, after: { takenAt: 't', files: 3 } },
    expectedRoots: [{ root: CRATE, rule: 'r', source: 's' }], landedPaths: [`${CRATE}/SM_Crate`], roots: [{ root: CRATE, category: 'fab-generic', added: 1, changed: 0 }],
    added: [`${CRATE}/SM_Crate`], changed: [], removed: [], classes: { StaticMesh: 1 },
    meshes: [{ asset: `${CRATE}/SM_Crate.SM_Crate`, readFrom: 'loaded-asset (fab read-back, separate editor session)', vertices: 24, naniteEnabled: false,
      materialSlots: ['/Engine/BasicShapes/BasicShapeMaterial.BasicShapeMaterial'], collisionTraceFlag: null, note: 'D:\\Somewhere\\x', unreadable: { collisionTraceFlag: HOME_TEXT } }],
    materials: [{ asset: `${CRATE}/M.M`, class: 'Material', blend_mode: 'BLEND_Opaque', two_sided: false }],
    problems: [`editor: Synthetic GPU 9000 on ${HOME_TEXT}`, 'a tool problem'],
  };
  const f = rehearsalFacts(record);
  assert.deepEqual([f.state, f.landedPaths, f.classes, f.counts, f.problems], ['landed', [`${CRATE}/SM_Crate`], { StaticMesh: 1 }, { added: 1, changed: 0, removed: 0 }, { count: 2, fromEditor: 1 }]);
  const [mesh] = f.meshes;
  assert.deepEqual(mesh.unreadable, ['collisionTraceFlag']);
  assert.deepEqual([mesh.facts.vertices, mesh.facts.naniteEnabled, mesh.facts.materialSlots, mesh.facts.note, mesh.facts.readFrom],
    [24, false, ['/Engine/BasicShapes/BasicShapeMaterial.BasicShapeMaterial'], 'present', 'loaded-asset (fab read-back, separate editor session)']);
  assert.deepEqual(f.materials[0].facts, { asset: `${CRATE}/M.M`, class: 'Material', blend_mode: 'BLEND_Opaque', two_sided: false });
  const text = JSON.stringify(f);
  assert.equal(/GPU|someone|Somewhere|[A-Za-z]:\\/.test(text), false, text);
  assert.equal(rehearsalFacts(null), null);
});

test('the committed rehearsal receipt: engine sample content read back as landed in a second editor session, ledger created then unchanged, a nothing-landed re-read keeps the landed paths, nothing-landed proven', () => {
  const text = readFileSync(join(import.meta.dirname, 'fab-readback-receipt.json'), 'utf8');
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text), 'ASCII only');
  assert.ok(!/(?<![A-Za-z])[A-Za-z]:[\\/]/.test(text), 'no drive paths');
  assert.ok(!/[\\/](Users|home)[\\/]/i.test(text), 'no home-directory paths');
  assert.ok(!/https?:/i.test(text), 'no urls');
  const r = JSON.parse(text);
  assert.deepEqual([r.schema, r.label], [REHEARSAL_SCHEMA, REHEARSAL_LABEL]);
  // Every section that describes what landed carries the label; the install record is marked synthetic.
  for (const section of [r.setup, r.landed]) assert.equal(section.label, REHEARSAL_LABEL);
  assert.match(r.syntheticInstall.label, /^synthetic: .*no Fab call/);
  assert.match(r.syntheticInstall.listingId, /^0{8}-0{4}-0{4}-0{4}-0{10}[0-9a-f]{2}$/);
  assert.deepEqual(r.syntheticInstall.states, ['ok', 'install-started']);
  assert.match(r.embeddedPython.readbackSession, /^3\.\d+\.\d+$/);
  // The setup session placed engine sample content where the synthetic install would land.
  assert.equal(r.setup.editor.exit, 0);
  assert.deepEqual(r.setup.created.map((c) => [c.class, c.saved, c.package.startsWith(`${r.syntheticInstall.expectedRoot}/`)]),
    [['StaticMesh', true, true], ['Material', true, true], ['MaterialInstanceConstant', true, true]]);
  // Session 2: landed, classes counted, the importer's mesh read-back and asset_probe's material facts present.
  const rb = r.landed.readback;
  assert.deepEqual([r.landed.exitCode, rb.state, rb.completionSignal, rb.snapshots.before.files, rb.landedPaths.length], [0, 'landed', 'none', 0, 3]);
  assert.deepEqual([rb.factsRead, rb.factsNotReadReason], [true, null]);
  assert.match(r.engine.buildVersionNote, /changelist matches, from which we infer it is one build/);
  assert.deepEqual(rb.classes, { StaticMesh: 1, Material: 1, MaterialInstanceConstant: 1 });
  assert.equal(rb.problems.count, 0);
  assert.deepEqual([r.landed.editorReport.nativeReadBackLoaded, r.landed.editorReport.assetProbeLoaded, r.landed.editorReport.missing], [true, true, 0]);
  const [mesh] = rb.meshes;
  for (const field of ['naniteEnabled', 'vertices', 'uvChannels', 'materialSlots', 'boundsCm', 'collisionTraceFlag']) assert.ok(mesh.fieldsPresent.includes(field), field);
  assert.deepEqual(mesh.unreadable, []);
  assert.match(mesh.facts.readFrom, /separate editor session/);
  assert.deepEqual(rb.materials.map((m) => m.class).sort(), ['Material', 'MaterialInstanceConstant']);
  assert.ok(rb.materials.find((m) => m.class === 'Material').fieldsPresent.includes('blend_mode'));
  assert.ok(rb.materials.find((m) => m.class === 'MaterialInstanceConstant').fieldsPresent.includes('parent'));
  // The ledger: created with the details record's facts, then unchanged and byte-identical on a repeat.
  const lg = r.landed.ledger;
  assert.deepEqual([lg.action, lg.entries, lg.readbackState, lg.landedPaths, lg.aiTrainingForbidden, lg.fabUrlKeptExactly, lg.sources.aiTrainingForbidden],
    ['created', 1, 'landed', rb.landedPaths, true, true, { tool: 'GetFabListingDetails', atLastInstall: true }]);
  // Every source is { tool, atLastInstall }: one install, so each fact was recorded with it.
  for (const [field, src] of Object.entries(lg.sources)) assert.deepEqual(Object.keys(src), ['tool', 'atLastInstall'], field);
  assert.deepEqual(lg.fields, ENTRY_FIELDS, 'the entry as the current ledger code writes it');
  assert.deepEqual([lg.licensesSource, lg.entitledLicenses, lg.absent.includes('entitledLicenses')], ['GetFabListingDetails', null, true], 'no library record in the run');
  assert.deepEqual([r.repeat.exitCode, r.repeat.ledgerAction, r.repeat.ledgerByteIdentical], [0, 'unchanged', true]);
  // The same install read back with nothing new, into the same ledger: the landed entry is kept, byte for byte.
  const rr = r.rereadIntoSameLedger;
  assert.deepEqual([rr.exitCode, rr.readbackState, rr.ledgerAction, rr.ledgerByteIdentical, rr.entryReadbackState, rr.entryLandedPaths],
    [1, 'nothing-landed', 'unchanged', true, 'landed', rb.landedPaths]);
  // Nothing landed: before equals after, exit 1, recorded with no paths.
  const none = r.nothingLanded;
  assert.deepEqual([none.exitCode, none.readback.state, none.readback.landedPaths, none.readback.classes, none.readback.factsRead, none.ledger.readbackState, none.ledger.landedPaths],
    [1, 'nothing-landed', [], null, false, 'nothing-landed', []]);
  assert.deepEqual(r.cleanup, { projectRemoved: true, leftoverProcesses: 0, unrealEditorProcessesBefore: 0, unrealEditorProcessesAfter: 0 });
});

// ---------- fab_readback.py under the system Python against a stand-in `unreal` module (the pattern of fab-driver.test.mjs): the
// stand-in has an asset registry of the packages the test names, assets whose editor properties the test sets, and records console
// commands and loaded paths. The real unreal_import_native.py and asset_probe.py are loaded by path, as in the editor.
const ADAPTER = join(import.meta.dirname, 'fab_readback.py');
const NATIVE = join(import.meta.dirname, '..', '..', '..', 'skills', 'unreal-import', 'scripts', 'unreal_import_native.py');
const PROBE = join(import.meta.dirname, '..', 'editor_probes', 'asset_probe.py');
const ADAPTER_HARNESS = String.raw`
import json, os, runpy, sys, types
cfg = json.loads(sys.argv[1])
for k in [k for k in os.environ if k.upper().startswith("FAB_READBACK_")]:
    del os.environ[k]
os.environ.update(cfg["env"])
console, logs, ticks, loaded, scanned = [], [], [], [], []
class EnumBase:
    def __init__(self, name): self.name = name
class Obj:
    def __init__(self, props): self._props = props
    def get_editor_property(self, name):
        if name not in self._props: raise AttributeError(name)
        return self._props[name]
class StaticMesh(Obj):
    def __init__(self, path, props): Obj.__init__(self, props); self._path = path
    def get_path_name(self): return self._path
    def get_bounds(self): raise RuntimeError("no bounds in the stand-in")
class Material(Obj): pass
class MaterialInstanceConstant(Obj): pass
class MaterialInterface(Obj): pass
def make(spec):
    kind, path = spec["class"], spec["package"] + "." + spec["asset"]
    props = dict(spec.get("props", {}))
    if kind == "StaticMesh":
        props["nanite_settings"] = Obj({"enabled": spec.get("nanite", False)})
        props["static_materials"] = []
        return StaticMesh(path, props)
    if kind == "Material":
        props = {k: (EnumBase(v[5:]) if isinstance(v, str) and v.startswith("enum:") else v) for k, v in props.items()}
        return Material(props)
    if kind == "MaterialInstanceConstant":
        props.setdefault("scalar_parameter_values", [])
        props.setdefault("parent", None)
        return MaterialInstanceConstant(props)
    return Obj(props)
class Name:
    def __init__(self, n): self.asset_name = n
class AssetData:
    def __init__(self, spec):
        self.package_name, self.asset_name = spec["package"], spec["asset"]
        self.asset_class_path = Name(spec["class"])
class Registry:
    def scan_paths_synchronous(self, paths, force): scanned.append([list(paths), force])
    def get_assets_by_path(self, folder, recursive=False):
        return [AssetData(s) for s in cfg["assets"] if s["package"].rsplit("/", 1)[0] == folder]
class AssetRegistryHelpers:
    @staticmethod
    def get_asset_registry(): return Registry()
class EditorAssetLibrary:
    @staticmethod
    def load_asset(path):
        loaded.append(path)
        if cfg.get("loadNone"): return None
        spec = next((s for s in cfg["assets"] if s["package"] + "." + s["asset"] == path), None)
        return make(spec) if spec else None
class SystemLibrary:
    @staticmethod
    def get_engine_version(): return "stand-in"
    @staticmethod
    def get_project_directory(): return cfg["project"]
    @staticmethod
    def execute_console_command(world, command): console.append(command)
class StaticMeshEditorSubsystem:
    def get_lod_count(self, mesh): return 0
    def has_vertex_colors(self, mesh): return True
    def get_num_uv_channels(self, mesh, lod): return 2
    def get_number_verts(self, mesh, lod): return 24
unreal = types.ModuleType("unreal")
for c in (EnumBase, StaticMesh, Material, MaterialInstanceConstant, MaterialInterface, AssetRegistryHelpers, EditorAssetLibrary, SystemLibrary, StaticMeshEditorSubsystem):
    setattr(unreal, c.__name__, c)
unreal.get_editor_subsystem = lambda cls: cls()
unreal.register_slate_post_tick_callback = lambda fn: ticks.append(fn) or len(ticks)
unreal.unregister_slate_post_tick_callback = lambda handle: ticks.clear()
unreal.log = unreal.log_warning = unreal.log_error = lambda m: logs.append(m)
sys.modules["unreal"] = unreal
runpy.run_path(cfg["script"], run_name="__main__")
for _ in range(100):
    if not ticks: break
    ticks[0](0.5)
path = cfg["env"]["FAB_READBACK_REPORT"]
report = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else None
print(json.dumps({"quit": "QUIT_EDITOR" in console, "tickLeft": bool(ticks), "loaded": loaded, "scanned": scanned, "report": report}))
`;

/**
 * The system Python 3: on Windows `python` first (avoiding the Windows Store `python3` App Execution Alias hang), then `python3`;
 * elsewhere `python3` first, then `python`, each only when it runs Python 3 within 5 s (as fab-driver.test.mjs).
 */
const PYTHON = (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']).find((cmd) => {
  const r = spawnSync(cmd, ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  return r.status === 0 && r.stdout.trim() === '3';
}) ?? null;
const NO_PYTHON = 'neither python3 nor python on the PATH runs Python 3: the fab_readback.py rules were not exercised';

function runAdapter(request, { assets = [], env = {}, loadNone = false } = {}) {
  if (!PYTHON) return null;
  const dir = mkdtempSync(join(tmpdir(), 'fab-readback-adapter-'));
  try {
    const requestPath = join(dir, 'request.json');
    if (request !== undefined) writeFileSync(requestPath, typeof request === 'string' ? request : JSON.stringify(request));
    const cfg = { script: ADAPTER, project: dir, assets, loadNone, env: { FAB_READBACK_REQUEST: requestPath, FAB_READBACK_REPORT: join(dir, 'out', 'report.json'), ...env } };
    const result = spawnSync(PYTHON, ['-I', '-B', '-c', ADAPTER_HARNESS, JSON.stringify(cfg)], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PROBE_REPORT: join(dir, 'probe-report.json') } });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout.trim().split('\n').at(-1));
    out.probeReportWritten = existsSync(join(dir, 'probe-report.json')) || existsSync(join(dir, 'Saved', 'probe-asset.json'));
    return out;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const request = (packages, extra = {}) => ({ schema: 'agent-unreal-fab-readback-request@1', packages, nativeReadBack: NATIVE, assetProbe: PROBE, ...extra });
const ASSETS = [
  { package: `${CRATE}/SM_Crate`, asset: 'SM_Crate', class: 'StaticMesh', nanite: true, props: { allow_cpu_access: true } },
  { package: `${CRATE}/M_Crate`, asset: 'M_Crate', class: 'Material', props: { blend_mode: 'enum:BLEND_OPAQUE', two_sided: false } },
  { package: `${CRATE}/MI_Crate`, asset: 'MI_Crate', class: 'MaterialInstanceConstant', props: {} },
  { package: `${CRATE}/T_Crate`, asset: 'T_Crate', class: 'Texture2D' },
  { package: '/Game/Fab/Other/L_Demo', asset: 'L_Demo', class: 'World' },
];

test('adapter: classes from a rescanned registry, meshes from the importer\'s read_back, materials from asset_probe, then quit', (t) => {
  const packages = [...ASSETS.map((a) => a.package), `${CRATE}/SM_Missing`];
  // AGENT_ENGINE_IMPORT_REQUEST set: loading unreal_import_native.py must not run an import (it would open this missing file and raise).
  const r = runAdapter(request(packages), { assets: ASSETS, env: { AGENT_ENGINE_IMPORT_REQUEST: join(tmpdir(), 'fab-readback-no-such-request.json') } });
  if (!r) return t.skip(NO_PYTHON);
  assert.deepEqual([r.quit, r.tickLeft, r.report.refused, r.report.error], [true, false, undefined, undefined]);
  assert.deepEqual(r.scanned, [[['/Game/Fab/Other', CRATE], true]], 'the folders are rescanned, forced, before the registry is read');
  assert.deepEqual(r.report.classes, { StaticMesh: 1, Material: 1, MaterialInstanceConstant: 1, Texture2D: 1, World: 1 });
  assert.deepEqual(r.report.missing, [`${CRATE}/SM_Missing`]);
  assert.deepEqual(r.loaded.sort(), [`${CRATE}/MI_Crate.MI_Crate`, `${CRATE}/M_Crate.M_Crate`, `${CRATE}/SM_Crate.SM_Crate`], 'textures and worlds are not loaded');
  assert.deepEqual([r.report.nativeReadBack, r.report.assetProbe], [{ loaded: true }, { loaded: true }]);
  // The mesh record is read_back's: its keys, its readFrom label and the stand-in's values.
  const [mesh] = r.report.meshes;
  assert.deepEqual(Object.keys(mesh).sort(), ['allowCpuAccess', 'asset', 'boundsCm', 'collisionTraceFlag', 'doubleSidedCollision', 'fullPrecisionUvs',
    'hasVertexColors', 'materialSlots', 'naniteEnabled', 'node', 'readFrom', 'renamedFrom', 'requested', 'unreadable', 'uvChannels', 'vertices']);
  assert.deepEqual([mesh.asset, mesh.readFrom, mesh.naniteEnabled, mesh.allowCpuAccess, mesh.vertices, mesh.uvChannels, mesh.boundsCm],
    [`${CRATE}/SM_Crate.SM_Crate`, 'loaded-asset (fab read-back, separate editor session)', true, true, 24, 2, null]);
  assert.match(mesh.unreadable.boundsCm, /no bounds in the stand-in/);
  const byClass = Object.fromEntries(r.report.materials.map((m) => [m.class, m]));
  assert.deepEqual([byClass.Material.blend_mode, byClass.Material.two_sided, byClass.Material.shading_model], ['BLEND_OPAQUE', false, 'unavailable']);
  assert.deepEqual([byClass.MaterialInstanceConstant.parent, byClass.MaterialInstanceConstant.scalar_parameters], [null, {}]);
  assert.equal(r.probeReportWritten, false, 'loading asset_probe.py ran no probe');
  assert.match(r.report.problems.join('\n'), /1 landed package\(s\) are not in the asset registry/);
});

test('adapter: the mesh facts come from the module at the request\'s path, not from a copy', (t) => {
  if (!PYTHON) return t.skip(NO_PYTHON);
  const dir = mkdtempSync(join(tmpdir(), 'fab-readback-sentinel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentinel = join(dir, 'sentinel_native.py');
  writeFileSync(sentinel, 'def read_back(mesh, requested, node, renamed_from, read_from):\n    return {"sentinel": True, "asset": mesh.get_path_name(), "args": [requested, node, renamed_from, read_from]}\n');
  const r = runAdapter(request([`${CRATE}/SM_Crate`], { nativeReadBack: sentinel }), { assets: ASSETS });
  assert.deepEqual(r.report.meshes, [{ sentinel: true, asset: `${CRATE}/SM_Crate.SM_Crate`, args: [null, null, null, 'loaded-asset (fab read-back, separate editor session)'] }]);
  const broken = runAdapter(request([`${CRATE}/SM_Crate`], { nativeReadBack: join(dir, 'missing.py') }), { assets: ASSETS });
  assert.deepEqual([broken.report.nativeReadBack.loaded, broken.report.meshes, broken.report.classes, broken.quit], [false, [], { StaticMesh: 1 }, true]);
  assert.match(broken.report.problems.join('\n'), /could not load missing\.py/);
});

test('adapter: an unreadable or invalid request is refused with a report, nothing is scanned and the editor quits', (t) => {
  const missing = runAdapter(undefined);
  if (!missing) return t.skip(NO_PYTHON);
  const refused = (r, pattern, label) => {
    assert.match(r.report.refused ?? '', pattern, label);
    assert.deepEqual([r.quit, r.scanned, r.loaded, r.tickLeft], [true, [], [], false], label);
  };
  refused(missing, /no readable request/, 'no file');
  refused(runAdapter('{not json'), /no readable request/, 'not JSON');
  refused(runAdapter('[]'), /not a fab read-back request/, 'a list');
  refused(runAdapter(request([])), /names no packages/, 'no packages');
  refused(runAdapter(request(['/Game/A/B'], { nativeReadBack: '' })), /no nativeReadBack path/, 'no native path');
});

test('adapter: a name that is no /Game package is skipped on its own, never scanned or loaded, and the rest is described', (t) => {
  const bad = ['/Game/../x', 'C:/abs/SM', '/Engine/X', `${CRATE}/My.Mesh`, '/Game//A', 7];
  const alone = runAdapter(request(bad), { assets: ASSETS });
  if (!alone) return t.skip(NO_PYTHON);
  assert.deepEqual([alone.report.refused, alone.report.skipped, alone.scanned, alone.loaded, alone.quit, alone.tickLeft], [undefined, bad, [], [], true, false]);
  assert.match(alone.report.problems.join('\n'), /6 requested name\(s\) are not a \/Game package path/);
  const mixed = runAdapter(request([...bad, `${CRATE}/SM_Crate`]), { assets: ASSETS });
  assert.deepEqual([mixed.report.skipped, mixed.report.packages, mixed.report.classes, mixed.loaded], [bad, [`${CRATE}/SM_Crate`], { StaticMesh: 1 }, [`${CRATE}/SM_Crate.SM_Crate`]]);
  assert.deepEqual(mixed.scanned, [[[CRATE], true]], 'only the good name\'s folder is scanned');
  assert.equal(mixed.report.meshes.length, 1);
});

// ---------- case folding, shared folders, plugins, stray files, snapshot order (challenger m2 regressions)

const PACK = () => install({ listingId: IDS.listing, assetFormat: 'unreal-engine', distributionMethod: 'asset_pack' });
const PLUGIN = () => install({ listingId: IDS.listing, assetFormat: 'unreal-engine', distributionMethod: 'code_plugin' }, { kind: 'plugin' });

test('folder names compare with ASCII case folding, as the engine compares package paths; paths keep their case on disk', (t) => {
  // Unreal imports to /Game/Fab/Rock_Pile; on a case-insensitive file system the files go into an existing Content/Fab/rock_pile.
  const p = project(t);
  put(p.dir, 'Content/Fab/rock_pile/Old.uasset');
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Content/Fab/rock_pile/SM_Rock.uasset');
  const after = snapshotProject({ projectDir: p.dir });
  const rock = install({ listingId: IDS.listing, assetFormat: 'glb' }, { title: 'Rock Pile' });
  const withBefore = buildReadback({ installRecord: rock, before, after });
  assert.deepEqual([withBefore.state, withBefore.landedPaths], ['landed', ['/Game/Fab/rock_pile/SM_Rock']]);
  assert.ok(!withBefore.problems.some((x) => /another install's folder/.test(x)), withBefore.problems.join('\n'));
  const without = buildReadback({ installRecord: rock, after });
  assert.deepEqual([without.state, without.landedPaths], ['landed', ['/Game/Fab/rock_pile/Old', '/Game/Fab/rock_pile/SM_Rock']]);
  // A lower-case Content/fab is still the Fab root, for a generic import and against an asset pack.
  const q = project(t, 'Lower');
  put(q.dir, 'Content/fab/Other/Old.uasset');
  const qBefore = snapshotProject({ projectDir: q.dir });
  put(q.dir, 'Content/fab/Rock_Pile/SM_Rock.uasset');
  const qAfter = snapshotProject({ projectDir: q.dir });
  assert.deepEqual(buildReadback({ installRecord: rock, before: qBefore, after: qAfter }).landedPaths, ['/Game/fab/Rock_Pile/SM_Rock']);
  assert.equal(buildReadback({ installRecord: PACK(), before: qBefore, after: qAfter }).state, 'nothing-landed', 'a /Game/fab generic import is no asset pack');
  assert.deepEqual(classifyRoot('/Game/fab/MEGASCANS/3D/Rock_ab/High/SM'), { category: 'fab-megascans', root: '/Game/fab/MEGASCANS' });
  assert.deepEqual(classifyRoot('Plugins/marketplace/Fp/Fp.uplugin'), { category: 'project-plugin', root: 'Plugins/marketplace/Fp' });
  // ASCII only, as TChar::ToLower: a non-ASCII letter in another case is another folder.
  assert.equal(underRoot('/Game/Fab/\u00e4/X', '/Game/Fab/\u00c4'), false);
  assert.equal(underRoot('/Game/FAB/ROCK_PILE/X', '/Game/Fab/Rock_Pile'), true);
});

test('a generic import titled like a shared Fab folder (Materials, Megascans, MetaHuman) lands there, with or without a before snapshot', (t) => {
  for (const title of ['Materials', 'Megascans', 'MetaHuman']) {
    const p = project(t, `P${title}`);
    const before = snapshotProject({ projectDir: p.dir });
    put(p.dir, `Content/Fab/${title}/SM_X.uasset`);
    const after = snapshotProject({ projectDir: p.dir });
    const rec = install({ listingId: IDS.listing, assetFormat: 'glb' }, { title });
    const withBefore = buildReadback({ installRecord: rec, before, after });
    const without = buildReadback({ installRecord: rec, after });
    assert.deepEqual([withBefore.state, without.state], ['landed', 'landed'], title);
    assert.deepEqual(withBefore.landedPaths, without.landedPaths, title);
    for (const r of [withBefore, without]) assert.ok(r.problems.some((x) => x.includes(`/Game/Fab/${title} is also a shared Fab folder`)), title);
  }
});

test('the display title is trimmed with the engine\'s whitespace set (iswspace), not JavaScript\'s', () => {
  assert.equal(sanitizeDisplayTitle('Rock\uFEFF', 'id'), 'Rock\uFEFF', 'U+FEFF is no whitespace to iswspace: kept');
  assert.equal(sanitizeDisplayTitle('\u180ERock\u180E', 'id'), 'Rock', 'U+180E is whitespace to iswspace: trimmed');
  assert.equal(sanitizeDisplayTitle('\u3000\u00a0Rock\u2009\u202f', 'id'), 'Rock');
  assert.equal(sanitizeDisplayTitle('\uFEFF', 'id'), '\uFEFF');
  assert.equal(sanitizeDisplayTitle('\u180E\u205f', 'id'), 'id', 'only engine whitespace: the listing id');
  assert.ok(ENGINE_WHITESPACE.has(0x180e) && !ENGINE_WHITESPACE.has(0xfeff));
});

test('plugins: only Plugins/Marketplace/<Name>/<Name>.uplugin is a Fab install; any other plugin change is listed with a problem; extensions match in any case', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Plugins/Marketplace/Fp/Fp.UPLUGIN');
  put(p.dir, 'Plugins/Own/Own.uplugin');
  put(p.dir, 'Plugins/Marketplace/Vendor/Deep/Deep.uplugin');
  const r = buildReadback({ installRecord: PLUGIN(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([r.state, r.landedPaths], ['landed', ['Plugins/Marketplace/Fp']]);
  assert.ok(r.problems.some((x) => x.startsWith('Plugins/Marketplace/Vendor/Deep, Plugins/Own: a plugin outside Plugins/Marketplace/<Name>')), r.problems.join('\n'));
  assert.ok(r.problems.some((x) => x.startsWith('Plugins/Marketplace/Fp/Fp.UPLUGIN: the extension is not lower-case .uplugin') && /will not find this plugin/.test(x)), r.problems.join('\n'));
  assert.deepEqual(r.added, ['Plugins/Marketplace/Fp', 'Plugins/Marketplace/Vendor/Deep', 'Plugins/Own']);
  // Upper-case package extensions are found too.
  const q = project(t, 'Upper');
  const qBefore = snapshotProject({ projectDir: q.dir });
  put(q.dir, `Content/${CRATE.slice(6)}/SM_Crate.UASSET`);
  put(q.dir, `Content/${CRATE.slice(6)}/L_Map.UMAP`);
  const qAfter = snapshotProject({ projectDir: q.dir });
  assert.deepEqual(Object.values(qAfter.files).map((f) => f.ext).sort(), ['uasset', 'umap']);
  assert.deepEqual(buildReadback({ installRecord: GLB(), before: qBefore, after: qAfter }).landedPaths, [`${CRATE}/L_Map`, `${CRATE}/SM_Crate`]);
});

test('a file with no package name is left out of the snapshot (counted), so the driver\'s own snapshot always passes snapshotProblems', (t) => {
  const p = project(t);
  put(p.dir, 'Content/Stray/.uasset');
  put(p.dir, 'Content/.umap');
  put(p.dir, `Content/${CRATE.slice(6)}/..uasset`);
  put(p.dir, 'Content/Stray/Real.uasset');
  const s = snapshotProject({ projectDir: p.dir });
  assert.deepEqual(Object.keys(s.files), ['/Game/Stray/Real']);
  assert.deepEqual(s.skipped, ['Content/.umap', `Content/${CRATE.slice(6)}/..uasset`, 'Content/Stray/.uasset']);
  assert.deepEqual(snapshotProblems(s), []);
  assert.ok(!Object.keys(s.files).some((k) => k.endsWith('/') || k.endsWith('/.')));
  const r = buildReadback({ installRecord: GLB(), before: s, after: s });
  assert.ok(r.problems.some((x) => /the after snapshot left out 3 file\(s\) under Content with no package name/.test(x)));
  // A key no snapshot writes is still refused when read back from a file.
  assert.match(snapshotProblems({ ...s, files: { '/Game/X/': { size: 1, mtimeMs: 1 } } }).join(), /not a package path/);
});

test('a landed path the ledger would refuse is never attributed: a plugin folder named *.uplugin, a control character', (t) => {
  const p = project(t);
  const before = snapshotProject({ projectDir: p.dir });
  put(p.dir, 'Plugins/Marketplace/Foo.uplugin/Foo.uplugin');
  const r = buildReadback({ installRecord: PLUGIN(), before, after: snapshotProject({ projectDir: p.dir }) });
  assert.deepEqual([r.state, r.landedPaths], ['nothing-landed', []]);
  assert.ok(r.problems.some((x) => x.startsWith('"Plugins/Marketplace/Foo.uplugin": not a path the ledger can record')), r.problems.join('\n'));
  const files = { [`${CRATE}/SM\nX`]: { size: 1, mtimeMs: 1, ext: 'uasset' } };
  const ctl = buildReadback({ installRecord: GLB(), before: { ...before, files: {} }, after: { ...before, files } });
  assert.equal(ctl.state, 'nothing-landed');
  for (const path of [...r.landedPaths, ...ctl.landedPaths]) assert.equal(landedPathProblem(path), null);
});

test('a before snapshot taken after the after snapshot is flagged in the record', (t) => {
  const p = project(t);
  const future = { ...snapshotProject({ projectDir: p.dir }), takenAt: '2099-01-01T00:00:00.000Z' };
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`);
  const r = buildReadback({ installRecord: GLB(), before: future, after: snapshotProject({ projectDir: p.dir }) });
  assert.ok(r.problems.some((x) => /before snapshot \(takenAt 2099-01-01T00:00:00.000Z\) was taken after the after snapshot/.test(x)), r.problems.join('\n'));
});

test('facts read: a report that described none of the landed packages is facts not read; a partial one names the gaps', () => {
  const before = { schema: SNAPSHOT_SCHEMA, takenAt: '2026-01-01T00:00:00Z', scope: {}, files: {} };
  const after = { ...before, files: { [`${CRATE}/SM_Crate`]: { size: 1, mtimeMs: 1, ext: 'uasset' }, [`${CRATE}/M_Crate`]: { size: 1, mtimeMs: 1, ext: 'uasset' } } };
  const judge = (report) => buildReadback({ installRecord: GLB(), before, after, editorFacts: { classes: {}, meshes: [], materials: [], problems: [], ...report } });
  for (const [label, report] of [
    ['no assets at all (every package missing)', { assets: [] }],
    ['listed but not described (describers failed, loads returned nothing)', { assets: [{ package: `${CRATE}/SM_Crate`, class: 'StaticMesh', described: false }] }],
    ['an older report with no described flags', { assets: [{ package: `${CRATE}/SM_Crate`, class: 'StaticMesh' }] }],
  ]) {
    const r = judge(report);
    assert.deepEqual([r.factsRead, r.factsNotReadReason], [false, 'the editor report described none of the 2 landed package(s) (not in the asset registry, not loaded, or no describer)'], label);
  }
  const partial = judge({ assets: [{ package: `${CRATE}/SM_Crate`, class: 'StaticMesh', described: true }, { package: `${CRATE}/M_Crate`, class: 'Material', described: false }] });
  assert.deepEqual([partial.factsRead, partial.factsNotReadReason], [true, null]);
  assert.ok(partial.problems.includes(`the editor did not describe 1 of 2 landed package(s) (not in the asset registry, not loaded, or no describer): ${CRATE}/M_Crate`));
});

test('adapter + record: what fab_readback.py reports when it describes nothing gives factsRead false; a trailing newline is no package', (t) => {
  if (!PYTHON) return t.skip(NO_PYTHON);
  const packages = [`${CRATE}/SM_Crate`, `${CRATE}/M_Crate`];
  const before = { schema: SNAPSHOT_SCHEMA, takenAt: '2026-01-01T00:00:00Z', scope: {}, files: {} };
  const after = { ...before, files: Object.fromEntries(packages.map((k) => [k, { size: 1, mtimeMs: 1, ext: 'uasset' }])) };
  const judge = (report) => buildReadback({ installRecord: GLB(), before, after, editorFacts: report });
  const assets = ASSETS.filter((a) => packages.includes(a.package));
  const missing = runAdapter(request(packages), { assets: [] });
  assert.equal(judge(missing.report).factsRead, false, 'every package missing from the registry');
  const noDescribers = runAdapter(request(packages, { nativeReadBack: join(tmpdir(), 'fab-readback-no-native.py'), assetProbe: join(tmpdir(), 'fab-readback-no-probe.py') }), { assets });
  assert.deepEqual(noDescribers.report.assets.map((a) => a.described), [false, false]);
  assert.equal(judge(noDescribers.report).factsRead, false, 'both describers failed to load');
  const loadNone = runAdapter(request(packages), { assets, loadNone: true });
  assert.equal(judge(loadNone.report).factsRead, false, 'every load returned None');
  const badNames = runAdapter(request(['/Game/../x', `${CRATE}/My.Mesh`]), { assets });
  assert.equal(judge(badNames.report).factsRead, false, 'only names the editor cannot load');
  const good = runAdapter(request(packages), { assets });
  assert.deepEqual(good.report.assets.map((a) => [a.package, a.described]), [[`${CRATE}/SM_Crate`, true], [`${CRATE}/M_Crate`, true]]);
  assert.deepEqual([judge(good.report).factsRead, judge(good.report).factsNotReadReason], [true, null]);
  const newline = runAdapter(request([`${CRATE}/SM_Crate\n`]), { assets });
  assert.deepEqual([newline.report.packages, newline.loaded], [[], []]);
  assert.equal(landedContent({ landedPaths: [`${CRATE}/SM\nX`] }).length, 0);
});

// ---------- CLI: refusals and I/O failures (challenger m2 regressions)

/** Whether this platform refuses a rename over a read-only file: Windows does (EPERM), POSIX asks only the directory. */
function renameOverReadOnlyRefused(dir) {
  const target = join(dir, 'probe-target.json');
  const source = join(dir, 'probe-source.json');
  writeFileSync(target, 'x');
  writeFileSync(source, 'y');
  chmodSync(target, 0o444);
  let refused = false;
  try { renameSync(source, target); } catch { refused = true; }
  chmodSync(target, 0o644);
  rmSync(target, { force: true });
  rmSync(source, { force: true });
  return refused;
}

test('CLI: a ledger the system will not write (read-only) is refused after the read-back: exit 2, the record on stdout, the file as it was', (t) => {
  const p = project(t);
  const ledger = join(p.root, LEDGER_FILE_NAME);
  const runFile = writeJson(join(p.root, 'run.json'), driverRun(p));
  assert.equal(cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger', ledger).status, 1);
  const bytes = readFileSync(ledger);
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'x', LATER);
  const refused = renameOverReadOnlyRefused(p.root);
  t.diagnostic(`rename over a read-only file refused on ${process.platform}: ${refused}`);
  chmodSync(ledger, 0o444);
  let r;
  try { r = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger', ledger); } finally { chmodSync(ledger, 0o644); }
  assert.ok(r.json, `stdout is JSON, never empty: ${r.stderr}`);
  assert.deepEqual(readdirSync(p.root).filter((n) => n.endsWith('.tmp')), []);
  noAbsolutePaths(r.json, p.root);
  // The ledger line on stderr carries the redacted error too: no machine path.
  const ledgerLine = r.stderr.split('\n').find((l) => l.startsWith('ledger: ')) ?? '';
  assert.ok(ledgerLine && !ledgerLine.includes(p.root) && !/(?<![A-Za-z])[A-Za-z]:[\\/]/.test(ledgerLine), ledgerLine);
  if (refused) {
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual([r.json.readback.state, r.json.ledger.action], ['landed', 'refused']);
    assert.match(r.json.ledger.error, /^LEDGER_WRITE: FabLedger\.json could not be written and is left as it was: E[A-Z]+ \(rename\)$/);
    assert.deepEqual(readFileSync(ledger), bytes);
  } else {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.ledger.action, 'updated');
  }
});

test('CLI: an --out the system cannot make is refused before anything is written; empty values and a --before that is no snapshot exit 2', (t) => {
  const p = project(t);
  const ledger = join(p.root, LEDGER_FILE_NAME);
  const runFile = writeJson(join(p.root, 'run.json'), driverRun(p));
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'x', LATER);
  writeFileSync(join(p.root, 'afile'), 'x');
  const blocked = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger', ledger, '--out', join(p.root, 'afile', 'sub', 'out.json'));
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.match(blocked.stderr, /--out goes through .*afile, which is a file, not a folder/);
  assert.equal(existsSync(ledger), false, 'the ledger is not written when --out is refused');
  const logsBlocked = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--logs', join(p.root, 'afile', 'logs'));
  assert.equal(logsBlocked.status, 2, logsBlocked.stderr);
  const nul = writeJson(join(p.root, 'null.json'), null);
  const fls = writeJson(join(p.root, 'false.json'), false);
  const future = writeJson(join(p.root, 'future.json'), { ...snapshotProject({ projectDir: p.dir }), takenAt: '2099-01-01T00:00:00.000Z' });
  for (const [label, extra, pattern] of [
    ['--before null', ['--before', nul], /not a snapshot: the snapshot is not a JSON object/],
    ['--before false', ['--before', fls], /not a snapshot: the snapshot is not a JSON object/],
    ['--before from the future', ['--before', future], /later than now/],
    ['--before ""', ['--before', ''], /--before "" is empty/],
    ['--out ""', ['--out', ''], /--out "" is empty/],
    ['--logs ""', ['--logs', ''], /--logs "" is empty/],
    ['--engine ""', ['--engine', ''], /--engine "" is empty/],
    ['--ledger ""', ['--ledger', ''], /--ledger "" names no file/],
  ]) {
    const r = cli('--project', p.uproject, '--install-record', runFile, '--no-editor', ...extra);
    assert.equal(r.status, 2, `${label}: ${r.stderr}`);
    assert.match(r.stderr, pattern, label);
    assert.equal(r.stdout, '', label);
  }
  assert.equal(existsSync(ledger), false);
  // --ledger with no value at all is still the project's default.
  assert.equal(cli('--project', p.uproject, '--install-record', runFile, '--no-editor', '--ledger').status, 0);
  assert.ok(existsSync(join(p.dir, LEDGER_FILE_NAME)));
});

test('CLI: --out may not be the --before file; a stray nameless file never makes the driver\'s before snapshot unusable', (t) => {
  const p = project(t);
  const snap = join(p.root, 'before.json');
  assert.equal(cli('--project', p.uproject, '--snapshot-only', '--out', snap).status, 0);
  const snapBytes = readFileSync(snap, 'utf8');
  put(p.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'x', LATER);
  const runFile = writeJson(join(p.root, 'run-single.json'), GLB());
  const same = cli('--project', p.uproject, '--install-record', runFile, '--before', snap, '--no-editor', '--out', snap);
  assert.equal(same.status, 2, same.stderr);
  assert.match(same.stderr, /--out and --before are the same file/);
  assert.equal(readFileSync(snap, 'utf8'), snapBytes);
  // A Content/<X>/.uasset in the project when the driver snapshots it: left out, so the run's before is still a snapshot.
  const q = project(t, 'Stray');
  put(q.dir, 'Content/Stray/.uasset');
  const run = writeJson(join(q.root, 'run.json'), driverRun(q));
  put(q.dir, `Content/${CRATE.slice(6)}/SM_Crate.uasset`, 'x', LATER);
  const r = cli('--project', q.uproject, '--install-record', run, '--no-editor', '--ledger');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.json.readback.state, r.json.ledger.action], ['landed', 'created']);
});
