// node --test examples/unreal/fab_toolset/fab-ac3.test.mjs  (no Unreal, no network, unique temp dirs)
// Tests fab-ac3-checks.mjs and fab_ac3.mjs: pre-flight refusals, --rehearsal / not-signed-in exit 1,
// non-ok install state stops, polling + editor close + readback + ledger + audit happy path, and receipt sanitization.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AC3_RECEIPT_SCHEMA, EXIT, ac3OutputProblem, buildAc3Receipt, buildStep1Calls, buildStep2Calls,
  classifyStep1, classifyStep2, leakedSellerStrings, parseAc3Args, snapshotSignature, step3PollDecision,
} from './fab-ac3-checks.mjs';
import { runAc3 } from './fab_ac3.mjs';
import { makeRecord } from './fab-driver-checks.mjs';
import { pythonError, pythonOk } from './fab-driver-fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'fab_ac3.mjs');
const LISTING_ID = '00000000-0000-0000-0000-0000000000a3';
const T1 = '2026-12-13T18:00:00.000Z';

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'fab-ac3-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeProject(root, { plugins = [
  { Name: 'PythonScriptPlugin', Enabled: true },
  { Name: 'ToolsetRegistry', Enabled: true },
  { Name: 'Fab', Enabled: true },
] } = {}) {
  const dir = join(root, 'Proj');
  mkdirSync(dir, { recursive: true });
  const uproject = join(dir, 'Proj.uproject');
  writeFileSync(uproject, JSON.stringify({ FileVersion: 3, Plugins: plugins }, null, 2));
  return { dir, uproject };
}

function makeFakeEngine(root) {
  const eng = join(root, 'UE_5.8');
  const files = [
    'Engine/Binaries/Win64/UnrealEditor.exe',
    'Engine/Plugins/Fab/Fab.uplugin',
    'Engine/Plugins/Experimental/ToolsetRegistry/ToolsetRegistry.uplugin',
  ];
  for (const rel of files) {
    const p = join(eng, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{}');
  }
  return eng;
}

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true });
}

// ---------- pure checks

test('parseAc3Args validates required flags, numbers, visibility, rehearsal and InstallFabListing args', () => {
  assert.equal(parseAc3Args([]).ok, false);
  const reh = parseAc3Args(['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal']);
  assert.equal(reh.ok, true, reh.errors.join('; '));
  assert.equal(reh.options.rehearsal, true);
  assert.equal(reh.options.libraryCount, 5);
  assert.equal(reh.options.pollSeconds, 300);

  const missingInstall = parseAc3Args(['--engine', 'E', '--project', 'P.uproject', '--out', 'O']);
  assert.equal(missingInstall.ok, false);
  assert.ok(missingInstall.errors.some((e) => e.includes('--listing-id')));
  assert.ok(missingInstall.errors.some((e) => e.includes('--asset-format')));

  const badUe = parseAc3Args([
    '--engine', 'E', '--project', 'P.uproject', '--out', 'O',
    '--listing-id', LISTING_ID, '--asset-format', 'unreal-engine',
  ]);
  assert.equal(badUe.ok, false);

  const goodUe = parseAc3Args([
    '--engine', 'E', '--project', 'P.uproject', '--out', 'O',
    '--listing-id', LISTING_ID, '--asset-format', 'unreal-engine',
    '--engine-version', 'UE_5.8', '--distribution-method', 'asset_pack',
    '--visibility', 'private', '--poll-seconds', '120', '--date', '2026-12-13',
  ]);
  assert.equal(goodUe.ok, true, goodUe.errors.join('; '));

  for (const bad of [
    ['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--bogus', '1'],
    ['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--rehearsal'],
    ['--engine', 'E', '--project', 'P.uproject', '--out', '', '--rehearsal'],
    ['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--visibility', 'secret'],
    ['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--library-count', '0'],
    ['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--poll-seconds', '-5'],
    ['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--date', '13-12-2026'],
  ]) {
    assert.equal(parseAc3Args(bad).ok, false, JSON.stringify(bad));
  }
});

test('ac3OutputProblem refuses any path inside the project folder as well as unsafe forms', () => {
  const uproject = 'C:\\work\\MyGame\\MyGame.uproject';
  assert.ok(ac3OutputProblem({ path: 'C:\\work\\MyGame', uproject, kind: 'logs', ignoreCase: true }));
  assert.ok(ac3OutputProblem({ path: 'C:\\work\\MyGame\\evidence', uproject, kind: 'logs', ignoreCase: true }));
  assert.ok(ac3OutputProblem({ path: 'C:\\work\\MyGame\\Content\\out', uproject, kind: 'logs', ignoreCase: true }));
  assert.ok(ac3OutputProblem({ path: 'C:\\work\\MyGame\\receipt.json', uproject, kind: 'out', flag: '--receipt', ignoreCase: true }));
  assert.ok(ac3OutputProblem({ path: '\\\\server\\share\\out', uproject, kind: 'logs', ignoreCase: true }));
  assert.equal(ac3OutputProblem({ path: 'C:\\work\\MyGame-evidence', uproject, kind: 'logs', ignoreCase: true }), null);
});

