// Drives the real UI against the simulated device in headless Chrome and saves a screenshot per screen.
// Usage: npm run dev (in another terminal), then:  npx tsx tests/e2e/walkthrough.ts <outDir> [chromePath]
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright-core';

const out = process.argv[2] ?? '.sim/shots';
const chrome = process.argv[3] ?? '/usr/bin/google-chrome';
const base = process.env.FLASH_URL ?? 'http://localhost:8787';
await mkdir(out, { recursive: true });

const browser = await chromium.launch({ executablePath: chrome, headless: true });
const errors: string[] = [];

async function open(query: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${query}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${query}: ${e.message}`));
  page.on('dialog', (d) => void d.accept());
  await page.goto(`${base}/?${query}`);
  return page;
}

const shot = (page: Page, name: string) => page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
const click = (page: Page, name: string | RegExp) => page.getByRole('button', { name }).first().click();
const waitText = (page: Page, text: string | RegExp, timeout = 60_000) => page.getByText(text).first().waitFor({ timeout });

// 1. Update from b32, light theme, all the way through.
{
  const p = await open('scenario=update&speed=30&theme=light');
  await waitText(p, 'Newest build');
  await shot(p, '01-home');
  await click(p, /^Update a ThinkSmart to/);
  await waitText(p, 'Device verified');
  await shot(p, '02-detect');
  await click(p, 'Continue to backup');
  await waitText(p, /No backup of serial|Verified backup found/);
  if (await p.getByRole('button', { name: 'Back up now' }).count()) {
    await click(p, 'Back up now');
    await waitText(p, 'Saved and verified');
  }
  await shot(p, '03-backup');
  await click(p, /Use this backup/);
  await waitText(p, /partitions ·/);
  await shot(p, '04-flash-ready');
  await click(p, 'Flash device');
  await waitText(p, 'Writing to the device – do not unplug');
  await p.waitForTimeout(800);
  await shot(p, '05-flash-writing');
  await waitText(p, 'VERIFY OK', 120_000);
  await shot(p, '06-verify-ok');
  await click(p, 'Reboot the device');
  await waitText(p, 'LineageOS 24 is running', 120_000);
  await shot(p, '07-boot');
  await click(p, 'Check setup items');
  await click(p, /^Apply \d+ items/);
  await waitText(p, /Applied and verified|verification found a problem/, 120_000);
  await shot(p, '08-setup-done');
  await click(p, 'Finish');
  await waitText(p, /The unit is on/);
  await waitText(p, 'Report saved');
  await shot(p, '09-done');
  await p.close();
}

// 2. Clean install from 15.1 in dark mode: manual EDL card + ERASE confirmation.
{
  const p = await open('scenario=clean-from-151&speed=10&theme=dark');
  await waitText(p, 'Newest build');
  await click(p, /Clean install/);
  await waitText(p, 'Put the device in EDL by hand');
  await shot(p, '10-dark-manual-edl');
  await waitText(p, 'Device verified', 60_000);
  await click(p, 'Continue to backup');
  await click(p, 'Back up now').catch(() => undefined);
  await waitText(p, /Use this backup/, 60_000);
  await click(p, /Use this backup/);
  await waitText(p, 'Type ERASE to confirm');
  await shot(p, '11-dark-clean-confirm');
  await p.close();
}

// 3. Error cards.
for (const [scenario, name, wait] of [
  ['readback-mismatch', '12-error-readback', 'Readback mismatch – do not reboot'],
  ['disconnect', '13-error-disconnect', 'The device disconnected while writing'],
  ['gpt-mismatch', '14-error-gpt', 'stock-layout'],
  ['loader-unknown', '15-error-loader-unknown', 'Unknown loader version'],
] as const) {
  const p = await open(`scenario=${scenario}&speed=30&theme=light`);
  await waitText(p, 'Newest build');
  await click(p, /^Update a ThinkSmart to/);
  if (scenario === 'readback-mismatch' || scenario === 'disconnect') {
    await waitText(p, 'Device verified');
    await click(p, 'Continue to backup');
    await waitText(p, /No backup of serial|Verified backup found/);
    if (await p.getByRole('button', { name: 'Back up now' }).count()) {
      await click(p, 'Back up now');
      await waitText(p, 'Saved and verified');
    }
    await click(p, /Use this backup/);
    await click(p, 'Flash device');
  }
  await waitText(p, wait, 120_000);
  await shot(p, name);
  if (scenario === 'readback-mismatch') {
    await click(p, /^Rewrite vendor/);
    await waitText(p, 'VERIFY OK', 120_000);
    await shot(p, '12b-readback-fixed');
  }
  await p.close();
}

await browser.close();
console.log(errors.length ? `CONSOLE ERRORS:\n${errors.join('\n')}` : 'no console errors');
console.log(`screenshots in ${out}`);
