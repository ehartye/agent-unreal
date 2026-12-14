// node --test examples/unreal/fab_toolset/fab-audit.test.mjs  (no Unreal, no network; git must be on PATH, as other tests assume)
// Synthetic projects in unique temp folders: a .uproject, placeholder files where Fab would put content (a few bytes, never real
// assets), a ledger built with fab-ledger.mjs from records shaped like fab-ledger.test.mjs's (through m1's makeRecord), and a
// throwaway git repository. Copyleft markers are one-line strings written at run time, never licence texts. gh is never asked about
// a real repository: every fixture with a github.com remote either declares --visibility or names a gh command that is not gh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRecord } from './fab-driver-checks.mjs';
import { pythonOk } from './fab-driver-fixtures.mjs';
import { LEDGER_SCHEMA, buildEntry, serializeLedger } from './fab-ledger.mjs';
import {
  AUDIT_SCHEMA, CITATIONS, touchesFab, detectVisibility, findCopyleft, ghVisibility, githubRemote, gitTracking, inventoryProject, licenceClass, runAudit,
  sanitizeReason, sortFindings, spdxMarker,
} from './fab-audit-checks.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'fab_audit.mjs');
const T1 = '2026-01-02T03:04:05.006Z';
const ID = { rock: '00000000-0000-0000-0000-0000000000c1', tree: '00000000-0000-0000-0000-0000000000c2', pack: '00000000-0000-0000-0000-0000000000c3', plug: '00000000-0000-0000-0000-0000000000c4', mega: '00000000-0000-0000-0000-0000000000c5' };
const PLACEHOLDER = 'placeholder bytes, not an asset\n';

// ---------- fixtures

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'fab-audit-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const write = (dir, rel, text = PLACEHOLDER) => { const p = join(dir, ...rel.split('/')); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
/** <root>/<sub...>/Proj with Proj.uproject; returns the project folder. */
function makeProject(root, sub = 'Proj') {
  const dir = join(root, ...sub.split('/'));
  write(dir, `${basename(dir)}.uproject`, '{ "FileVersion": 3 }\n');
  return dir;
}
const gitIn = (cwd, args) => {
  const r = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr || r.error?.message);
  return r.stdout;
};
const initRepo = (cwd) => gitIn(cwd, ['init', '-q']);
const commitAll = (cwd) => { gitIn(cwd, ['add', '--', '.']); gitIn(cwd, ['commit', '-q', '-m', 'fixture']); };

// install_fab_listing, search_fab_my_library, search_fab_listings and get_fab_listing_details records, as fab-ledger.test.mjs builds them.
const installRecord = (listingId, assetFormat, kind) => makeRecord({
  tool: 'InstallFabListing',
  args: { listingId, assetFormat, ...(assetFormat === 'unreal-engine' ? { distributionMethod: kind === 'plugin' ? 'code_plugin' : 'asset_pack' } : {}) },
  raw: pythonOk({ listingId, assetFormat, title: 'Synthetic install title', status: 'handed-to-editor', kind, message: 'The download has started.' }),
  startedAt: T1,
  finishedAt: T1,
});
const libraryRecord = (listingId, slugs) => makeRecord({
  tool: 'SearchFabMyLibrary', args: {},
  raw: pythonOk({ query: '', results: [{ listingId, title: 'Library title', seller: 'Synthetic Seller', listingType: '3d-model', licenses: slugs, owned: true, installable: true, installOptions: [] }] }),
  finishedAt: T1,
});
const searchRecord = (listingId, names) => makeRecord({
  tool: 'SearchFabListings', args: { keywords: 'synthetic' },
  raw: pythonOk({ query: 'synthetic', results: [{ listingId, title: 'Search title', seller: 'Synthetic Seller', listingType: '3d-model', free: false, licenses: names.map((name, i) => ({ name, licenseId: `lic-${i}` })), installOptions: [] }] }),
  finishedAt: T1,
});
const detailsRecord = (listingId, { names, ai, title = 'Details title' }) => {
  const value = { listingId, title, seller: 'Synthetic Seller', listingType: '3d-model', description: 'Synthetic.', free: false, aiTrainingForbidden: ai, aiGenerated: false };
  if (names) value.licenses = names.map((name, i) => ({ name, licenseId: `lic-${i}`, free: false }));
  return makeRecord({ tool: 'GetFabListingDetails', args: { listingId }, raw: pythonOk(value), finishedAt: T1 });
};

/**
 * One ledger entry. held: entitlement slugs (library record); offered: licence display names; ai: true/false through details, null
 * for no details record (offered names then come from a search record).
 */
function entry({ listingId, assetFormat = 'glb', kind = 'content', landed = [], held = null, offered = null, ai = false, title }) {
  const records = [];
  if (held) records.push(libraryRecord(listingId, held));
  if (ai === null) { if (offered) records.push(searchRecord(listingId, offered)); } else records.push(detailsRecord(listingId, { names: offered, ai, title }));
  const readback = { schema: 'agent-unreal-fab-readback@1', listingId, assetFormat, kind, completionSignal: 'none', state: landed.length ? 'landed' : 'nothing-landed', landedPaths: landed };
  return buildEntry({ installRecord: installRecord(listingId, assetFormat, kind), records, readback });
}
const writeLedger = (dir, entries, name = 'FabLedger.json') => write(dir, name, serializeLedger({ schema: LEDGER_SCHEMA, entries }));

const ROCK_FILES = ['Content/Fab/Rock_Pile/SM_Rock.uasset', 'Content/Fab/Rock_Pile/T_Rock.uasset'];
const ROCK_LANDED = ['/Game/Fab/Rock_Pile/SM_Rock', '/Game/Fab/Rock_Pile/T_Rock'];
const rockFiles = (dir) => { for (const f of ROCK_FILES) write(dir, f); };

/** Runs the CLI: { status, doc, stdout, stderr }. */
function audit(args, { env = process.env } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000, windowsHide: true, env });
  let doc = null;
  if (r.stdout) doc = JSON.parse(r.stdout);
  return { status: r.status, doc, stdout: r.stdout, stderr: r.stderr };
}
const codes = (doc, severity) => doc.findings.filter((f) => !severity || f.severity === severity).map((f) => f.code);
const find = (doc, code) => doc.findings.filter((f) => f.code === code);
/** No git repository above root is consulted. */
const ceilingEnv = (root) => ({ ...process.env, GIT_CEILING_DIRECTORIES: realpathSync.native(root) });

// ---------- CLI: the main cases