test('step3PollDecision transitions wait -> settled after settleMs unchanged, and timeout at deadline', () => {
  const nothing = { state: 'nothing-landed', landedPaths: [], added: [], changed: [], removed: [] };
  const landedA = { state: 'landed', landedPaths: ['/Game/Fab/Rock/SM_Rock'], added: ['Content/Fab/Rock/SM_Rock.uasset'], changed: [], removed: [] };
  const landedB = { state: 'landed', landedPaths: ['/Game/Fab/Rock/SM_Rock', '/Game/Fab/Rock/T_Rock'], added: ['Content/Fab/Rock/SM_Rock.uasset', 'Content/Fab/Rock/T_Rock.uasset'], changed: [], removed: [] };

  let st = step3PollDecision({ record: nothing, nowMs: 1000, firstLandedAtMs: null, lastChangedAtMs: null, lastSignature: null, deadlineMs: 50000, settleMs: 10000 });
  assert.equal(st.action, 'wait');
  st = step3PollDecision({ record: landedA, nowMs: 5000, ...st, deadlineMs: 50000, settleMs: 10000 });
  assert.equal(st.action, 'wait');
  assert.equal(st.firstLandedAtMs, 5000);
  // Snapshot changes -> resets settle clock
  st = step3PollDecision({ record: landedB, nowMs: 10000, ...st, deadlineMs: 50000, settleMs: 10000 });
  assert.equal(st.action, 'wait');
  assert.equal(st.lastChangedAtMs, 10000);
  // Still changing within settle window
  st = step3PollDecision({ record: landedB, nowMs: 15000, ...st, deadlineMs: 50000, settleMs: 10000 });
  assert.equal(st.action, 'wait');
  // Unchanged for >= 10s -> settled
  st = step3PollDecision({ record: landedB, nowMs: 20000, ...st, deadlineMs: 50000, settleMs: 10000 });
  assert.equal(st.action, 'settled');
  assert.equal(st.lastSignature, snapshotSignature(landedB));

  // Timeout when nothing landed
  const timed = step3PollDecision({ record: nothing, nowMs: 50000, firstLandedAtMs: null, lastChangedAtMs: null, lastSignature: null, deadlineMs: 50000, settleMs: 10000 });
  assert.equal(timed.action, 'timeout');
});

test('buildStep1Calls and buildStep2Calls build valid Fab toolset requests', () => {
  const s1 = buildStep1Calls({ libraryCount: 5, libraryKeywords: 'rock' });
  assert.deepEqual(s1, [{ tool: 'SearchFabMyLibrary', args: { count: 5, keywords: 'rock' } }]);
  const s2 = buildStep2Calls({ listingId: LISTING_ID, assetFormat: 'glb', title: 'Rock' });
  assert.deepEqual(s2.map((c) => c.tool), ['GetFabListingDetails', 'SearchFabMyLibrary', 'InstallFabListing']);
  assert.equal(s2[2].args.listingId, LISTING_ID);
  assert.equal(s2[2].args.assetFormat, 'glb');
});

// ---------- CLI pre-flight refusals (real subprocess, exit 2, nothing written)

test('CLI refuses bad flags, output inside project, missing project plugins and missing engine with exit 2', (t) => {
  const root = tempRoot(t);
  const { dir, uproject } = makeProject(root);
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');

  const badFlag = cli(['--bogus']);
  assert.equal(badFlag.status, EXIT.refused);
  assert.equal(badFlag.stdout, '');

  const outInside = cli(['--engine', eng, '--project', uproject, '--out', join(dir, 'evidence'), '--rehearsal']);
  assert.equal(outInside.status, EXIT.refused);
  assert.match(outInside.stderr, /outside the project folder/);
  assert.equal(existsSync(join(dir, 'evidence')), false);

  const badProj = makeProject(join(root, 'bad'), { plugins: [{ Name: 'Fab', Enabled: true }] });
  const noPlugins = cli(['--engine', eng, '--project', badProj.uproject, '--out', out, '--rehearsal']);
  assert.equal(noPlugins.status, EXIT.refused);
  assert.match(noPlugins.stderr, /PythonScriptPlugin/);
  assert.equal(existsSync(out), false);

  const noEngine = cli(['--engine', join(root, 'missing-engine'), '--project', uproject, '--out', out, '--rehearsal']);
  assert.equal(noEngine.status, EXIT.refused);
  assert.match(noEngine.stderr, /not found/);
  assert.equal(existsSync(out), false);
});

// ---------- orchestrated flows via runAc3 with injected runners

function makeDriverRun(records, { editor = {}, adapter = {}, readback } = {}) {
  return {
    schema: 'agent-unreal-fab-driver-run@1',
    mode: 'execute',
    launched: true,
    engineInfo: { buildVersion: '5.8.3 (CL 58902052)', fabVersion: '0.0.23' },
    editor: { launched: true, exit: 0, seconds: 12, timedOut: false, staysOpen: false, pid: 4242, spawnError: null, ...editor },
    adapter: {
      engineVersion: '5.8.4-0+UE5', pythonVersion: '3.11.8', registryAvailable: true,
      isToolsetRegistered: true, schemaToolNames: ['SearchFabListings', 'SearchFabSellers', 'GetFabListingDetails', 'SearchFabMyLibrary', 'InstallFabListing', 'FabSignIn'],
      refused: null, error: null, editorStaysOpen: editor.staysOpen ?? false, ...adapter,
    },
    records,
    ...(readback ? { readback } : {}),
  };
}

