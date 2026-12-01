// MCP server for ThinkSmart Flash over stdio, for clients that start their servers themselves. It talks to the
// running app (tools in ./tools.ts). The app can also serve the same tools itself at /mcp (Settings → MCP server).
//
//   pnpm mcp                       (finds the desktop app on 127.0.0.1:47878, or browser mode on :8787)
//   THINKSMART_FLASH_URL=http://127.0.0.1:8787 pnpm mcp

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './tools.ts';


/** The desktop app keeps its port in userData/port.json (47878 unless that was taken); browser mode uses 8787. */
function appPort(): number | null {
  const dir = process.platform === 'win32' ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'ThinkSmart Flash')
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'ThinkSmart Flash')
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'ThinkSmart Flash');
  try {
    const p = Number((JSON.parse(readFileSync(join(dir, 'port.json'), 'utf8')) as { port?: unknown }).port);
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

const CANDIDATES = process.env.THINKSMART_FLASH_URL ? [process.env.THINKSMART_FLASH_URL]
  : [...new Set([`http://127.0.0.1:${appPort() ?? 47878}`, 'http://127.0.0.1:47878', 'http://127.0.0.1:8787'])];
let base: string | null = null;

async function findApp(): Promise<string> {
  if (base) {
    try {
      if ((await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(2000) })).ok) return base;
    } catch { /* the app went away; look again */ }
    base = null;
  }
  for (const url of CANDIDATES) {
    try {
      const r = await fetch(`${url}/api/config`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return (base = url.replace(/\/$/, ''));
    } catch { /* not running there */ }
  }
  throw new Error(`ThinkSmart Flash isn't running (tried ${CANDIDATES.join(', ')}). Start the desktop app, or \`pnpm start\` for browser mode.`);
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const url = await findApp();
  // The switch in Settings → MCP server covers this stdio server too: one place to let assistants in or not.
  const sw = await fetch(`${url}/api/mcp`).then((r) => r.json() as Promise<{ enabled?: boolean }>, () => null);
  if (sw && !sw.enabled) throw new Error('The MCP server is off. Switch it on in ThinkSmart Flash: Settings → MCP server → Start.');
  const r = await fetch(`${url}${path}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const j = (await r.json().catch(() => null)) as T & { error?: string };
  if (!r.ok) throw new Error(j?.error ?? `${r.status} ${r.statusText}`);
  return j;
}

await createMcpServer(api, () => base).connect(new StdioServerTransport());