test('a clean project passes: CC BY attributed, tracked, declared public; exit 0 and no warning or error', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['cc-by'], offered: ['CC-BY'], ai: false })]);
  write(dir, 'CREDITS.md', `- "Rock Pile" by Synthetic Seller, CC BY 4.0, listing ${ID.rock}\n`);
  initRepo(dir);
  commitAll(dir);
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.doc.schema, AUDIT_SCHEMA);
  assert.deepEqual(codes(r.doc).filter((c) => !c.startsWith('LEDGER_')), []);
  assert.deepEqual({ error: r.doc.summary.error, warning: r.doc.summary.warning }, { error: 0, warning: 0 });
  assert.equal(r.doc.exitCode, 0);
  assert.deepEqual(r.doc.visibility, { value: 'public', method: 'declared', detail: '--visibility public' });
  assert.deepEqual(r.doc.credits, { file: 'CREDITS.md' });
  assert.deepEqual(r.doc.git.state, 'tracked');
  assert.deepEqual(r.doc.content, [{ root: '/Game/Fab/Rock_Pile', category: 'fab-generic', files: 2, trackedFiles: 2, untrackedFiles: 0, indexOnlyFiles: 0, entries: [`${ID.rock}:glb`] }]);
  assert.equal(r.doc.entries[0].licence.class, 'cc-by');
  assert.equal(r.doc.entries[0].licence.basis, 'entitled');
  assert.equal(r.doc.entries[0].present, true);
  assert.equal(r.doc.entries[0].trackedFiles, 2);
  assert.deepEqual(r.doc.ledger, { location: 'project', name: 'FabLedger.json', exists: true, entries: 1 });
  assert.equal(r.doc.project, 'Proj');
  assert.equal(r.doc.uproject, 'Proj.uproject');
});

test('Standard content in a public repository: untracked is no error, tracked (staged) is FAB_RESTRICTED_PUBLIC with exit 1', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false })]);
  initRepo(dir);
  gitIn(dir, ['add', '--', 'Proj.uproject', 'FabLedger.json']);
  gitIn(dir, ['commit', '-q', '-m', 'fixture']);

  const untracked = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(untracked.status, 0, untracked.stderr);
  assert.deepEqual(codes(untracked.doc, 'error'), []);
  assert.deepEqual(untracked.doc.content[0].trackedFiles, 0);
  assert.deepEqual(untracked.doc.content[0].untrackedFiles, 2);

  gitIn(dir, ['add', '--', 'Content']); // staged, not committed: still tracked
  const tracked = audit(['--project', join(dir, 'Proj.uproject'), '--visibility', 'public']);
  assert.equal(tracked.status, 1);
  const [f] = find(tracked.doc, 'FAB_RESTRICTED_PUBLIC');
  assert.equal(f.severity, 'error');
  assert.equal(f.subject, `${ID.rock}:glb`);
  assert.match(f.message, /section 5\(a\)/);
  assert.match(f.message, /collaborators/);
  assert.match(f.cite, new RegExp(CITATIONS.eula.replace(/[.]/g, '\\.')));
  assert.equal(tracked.doc.exitCode, 1);

  const privately = audit(['--project', dir, '--visibility', 'private']);
  assert.equal(privately.status, 0);
  assert.deepEqual(codes(privately.doc, 'error'), []);
});

test('no remote: visibility unknown by detection ("no GitHub remote"), tracked restricted content gets FAB_VISIBILITY_UNDECIDED', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['professional'], ai: false })]);
  initRepo(dir);
  commitAll(dir);
  const r = audit(['--project', dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.doc.visibility, { value: 'unknown', method: 'detect', detail: 'no GitHub remote' });
  const [f] = find(r.doc, 'FAB_VISIBILITY_UNDECIDED');
  assert.equal(f.severity, 'warning');
  assert.match(f.message, /--visibility/);
  // A remote on another host is not GitHub either: gh is not run.
  gitIn(dir, ['remote', 'add', 'origin', 'https://git.example.invalid/example-owner/example-repo.git']);
  assert.deepEqual(audit(['--project', dir, '--visibility', 'detect']).doc.visibility, { value: 'unknown', method: 'detect', detail: 'no GitHub remote' });
});

test('a project in a subfolder of the repository: tracking is read relative to the project', (t) => {
  const root = tempRoot(t);
  initRepo(root);
  const dir = makeProject(root, 'games/Proj');
  rockFiles(dir);
  write(dir, 'Content/Fab/Rock_Pile/Untracked.uasset');
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ['/Game/Fab/Rock_Pile'], held: ['personal'], ai: false })]);
  gitIn(root, ['add', '--', ...ROCK_FILES.map((f) => `games/Proj/${f}`)]);
  gitIn(root, ['commit', '-q', '-m', 'fixture']);
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 1);
  assert.deepEqual(r.doc.content[0], { root: '/Game/Fab/Rock_Pile', category: 'fab-generic', files: 3, trackedFiles: 2, untrackedFiles: 1, indexOnlyFiles: 0, entries: [`${ID.rock}:glb`] });
  assert.equal(r.doc.entries[0].trackedFiles, 2);
});

test('a lower-case Content/fab folder is the Fab root; an asset pack outside /Game/Fab is found only through its landed paths', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  write(dir, 'Content/fab/rock_pile/SM_Rock.uasset');
  write(dir, 'Content/MyPack/Maps/Demo.umap');
  write(dir, 'Content/MyPack/Meshes/SM_Crate.uasset');
  write(dir, 'Content/Unrelated/SM_Mine.uasset'); // the project's own content: never inventoried
  writeLedger(dir, [
    entry({ listingId: ID.rock, landed: ['/Game/Fab/Rock_Pile/SM_Rock'], held: ['cc-0'], ai: false }),
    entry({ listingId: ID.pack, assetFormat: 'unreal-engine', landed: ['/Game/MyPack/Maps/Demo', '/Game/MyPack/Meshes'], held: ['legacy-uem'], ai: false }),
  ]);
  const r = audit(['--project', dir, '--visibility', 'private'], { env: ceilingEnv(root) });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.doc.content.map((c) => [c.root, c.category, c.files, c.entries]), [
    ['/Game/MyPack', 'asset-pack', 2, [`${ID.pack}:unreal-engine`]],
    ['/Game/fab/rock_pile', 'fab-generic', 1, [`${ID.rock}:glb`]],
  ]);
  assert.deepEqual(codes(r.doc).filter((c) => c === 'FAB_UNLEDGERED'), []);
  assert.equal(r.doc.git.state, 'not-a-checkout');
  const pack = r.doc.entries.find((e) => e.key === `${ID.pack}:unreal-engine`);
  assert.equal(pack.licence.class, 'legacy');
  assert.equal(pack.present, true);
});

