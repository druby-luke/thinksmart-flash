// The update gate on the flash screen (simulator): a seeded .sim/units.json with a separate test unit and the
// simulated unit already on b37, then an older, untested set → both typed confirmations; the flash button
// unlocks only after both. Also the units section in Settings (real mode, read-only).
// Usage: pnpm dev, then: pnpm exec tsx tests/e2e/gate.ts <outDir> [setTag] [chromePath]
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.sim/shots';
const setTag = process.argv[3] ?? 'flash-images-build9';
const chrome = process.argv[4] ?? '/usr/bin/google-chrome';
const base = process.env.FLASH_URL ?? 'http://localhost:8787';
await mkdir(out, { recursive: true });
const at = '2026-11-29T22:06:00Z';
const b37 = { tag: 'flash-images-build37', build: 37, commit: 'ee06d49', at, verified: true, bootSeconds: 39 };
await writeFile('.sim/units.json', JSON.stringify({ version: 1, units: [
  { serial: '0xaaaaaaaa', name: 'Bench unit', role: 'test', history: [] },
  { serial: '0x0c1e4f21', name: 'Kitchen', role: 'normal', installed: b37, history: [b37] },
] }, null, 2));

const browser = await chromium.launch({ executablePath: chrome, headless: true });
const p = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const errors: string[] = [];
p.on('pageerror', (e) => errors.push(e.message));
await p.goto(`${base}/?scenario=update&speed=30&theme=light`);
await p.getByText('Newest build').first().waitFor();
await p.selectOption('select', setTag);
await p.getByRole('button', { name: /^Update a ThinkSmart to/ }).click();
await p.getByText('Device verified').waitFor({ timeout: 60_000 });
await p.getByRole('button', { name: 'Continue to backup' }).click();
await p.getByText(/No backup of serial|Verified backup found/).first().waitFor();
if (await p.getByRole('button', { name: 'Back up now' }).count()) {
  await p.getByRole('button', { name: 'Back up now' }).click();
  await p.getByText('Saved and verified').first().waitFor({ timeout: 60_000 });
}
await p.getByRole('button', { name: /Use this backup/ }).click();
await p.getByText(/hasn’t run on the test unit yet/).waitFor();
await p.addStyleTag({ content: '.logbar { display: none !important; }' });
const flash = p.getByRole('button', { name: 'Flash device' });
const before = await flash.isDisabled();
await p.screenshot({ path: `${out}/gate-flash.png`, fullPage: true });
const inputs = p.locator('section.card-warn input');
await inputs.nth(0).fill('untested');
const afterOne = await flash.isDisabled();
await inputs.nth(1).fill('DOWNGRADE');
const afterBoth = await flash.isDisabled();
console.log(`flash button disabled: before=${before} after UNTESTED=${afterOne} after both=${afterBoth}`);
if (!before || !afterOne || afterBoth) throw new Error('gate did not lock/unlock the flash button as expected');
await p.close();

// Settings → Units (real mode; the real registry is only read).
const q = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
await q.goto(`${base}/?theme=light`);
await q.getByRole('button', { name: 'Settings', exact: true }).click();
await q.getByRole('heading', { name: 'Units' }).waitFor();
await q.addStyleTag({ content: '.logbar { display: none !important; }' });
await q.screenshot({ path: `${out}/settings-units.png`, fullPage: true });
await browser.close();
console.log(errors.length ? `PAGE ERRORS:\n${errors.join('\n')}` : 'no page errors');