test('--rehearsal: SearchFabMyLibrary not-signed-in exits 1, writes sanitized receipt, never installs', async (t) => {
  const root = tempRoot(t);
  const { uproject } = makeProject(root);
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  const logs = [];

  const step1Doc = makeDriverRun([
    makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonError('Not signed in to Fab. Use fab_sign_in to sign in, then try again.'), startedAt: T1, finishedAt: T1 }),
  ]);
  const calls = [];
  const res = await runAc3(
    ['--engine', eng, '--project', uproject, '--out', out, '--date', '2026-12-13', '--rehearsal'],
    {
      say: (line) => logs.push(line),
      runNode: (script, args) => {
        calls.push({ script, args });
        return { status: 1, stdout: JSON.stringify(step1Doc), stderr: '', json: step1Doc };
      },
      machineTerms: ['SomeFakeUserName'],
    },
  );
  assert.equal(res.exitCode, EXIT.notOk);
  assert.equal(calls.length, 1);
  assert.equal(res.receipt.schema, AC3_RECEIPT_SCHEMA);
  assert.equal(res.receipt.mode, 'rehearsal');
  assert.equal(res.receipt.status, 'not-signed-in');
  assert.equal(res.receipt.steps.librarySearch.state, 'not-signed-in');
  assert.equal(res.receipt.steps.librarySearch.signedIn, false);
  assert.equal(res.receipt.steps.install, null);
  assert.ok(logs.some((l) => /Fab\.Login/i.test(l)));
  assert.equal(existsSync(join(out, 'fab-ac3-rehearsal-receipt.json')), true);
});

test('Step 2 non-ok install states stop cleanly and exit 1 without running Steps 3-5', async (t) => {
  const cases = [
    ['choose-file', pythonOk({ listingId: LISTING_ID, assetFormat: 'fbx', title: 'Secret Seller Title', status: 'choose-file', files: [{ fileId: 'f1', fileName: 'a.fbx' }], message: 'Multiple files available.' })],
    ['not-owned', pythonError("You don't appear to own a license to this listing, or it cannot be downloaded in that format.")],
    ['eula-not-accepted', pythonError('You must accept the Fab EULA (https://www.fab.com/eula) before downloading. This cannot be accepted from here: to accept it, open the Fab plugin in the editor and choose Add to library or Download on any item, then try the install again.')],
    ['already-in-progress', pythonOk({ listingId: LISTING_ID, assetFormat: 'glb', title: 'Secret Seller Title', status: 'already-in-progress', kind: 'content', message: 'Already downloading.' })],
  ];
  for (const [expectedState, installRaw] of cases) {
    const root = tempRoot(t);
    const { uproject } = makeProject(root);
    const eng = makeFakeEngine(root);
    const out = join(root, `ev-${expectedState}`);
    let step = 0;
    const res = await runAc3(
      ['--engine', eng, '--project', uproject, '--out', out, '--listing-id', LISTING_ID, '--asset-format', 'glb', '--date', '2026-12-13'],
      {
        say: () => {},
        machineTerms: ['SomeFakeUserName'],
        runNode: () => {
          step += 1;
          if (step === 1) {
            const d = makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonOk({ query: '', results: [{ listingId: LISTING_ID, title: 'Secret Seller Title', seller: 'Secret Seller Name', listingType: '3d-model' }] }) })]);
            return { status: 0, stdout: JSON.stringify(d), stderr: '', json: d };
          }
          const d = makeDriverRun([
            makeRecord({ tool: 'GetFabListingDetails', args: { listingId: LISTING_ID }, raw: pythonOk({ listingId: LISTING_ID, title: 'Secret Seller Title', seller: 'Secret Seller Name', listingType: '3d-model', fabUrl: 'https://www.fab.com/listings/secret', aiTrainingForbidden: false, aiGenerated: false }) }),
            makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 24 }, raw: pythonOk({ query: '', results: [] }) }),
            makeRecord({ tool: 'InstallFabListing', args: { listingId: LISTING_ID, assetFormat: 'glb' }, raw: installRaw }),
          ]);
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        },
      },
    );
    assert.equal(step, 2, expectedState);
    assert.equal(res.exitCode, EXIT.notOk, expectedState);
    assert.equal(res.receipt.status, 'blocked', expectedState);
    assert.equal(res.receipt.steps.install.installState, expectedState, expectedState);
    assert.equal(res.receipt.steps.waitAndClose, null, expectedState);
    const text = readFileSync(res.receiptPath, 'utf8');
    assert.equal(text.includes('Secret Seller Title'), false, 'no seller title leaked');
    assert.equal(text.includes('Secret Seller Name'), false, 'no seller name leaked');
    assert.equal(text.includes('https://www.fab.com/listings/secret'), false, 'no fabUrl leaked');
  }
});

