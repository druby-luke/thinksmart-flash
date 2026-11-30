// The update card's states with a mocked update API (no GitHub, no build PC needed):
// up to date, new commits not built, a build running, a build failed. One screenshot each.
// Usage: pnpm dev, then: pnpm exec tsx tests/e2e/update-card.ts <outDir> [chromePath]
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright-core';

const out = process.argv[2] ?? '.sim/shots';
const chrome = process.argv[3] ?? '/usr/bin/google-chrome';
const base = process.env.FLASH_URL ?? 'http://localhost:8787';
await mkdir(out, { recursive: true });

const now = Date.now();
const iso = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
const c = (sha: string, subject: string, minAgo: number) => ({ sha: sha.padEnd(40, '0'), short: sha.slice(0, 7), subject, date: iso(minAgo), url: `https://github.com/druby-luke/tsv-lineage/commit/${sha}` });
const head = { ...c('a1b2c3d', 'b38: audio: lower mic gain for Kiosk Satellite wake word', 25), tag: 'build38' };
const status = (o: object) => ({ repo: 'druby-luke/tsv-lineage', branch: 'tsv-dev', head, localSet: null, newestLocal: { tag: 'build37', short: 'ee06d49' }, commits: [head, c('9f8e7d6', 'sepolicy: allow KS to read the ambient light sensor', 95)], canBuild: true, buildHost: 'build-pc', error: null, ...o });
const stages = (upTo: number, failAt = -1) => [
  ['check', 'Check the build host', 'idle · device tree at ee06d49, clean'], ['fetch', 'Fetch from GitHub', 'a1b2c3d fetched, fast-forward'],
  ['sync', 'Sync level', '4 files changed, no resync needed'], ['build', 'Build', '[ 63% 1234/1958] //frameworks/base:services javac'],
  ['images', 'Image set', ''], ['download', 'Download to flash/', ''], ['verify', 'Check hashes', ''],
].map(([id, label, detail], i) => ({ id, label, detail: i <= upTo ? detail : '', status: i === failAt ? 'failed' : i < upTo ? 'done' : i === upTo ? 'active' : 'pending', startedAt: i <= upTo ? now - (7 - i) * 60_000 : undefined, endedAt: i < upTo ? now - (6 - i) * 60_000 : undefined }));
const job = (o: object) => ({ id: '1', sha: head.sha, tag: 'build38', subject: head.subject, state: 'running', startedAt: now - 7 * 60_000, stages: stages(3), log: ['[ 62% 1220/1958] //frameworks/base:services javac', '[ 63% 1234/1958] //frameworks/base:services javac'], logPath: 'build-pc:/…/work/build38.log', ...o });

const browser = await chromium.launch({ executablePath: chrome, headless: true });
async function show(name: string, st: object, j: object | null) {
  const p: Page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await p.route('**/api/update/status*', (r) => r.fulfill({ json: st }));
  await p.route('**/api/update/events', (r) => r.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify(j)}\n\n` }));
  await p.goto(`${base}/?theme=light`);
  await p.getByText('Newest on GitHub').waitFor();
  await p.waitForTimeout(800);
  await p.addStyleTag({ content: '.logbar { display: none !important; }' });
  await p.locator('section[aria-labelledby="upd"]').screenshot({ path: `${out}/update-${name}.png` });
  await p.close();
}
await show('uptodate', status({ head: { ...c('ee06d49', 'b37: keep scale_with_gpu=1 by default', 600), tag: 'build37' }, localSet: 'build37', commits: [] }), null);
await show('new-commits', status({}), null);
await show('building', status({}), job({}));
await show('failed', status({}), job({ state: 'failed', endedAt: now, stages: stages(0, 0), error: 'The device tree on the build host has uncommitted changes (M BoardConfig.mk). Commit or stash them first.' }));
await show('release', status({ canBuild: false, buildHost: null, releaseRepo: 'druby-luke/thinksmart-view-lineageos24',
  release: { tag: 'build38', name: 'build38: audio: lower mic gain for Kiosk Satellite wake word', publishedAt: iso(40), url: 'https://github.com/x/releases/tag/build38', bytes: 1.63e9, local: false } }), null);
await browser.close();
console.log(`update card screenshots in ${out}`);
