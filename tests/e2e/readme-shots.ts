// Screenshots for README.md / docs/images, taken from the simulator (no real device, serial or path).
// Usage: pnpm dev, then:  pnpm exec tsx tests/e2e/readme-shots.ts [chromePath]
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright-core';

const out = 'docs/images';
const chrome = process.argv[2] ?? '/usr/bin/google-chrome';
const base = process.env.FLASH_URL ?? 'http://localhost:8787';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: chrome, headless: true });

async function open(query: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  page.on('dialog', (d) => void d.accept());
  await page.goto(`${base}/?${query}`);
  await page.getByText('Newest build').first().waitFor();
  // README images: no technical log (it shows local paths), no simulator controls.
  await page.addStyleTag({ content: '.logbar, .sim-banner, header > .btn-ghost, nav > p.tiny { display: none !important; }' });
  return page;
}
const click = (p: Page, name: string | RegExp) => p.getByRole('button', { name }).first().click();
const wait = (p: Page, t: string | RegExp, timeout = 120_000) => p.getByText(t).first().waitFor({ timeout });
const shot = async (p: Page, name: string, fullPage = false) => {
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.screenshot({ path: `${out}/${name}.png`, fullPage });
};

async function toFlash(p: Page) {
  await click(p, /^Update a ThinkSmart to/);
  await wait(p, 'Device verified');
  await click(p, 'Continue to backup');
  await wait(p, /No backup of serial|Verified backup found/);
  if (await p.getByRole('button', { name: 'Back up now' }).count()) {
    await click(p, 'Back up now');
    await wait(p, 'Saved and verified');
  }
  await click(p, /Use this backup/);
}

// Light: home, detect, flashing, verify, setup.
{
  const p = await open('scenario=update&speed=10&theme=light');
  await shot(p, 'home');
  await click(p, /^Update a ThinkSmart to/);
  await wait(p, 'Device verified');
  await shot(p, 'detect');
  await click(p, 'Continue to backup');
  await wait(p, /No backup of serial|Verified backup found/);
  if (await p.getByRole('button', { name: 'Back up now' }).count()) {
    await click(p, 'Back up now');
    await wait(p, 'Saved and verified');
  }
  await click(p, /Use this backup/);
  await click(p, 'Flash device');
  await wait(p, 'Writing to the device – do not unplug');
  await p.waitForTimeout(4000);
  await shot(p, 'flash');
  await wait(p, 'VERIFY OK', 300_000);
  await shot(p, 'verify');
  await click(p, 'Reboot the device');
  await wait(p, 'LineageOS 24 is running', 300_000);
  await click(p, 'Check setup items');
  await click(p, /^Apply \d+ items/);
  await wait(p, /Applied and verified/, 300_000);
  await shot(p, 'setup', true);
  await p.close();
}
// Dark: entering EDL by hand (clean install from 15.1).
{
  const p = await open('scenario=clean-from-151&speed=10&theme=dark');
  await click(p, /Clean install/);
  await wait(p, 'Put the device in EDL by hand');
  await shot(p, 'dark-enter-edl');
  await p.close();
}
// An error card: readback mismatch keeps the device in EDL.
{
  const p = await open('scenario=readback-mismatch&speed=30&theme=light');
  await toFlash(p);
  await click(p, 'Flash device');
  await wait(p, 'Readback mismatch – do not reboot', 300_000);
  await shot(p, 'error-readback');
  await p.close();
}
await browser.close();
console.log(`screenshots in ${out}`);