test('happy path: library -> install-started -> poll until settled -> close editor -> readback+ledger -> audit -> sanitized receipt (exit 0)', async (t) => {
  const root = tempRoot(t);
  const { uproject } = makeProject(root);
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  let clock = 1000;
  let closedPid = null;
  let pollCount = 0;

  const res = await runAc3(
    [
      '--engine', eng, '--project', uproject, '--out', out,
      '--listing-id', LISTING_ID, '--asset-format', 'glb',
      '--visibility', 'private', '--poll-seconds', '60', '--poll-interval', '5', '--settle-seconds', '10',
      '--date', '2026-12-13',
    ],
    {
      say: () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      closeEditor: (pid) => { closedPid = pid; return { closed: true, method: 'mock-kill' }; },
      machineTerms: ['SomeFakeUserName'],
      runNode: (script, args) => {
        if (script.endsWith('fab_driver.mjs') && args.includes('SearchFabMyLibrary') && !args.includes('InstallFabListing')) {
          const d = makeDriverRun([
            makeRecord({
              tool: 'SearchFabMyLibrary', args: { count: 5 },
              raw: pythonOk({ query: '', results: [{ listingId: LISTING_ID, title: 'Private Seller Rock', seller: 'Private Seller Studio', listingType: '3d-model', licenses: ['personal'], owned: true, installable: true, installOptions: [] }] }),
            }),
          ]);
          return { status: 0, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        if (script.endsWith('fab_driver.mjs') && args.includes('InstallFabListing')) {
          const d = makeDriverRun([
            makeRecord({ tool: 'GetFabListingDetails', args: { listingId: LISTING_ID }, raw: pythonOk({ listingId: LISTING_ID, title: 'Private Seller Rock', seller: 'Private Seller Studio', listingType: '3d-model', fabUrl: 'https://www.fab.com/listings/000', aiTrainingForbidden: true, aiGenerated: false }) }),
            makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 24 }, raw: pythonOk({ query: '', results: [{ listingId: LISTING_ID, title: 'Private Seller Rock', seller: 'Private Seller Studio', listingType: '3d-model', licenses: ['personal'] }] }) }),
            makeRecord({ tool: 'InstallFabListing', args: { listingId: LISTING_ID, assetFormat: 'glb' }, raw: pythonOk({ listingId: LISTING_ID, assetFormat: 'glb', title: 'Private Seller Rock', status: 'handed-to-editor', kind: 'content', message: 'Download started.' }) }),
          ], { editor: { exit: null, staysOpen: true, pid: 9988 }, readback: { before: { files: { 'Content/Keep.uasset': { size: 10, mtimeMs: 1 } } } } });
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        if (script.endsWith('fab_readback.mjs') && args.includes('--no-editor')) {
          pollCount += 1;
          const rec = pollCount === 1
            ? { state: 'nothing-landed', landedPaths: [], added: [], changed: [], removed: [] }
            : { state: 'landed', landedPaths: ['/Game/Fab/Rock/SM_Rock'], added: ['Content/Fab/Rock/SM_Rock.uasset'], changed: [], removed: [] };
          return { status: pollCount === 1 ? 1 : 0, stdout: JSON.stringify(rec), stderr: '', json: rec };
        }
        if (script.endsWith('fab_readback.mjs') && args.includes('--ledger')) {
          const doc = {
            schema: 'agent-unreal-fab-readback-run@1',
            readback: {
              state: 'landed', factsRead: true, factsNotReadReason: null,
              landedPaths: ['/Game/Fab/Rock/SM_Rock'],
              classes: { StaticMesh: 1 },
              meshes: [{ path: '/Game/Fab/Rock/SM_Rock', triangles: 120 }],
              materials: [],
            },
            ledger: { action: 'created', path: '<project>/FabLedger.json' },
          };
          return { status: 0, stdout: JSON.stringify(doc), stderr: '', json: doc };
        }
        if (script.endsWith('fab_audit.mjs')) {
          const doc = {
            schema: 'agent-unreal-fab-audit@1',
            visibility: { value: 'private', method: 'declared', detail: '--visibility private' },
            git: { state: 'not-a-checkout', detail: 'not a git checkout' },
            findings: [{ severity: 'warning', code: 'FAB_NOAI', subject: `${LISTING_ID}:glb`, message: 'NoAI' }],
            summary: { error: 0, warning: 1, info: 0 },
            exitCode: 0,
          };
          return { status: 0, stdout: JSON.stringify(doc), stderr: '', json: doc };
        }
        throw new Error(`unexpected call: ${script} ${args.join(' ')}`);
      },
    },
  );

  assert.equal(res.exitCode, EXIT.ok);
  assert.equal(closedPid, 9988);
  assert.equal(res.receipt.status, 'pass');
  assert.equal(res.receipt.steps.librarySearch.ok, true);
  assert.equal(res.receipt.steps.install.handedToEditor, true);
  assert.equal(res.receipt.steps.waitAndClose.settled, true);
  assert.equal(res.receipt.steps.waitAndClose.editorClosed, true);
  assert.equal(res.receipt.steps.readbackAndLedger.factsRead, true);
  assert.equal(res.receipt.steps.readbackAndLedger.ledgerAction, 'created');
  assert.deepEqual(res.receipt.steps.readbackAndLedger.classes, { StaticMesh: 1 });
  assert.equal(res.receipt.steps.audit.exitCode, 0);
  assert.deepEqual(res.receipt.steps.audit.findingCodes, ['warning:FAB_NOAI']);

  const receiptText = readFileSync(res.receiptPath, 'utf8');
  assert.equal(receiptText.includes('Private Seller Rock'), false);
  assert.equal(receiptText.includes('Private Seller Studio'), false);
  assert.equal(receiptText.includes('https://www.fab.com/listings/000'), false);
  assert.equal(/^[\x09\x0a\x0d\x20-\x7e]+$/.test(receiptText), true, 'receipt is pure ASCII');
});