test('a malformed ledger is LEDGER_UNREADABLE (exit 1) and every file is unledgered; a missing ledger is LEDGER_MISSING', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  write(dir, 'FabLedger.json', '{ "schema": "agent-unreal-fab-ledger@1", "entries": [ ');
  const env = ceilingEnv(root);
  const bad = audit(['--project', dir], { env });
  assert.equal(bad.status, 1);
  const [u] = find(bad.doc, 'LEDGER_UNREADABLE');
  assert.equal(u.severity, 'error');
  assert.match(u.message, /LEDGER_MALFORMED/);
  assert.equal(bad.doc.ledger.error.code, 'LEDGER_MALFORMED');
  assert.deepEqual(find(bad.doc, 'FAB_UNLEDGERED').map((f) => f.subject), ['/Game/Fab/Rock_Pile']);
  assert.deepEqual(find(bad.doc, 'NOT_A_CHECKOUT').map((f) => f.severity), ['info']);
  assert.equal(bad.doc.git.state, 'not-a-checkout');

  rmSync(join(dir, 'FabLedger.json'));
  const missing = audit(['--project', dir], { env });
  assert.equal(missing.status, 0);
  assert.deepEqual(find(missing.doc, 'LEDGER_MISSING').map((f) => f.severity), ['info']);
  assert.equal(missing.doc.ledger.exists, false);
  assert.deepEqual(find(missing.doc, 'FAB_UNLEDGERED').map((f) => f.subject), ['/Game/Fab/Rock_Pile']);
  // Not a checkout: nothing is tracked, so nothing can be public.
  assert.deepEqual(codes(missing.doc, 'error'), []);
});

