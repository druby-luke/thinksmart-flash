// Real-device mode in headless Chrome: Home (loader line), Start → the WebUSB chooser is closed without a
// pick (stubbed: headless can't answer it), so it falls back to the manual EDL card with a "Choose the device" button.
// Usage: pnpm dev, then: pnpm exec tsx tests/e2e/real-mode.ts <outDir> [chromePath]
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.sim/shots';
const chrome = process.argv[3] ?? '/usr/bin/google-chrome';
const base = process.env.FLASH_URL ?? 'http://localhost:8787';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: chrome, headless: true });
const errors: string[] = [];
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));
// Headless Chrome leaves the chooser open forever; answer it like a person who closes it.
await page.addInitScript(() => {
  navigator.usb.requestDevice = () => Promise.reject(new DOMException('No device selected.', 'NotFoundError'));
});
await page.goto(`${base}/?theme=light`);
await page.getByRole('link', { name: 'Simulator' }).waitFor(); // only shown in real-device mode
await page.getByText(/known-good ✓/).waitFor();
await page.screenshot({ path: `${out}/20-real-home.png`, fullPage: true });
await page.getByRole('button', { name: /^Update a ThinkSmart to/ }).click();
await page.getByRole('button', { name: 'Choose the device' }).waitFor({ timeout: 20_000 });
await page.screenshot({ path: `${out}/21-real-enter-edl.png`, fullPage: true });
await browser.close();
console.log(errors.length ? `CONSOLE ERRORS:\n${errors.join('\n')}` : 'no console errors');