test('Step 3 timeout still closes the kept editor and exits 1', async (t) => {
  const root = tempRoot(t);
  const { uproject } = makeProject(root);
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  let clock = 0;
  let closedPid = null;

  const res = await runAc3(
    ['--engine', eng, '--project', uproject, '--out', out, '--listing-id', LISTING_ID, '--asset-format', 'glb', '--poll-seconds', '10', '--poll-interval', '5', '--date', '2026-12-13'],
    {
      say: () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      closeEditor: (pid) => { closedPid = pid; return { closed: true, method: 'mock-kill' }; },
      machineTerms: ['SomeFakeUserName'],
      runNode: (script, args) => {
        if (script.endsWith('fab_driver.mjs') && !args.includes('InstallFabListing')) {
          const d = makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonOk({ query: '', results: [] }) })]);
          return { status: 0, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        if (script.endsWith('fab_driver.mjs')) {
          const d = makeDriverRun([
            makeRecord({ tool: 'GetFabListingDetails', args: { listingId: LISTING_ID }, raw: pythonOk({ listingId: LISTING_ID, title: 'T', seller: 'S', listingType: '3d-model' }) }),
            makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 24 }, raw: pythonOk({ query: '', results: [] }) }),
            makeRecord({ tool: 'InstallFabListing', args: { listingId: LISTING_ID, assetFormat: 'glb' }, raw: pythonOk({ listingId: LISTING_ID, assetFormat: 'glb', title: 'T', status: 'handed-to-editor', kind: 'content', message: 'ok' }) }),
          ], { editor: { exit: null, staysOpen: true, pid: 7777 } });
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        return { status: 1, stdout: JSON.stringify({ state: 'nothing-landed', landedPaths: [], added: [], changed: [], removed: [] }), stderr: '', json: { state: 'nothing-landed', landedPaths: [], added: [], changed: [], removed: [] } };
      },
    },
  );
  assert.equal(res.exitCode, EXIT.notOk);
  assert.equal(closedPid, 7777, 'kept editor must be closed even on poll timeout');
  assert.equal(res.receipt.steps.waitAndClose.timedOut, true);
  assert.equal(res.receipt.steps.readbackAndLedger, null);
});

test('buildAc3Receipt sanitizes paths and non-ASCII, and leakedSellerStrings detects seller leaks', () => {
  const sampleProj = ['C:', 'Users', 'someone', 'Proj'].join('\\');
  const receipt = buildAc3Receipt({
    mode: 'rehearsal', date: '2026-12-13', status: 'not-signed-in', exitCode: 1,
    blockedReason: `Failed at ${sampleProj} with café`,
    replacements: [[sampleProj, '<project>']],
  });
  assert.equal(receipt.blockedReason, 'Failed at <project> with caf?');
  const rawRuns = [{ records: [{ result: { listingId: LISTING_ID, title: LISTING_ID } }, { result: { title: 'Unique Seller Asset', seller: 'Studio XYZ' } }] }];
  assert.deepEqual(leakedSellerStrings(`clean text with ${LISTING_ID}`, rawRuns), []);
  assert.deepEqual(leakedSellerStrings('mentions Unique Seller Asset here', rawRuns), ['Unique Seller Asset']);
  assert.equal(classifyStep1(null).state, 'no-record');
  assert.equal(classifyStep2(null).handedToEditor, false);
});

