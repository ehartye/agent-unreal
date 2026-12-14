// node --test examples/unreal/fab_toolset/fab-mcp.test.mjs  (no Unreal, no external network; loopback 127.0.0.1:0 mock HTTP server)
// Tests fab-mcp-client.mjs and fab_driver.mjs --execute --mcp: loopback URL validation (R10), Mcp-Session-Id handshake,
// list_toolsets / describe_toolset / call_tool, cursor chaining, SSE text/event-stream progress + final response,
// error state classification, DELETE teardown, and CLI InstallFabListing before-snapshot without spawning an editor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStampedPlan } from './fab-driver-plan.mjs';
import { IDS, installStarted, listingsPage, mcpError, mcpOk } from './fab-driver-fixtures.mjs';
import { checkProject, parseCliArgs } from './fab-driver-cli-checks.mjs';
import {
  ASSET_TOOLS_TOOLSET, executeMcpPlan, findFabAssetsMcp, parseMcpHttpBody, parseToolsetList,
  saveFabAssetsMcp, validateMcpUrl,
} from './fab-mcp-client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRIVER_CLI = join(HERE, 'fab_driver.mjs');

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'fab-mcp-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function startMockMcpServer(t, handler) {
  const seen = { methods: [], headers: [], deleted: false };
  const server = http.createServer((req, res) => {
    seen.methods.push(req.method);
    seen.headers.push(req.headers);
    if (req.method === 'DELETE') {
      seen.deleted = true;
      res.writeHead(204);
      res.end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const msg = body ? JSON.parse(body) : {};
      handler(msg, req, res, seen);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/mcp`, seen };
}

test('validateMcpUrl accepts only loopback HTTP URLs with explicit port, no credentials/query/hash', () => {
  for (const good of ['http://127.0.0.1:8766/mcp', 'http://localhost:8766/mcp', 'http://[::1]:8766/mcp']) {
    assert.equal(validateMcpUrl(good).ok, true, good);
  }
  for (const bad of [
    '',
    'not-a-url',
    'https://fab.com/mcp',
    'https://127.0.0.1:8766/mcp',
    'http://fab.com:8766/mcp',
    'http://192.168.1.5:8766/mcp',
    'http://127.0.0.1/mcp',
    'http://user:pass@127.0.0.1:8766/mcp',
    'http://127.0.0.1:8766/mcp?foo=bar',
    'http://127.0.0.1:8766/mcp#frag',
  ]) {
    assert.equal(validateMcpUrl(bad).ok, false, bad);
  }
});

test('parseMcpHttpBody parses application/json and text/event-stream (SSE progress + final response)', () => {
  const jsonRes = parseMcpHttpBody('application/json', JSON.stringify({ jsonrpc: '2.0', id: 5, result: { ok: true } }), 5);
  assert.equal(jsonRes.ok, true);
  assert.deepEqual(jsonRes.message.result, { ok: true });

  const sse = [
    'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\r\n\r\n',
    'event: message\r\ndata: {"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"done"}]}}\r\n\r\n',
  ].join('');
  const sseRes = parseMcpHttpBody('text/event-stream; charset=utf-8', sse, 7);
  assert.equal(sseRes.ok, true);
  assert.equal(sseRes.events.length, 2);
  assert.equal(sseRes.message.id, 7);
  assert.equal(sseRes.message.result.content[0].text, 'done');
});

test('executeMcpPlan runs handshake, tool search, cursor chaining, SSE framing, error state, and DELETE teardown', async (t) => {
  const receivedCalls = [];
  const { url, seen } = await startMockMcpServer(t, (msg, req, res) => {
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-abc-123' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }));
      return;
    }
    if (msg.method === 'notifications/initialized') {
      assert.equal(req.headers['mcp-session-id'], 'sess-abc-123');
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { tools: [{ name: 'list_toolsets' }, { name: 'describe_toolset' }, { name: 'call_tool' }] },
      }));
      return;
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      if (name === 'list_toolsets') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify([{ name: 'FabToolset.FabToolset' }]) }] } }));
        return;
      }
      if (name === 'describe_toolset') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ name: 'FabToolset.FabToolset', version: '1.0', tools: [{ name: 'SearchFabListings' }, { name: 'SearchFabMyLibrary' }] }) }] },
        }));
        return;
      }
      if (name === 'call_tool') {
        receivedCalls.push(args);
        if (args.tool_name === 'SearchFabListings' && !args.arguments.cursor) {
          // Respond via SSE with progress notification + final JSON-RPC response
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const p1 = { ...listingsPage(), nextCursor: 'cur-page-2' };
          res.end(
            'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}\r\n\r\n'
            + `event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: mcpOk(p1) })}\r\n\r\n`,
          );
          return;
        }
        if (args.tool_name === 'SearchFabListings' && args.arguments.cursor === 'cur-page-2') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: mcpOk({ ...listingsPage(), nextCursor: '' }) }));
          return;
        }
        if (args.tool_name === 'SearchFabMyLibrary') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: mcpError('Not signed in to Fab. Use fab_sign_in to sign in, then try again.') }));
          return;
        }
      }
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unexpected request' }));
  });

  const built = buildStampedPlan([
    { tool: 'SearchFabListings', args: { keywords: 'rock', count: 3 } },
    { tool: 'SearchFabListings', args: { keywords: 'rock', count: 3 }, cursorFrom: 0 },
    { tool: 'SearchFabMyLibrary', args: { count: 5 } },
  ]);
  assert.equal(built.ok, true);

  const res = await executeMcpPlan({ mcpUrl: url, plan: built.plan });
  assert.equal(res.ok, true);
  assert.equal(seen.deleted, true, 'DELETE session teardown sent in finally');
  assert.equal(res.adapter.route, 'mcp');
  assert.equal(res.adapter.isToolsetRegistered, true);
  assert.equal(res.adapter.toolSearchMode, true);
  assert.equal(res.records.length, 3);
  assert.equal(res.records[0].route, 'mcp');
  assert.equal(res.records[0].state, 'ok');
  assert.equal(res.records[1].state, 'ok');
  assert.equal(receivedCalls[1].arguments.cursor, 'cur-page-2');
  assert.equal(res.records[2].state, 'not-signed-in');
  assert.equal(res.records[2].success, false);
});

test('fab_driver.mjs --execute --mcp refuses external URLs and runs InstallFabListing with readback.before without spawning an editor', async (t) => {
  assert.equal(parseCliArgs(['--execute', '--mcp', 'https://fab.com/mcp', '--call', 'SearchFabListings']).ok, false);
  assert.equal(checkProject(JSON.stringify({ Plugins: [{ Name: 'ModelContextProtocol', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: true }] }), { route: 'mcp' }).ok, true);
  assert.equal(checkProject(JSON.stringify({ Plugins: [{ Name: 'PythonScriptPlugin', Enabled: true }, { Name: 'ToolsetRegistry', Enabled: true }] }), { route: 'mcp' }).ok, false);

  const root = tempRoot(t);
  const projDir = join(root, 'McpProj');
  mkdirSync(join(projDir, 'Content'), { recursive: true });
  const uproject = join(projDir, 'McpProj.uproject');
  writeFileSync(uproject, JSON.stringify({
    FileVersion: 3,
    Plugins: [
      { Name: 'ModelContextProtocol', Enabled: true },
      { Name: 'ToolsetRegistry', Enabled: true },
      { Name: 'Fab', Enabled: true },
    ],
  }, null, 2));
  writeFileSync(join(projDir, 'Content', 'Keep.uasset'), 'placeholder');

  const { url } = await startMockMcpServer(t, (msg, req, res) => {
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-cli' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
      return;
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_toolsets' }, { name: 'describe_toolset' }, { name: 'call_tool' }] } }));
      return;
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args } = msg.params;
      if (name === 'list_toolsets') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '["FabToolset.FabToolset"]' }] } }));
        return;
      }
      if (name === 'describe_toolset') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"name":"FabToolset.FabToolset","version":"1.0","tools":[{"name":"InstallFabListing"}]}' }] } }));
        return;
      }
      if (name === 'call_tool' && args.tool_name === 'InstallFabListing') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: mcpOk(installStarted()) }));
        return;
      }
    }
    res.writeHead(400); res.end();
  });

  const run = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      DRIVER_CLI, '--execute', '--mcp', url, '--project', uproject,
      '--call', 'InstallFabListing', '--args', JSON.stringify({ listingId: IDS.listing, assetFormat: 'glb' }),
    ], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(run.status, 1, 'install-started exits 1 by design');
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.route, 'mcp');
  assert.equal(doc.editor.launched, false);
  assert.equal(doc.editor.pid, null);
  assert.equal(doc.records[0].state, 'install-started');
  assert.ok(doc.readback?.before?.files?.['/Game/Keep'], 'before snapshot taken for MCP install');
});

test('parseToolsetList parses both JSON and UE 5.8 bulleted text toolset lists', () => {
  assert.deepEqual(parseToolsetList('[{"name":"FabToolset.FabToolset"},{"name":"editor_toolset.toolsets.asset.AssetTools"}]'), [
    'FabToolset.FabToolset', 'editor_toolset.toolsets.asset.AssetTools',
  ]);
  const bulleted = [
    '- FabToolset.FabToolset: Searches Fab and installs assets.',
    '  Continuation line.',
    '- editor_toolset.toolsets.asset.AssetTools: Provides tools for interacting with assets.',
  ].join('\n');
  assert.deepEqual(parseToolsetList(bulleted), [
    'FabToolset.FabToolset', 'editor_toolset.toolsets.asset.AssetTools',
  ]);
});

test('findFabAssetsMcp and saveFabAssetsMcp filter to /Game/Fab/ and refuse empty or non-Fab paths', async (t) => {
  const receivedCalls = [];
  const { url, seen } = await startMockMcpServer(t, (msg, req, res) => {
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-assets' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }));
      return;
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_toolsets' }, { name: 'describe_toolset' }, { name: 'call_tool' }] } }));
      return;
    }
    if (msg.method === 'tools/call' && msg.params.name === 'call_tool') {
      const a = msg.params.arguments;
      receivedCalls.push(a);
      if (a.toolset_name === ASSET_TOOLS_TOOLSET && a.tool_name === 'find_assets') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ returnValue: ['/Game/Fab/Rock/SM_Rock', '/Game/Other/IgnoreMe'] }) }] },
        }));
        return;
      }
      if (a.toolset_name === ASSET_TOOLS_TOOLSET && a.tool_name === 'save_assets') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ returnValue: true }) }] },
        }));
        return;
      }
    }
    res.writeHead(400); res.end();
  });

  const found = await findFabAssetsMcp({ mcpUrl: url });
  assert.equal(found.ok, true);
  assert.deepEqual(found.paths, ['/Game/Fab/Rock/SM_Rock']);
  assert.equal(seen.deleted, true);

  // Refuses empty or non-/Game/Fab/ lists without ever hitting save_assets
  const countBefore = receivedCalls.length;
  const refusedEmpty = await saveFabAssetsMcp({ mcpUrl: url, assetPaths: [] });
  assert.equal(refusedEmpty.ok, false);
  const refusedOther = await saveFabAssetsMcp({ mcpUrl: url, assetPaths: ['/Game/Other/NotFab'] });
  assert.equal(refusedOther.ok, false);
  assert.equal(receivedCalls.length, countBefore, 'refused saves must not send MCP calls');

  // Saves only /Game/Fab/ paths
  const saved = await saveFabAssetsMcp({ mcpUrl: url, assetPaths: ['/Game/Fab/Rock/SM_Rock', '/Game/Other/IgnoreMe'] });
  assert.equal(saved.ok, true);
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.paths, ['/Game/Fab/Rock/SM_Rock']);
  assert.deepEqual(receivedCalls.at(-1).arguments, { asset_paths: ['/Game/Fab/Rock/SM_Rock'] });
});
