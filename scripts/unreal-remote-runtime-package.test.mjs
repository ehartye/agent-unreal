import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runtimePackage } from './lib/unreal-remote/transport.mjs';
import { unpack } from './lib/unreal-remote/files.mjs';

test('runtimePackage unpacks the remote-runner closure, imports endpoint.mjs cleanly, and excludes tests and unrelated scripts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'unreal-remote-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = runtimePackage(dir);
  const unpacked = join(dir, 'unpacked');
  const members = unpack(first.file, unpacked).map((m) => m.path);

  const secondDir = join(dir, 'second');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(secondDir);
  const second = runtimePackage(secondDir);
  assert.deepEqual(second.identity, first.identity, 'runtimePackage must be deterministic');

  // Required runtime files (including non-imported PowerShell/C#/helper entrypoints and schemas)
  const required = [
    'scripts/lib/unreal-remote/endpoint.mjs',
    'scripts/lib/unreal-remote/worker.mjs',
    'scripts/lib/unreal-remote/materialize.mjs',
    'scripts/lib/unreal-remote/windows.ps1',
    'scripts/lib/unreal-verify/manifest.mjs',
    'scripts/lib/unreal-verify/qualification.mjs',
    'scripts/lib/unreal-verify/runner.mjs',
    'scripts/lib/unreal-run/controller.mjs',
    'scripts/lib/unreal-run/contracts.mjs',
    'scripts/lib/unreal-run/identity.mjs',
    'scripts/lib/unreal-run/helper.ps1',
    'scripts/lib/unreal-run/helper-host.mjs',
    'scripts/lib/unreal-run/gate.mjs',
    'scripts/lib/unreal-run/observe.ps1',
    'scripts/lib/unreal-run/contention.ps1',
    'scripts/lib/unreal-run/contention.mjs',
    'scripts/lib/unreal-run/pinned-members.ps1',
    'scripts/lib/unreal-run/native.cs',
    'scripts/lib/unreal-run/recovery.mjs',
    'scripts/agent-verify/contracts.mjs',
    'scripts/agent-verify/artifacts.mjs',
    'scripts/agent-verify/capture.mjs',
    'scripts/agent-verify/schema.mjs',
    'scripts/agent-verify/statistics.mjs',
    'scripts/agent-verify/schemas/document-v1.schema.json',
    'scripts/agent-verify/schemas/receipt-v1.schema.json',
    'scripts/agent-verify/schemas/source-v1.schema.json',
    'examples/unreal/automation_test/automation_report.mjs',
  ];
  for (const rel of required) {
    assert.ok(members.includes(rel), `runtime.uar must include ${rel}`);
    assert.ok(existsSync(join(unpacked, rel)), `unpacked runtime must contain ${rel}`);
  }

  // Excluded files: tests, acceptance scripts, fixtures, docs, linters, and C++ example modules
  assert.deepEqual(members.filter((p) => p.endsWith('.test.mjs')), [], 'runtime.uar must exclude all *.test.mjs');
  assert.deepEqual(members.filter((p) => p.includes('/fixtures/')), [], 'runtime.uar must exclude fixtures/**');
  assert.deepEqual(members.filter((p) => p.endsWith('/README.md') || p === 'README.md'), [], 'runtime.uar must exclude README.md files');
  assert.deepEqual(
    members.filter((p) => p.startsWith('examples/unreal/automation_test/module/')),
    [],
    'runtime.uar must exclude examples/unreal/automation_test/module/**',
  );
  for (const excluded of [
    'scripts/lib/unreal-run/native-acceptance.mjs',
    'scripts/lint-skills.mjs',
    'scripts/scan-unicode.mjs',
    'scripts/check.mjs',
    'scripts/skill-citations.mjs',
  ]) {
    assert.ok(!members.includes(excluded), `runtime.uar must exclude ${excluded}`);
  }

  // Only import endpoint.mjs; never invoke endpoint(), which throws on non-Windows.
  const endpointUrl = pathToFileURL(join(unpacked, 'scripts/lib/unreal-remote/endpoint.mjs')).href;
  const mod = await import(endpointUrl);
  assert.equal(typeof mod.endpoint, 'function');
  assert.equal(typeof mod.startRemote, 'function');
  assert.equal(typeof mod.statusRemote, 'function');
});