test('committed fab-ac3-rehearsal-receipt.json is sanitized ASCII and records unauthenticated not-signed-in rehearsal', () => {
  const receiptFile = join(HERE, 'fab-ac3-rehearsal-receipt.json');
  const raw = readFileSync(receiptFile, 'utf8');
  assert.equal(/^[\x09\x0a\x0d\x20-\x7e]+$/.test(raw), true, 'receipt must be pure ASCII');
  assert.doesNotMatch(raw, /[A-Za-z]:[\\/]|\\\\\\\\[^\\]|\/Users\/|\/home\//, 'receipt must hold no machine or home paths');
  const doc = JSON.parse(raw);
  assert.equal(doc.schema, AC3_RECEIPT_SCHEMA);
  assert.equal(doc.mode, 'rehearsal');
  assert.equal(doc.status, 'not-signed-in');
  assert.equal(doc.exitCode, EXIT.notOk);
  assert.equal(doc.engine.toolsetRegistered, true);
  assert.equal(doc.engine.toolCount, 6);
  assert.equal(doc.steps.librarySearch.ran, true);
  assert.equal(doc.steps.librarySearch.state, 'not-signed-in');
  assert.equal(doc.steps.librarySearch.signedIn, false);
  assert.equal(doc.steps.install, null);
});

test('committed fab-ac3-receipt.json and fab-ac3-asset-pack-receipt.json are sanitized ASCII MCP passes', () => {
  for (const [name, expectedFormat] of [
    ['fab-ac3-receipt.json', 'glb'],
    ['fab-ac3-asset-pack-receipt.json', 'unreal-engine'],
  ]) {
    const raw = readFileSync(join(HERE, name), 'utf8');
    assert.equal(/^[\x09\x0a\x0d\x20-\x7e]+$/.test(raw), true, `${name} must be pure ASCII`);
    assert.doesNotMatch(raw, /[A-Za-z]:[\\/]|\\\\\\\\[^\\]|\/Users\/|\/home\//, `${name} must hold no machine or home paths`);
    assert.doesNotMatch(raw, /5\.8\.[34]|\bCL\s*\d+/i, `${name} must hold no patch/changelist strings`);
    const doc = JSON.parse(raw);
    assert.equal(doc.schema, AC3_RECEIPT_SCHEMA, name);
    assert.equal(doc.mode, 'owner-run', name);
    assert.equal(doc.route, 'mcp', name);
    assert.equal(doc.status, 'pass', name);
    assert.equal(doc.exitCode, EXIT.ok, name);
    assert.equal(doc.engine.toolsetRegistered, true, name);
    assert.equal(doc.engine.toolCount, 6, name);
    assert.equal(doc.listing.assetFormat, expectedFormat, name);
    assert.equal(doc.steps.librarySearch.ok, true, name);
    assert.equal(doc.steps.librarySearch.signedIn, true, name);
    assert.equal(doc.steps.install.handedToEditor, true, name);
    assert.equal(doc.steps.waitAndClose.settled, true, name);
    assert.ok(doc.steps.waitAndClose.landedCount > 0, name);
    assert.equal(doc.steps.readbackAndLedger.factsRead, true, name);
    assert.equal(doc.steps.audit.exitCode, 0, name);
  }
});

test('--sign-in recovers from not-signed-in by launching FabSignIn, polling editor log for User logged in, closing spawned PID, and retrying library search', async (t) => {
  const root = tempRoot(t);
  const { uproject } = makeProject(root);
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  let clock = 0;
  let closedPid = null;
  let logReads = 0;
  let libCalls = 0;

  const res = await runAc3(
    ['--engine', eng, '--project', uproject, '--out', out, '--rehearsal', '--sign-in', '--sign-in-timeout', '30', '--date', '2026-12-13'],
    {
      say: () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      closeEditor: (pid) => { closedPid = pid; return { closed: true, method: 'mock-kill' }; },
      readSignInLog: () => {
        logReads += 1;
        return logReads >= 2 ? 'LogFab: Display: User logged in\n' : 'LogFab: Display: Waiting for OAuth...\n';
      },
      machineTerms: ['SomeFakeUserName'],
      runNode: (script, args) => {
        if (args.includes('FabSignIn')) {
          const d = makeDriverRun([
            makeRecord({ tool: 'FabSignIn', args: {}, raw: pythonOk({ status: 'browser-opened', message: 'Browser opened.' }) }),
          ], { editor: { exit: null, staysOpen: true, pid: 5151 } });
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        libCalls += 1;
        if (libCalls === 1) {
          const d = makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonError('Not signed in to Fab. Use fab_sign_in to sign in, then try again.') })]);
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        const d = makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonOk({ query: '', results: [{ listingId: LISTING_ID, title: 'Owned', seller: 'Studio', listingType: '3d-model' }] }) })]);
        return { status: 0, stdout: JSON.stringify(d), stderr: '', json: d };
      },
    },
  );
  assert.equal(res.exitCode, EXIT.ok);
  assert.equal(closedPid, 5151);
  assert.equal(libCalls, 2);
  assert.equal(res.receipt.status, 'rehearsal-signed-in');
  assert.equal(res.receipt.steps.signIn.loggedIn, true);
  assert.equal(res.receipt.steps.signIn.editorClosed, true);
  assert.equal(res.receipt.steps.librarySearch.ok, true);
});