test('usage errors and refusals exit 2 with nothing on stdout', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  const two = makeProject(root, 'Two');
  write(two, 'Other.uproject', '{}\n');
  const none = join(root, 'None');
  mkdirSync(none);
  mkdirSync(join(dir, 'LedgerFolder'));
  write(dir, 'notes.txt', 'x\n');
  for (const args of [
    [],
    ['--project'],
    ['--project', ''],
    ['--project', dir, '--bogus', 'x'],
    [`--project=${dir}`],
    ['--project', dir, dir],
    ['--project', dir, '--visibility', dir],
    ['--project', dir, '--project', dir],
    ['--project', join(root, 'missing')],
    ['--project', none],
    ['--project', two],
    ['--project', join(dir, 'notes.txt')],
    ['--project', dir, '--visibility', 'secret'],
    ['--project', dir, '--visibility', 'public', '--ledger', join(dir, 'LedgerFolder')],
    ['--project', dir, '--visibility', 'public', '--credits', join(dir, 'LedgerFolder')],
    ['--project', dir, '--visibility', 'public', '--credits', join(dir, 'missing.md')],
  ]) {
    const r = audit(args);
    assert.equal(r.status, 2, `${JSON.stringify(args.map((a) => a.replace(root, '<root>')))}: ${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /usage: node fab_audit\.mjs/);
    assert.ok(!r.stderr.includes(root) && !r.stderr.includes(basename(root)), `the refusal names no absolute path: ${r.stderr.split(root).join('<root>')}`);
  }
});

test('the output holds no absolute path, and the audit writes nothing (listing, sizes and times unchanged)', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  write(dir, 'Content/Fab/Loose/SM_Unknown.uasset');
  write(dir, 'Source/Proj/Gpl.cpp', '// SPDX-License-Identifier: GPL-3.0-only\n');
  writeLedger(dir, [entry({ listingId: ID.rock, landed: [...ROCK_LANDED, '/Game/Fab/Gone/SM_Gone'], held: ['personal'], ai: true })]);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeLedger(outside, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: true })], 'Ledger.json');
  write(outside, 'Credits.txt', 'none\n');
  initRepo(dir);
  commitAll(dir);
  const snapshot = () => {
    const out = [];
    const walk = (d, rel) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === '.git') continue;
        const p = join(d, e.name);
        const s = lstatSync(p);
        out.push(`${rel}/${e.name} ${s.size} ${s.mtimeMs}`);
        if (e.isDirectory()) walk(p, `${rel}/${e.name}`);
      }
    };
    walk(root, '');
    return out.sort();
  };
  const before = snapshot();
  const runs = [
    audit(['--project', dir]),
    audit(['--project', dir, '--visibility', 'public', '--ledger', join(outside, 'Ledger.json'), '--credits', join(outside, 'Credits.txt')]),
  ];
  assert.deepEqual(snapshot(), before);
  const real = realpathSync.native(root);
  for (const r of runs) {
    assert.ok([0, 1].includes(r.status), r.stderr);
    for (const text of [r.stdout, r.stderr]) {
      assert.ok(!text.includes(basename(root)), 'the temp folder name never appears');
      assert.ok(!text.includes(root) && !text.includes(real));
      assert.doesNotMatch(text, /(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\\\\\[^\\]/, 'no drive or UNC path');
    }
  }
  assert.deepEqual(runs[1].doc.ledger, { location: 'outside-project', name: 'Ledger.json', exists: true, entries: 1 });
  assert.deepEqual(runs[1].doc.credits, { file: 'Credits.txt' });
  assert.equal(runs[1].status, 1);
  assert.ok(codes(runs[1].doc).includes('FAB_RESTRICTED_PUBLIC'));
  assert.ok(codes(runs[1].doc).includes('FAB_UNDECIDED_PUBLIC'));
});

test('git not on PATH: GIT_UNAVAILABLE, tracking unknown (null), visibility unknown, no tracked-dependent finding', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false })]);
  const emptyBin = join(root, 'empty-bin');
  mkdirSync(emptyBin);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'path'));
  env.PATH = emptyBin;
  const r = audit(['--project', dir], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.doc.git.state, 'unavailable');
  assert.deepEqual(find(r.doc, 'GIT_UNAVAILABLE').map((f) => f.severity), ['warning']);
  assert.equal(r.doc.content[0].trackedFiles, null);
  assert.equal(r.doc.content[0].untrackedFiles, null);
  assert.equal(r.doc.entries[0].trackedFiles, null);
  assert.equal(r.doc.visibility.value, 'unknown');
  assert.equal(r.doc.visibility.method, 'detect');
  assert.deepEqual(codes(r.doc).filter((c) => ['FAB_VISIBILITY_UNDECIDED', 'FAB_RESTRICTED_PUBLIC'].includes(c)), []);
  assert.equal(r.doc.visibility.detail, 'git not available');
  assert.deepEqual(find(r.doc, 'FAB_TRACKING_UNDECIDED').map((f) => [f.subject, f.severity]), [['git', 'warning']]);
  // Declared public: still no error without tracking, but the undecided tracking is a warning; declared private needs nothing.
  const pub = audit(['--project', dir, '--visibility', 'public'], { env });
  assert.equal(pub.status, 0);
  assert.deepEqual(codes(pub.doc, 'warning').sort(), ['FAB_TRACKING_UNDECIDED', 'GIT_UNAVAILABLE']);
  assert.deepEqual(find(audit(['--project', dir, '--visibility', 'private'], { env }).doc, 'FAB_TRACKING_UNDECIDED'), []);
});

// ---------- the git index fills what the disk walk cannot see

test('content deleted from disk but still in the index counts as tracked: FAB_RESTRICTED_PUBLIC, exit 1, no LEDGER_PATH_ABSENT', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false })]);
  initRepo(dir);
  commitAll(dir);
  rmSync(join(dir, 'Content'), { recursive: true });
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.doc.content, [{ root: '/Game/Fab/Rock_Pile', category: 'fab-generic', files: 2, trackedFiles: 2, untrackedFiles: 0, indexOnlyFiles: 2, entries: [`${ID.rock}:glb`] }]);
  assert.deepEqual(codes(r.doc, 'error'), ['FAB_RESTRICTED_PUBLIC']);
  assert.deepEqual(find(r.doc, 'LEDGER_PATH_ABSENT'), []);
  assert.equal(r.doc.entries[0].present, true);
});

test('a non-ASCII case-only rename on disk: the indexed name is still tracked restricted content (exit 1)', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  write(dir, 'Content/Fab/Rock/\u00c4.uasset');
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ['/Game/Fab/Rock/\u00c4'], held: ['personal'], ai: false })]);
  initRepo(dir);
  commitAll(dir);
  renameSync(join(dir, 'Content/Fab/Rock/\u00c4.uasset'), join(dir, 'Content/Fab/Rock/tmp'));
  renameSync(join(dir, 'Content/Fab/Rock/tmp'), join(dir, 'Content/Fab/Rock/\u00e4.uasset'));
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(find(r.doc, 'FAB_RESTRICTED_PUBLIC').map((f) => f.subject), [`${ID.rock}:glb`]);
  // ASCII folding keeps the two spellings apart: the disk file is unledgered and untracked, the indexed one is index-only.
  assert.deepEqual(r.doc.content, [{ root: '/Game/Fab/Rock', category: 'fab-generic', files: 2, trackedFiles: 1, untrackedFiles: 1, indexOnlyFiles: 1, entries: [`${ID.rock}:glb`] }]);
  assert.deepEqual(find(r.doc, 'FAB_UNLEDGERED').map((f) => f.subject), ['/Game/Fab/Rock']);
});

test('a linked folder under Content/Fab: the walk does not follow it, the index reports what git tracks there (exit 1 in public)', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  write(dir, 'Store/Rock/SM_Rock.uasset');
  mkdirSync(join(dir, 'Content', 'Fab'), { recursive: true });
  const link = join(dir, 'Content', 'Fab', 'Rock');
  if (process.platform === 'win32') {
    // A junction needs no privilege; Git for Windows indexes the files under it as ordinary files.
    const made = spawnSync('cmd', ['/c', 'mklink', '/J', link, join(dir, 'Store', 'Rock')], { encoding: 'utf8', windowsHide: true });
    assert.equal(made.status, 0, made.stderr);
  } else {
    symlinkSync(join(dir, 'Store', 'Rock'), link, 'dir'); // git stores the link itself (mode 120000)
  }
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ['/Game/Fab/Rock/SM_Rock'], held: ['personal'], ai: false })]);
  initRepo(dir);
  commitAll(dir);
  assert.deepEqual(inventoryProject(dir, ['/Game/Fab/Rock/SM_Rock']), [], 'the disk walk alone sees nothing behind the link');
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 1, r.stderr);
  if (process.platform === 'win32') {
    assert.deepEqual(r.doc.content, [{ root: '/Game/Fab/Rock', category: 'fab-generic', files: 1, trackedFiles: 1, untrackedFiles: 0, indexOnlyFiles: 1, entries: [`${ID.rock}:glb`] }]);
    assert.deepEqual(codes(r.doc, 'error'), ['FAB_RESTRICTED_PUBLIC']);
  } else {
    // The link is one index entry, /Game/Fab/Rock: no ledger landed path covers it, so it is unledgered tracked content.
    assert.deepEqual(r.doc.content, [{ root: '/Game/Fab', category: 'other', files: 1, trackedFiles: 1, untrackedFiles: 0, indexOnlyFiles: 1, entries: [] }]);
    assert.deepEqual(codes(r.doc, 'error'), ['FAB_UNDECIDED_PUBLIC']);
  }
});

test('a submodule under Content/Fab: the gitlink is not a tracked file; its files count as untracked, with FAB_SUBMODULE (exit 0 in public)', (t) => {
  const root = tempRoot(t);
  const source = join(root, 'rock-source');
  write(source, 'SM_Rock.uasset');
  initRepo(source);
  commitAll(source);
  const dir = makeProject(root);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ['/Game/Fab/Rock/SM_Rock'], held: ['personal'], ai: false })]);
  initRepo(dir);
  gitIn(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'Content/Fab/Rock']);
  commitAll(dir);
  assert.match(gitIn(dir, ['ls-files', '--stage', '--', 'Content/Fab/Rock']), /^160000 /, 'git stores a gitlink');
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(codes(r.doc, 'error'), []);
  assert.deepEqual(find(r.doc, 'FAB_SUBMODULE').map((f) => [f.subject, f.severity]), [['Content/Fab/Rock', 'info']]);
  assert.deepEqual(r.doc.content, [{ root: '/Game/Fab/Rock', category: 'fab-generic', files: 1, trackedFiles: 0, untrackedFiles: 1, indexOnlyFiles: 0, entries: [`${ID.rock}:glb`] }]);
});

test('a caller\'s GIT_DIR (a hook in a linked worktree) does not change the result for a project in a repository subfolder', (t) => {
  const root = tempRoot(t);
  initRepo(root);
  const dir = makeProject(root, 'games/Proj');
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false })]);
  commitAll(root);
  const gitDir = gitIn(root, ['rev-parse', '--absolute-git-dir']).trim();
  const plain = audit(['--project', dir, '--visibility', 'public']);
  const hooked = audit(['--project', dir, '--visibility', 'public'], { env: { ...process.env, GIT_DIR: gitDir, GIT_INDEX_FILE: resolve(gitDir, 'index'), GIT_PREFIX: 'x/' } });
  assert.equal(plain.status, 1);
  assert.deepEqual(hooked.doc, plain.doc);
  assert.equal(hooked.doc.content[0].trackedFiles, 2);
});

test('a corrupt index is GIT_UNAVAILABLE and, with restricted content not declared private, FAB_TRACKING_UNDECIDED', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false })]);
  initRepo(dir);
  commitAll(dir);
  const index = resolve(dir, gitIn(dir, ['rev-parse', '--git-path', 'index']).trim());
  writeFileSync(index, 'not an index');
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.doc.git.state, 'unavailable');
  assert.deepEqual(codes(r.doc, 'warning').sort(), ['FAB_TRACKING_UNDECIDED', 'GIT_UNAVAILABLE']);
});

test('absolute paths in ledger titles, licence names and copyleft markers are redacted from the output', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  write(dir, 'Source/Leak.cpp', '// SPDX-License-Identifier: GPL-3.0-only see D:\\secret\\vendor\\COPYING and /srv/private/notes\n');
  writeLedger(dir, [entry({ listingId: ID.rock, landed: ROCK_LANDED, offered: ['Z:\\licences\\custom.txt'], ai: false, title: `Rock from ${dir} and \\\\server\\share\\x` })]);
  initRepo(dir);
  commitAll(dir);
  const r = audit(['--project', dir, '--visibility', 'public']);
  assert.equal(r.status, 1, r.stderr);
  for (const needle of [basename(root), 'secret', 'srv/private', 'licences\\', 'server\\share']) assert.ok(!r.stdout.includes(needle), needle);
  assert.match(r.doc.copyleft[0].marker, /^SPDX-License-Identifier: GPL-3\.0-only see <path>/);
  assert.match(r.doc.entries[0].title, /^Rock from <project> and <path>/);
});

test('a .git entry inside a Fab folder (a nested checkout or worktree file) is not content', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  rockFiles(dir);
  write(dir, 'Content/Fab/Rock_Pile/.git', 'gitdir: elsewhere\n');
  write(dir, 'Content/Fab/Nested/.git/config', '[core]\n');
  assert.deepEqual(inventoryProject(dir).map((f) => f.rel), ROCK_FILES);
});

// ---------- findings through runAudit

/** A committed project with the given files and ledger entries, audited with runAudit. */
function auditProject(t, { files = ROCK_FILES, entries = [], visibility = 'public', extra = {}, commit = true, credits = null } = {}) {
  const root = tempRoot(t);
  const dir = makeProject(root);
  for (const f of files) write(dir, f);
  for (const [rel, text] of Object.entries(extra)) write(dir, rel, text);
  if (entries) writeLedger(dir, entries);
  if (credits !== null) write(dir, 'CREDITS.md', credits);
  initRepo(dir);
  if (commit) commitAll(dir);
  else gitIn(dir, ['commit', '-q', '--allow-empty', '-m', 'empty']);
  return runAudit({ projectDir: dir, uprojectName: 'Proj.uproject', visibility });
}

test('licence unknown: FAB_LICENCE_UNKNOWN, and FAB_UNDECIDED_PUBLIC when tracked in public; unledgered tracked files too', (t) => {
  const doc = auditProject(t, {
    files: [...ROCK_FILES, 'Content/Fab/Loose/SM_Loose.uasset'],
    entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, offered: ['Personal', 'CC-BY'], ai: false })],
  });
  const key = `${ID.rock}:glb`;
  assert.deepEqual(find(doc, 'FAB_LICENCE_UNKNOWN').map((f) => [f.subject, f.severity]), [[key, 'warning']]);
  assert.match(find(doc, 'FAB_LICENCE_UNKNOWN')[0].message, /SearchFabMyLibrary/);
  assert.deepEqual(find(doc, 'FAB_UNDECIDED_PUBLIC').map((f) => [f.subject, f.severity]), [['/Game/Fab/Loose', 'error'], [key, 'error']]);
  assert.deepEqual(find(doc, 'FAB_UNLEDGERED').map((f) => f.subject), ['/Game/Fab/Loose']);
  assert.equal(doc.exitCode, 1);
  assert.deepEqual(doc.summary, { error: 2, warning: 2, info: 0 });
  // Order: errors, then warnings, then info; within one, by code then subject.
  assert.deepEqual(doc.findings.map((f) => f.code), ['FAB_UNDECIDED_PUBLIC', 'FAB_UNDECIDED_PUBLIC', 'FAB_LICENCE_UNKNOWN', 'FAB_UNLEDGERED']);
});

test('legacy content tracked in public cites the Epic Content License; unledgered or unknown content with undecided visibility is FAB_VISIBILITY_UNDECIDED', (t) => {
  const legacy = auditProject(t, { entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['legacy-uem'], ai: false })] });
  const [f] = find(legacy, 'FAB_RESTRICTED_PUBLIC');
  assert.ok(f.cite.includes(CITATIONS.legacy), f.cite);
  assert.match(f.message, /Epic Content License/);
  const reference = auditProject(t, { entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['uefn-reference-only'], ai: false })] });
  const [ref] = find(reference, 'FAB_RESTRICTED_PUBLIC');
  assert.match(ref.cite, /section 2\(d\)\(i\).*section 5\(a\)/);
  assert.match(ref.message, /reference asset only/);
  const undecided = auditProject(t, {
    files: [...ROCK_FILES, 'Content/Fab/Loose/SM_Loose.uasset'],
    entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, ai: false })],
    visibility: 'detect',
  });
  assert.equal(undecided.visibility.detail, 'no GitHub remote');
  assert.deepEqual(find(undecided, 'FAB_VISIBILITY_UNDECIDED').map((x) => [x.subject, x.severity]), [['/Game/Fab/Loose', 'warning'], [`${ID.rock}:glb`, 'warning']]);
  assert.equal(undecided.exitCode, 0);
});

test('CC BY without attribution: error when tracked in public, warning when private or untracked; attribution matches the listingId', (t) => {
  const e = () => [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['cc-by'], ai: false })];
  const pub = auditProject(t, { entries: e() });
  assert.deepEqual(find(pub, 'FAB_CCBY_UNATTRIBUTED').map((f) => f.severity), ['error']);
  assert.match(find(pub, 'FAB_CCBY_UNATTRIBUTED')[0].message, /no credits file/);
  const priv = auditProject(t, { entries: e(), visibility: 'private' });
  assert.deepEqual(find(priv, 'FAB_CCBY_UNATTRIBUTED').map((f) => f.severity), ['warning']);
  const untracked = auditProject(t, { entries: e(), commit: false });
  assert.deepEqual(find(untracked, 'FAB_CCBY_UNATTRIBUTED').map((f) => f.severity), ['warning']);
  const wrongLine = auditProject(t, { entries: e(), credits: 'Rock Pile by Synthetic Seller, CC BY 4.0\n' });
  assert.match(find(wrongLine, 'FAB_CCBY_UNATTRIBUTED')[0].message, /no line of CREDITS\.md names its listingId/);
  const ok = auditProject(t, { entries: e(), credits: `Rock Pile ${ID.rock} CC BY 4.0\n` });
  assert.deepEqual(find(ok, 'FAB_CCBY_UNATTRIBUTED'), []);
  assert.equal(ok.exitCode, 0);
});

test('credits file: found case-insensitively at the project root; ATTRIBUTION.txt is a fallback', (t) => {
  const e = [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['cc-by'], ai: false })];
  const lower = auditProject(t, { entries: e, extra: { 'credits.md': `${ID.rock}\n` } });
  assert.equal(lower.credits.file, 'credits.md');
  assert.deepEqual(find(lower, 'FAB_CCBY_UNATTRIBUTED'), []);
  const attribution = auditProject(t, { entries: e, extra: { 'ATTRIBUTION.txt': `${ID.rock}\n` } });
  assert.equal(attribution.credits.file, 'ATTRIBUTION.txt');
  assert.deepEqual(find(attribution, 'FAB_CCBY_UNATTRIBUTED'), []);
});

test('NoAI: true is FAB_NOAI (warning, EULA and Terms cited), null is FAB_NOAI_UNKNOWN (info, not false), false is nothing', (t) => {
  const run = (ai) => auditProject(t, { entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['cc-0'], offered: ['CC0'], ai })], visibility: 'private' });
  const yes = run(true);
  assert.deepEqual(find(yes, 'FAB_NOAI').map((f) => f.severity), ['warning']);
  assert.match(find(yes, 'FAB_NOAI')[0].message, /Generative AI Programs/);
  assert.match(find(yes, 'FAB_NOAI')[0].message, /16\(l\)/);
  assert.ok(find(yes, 'FAB_NOAI')[0].cite.includes(CITATIONS.terms));
  const unknown = run(null);
  assert.equal(unknown.entries[0].aiTrainingForbidden, null);
  assert.deepEqual(find(unknown, 'FAB_NOAI_UNKNOWN').map((f) => f.severity), ['info']);
  assert.deepEqual(find(unknown, 'FAB_NOAI'), []);
  const no = run(false);
  assert.deepEqual(codes(no), []);
});

test('copyleft files are reported only beside restricted or unknown Fab content; Saved, .git and node_modules are skipped', (t) => {
  const extra = {
    'Source/Proj/Gpl.cpp': '// SPDX-License-Identifier: GPL-3.0-only\nint x;\n',
    'Source/Proj/Lgpl.h': '/* SPDX-License-Identifier: LGPL-2.1-or-later */\n',
    'Source/Proj/Mit.cpp': '// SPDX-License-Identifier: MIT\n',
    'Plugins/ThirdParty/LICENSE': 'GNU GENERAL PUBLIC LICENSE\n',
    'Plugins/ThirdParty/COPYING.LESSER': 'GNU LESSER GENERAL PUBLIC LICENSE\n',
    'Content/Docs/LICENSE.txt': 'Creative Commons Attribution-ShareAlike 4.0\n',
    'Saved/Logs/LICENSE': 'GNU GENERAL PUBLIC LICENSE\n',
    'node_modules/x/LICENSE': 'GNU AFFERO GENERAL PUBLIC LICENSE\n',
  };
  const restricted = auditProject(t, { entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false })], visibility: 'private', extra });
  assert.deepEqual(restricted.copyleft, [
    { path: 'Content/Docs/LICENSE.txt', marker: 'Attribution-ShareAlike' },
    { path: 'Plugins/ThirdParty/COPYING.LESSER', marker: 'GNU LESSER GENERAL PUBLIC LICENSE' },
    { path: 'Plugins/ThirdParty/LICENSE', marker: 'GNU GENERAL PUBLIC LICENSE' },
    { path: 'Source/Proj/Gpl.cpp', marker: 'SPDX-License-Identifier: GPL-3.0-only' },
    { path: 'Source/Proj/Lgpl.h', marker: 'SPDX-License-Identifier: LGPL-2.1-or-later' },
  ]);
  const cl = find(restricted, 'FAB_COPYLEFT');
  assert.equal(cl.length, 5);
  assert.ok(cl.every((f) => f.severity === 'warning' && /section 6\(a\)/.test(f.cite) && /dynamic-linking/.test(f.message)));
  const permissive = auditProject(t, { entries: [entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['cc-0'], ai: false })], visibility: 'private', extra });
  assert.equal(permissive.copyleft.length, 5);
  assert.deepEqual(find(permissive, 'FAB_COPYLEFT'), []);
  const unledgered = auditProject(t, { entries: [], visibility: 'private', extra });
  assert.equal(find(unledgered, 'FAB_COPYLEFT').length, 5);
});

test('ledger paths: absent on disk is LEDGER_PATH_ABSENT only; Engine/Plugins is LEDGER_OUTSIDE_PROJECT; project plugins and shared Megascans materials', (t) => {
  const doc = auditProject(t, {
    files: [
      ...ROCK_FILES,
      'Plugins/Marketplace/FooTool/FooTool.uplugin', 'Plugins/Marketplace/FooTool/Source/Foo.cpp',
      'Content/Fab/Megascans/3D/Stone_abc/High/SM_Stone.uasset', 'Content/Fab/Materials/M_MS_Default.uasset', 'Content/Fab/Loose.uasset',
    ],
    entries: [
      entry({ listingId: ID.rock, landed: ROCK_LANDED, held: ['personal'], ai: false }),
      entry({ listingId: ID.tree, landed: ['/Game/Fab/Tree/SM_Tree'], held: ['bogus-slug'], ai: true }), // nothing on disk
      entry({ listingId: ID.plug, assetFormat: 'unreal-engine', kind: 'plugin', landed: ['Plugins/Marketplace/FooTool', 'Engine/Plugins/Marketplace/FooTool'], held: ['professional'], ai: false }),
      entry({ listingId: ID.mega, assetFormat: 'gltf', landed: ['/Game/Fab/Megascans/3D/Stone_abc'], held: ['personal'], ai: false }),
    ],
    visibility: 'private',
  });
  const tree = `${ID.tree}:glb`;
  assert.deepEqual(doc.findings.filter((f) => f.subject === tree).map((f) => [f.code, f.severity]), [['LEDGER_PATH_ABSENT', 'info']], 'an entry whose content is not in the project gets no licence finding');
  assert.equal(doc.entries.find((e) => e.key === tree).present, false);
  assert.equal(doc.entries.find((e) => e.key === tree).licence.class, 'unknown');
  assert.deepEqual(find(doc, 'LEDGER_OUTSIDE_PROJECT').map((f) => [f.subject, f.severity]), [[`${ID.plug}:unreal-engine`, 'info']]);
  assert.deepEqual(doc.content.map((c) => [c.root, c.category, c.files, c.entries.length]), [
    ['/Game/Fab', 'other', 1, 0],
    ['/Game/Fab/Materials', 'fab-materials', 1, 0],
    ['/Game/Fab/Megascans', 'fab-megascans', 1, 1],
    ['/Game/Fab/Rock_Pile', 'fab-generic', 2, 1],
    ['Plugins/Marketplace/FooTool', 'project-plugin', 2, 1],
  ]);
  // Shared materials are covered only when a ledger entry lists them.
  assert.deepEqual(find(doc, 'FAB_UNLEDGERED').map((f) => f.subject), ['/Game/Fab', '/Game/Fab/Materials']);
});

// ---------- pure parts

const asEntry = ({ held = null, offered = null }) => ({
  entitledLicenses: held === null ? null : { source: 'SearchFabMyLibrary', value: held },
  licenses: offered === null ? null : { source: 'GetFabListingDetails', value: offered.map((name) => (typeof name === 'string' ? { name, licenseId: 'x' } : name)) },
});

test('licence class: entitled preferred, cc-0 and cc-by decide, restricted kinds cite legacy first, offered must agree, empty lists do not decide', () => {
  const c = (spec) => licenceClass(asEntry(spec));
  assert.deepEqual([c({ held: ['personal'], offered: ['CC-BY'] }).class, c({ held: ['personal'], offered: ['CC-BY'] }).basis], ['standard', 'entitled']);
  assert.equal(c({ held: ['cc-by', 'personal'] }).class, 'cc-by');
  assert.equal(c({ held: ['cc-by', 'cc-0'] }).class, 'cc0');
  assert.equal(c({ held: ['professional', 'legacy-uem'] }).class, 'legacy');
  assert.deepEqual(c({ held: ['professional', 'legacy-uem'] }).slugs, ['professional', 'legacy-uem']);
  assert.equal(c({ held: ['uefn-reference-only'] }).class, 'reference-only');
  assert.equal(c({ held: ['personal', 'something-new'] }).class, 'unknown');
  assert.match(c({ held: ['personal', 'something-new'] }).detail, /something-new/);
  assert.equal(c({ held: [], offered: ['Personal', 'Professional'] }).basis, 'offered');
  assert.equal(c({ held: [], offered: ['Personal', 'Professional'] }).class, 'standard');
  assert.equal(c({ offered: ['CC-BY'] }).class, 'cc-by');
  assert.equal(c({ offered: ['cc by'] }).class, 'cc-by');
  assert.equal(c({ offered: ['CC0', 'cc_0'] }).class, 'cc0');
  const mixed = c({ offered: ['Personal', 'CC-BY'] });
  assert.equal(mixed.class, 'unknown');
  assert.match(mixed.detail, /SearchFabMyLibrary/);
  assert.equal(c({ offered: ['Personal', 'Enterprise'] }).class, 'unknown');
  assert.equal(c({ offered: [{ licenseId: 'no-name' }] }).class, 'unknown');
  // Names of Object.prototype members are not licence classes.
  for (const odd of ['constructor', 'toString', '__proto__']) {
    assert.equal(c({ held: [odd] }).class, 'unknown', odd);
    assert.equal(c({ offered: [odd] }).class, 'unknown', odd);
  }
  assert.deepEqual([c({ offered: [] }).class, c({ offered: [] }).basis], ['unknown', 'none']);
  assert.deepEqual([c({}).class, c({}).basis], ['unknown', 'none']);
});

test('GitHub remotes: only the exact host github.com counts', () => {
  for (const url of ['https://github.com/example-owner/example-repo.git', 'git@github.com:example-owner/example-repo.git', 'ssh://git@github.com/example-owner/example-repo', 'https://token@GitHub.com/example-owner/example-repo']) {
    assert.equal(githubRemote(`origin\t${url} (fetch)\norigin\t${url} (push)\n`), true, url);
  }
  for (const url of ['https://github.com.example.invalid/o/r', 'https://notgithub.com/o/r', 'git@github.com.example.invalid:o/r', 'https://gitlab.example.invalid/github.com/r', '../local/repo']) {
    assert.equal(githubRemote(`origin\t${url} (fetch)\n`), false, url);
  }
  assert.equal(githubRemote(''), false);
});

test('gh visibility: PUBLIC, PRIVATE, INTERNAL map; anything else is unknown with a reason and no absolute path', (t) => {
  const ok = (visibility) => ghVisibility({ status: 0, stdout: JSON.stringify({ visibility }), stderr: '' });
  assert.deepEqual([ok('PUBLIC').value, ok('PRIVATE').value, ok('INTERNAL').value, ok('ODD').value], ['public', 'private', 'internal', 'unknown']);
  assert.equal(ok('PUBLIC').method, 'gh');
  assert.equal(ghVisibility({ status: 0, stdout: 'not json', stderr: '' }).value, 'unknown');

  // Real spawns: a github.com remote, with a gh command that does not exist, and one that exits non-zero naming its folder.
  const root = tempRoot(t);
  const dir = makeProject(root);
  initRepo(dir);
  gitIn(dir, ['remote', 'add', 'origin', 'https://github.com/example-owner/example-repo.git']);
  const gitState = gitTracking(dir);
  assert.equal(gitState.state, 'tracked');
  const missing = detectVisibility({ projectDir: dir, gitState, ghCommand: join(root, 'no-such-gh') });
  assert.deepEqual(missing, { value: 'unknown', method: 'gh', detail: 'gh not available' });
  const failing = detectVisibility({ projectDir: dir, gitState, ghCommand: process.execPath }); // node: cannot find module "repo"
  assert.equal(failing.value, 'unknown');
  assert.equal(failing.method, 'gh');
  assert.match(failing.detail, /^gh failed: /);
  assert.ok(!failing.detail.includes(basename(root)), failing.detail);
  assert.ok(!failing.detail.includes('\n'));
  assert.deepEqual(detectVisibility({ projectDir: dir, declared: 'private', gitState }), { value: 'private', method: 'declared', detail: '--visibility private' });
  assert.deepEqual(detectVisibility({ projectDir: dir, gitState: { state: 'not-a-checkout' } }), { value: 'unknown', method: 'detect', detail: 'not a git checkout' });
});

test('sanitizeReason keeps one line and drops drive, UNC, POSIX and project paths; /Game paths stay', () => {
  const project = 'D:\\work\\Proj';
  assert.equal(sanitizeReason('fatal: D:\\work\\Proj\\x is bad\nsecond line', project), 'fatal: <project>\\x is bad');
  assert.equal(sanitizeReason('error at E:\\other\\place'), 'error at <path>');
  assert.equal(sanitizeReason('cannot open /var/tmp/abc/file for /Game/Fab/X'), 'cannot open <path> for /Game/Fab/X');
  assert.equal(sanitizeReason('\n\n  '), '');
});

test('SPDX: the copyleft identifier is reported as written; permissive and OR expressions', () => {
  assert.equal(spdxMarker('// SPDX-License-Identifier: LGPL-2.1-or-later\n'), 'SPDX-License-Identifier: LGPL-2.1-or-later');
  assert.equal(spdxMarker('# SPDX-License-Identifier: AGPL-3.0-only'), 'SPDX-License-Identifier: AGPL-3.0-only');
  assert.equal(spdxMarker('/* SPDX-License-Identifier: (MIT OR GPL-2.0-only) */'), 'SPDX-License-Identifier: (MIT OR GPL-2.0-only)');
  assert.equal(spdxMarker('<!-- SPDX-License-Identifier: CC-BY-SA-4.0 -->'), 'SPDX-License-Identifier: CC-BY-SA-4.0');
  assert.equal(spdxMarker('// SPDX-License-Identifier: MIT'), null);
  assert.equal(spdxMarker('// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception'), null);
  assert.equal(spdxMarker('mentions GPL-3.0 without a tag'), null);
});

test('copyleft limits: a binary asset is not read, an SPDX tag past 8 KiB is not seen, links are not followed', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  write(dir, 'Content/Fab/X/T_Tex.uasset', 'SPDX-License-Identifier: GPL-3.0-only\n'); // .uasset is not a text extension
  write(dir, 'Source/Late.cpp', `${'/'.repeat(9000)}\n// SPDX-License-Identifier: GPL-3.0-only\n`);
  write(dir, 'Source/Early.cpp', '// SPDX-License-Identifier: GPL-2.0-or-later\n');
  write(dir, 'Intermediate/Gen.cpp', '// SPDX-License-Identifier: GPL-2.0-or-later\n');
  write(dir, 'Docs/Intermediate/Kept.cpp', '// SPDX-License-Identifier: GPL-2.0-or-later\n'); // only top-level Intermediate is skipped
  assert.deepEqual(findCopyleft(dir).map((c) => c.path), ['Docs/Intermediate/Kept.cpp', 'Source/Early.cpp']);
});

test('inventory: every file under the Fab roots, any extension; a file right in Content/Fab groups under /Game/Fab', (t) => {
  const root = tempRoot(t);
  const dir = makeProject(root);
  write(dir, 'Content/Fab/Rock_Pile/readme.txt');
  write(dir, 'Content/Fab/Rock_Pile/.gitkeep');
  write(dir, 'Content/Fab/Top.uasset');
  write(dir, 'Plugins/marketplace/Bar/Bar.uplugin');
  write(dir, 'Plugins/Marketplace/stray.txt'); // not in a plugin folder: not Fab content
  write(dir, 'Plugins/Other/Baz/Baz.uplugin'); // not a Fab plugin root and not in the ledger
  assert.deepEqual(inventoryProject(dir).map((f) => [f.rel, f.key, f.root]), [
    ['Content/Fab/Rock_Pile/.gitkeep', '/Game/Fab/Rock_Pile/.gitkeep', '/Game/Fab/Rock_Pile'],
    ['Content/Fab/Rock_Pile/readme.txt', '/Game/Fab/Rock_Pile/readme', '/Game/Fab/Rock_Pile'],
    ['Content/Fab/Top.uasset', '/Game/Fab/Top', '/Game/Fab'],
    ['Plugins/marketplace/Bar/Bar.uplugin', 'Plugins/marketplace/Bar/Bar.uplugin', 'Plugins/marketplace/Bar'],
  ]);
  assert.deepEqual(inventoryProject(dir, ['Plugins/Other/Baz']).map((f) => f.root).filter((r) => r.includes('Other')), ['Plugins/Other/Baz']);
});

test('touchesFab: a folder at, in or around a Fab root or a landed path', () => {
  assert.equal(touchesFab('Content/Fab'), true);
  assert.equal(touchesFab('Content/fab/Rock'), true);
  assert.equal(touchesFab('Content'), true);
  assert.equal(touchesFab('Plugins/Marketplace/Foo'), true);
  assert.equal(touchesFab('Content/MyPack', ['/Game/MyPack/Maps/Demo']), true);
  assert.equal(touchesFab('Content/MyPack/Maps', ['/Game/MyPack']), true);
  assert.equal(touchesFab('Content/Other'), false);
  assert.equal(touchesFab('ThirdParty/lib', ['Engine/Plugins/Marketplace/X']), false);
});

test('sortFindings: error, warning, info, then code and subject', () => {
  const f = (severity, code, subject) => ({ severity, code, subject, message: '' });
  assert.deepEqual(sortFindings([f('info', 'A', 'x'), f('warning', 'B', 'y'), f('error', 'Z', 'b'), f('error', 'Z', 'a'), f('warning', 'A', 'z')]).map((x) => `${x.severity}:${x.code}:${x.subject}`),
    ['error:Z:a', 'error:Z:b', 'warning:A:z', 'warning:B:y', 'info:A:x']);
});
