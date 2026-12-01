// MCP server for ThinkSmart Flash (stdio). It lets an assistant read the image sets, the units and update mode,
// and start or follow a build or a release download, by talking to the running app's companion server, the
// same API the page uses. One source of truth: build jobs live in the app, not here.
//
// It cannot flash, back up or touch a device: USB access lives in the app window (WebUSB), behind the person's
// clicks and the typed confirmations. That is deliberate.
//
//   pnpm mcp                       (finds the desktop app on 127.0.0.1:47878, or browser mode on :8787)
//   THINKSMART_FLASH_URL=http://127.0.0.1:8787 pnpm mcp

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { ImageSet } from '../src/core/types.ts';
import type { Job, UpdateStatus } from '../src/core/update.ts';
import type { Unit } from '../src/core/units.ts';

const CANDIDATES = process.env.THINKSMART_FLASH_URL ? [process.env.THINKSMART_FLASH_URL] : ['http://127.0.0.1:47878', 'http://127.0.0.1:8787'];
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
  const r = await fetch(`${url}${path}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const j = (await r.json().catch(() => null)) as T & { error?: string };
  if (!r.ok) throw new Error(j?.error ?? `${r.status} ${r.statusText}`);
  return j;
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }] });
const safe = <A extends unknown[]>(fn: (...a: A) => Promise<ReturnType<typeof text>>) => async (...a: A) => {
  try {
    return await fn(...a);
  } catch (e) {
    return fail(e);
  }
};

const short = (tag: string) => tag.replace(/^flash-images-/, '');
function describeSet(s: ImageSet) {
  return {
    tag: short(s.tag), build: s.build, kind: s.kind, commit: s.commit ? `${s.commit.sha} ${s.commit.subject}` : null,
    testedOnTestUnit: s.verifiedOnTestUnit,
    pipeline: s.verdict ? `${s.verdict.result}${s.verdict.problems.length ? `: ${s.verdict.problems.join('; ')}` : ''} (${s.verdict.run})` : null,
    experiment: !!s.experiment, sizeMB: Math.round(s.files.reduce((n, f) => n + f.bytes, 0) / 1e6), built: s.modified,
  };
}
function describeJob(j: Job | null, logLines = 15) {
  if (!j) return { job: null };
  return {
    tag: j.tag, commit: `${j.sha.slice(0, 7)} ${j.subject}`, state: j.state, error: j.error ?? null,
    minutes: Math.round((((j.endedAt ?? Date.now()) - j.startedAt) / 60000) * 10) / 10,
    stages: j.stages.map((s) => `${s.status.padEnd(7)} ${s.label}${s.detail ? ` · ${s.detail}` : ''}`),
    log: j.log.slice(-logLines),
  };
}

const server = new McpServer(
  { name: 'thinksmart-flash', version: '0.1.0' },
  {
    instructions:
      'ThinkSmart Flash installs LineageOS 24 on Lenovo ThinkSmart View units. These tools read its image sets, units and update mode, and start builds or release downloads in the running app. ' +
      'They cannot flash or back up a device: that happens in the app window, by the person, with a verified backup first. ' +
      'A set rejected by the test pipeline (pipeline: FAIL) or not yet run on the test unit should go to the test unit first. Builds take the build PC for 20+ minutes; say so before starting one.',
  },
);

server.registerTool('status', {
  title: 'Overview',
  description: 'One-call overview: which app is answering, the newest usable image set, update mode (newest build on GitHub vs local), the running build job, and the units.',
  annotations: { readOnlyHint: true, openWorldHint: true },
}, safe(async () => {
  const [sets, units, update, job] = await Promise.all([
    api<ImageSet[]>('/api/sets'), api<Unit[]>('/api/units').catch(() => [] as Unit[]), api<UpdateStatus>('/api/update/status'), api<Job | null>('/api/update/job'),
  ]);
  const newest = sets.find((s) => s.verifiedOnTestUnit && !s.experiment) ?? null;
  return text({
    app: base,
    newestTestedSet: newest && describeSet(newest),
    newestSet: sets.find((s) => !s.experiment) ? describeSet(sets.find((s) => !s.experiment)!) : null,
    update: update.error ? { error: update.error } : {
      repo: update.repo, branch: update.branch, head: update.head && `${update.head.short} ${update.head.subject} → ${update.head.tag}`,
      builtLocally: update.localSet, newCommits: update.commits.length, canBuild: update.canBuild, buildHost: update.buildHost,
      release: update.release && `${update.release.tag}${update.release.local ? ' (already local)' : ''}`,
    },
    job: describeJob(job, 5),
    units: units.map((u) => ({ name: u.name, role: u.role, installed: u.installed ? `${short(u.installed.tag)} (${u.installed.at.slice(0, 16)})` : null })),
  });
}));

server.registerTool('list_image_sets', {
  title: 'List image sets',
  description: 'The image sets in the flash folder, newest first: build, kind (update keeps data, clean erases), commit, whether it ran on the test unit, and the test pipeline verdict.',
  inputSchema: { include_experiments: z.boolean().optional().describe('Also list A/B and experiment variants (default false)'), limit: z.number().int().min(1).max(200).optional() },
  annotations: { readOnlyHint: true },
}, safe(async ({ include_experiments, limit }) => {
  const sets = (await api<ImageSet[]>('/api/sets')).filter((s) => include_experiments || !s.experiment);
  return text(sets.slice(0, limit ?? 20).map(describeSet));
}));

server.registerTool('list_units', {
  title: 'List units',
  description: 'The units registry: each ThinkSmart this tool has flashed, its role (the test unit gets new builds first), the installed build and recent history (boot time, crashes in the first minute).',
  inputSchema: { history: z.number().int().min(0).max(50).optional().describe('History entries per unit (default 5)') },
  annotations: { readOnlyHint: true },
}, safe(async ({ history }) => {
  const units = await api<Unit[]>('/api/units');
  return text(units.map((u) => ({
    name: u.name, role: u.role, serial: u.serial,
    installed: u.installed ? short(u.installed.tag) : null,
    history: u.history.slice(-(history ?? 5)).map((h) => `${h.at.slice(0, 16)} ${short(h.tag)} verified=${h.verified} boot=${h.bootSeconds ?? 'no'}s crashes=${h.crashes ?? '-'}`),
  })));
}));

server.registerTool('update_status', {
  title: 'Update mode status',
  description: 'The newest commit of the build branch on GitHub ("auto" follows the highest bNN branch), whether it is already built locally, the commits since the newest local set, and the newest image-set release.',
  inputSchema: { fresh: z.boolean().optional().describe('Skip the 60 s cache') },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, safe(async ({ fresh }) => text(await api<UpdateStatus>(`/api/update/status${fresh ? '?fresh=1' : ''}`))));

server.registerTool('start_build', {
  title: 'Build an image set',
  description: 'Starts a build on the build PC (20+ minutes): switches its tree to the branch like tools/host-build.sh, builds, makes the update image set and downloads it into the flash folder with hashes checked. Refuses while another build runs, with a dirty device tree, or when the manifest changed (unless allow_resync). Defaults to the newest commit from update_status.',
  inputSchema: {
    sha: z.string().regex(/^[0-9a-f]{40}$/).optional().describe('Full commit SHA; default: the head from update_status'),
    allow_resync: z.boolean().optional().describe('Allow a full manifest resync (about an hour, rewrites the source tree)'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, safe(async ({ sha, allow_resync }) => {
  let target = sha;
  if (!target) {
    const st = await api<UpdateStatus>('/api/update/status?fresh=1');
    if (!st.head) throw new Error(st.error ?? 'No head commit from GitHub.');
    if (st.localSet) return text(`${st.head.short} is already built as flash-images-${st.localSet}. Nothing to do.`);
    target = st.head.sha;
  }
  const job = await api<Job>('/api/update/build', { method: 'POST', body: JSON.stringify({ sha: target, allowResync: !!allow_resync }) });
  return text({ started: true, ...describeJob(job, 5), follow: 'Call build_job to follow it.' });
}));

server.registerTool('download_release', {
  title: 'Download the newest release',
  description: 'Downloads the newest image-set release from the configured release repo into the flash folder; it only appears there after SHA256SUMS matched.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, safe(async () => text({ started: true, ...describeJob(await api<Job>('/api/update/download', { method: 'POST', body: '{}' }), 5) })));

server.registerTool('build_job', {
  title: 'Build or download job',
  description: 'The current (or last) build/download job: stages, state, error and the end of its log.',
  inputSchema: { log_lines: z.number().int().min(0).max(300).optional() },
  annotations: { readOnlyHint: true },
}, safe(async ({ log_lines }) => text(describeJob(await api<Job | null>('/api/update/job'), log_lines ?? 15))));

server.registerTool('cancel_build', {
  title: 'Stop the build',
  description: 'Stops the running build or download. A stopped build leaves the build tree switched but not built; nothing is put into the flash folder.',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
}, safe(async () => text(await api<{ cancelled: boolean }>('/api/update/cancel', { method: 'POST', body: '{}' }))));

server.registerTool('get_settings', {
  title: 'Settings',
  description: 'The app\'s folders and update-mode settings (flash and backups folders, loader path, update repo/branch, build tools, release repo).',
  annotations: { readOnlyHint: true },
}, safe(async () => text(await api('/api/config'))));

await server.connect(new StdioServerTransport());