test('--sign-in timeout closes spawned FabSignIn PID and exits 1', async (t) => {
  const root = tempRoot(t);
  const { uproject } = makeProject(root);
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  let clock = 0;
  let closedPid = null;

  const res = await runAc3(
    ['--engine', eng, '--project', uproject, '--out', out, '--rehearsal', '--sign-in', '--sign-in-timeout', '4', '--date', '2026-12-13'],
    {
      say: () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      closeEditor: (pid) => { closedPid = pid; return { closed: true, method: 'mock-kill' }; },
      readSignInLog: () => 'LogFab: still waiting...\n',
      machineTerms: ['SomeFakeUserName'],
      runNode: (script, args) => {
        if (args.includes('FabSignIn')) {
          const d = makeDriverRun([
            makeRecord({ tool: 'FabSignIn', args: {}, raw: pythonOk({ status: 'browser-opened', message: 'Browser opened.' }) }),
          ], { editor: { exit: null, staysOpen: true, pid: 5252 } });
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        const d = makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonError('Not signed in to Fab. Use fab_sign_in to sign in, then try again.') })]);
        return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
      },
    },
  );
  assert.equal(res.exitCode, EXIT.notOk);
  assert.equal(closedPid, 5252);
  assert.equal(res.receipt.status, 'not-signed-in');
  assert.equal(res.receipt.steps.signIn.timedOut, true);
  assert.equal(res.receipt.steps.signIn.editorClosed, true);
});

test('--mcp forwards loopback URL, skips closeEditor in Step 3, records route mcp, and refuses non-loopback URLs', async (t) => {
  assert.equal(parseAc3Args(['--engine', 'E', '--project', 'P.uproject', '--out', 'O', '--rehearsal', '--mcp', 'https://fab.com/mcp']).ok, false);

  const root = tempRoot(t);
  const { uproject } = makeProject(root, {
    plugins: [
      { Name: 'ModelContextProtocol', Enabled: true },
      { Name: 'PythonScriptPlugin', Enabled: true },
      { Name: 'ToolsetRegistry', Enabled: true },
      { Name: 'Fab', Enabled: true },
    ],
  });
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  let clock = 1000;
  let closeCalled = false;
  const seenMcpArgs = [];

  const res = await runAc3(
    [
      '--engine', eng, '--project', uproject, '--out', out,
      '--mcp', 'http://127.0.0.1:8766/mcp',
      '--listing-id', LISTING_ID, '--asset-format', 'glb',
      '--visibility', 'private', '--poll-seconds', '30', '--poll-interval', '5', '--settle-seconds', '0',
      '--date', '2026-12-14',
    ],
    {
      say: () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      closeEditor: () => { closeCalled = true; return { closed: true, method: 'should-not-run' }; },
      machineTerms: ['SomeFakeUserName'],
      runNode: (script, args) => {
        if (script.endsWith('fab_driver.mjs')) {
          seenMcpArgs.push(args);
          if (!args.includes('InstallFabListing')) {
            const d = { ...makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonOk({ query: '', results: [] }) })]), launched: false, route: 'mcp' };
            return { status: 0, stdout: JSON.stringify(d), stderr: '', json: d };
          }
          const d = {
            ...makeDriverRun([
              makeRecord({ tool: 'GetFabListingDetails', args: { listingId: LISTING_ID }, raw: pythonOk({ listingId: LISTING_ID, title: 'T', seller: 'S', listingType: '3d-model' }) }),
              makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 24 }, raw: pythonOk({ query: '', results: [] }) }),
              makeRecord({ tool: 'InstallFabListing', args: { listingId: LISTING_ID, assetFormat: 'glb' }, raw: pythonOk({ listingId: LISTING_ID, assetFormat: 'glb', title: 'T', status: 'handed-to-editor', kind: 'content', message: 'ok' }) }),
            ], { editor: { launched: false, route: 'mcp', exit: null, staysOpen: true, pid: null } }),
            launched: false, route: 'mcp',
          };
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        if (script.endsWith('fab_readback.mjs') && args.includes('--no-editor')) {
          const rec = { state: 'landed', landedPaths: ['/Game/Fab/Rock/SM_Rock'], added: ['Content/Fab/Rock/SM_Rock.uasset'], changed: [], removed: [] };
          return { status: 0, stdout: JSON.stringify(rec), stderr: '', json: rec };
        }
        if (script.endsWith('fab_readback.mjs') && args.includes('--ledger')) {
          const doc = {
            schema: 'agent-unreal-fab-readback-run@1',
            readback: { state: 'landed', factsRead: true, factsNotReadReason: null, landedPaths: ['/Game/Fab/Rock/SM_Rock'], classes: { StaticMesh: 1 }, meshes: [], materials: [] },
            ledger: { action: 'created', path: '<project>/FabLedger.json' },
          };
          return { status: 0, stdout: JSON.stringify(doc), stderr: '', json: doc };
        }
        const doc = { schema: 'agent-unreal-fab-audit@1', visibility: { value: 'private', method: 'declared', detail: '--visibility private' }, git: { state: 'not-a-checkout', detail: 'not a git checkout' }, findings: [], summary: { error: 0, warning: 0, info: 0 }, exitCode: 0 };
        return { status: 0, stdout: JSON.stringify(doc), stderr: '', json: doc };
      },
    },
  );
  assert.equal(res.exitCode, EXIT.ok);
  assert.equal(closeCalled, false, 'MCP mode must never kill the user editor');
  assert.equal(res.receipt.route, 'mcp');
  assert.equal(seenMcpArgs.length, 2);
  assert.ok(seenMcpArgs.every((a) => a.includes('--mcp') && a.includes('http://127.0.0.1:8766/mcp')));
});

