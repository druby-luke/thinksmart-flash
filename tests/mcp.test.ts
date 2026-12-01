// The app's own MCP endpoint (/mcp): off by default, switched from Settings (/api/mcp), saved, and behind the
// same Host/Origin check as the rest of the companion server. Runs a real server on a free port.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunningServer } from '../server/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'tsf-mcp-'));
const configFile = join(dir, 'config.json');
let srv: RunningServer;

beforeAll(async () => {
  srv = await startServer({
    root: process.cwd(), localConfigPath: configFile, simDir: join(dir, 'sim'), port: 0,
    defaults: { flashDir: join(dir, 'flash'), backupsDir: join(dir, 'backups'), loaderPath: join(dir, 'none.mbn'), apkDir: join(dir, 'apk') },
  });
});
afterAll(async () => {
  await srv.close();
  rmSync(dir, { recursive: true, force: true });
});

const rpc = (body: unknown, headers: Record<string, string> = {}) => fetch(`${srv.url}/mcp`, {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
});
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '0' } } };
const setMcp = (enabled: unknown) => fetch(`${srv.url}/api/mcp`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) });

describe('companion server guards', () => {
  it('refuses a foreign Host or Origin on /api too (DNS rebinding)', async () => {
    expect((await fetch(`${srv.url}/api/sets`, { headers: { origin: 'http://evil.example' } })).status).toBe(403);
    const { request } = await import('node:http');
    const status = await new Promise<number>((res, rej) => {
      const r = request(`${srv.url}/api/sets`, { headers: { host: 'evil.example' } }, (x) => { x.resume(); res(x.statusCode ?? 0); });
      r.on('error', rej);
      r.end();
    });
    expect(status).toBe(403);
  });

  it('a report tag of ".." stays inside the flash folder', async () => {
    const r = await (await fetch(`${srv.url}/api/reports`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tag: '..', report: {} }) })).json();
    expect(r.path.startsWith(join(dir, 'flash') + '/')).toBe(true);
  });
});

describe('MCP endpoint', () => {
  it('is off by default and says how to switch it on', async () => {
    expect(await (await fetch(`${srv.url}/api/mcp`)).json()).toMatchObject({ enabled: false, url: `${srv.url}/mcp` });
    const r = await rpc(init);
    expect(r.status).toBe(503); // a JSON-RPC error body: clients show the message as is
    expect((await r.json()).error.message).toMatch(/Settings → MCP server → Start/);
  });

  it('switched on: initialize, tools, a tool call through the app\'s own API; the switch is saved', async () => {
    expect((await setMcp('yes')).status).toBe(400);
    expect(await (await setMcp(true)).json()).toMatchObject({ enabled: true });
    expect(JSON.parse(readFileSync(configFile, 'utf8')).mcpEnabled).toBe(true);
    const i = await (await rpc(init)).json();
    expect(i.result.serverInfo.name).toBe('thinksmart-flash');
    const tools = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['status', 'list_image_sets', 'start_build', 'get_settings']));
    const call = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_image_sets', arguments: {} } })).json();
    expect(call.result.isError).toBeFalsy();
    expect(JSON.parse(call.result.content[0].text)).toEqual([]); // empty flash folder
    expect(await (await fetch(`${srv.url}/api/mcp`)).json()).toMatchObject({ requests: 3, connections: 1, lastClient: 'vitest' });
  });

  it('refuses other origins, GET and broken JSON', async () => {
    expect((await rpc(init, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await fetch(`${srv.url}/mcp`)).status).toBe(405);
    const bad = await fetch(`${srv.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    expect(bad.status).toBe(400);
  });

  it('switched off again: 503, and the setting is removed; switching on again starts the counters afresh', async () => {
    await setMcp(false);
    expect((await rpc(init)).status).toBe(503);
    expect(JSON.parse(readFileSync(configFile, 'utf8')).mcpEnabled).toBeUndefined();
    expect(await (await setMcp(true)).json()).toMatchObject({ enabled: true, requests: 0, connections: 0, lastClient: null });
    await setMcp(false);
  });
});
