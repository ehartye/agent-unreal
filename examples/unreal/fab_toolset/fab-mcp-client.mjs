// Dependency-free loopback Streamable HTTP MCP client for Epic's UE 5.8 ModelContextProtocol server.
// Talks ONLY to local loopback HTTP endpoints (127.0.0.1, localhost, [::1]) with an explicit port — never external hosts.
// Supports both application/json and text/event-stream (SSE) responses, Mcp-Session-Id / Mcp-Protocol-Version headers,
// tool-search mode (list_toolsets / describe_toolset / call_tool) and direct tool mode, cursor chaining, and best-effort DELETE.
import { TOOLSET, makeRecord } from './fab-driver-checks.mjs';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const ASSET_TOOLS_TOOLSET = 'editor_toolset.toolsets.asset.AssetTools';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Validates that `rawUrl` is strictly a loopback HTTP URL with an explicit port (1..65535), no credentials,
 * and no query or hash. Refuses all external hosts, non-HTTP schemes, and ambiguous forms (R10 guardrail).
 */
export function validateMcpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: '--mcp must be a non-empty loopback HTTP URL (e.g. http://127.0.0.1:8766/mcp)' };
  }
  let parsed;
  try { parsed = new URL(rawUrl); } catch {
    return { ok: false, error: `--mcp is not a valid URL: ${JSON.stringify(rawUrl)}` };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: `--mcp must use http: on loopback, not ${JSON.stringify(parsed.protocol)}` };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: `--mcp allows loopback hosts only (127.0.0.1, localhost, [::1]), refused ${JSON.stringify(parsed.hostname)}` };
  }
  if (!parsed.port) {
    return { ok: false, error: '--mcp must specify an explicit port (1..65535)' };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `--mcp port must be 1..65535, not ${JSON.stringify(parsed.port)}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '--mcp must not contain credentials' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: '--mcp must not contain a query string or fragment' };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Parses an MCP Streamable HTTP response body (application/json or text/event-stream).
 * For SSE, collects all parsed JSON-RPC payloads across `event: message` frames and returns the response matching `expectedId`.
 */
export function parseMcpHttpBody(contentType, text, expectedId) {
  const ct = String(contentType ?? '').toLowerCase();
  const body = String(text ?? '');
  if (ct.includes('text/event-stream')) {
    const events = [];
    for (const block of body.split(/\r?\n\r?\n/)) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (!dataLines.length) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload) continue;
      try { events.push(JSON.parse(payload)); } catch { /* ignore non-JSON SSE comments/pings */ }
    }
    const match = events.find((e) => e && typeof e === 'object' && e.id === expectedId);
    if (!match) return { ok: false, error: `SSE stream contained no JSON-RPC response for id ${expectedId}`, events };
    return { ok: true, message: match, events };
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch {
    return { ok: false, error: 'MCP server returned non-JSON response body', events: [] };
  }
  if (Array.isArray(parsed)) {
    const match = parsed.find((e) => e && typeof e === 'object' && e.id === expectedId);
    if (!match) return { ok: false, error: `JSON-RPC batch contained no response for id ${expectedId}`, events: parsed };
    return { ok: true, message: match, events: parsed };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'MCP server returned non-object JSON-RPC response', events: [] };
  }
  return { ok: true, message: parsed, events: [parsed] };
}

function firstText(result) {
  const items = Array.isArray(result?.content) ? result.content : [];
  const hit = items.find((c) => c && c.type === 'text' && typeof c.text === 'string');
  return hit ? hit.text : null;
}

function parseJsonSafe(text) {
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * Parses `list_toolsets` text into a sorted list of unique toolset names.
 * Supports both JSON arrays/objects and UE 5.8's bulleted `- <ToolsetName>: <description>` format.
 */
export function parseToolsetList(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const parsed = parseJsonSafe(text);
  if (parsed !== null) {
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.toolsets) ? parsed.toolsets : [];
    return [...new Set(list.map((x) => (typeof x === 'string' ? x : x?.name)).filter((n) => typeof n === 'string'))].sort();
  }
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^-\s+([A-Za-z0-9_.]+)\s*:/.exec(line);
    if (m) names.push(m[1]);
  }
  return [...new Set(names)].sort();
}

/**
 * Executes a validated stamped Fab driver plan against a running UE 5.8 ModelContextProtocol loopback server.
 * Performs initialize -> notifications/initialized -> tools/list -> optional list_toolsets/describe_toolset ->
 * serial tools/call for each planned Fab call -> best-effort DELETE in finally.
 */
export async function executeMcpPlan({
  mcpUrl, plan, timeoutMs = 600000, callTimeoutMs = 60000, fetchImpl = globalThis.fetch,
}) {
  const checked = validateMcpUrl(mcpUrl);
  if (!checked.ok) {
    return { ok: false, error: checked.error, adapter: null, records: [] };
  }
  const url = checked.url;
  let sessionId = null;
  let protocolVersion = MCP_PROTOCOL_VERSION;
  let nextId = 1;
  const overallDeadline = Date.now() + timeoutMs;

  const remainingMs = () => Math.max(1000, Math.min(callTimeoutMs, overallDeadline - Date.now()));

  async function postJsonRpc(method, params, { isNotification = false } = {}) {
    const id = isNotification ? undefined : nextId++;
    const payload = isNotification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params };
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    if (protocolVersion) headers['Mcp-Protocol-Version'] = protocolVersion;

    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(remainingMs()),
    });
    const sid = res.headers?.get?.('mcp-session-id');
    if (sid) sessionId = sid;
    if (isNotification) return { ok: res.ok || res.status === 202, status: res.status };
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `MCP HTTP ${res.status}: ${text.slice(0, 200).trim()}` };
    }
    const parsed = parseMcpHttpBody(res.headers?.get?.('content-type') ?? '', text, id);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    if (parsed.message.error) {
      return { ok: true, rpcError: parsed.message.error, result: null };
    }
    return { ok: true, rpcError: null, result: parsed.message.result ?? null };
  }

  const adapter = {
    route: 'mcp',
    protocolVersion: null,
    toolSearchMode: null,
    isToolsetRegistered: false,
    schemaToolsetVersion: null,
    schemaToolNames: [],
    registeredToolsets: [],
    refused: null,
    error: null,
  };
  const records = [];

  try {
    // 1. initialize
    const init = await postJsonRpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'agent-unreal-fab-driver', version: '0.42.0' },
    });
    if (!init.ok || init.rpcError) {
      adapter.error = init.error ?? init.rpcError?.message ?? 'MCP initialize failed';
      return { ok: false, error: adapter.error, adapter, records };
    }
    protocolVersion = init.result?.protocolVersion ?? MCP_PROTOCOL_VERSION;
    adapter.protocolVersion = protocolVersion;

    // 2. notifications/initialized
    await postJsonRpc('notifications/initialized', {}, { isNotification: true });

    // 3. tools/list
    const listed = await postJsonRpc('tools/list', {});
    if (!listed.ok || listed.rpcError) {
      adapter.error = listed.error ?? listed.rpcError?.message ?? 'MCP tools/list failed';
      return { ok: false, error: adapter.error, adapter, records };
    }
    const tools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
    const toolNames = new Set(tools.map((t) => t?.name).filter((n) => typeof n === 'string'));
    const toolSearchMode = toolNames.has('list_toolsets') && toolNames.has('describe_toolset') && toolNames.has('call_tool');
    adapter.toolSearchMode = toolSearchMode;

    if (toolSearchMode) {
      const tsList = await postJsonRpc('tools/call', { name: 'list_toolsets', arguments: {} });
      if (tsList.ok && !tsList.rpcError) {
        const txt = firstText(tsList.result);
        adapter.registeredToolsets = parseToolsetList(txt);
        if (adapter.registeredToolsets.includes(TOOLSET)) adapter.isToolsetRegistered = true;
        else if (typeof txt === 'string' && txt.includes(TOOLSET)) adapter.isToolsetRegistered = true;
      }
      const desc = await postJsonRpc('tools/call', { name: 'describe_toolset', arguments: { toolset_name: TOOLSET } });
      if (desc.ok && !desc.rpcError && !desc.result?.isError) {
        const txt = firstText(desc.result);
        const parsed = parseJsonSafe(txt);
        if (parsed && typeof parsed === 'object') {
          adapter.isToolsetRegistered = true;
          adapter.schemaToolsetVersion = parsed.version ?? null;
          if (Array.isArray(parsed.tools)) {
            adapter.schemaToolNames = parsed.tools.map((t) => (typeof t === 'string' ? t : t?.name)).filter((n) => typeof n === 'string');
          }
        }
      }
    } else {
      adapter.schemaToolNames = [...toolNames].sort();
      adapter.isToolsetRegistered = toolNames.has('SearchFabListings') || toolNames.has(`${TOOLSET}.SearchFabListings`);
    }

    // 4. Execute each planned Fab call serially
    const calls = Array.isArray(plan?.calls) ? plan.calls : [];
    for (const call of calls) {
      const callArgs = JSON.parse(call.input);
      if (call.cursorFrom !== undefined) {
        const prev = records[call.cursorFrom];
        const nextCursor = prev?.result?.nextCursor;
        if (typeof nextCursor !== 'string' || !nextCursor) {
          records.push({ ...makeRecord({ tool: call.tool, args: callArgs, dryRun: true }), dryRun: false, skipped: `step ${call.cursorFrom} returned no nextCursor` });
          continue;
        }
        callArgs.cursor = nextCursor;
      }
      const startedAt = new Date().toISOString();
      let rpc;
      try {
        const rpcArgs = toolSearchMode
          ? { name: 'call_tool', arguments: { toolset_name: TOOLSET, tool_name: call.tool, arguments: callArgs } }
          : { name: toolNames.has(`${TOOLSET}.${call.tool}`) ? `${TOOLSET}.${call.tool}` : call.tool, arguments: callArgs };
        rpc = await postJsonRpc('tools/call', rpcArgs);
      } catch (e) {
        const finishedAt = new Date().toISOString();
        records.push(makeRecord({
          tool: call.tool, args: callArgs,
          raw: { content: [{ type: 'text', text: e?.message ?? String(e) }], isError: true },
          startedAt, finishedAt,
        }));
        continue;
      }
      const finishedAt = new Date().toISOString();
      const raw = rpc.ok && !rpc.rpcError
        ? rpc.result
        : { content: [{ type: 'text', text: rpc.error ?? rpc.rpcError?.message ?? 'MCP tool call failed' }], isError: true };
      records.push(makeRecord({ tool: call.tool, args: callArgs, raw, startedAt, finishedAt }));
    }

    return { ok: true, error: null, adapter, records };
  } catch (err) {
    adapter.error = err?.message ?? String(err);
    return { ok: false, error: adapter.error, adapter, records };
  } finally {
    if (sessionId) {
      try {
        await fetchImpl(url, {
          method: 'DELETE',
          headers: { 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': protocolVersion },
          signal: AbortSignal.timeout(3000),
        });
      } catch { /* best-effort session teardown */ }
    }
  }
}

/**
 * Invokes one tool on a named UE 5.8 MCP toolset over loopback HTTP and tears down the session via DELETE.
 * Supports both tool-search mode (`call_tool`) and direct tool mode.
 */
export async function callMcpToolsetTool({
  mcpUrl, toolsetName, toolName, args = {}, timeoutMs = 30000, fetchImpl = globalThis.fetch,
}) {
  const checked = validateMcpUrl(mcpUrl);
  if (!checked.ok) return { ok: false, result: null, parsed: null, error: checked.error };
  const url = checked.url;
  let sessionId = null;
  let protocolVersion = MCP_PROTOCOL_VERSION;
  let nextId = 1;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1000, deadline - Date.now());

  async function postJsonRpc(method, params, { isNotification = false } = {}) {
    const id = isNotification ? undefined : nextId++;
    const payload = isNotification ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    if (protocolVersion) headers['Mcp-Protocol-Version'] = protocolVersion;
    const res = await fetchImpl(url, {
      method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(remainingMs()),
    });
    const sid = res.headers?.get?.('mcp-session-id');
    if (sid) sessionId = sid;
    if (isNotification) return { ok: res.ok || res.status === 202, status: res.status };
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `MCP HTTP ${res.status}: ${text.slice(0, 200).trim()}` };
    const parsed = parseMcpHttpBody(res.headers?.get?.('content-type') ?? '', text, id);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    if (parsed.message.error) return { ok: true, rpcError: parsed.message.error, result: null };
    return { ok: true, rpcError: null, result: parsed.message.result ?? null };
  }

  try {
    const init = await postJsonRpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'agent-unreal-fab-driver', version: '0.42.0' },
    });
    if (!init.ok || init.rpcError) {
      return { ok: false, result: null, parsed: null, error: init.error ?? init.rpcError?.message ?? 'MCP initialize failed' };
    }
    protocolVersion = init.result?.protocolVersion ?? MCP_PROTOCOL_VERSION;
    await postJsonRpc('notifications/initialized', {}, { isNotification: true });

    const listed = await postJsonRpc('tools/list', {});
    if (!listed.ok || listed.rpcError) {
      return { ok: false, result: null, parsed: null, error: listed.error ?? listed.rpcError?.message ?? 'MCP tools/list failed' };
    }
    const tools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
    const toolNames = new Set(tools.map((t) => t?.name).filter((n) => typeof n === 'string'));
    const toolSearchMode = toolNames.has('list_toolsets') && toolNames.has('describe_toolset') && toolNames.has('call_tool');
    const rpcArgs = toolSearchMode
      ? { name: 'call_tool', arguments: { toolset_name: toolsetName, tool_name: toolName, arguments: args } }
      : { name: toolNames.has(`${toolsetName}.${toolName}`) ? `${toolsetName}.${toolName}` : toolName, arguments: args };

    const rpc = await postJsonRpc('tools/call', rpcArgs);
    if (!rpc.ok || rpc.rpcError) {
      return { ok: false, result: null, parsed: null, error: rpc.error ?? rpc.rpcError?.message ?? 'MCP tool call failed' };
    }
    const text = firstText(rpc.result);
    if (rpc.result?.isError) {
      return { ok: false, result: rpc.result, parsed: parseJsonSafe(text), error: text ?? 'MCP tool returned isError' };
    }
    return { ok: true, result: rpc.result, parsed: parseJsonSafe(text), error: null };
  } catch (err) {
    return { ok: false, result: null, parsed: null, error: err?.message ?? String(err) };
  } finally {
    if (sessionId) {
      try {
        await fetchImpl(url, {
          method: 'DELETE',
          headers: { 'Mcp-Session-Id': sessionId, 'Mcp-Protocol-Version': protocolVersion },
          signal: AbortSignal.timeout(3000),
        });
      } catch { /* best-effort session teardown */ }
    }
  }
}

/**
 * Lists in-memory / registered `/Game/Fab/...` assets via `editor_toolset.toolsets.asset.AssetTools.find_assets`.
 */
export async function findFabAssetsMcp({ mcpUrl, folderPath = '/Game/Fab', timeoutMs = 30000, fetchImpl = globalThis.fetch }) {
  const res = await callMcpToolsetTool({
    mcpUrl,
    toolsetName: ASSET_TOOLS_TOOLSET,
    toolName: 'find_assets',
    args: { folder_path: folderPath, name: '', recursive: true },
    timeoutMs,
    fetchImpl,
  });
  if (!res.ok) return { ok: false, paths: [], error: res.error };
  const rawList = Array.isArray(res.parsed) ? res.parsed : Array.isArray(res.parsed?.returnValue) ? res.parsed.returnValue : [];
  const paths = [...new Set(rawList.filter((p) => typeof p === 'string' && p.startsWith('/Game/Fab/')))].sort();
  return { ok: true, paths, error: null };
}

/**
 * Saves ONLY explicit `/Game/Fab/...` asset paths via `editor_toolset.toolsets.asset.AssetTools.save_assets`.
 * Refuses empty or non-`/Game/Fab/` lists so it never passes `[]` (which would save all dirty assets in the project).
 */
export async function saveFabAssetsMcp({ mcpUrl, assetPaths, timeoutMs = 60000, fetchImpl = globalThis.fetch }) {
  const safePaths = [...new Set((assetPaths ?? []).filter((p) => typeof p === 'string' && p.startsWith('/Game/Fab/')))].sort();
  if (safePaths.length === 0) {
    return { ok: false, saved: false, paths: [], error: 'refused empty or non-/Game/Fab/ asset_paths' };
  }
  const res = await callMcpToolsetTool({
    mcpUrl,
    toolsetName: ASSET_TOOLS_TOOLSET,
    toolName: 'save_assets',
    args: { asset_paths: safePaths },
    timeoutMs,
    fetchImpl,
  });
  if (!res.ok) return { ok: false, saved: false, paths: safePaths, error: res.error };
  const saved = res.parsed === true || res.parsed?.returnValue === true;
  return { ok: saved, saved, paths: safePaths, error: saved ? null : 'save_assets returned false' };
}