test('--mcp Step 3 flushes newly imported /Game/Fab assets via AssetTools.save_assets once stabilized across two polls', async (t) => {
  const root = tempRoot(t);
  const { uproject } = makeProject(root, {
    plugins: [
      { Name: 'ModelContextProtocol', Enabled: true },
      { Name: 'PythonScriptPlugin', Enabled: true },
      { Name: 'ToolsetRegistry', Enabled: true },
      { Name: 'Fab', Enabled: true },
    ],
  });
  const eng = makeFakeEngine(root);
  const out = join(root, 'evidence');
  let clock = 1000;
  let findCalls = 0;
  const savedBatches = [];
  let flushed = false;

  const res = await runAc3(
    [
      '--engine', eng, '--project', uproject, '--out', out,
      '--mcp', 'http://127.0.0.1:8000/mcp',
      '--listing-id', LISTING_ID, '--asset-format', 'glb',
      '--visibility', 'private', '--poll-seconds', '60', '--poll-interval', '5', '--settle-seconds', '0',
      '--date', '2026-12-14',
    ],
    {
      say: () => {},
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      machineTerms: ['SomeFakeUserName'],
      findFabAssets: async () => {
        findCalls += 1;
        // Poll 1: only pre-existing asset; Poll 2 & 3: new asset appears and stabilizes
        const paths = findCalls === 1
          ? ['/Game/Fab/Old/SM_Old']
          : ['/Game/Fab/Old/SM_Old', '/Game/Fab/NewRock/SM_NewRock'];
        return { ok: true, paths, error: null };
      },
      saveFabAssets: async ({ assetPaths }) => {
        savedBatches.push(assetPaths);
        flushed = true;
        return { ok: true, saved: true, paths: assetPaths, error: null };
      },
      runNode: (script, args) => {
        if (script.endsWith('fab_driver.mjs') && !args.includes('InstallFabListing')) {
          const d = { ...makeDriverRun([makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 5 }, raw: pythonOk({ query: '', results: [] }) })]), launched: false, route: 'mcp' };
          return { status: 0, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        if (script.endsWith('fab_driver.mjs')) {
          const d = {
            ...makeDriverRun([
              makeRecord({ tool: 'GetFabListingDetails', args: { listingId: LISTING_ID }, raw: pythonOk({ listingId: LISTING_ID, title: 'T', seller: 'S', listingType: '3d-model' }) }),
              makeRecord({ tool: 'SearchFabMyLibrary', args: { count: 24 }, raw: pythonOk({ query: '', results: [] }) }),
              makeRecord({ tool: 'InstallFabListing', args: { listingId: LISTING_ID, assetFormat: 'glb' }, raw: pythonOk({ listingId: LISTING_ID, assetFormat: 'glb', title: 'T', status: 'handed-to-editor', kind: 'content', message: 'ok' }) }),
            ], {
              editor: { launched: false, route: 'mcp', exit: null, staysOpen: true, pid: null },
              adapter: { registeredToolsets: ['FabToolset.FabToolset', 'editor_toolset.toolsets.asset.AssetTools'] },
              readback: { before: { files: { '/Game/Fab/Old/SM_Old': { size: 10, mtimeMs: 1 } } } },
            }),
            launched: false, route: 'mcp',
          };
          return { status: 1, stdout: JSON.stringify(d), stderr: '', json: d };
        }
        if (script.endsWith('fab_readback.mjs') && args.includes('--no-editor')) {
          const rec = flushed
            ? { state: 'landed', landedPaths: ['/Game/Fab/NewRock/SM_NewRock'], added: ['Content/Fab/NewRock/SM_NewRock.uasset'], changed: [], removed: [] }
            : { state: 'nothing-landed', landedPaths: [], added: [], changed: [], removed: [] };
          return { status: flushed ? 0 : 1, stdout: JSON.stringify(rec), stderr: '', json: rec };
        }
        if (script.endsWith('fab_readback.mjs') && args.includes('--ledger')) {
          const doc = {
            schema: 'agent-unreal-fab-readback-run@1',
            readback: { state: 'landed', factsRead: true, factsNotReadReason: null, landedPaths: ['/Game/Fab/NewRock/SM_NewRock'], classes: { StaticMesh: 1 }, meshes: [], materials: [] },
            ledger: { action: 'created', path: '<project>/FabLedger.json' },
          };
          return { status: 0, stdout: JSON.stringify(doc), stderr: '', json: doc };
        }
        const doc = { schema: 'agent-unreal-fab-audit@1', visibility: { value: 'private', method: 'declared', detail: '--visibility private' }, git: { state: 'not-a-checkout', detail: 'not a git checkout' }, findings: [], summary: { error: 0, warning: 0, info: 0 }, exitCode: 0 };
        return { status: 0, stdout: JSON.stringify(doc), stderr: '', json: doc };
      },
    },
  );
  assert.equal(res.exitCode, EXIT.ok);
  assert.equal(findCalls, 3, 'polled once empty, twice with new asset before saving');
  assert.deepEqual(savedBatches, [['/Game/Fab/NewRock/SM_NewRock']], 'only newly imported /Game/Fab/ asset saved, never pre-existing or []');
});
