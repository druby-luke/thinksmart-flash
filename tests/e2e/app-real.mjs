// Hardware test of the PACKAGED desktop app (AppImage / unpacked build), driven over the Chrome DevTools
// protocol like a person would click it. Unlike electron-real.mjs this runs the production page (no
// __flashDev hook) with the app's own USB chooser and permission handlers.
//
//   node tests/e2e/app-real.mjs <app executable> <outDir> [setTag] [--keep-key-check-only]
//
// With --keep-key-check-only it only launches the app twice and checks that the page keeps its ADB key
// between launches (the stable-port fix); nothing touches the device.
// Otherwise WRITES TO THE DEVICE (an update: system, vendor, boot). Only on a test unit with a verified backup.
// Needs ANDROID_SERIAL (the test unit, root adb) to trust the page's ADB key, as "Always allow" would.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { adbGeneratePublicKey } from '@yume-chan/adb';

const [exe, out = '.sim/app-real', setTag = null] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const keyCheckOnly = process.argv.includes('--keep-key-check-only');
const serial = process.env.ANDROID_SERIAL;
const CDP = 9333;
if (!exe) throw new Error('usage: app-real.mjs <app executable> <outDir> [setTag]');
if (!keyCheckOnly && !serial) throw new Error('set ANDROID_SERIAL to the test unit');
mkdirSync(out, { recursive: true });

const t0 = Date.now();
const log = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s ${m}`);
const adb = (...a) => execFileSync('adb', ['-s', serial, ...a], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let proc = null;
async function launch() {
  proc = spawn(exe, [`--remote-debugging-port=${CDP}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => process.stdout.write(`  app| ${d}`));
  proc.stderr.on('data', (d) => { const s = String(d); if (!/dbus|Gtk|libva|viz|gpu/i.test(s)) process.stdout.write(`  app! ${s}`); });
  for (let i = 0; i < 60; i++) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
      for (let j = 0; j < 40; j++) {
        const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('http://127.0.0.1'));
        if (page) {
          await page.getByText('Newest build').first().waitFor({ timeout: 30_000 });
          log(`app up at ${new URL(page.url()).origin}`);
          return { browser, page };
        }
        await sleep(500);
      }
      throw new Error('no app page');
    } catch (e) {
      if (i === 59) throw e;
      await sleep(500);
    }
  }
}
async function quit(browser) {
  await browser.close().catch(() => undefined);
  proc.kill('SIGTERM');
  await new Promise((r) => { proc.once('exit', r); setTimeout(r, 10_000); });
  // The AppImage runtime forks; make sure nothing of the app holds USB any more.
  try { execFileSync('pkill', ['-f', 'thinksmart-flash.*remote-debugging-port']); } catch { /* none left */ }
  await sleep(2000);
}

/** The page's ADB key, exactly as @yume-chan/adb-credential-web stores it (IndexedDB "Tango"); made if missing. */
async function pageKeyLine(page) {
  const { b64, host } = await page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('Tango', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('Authentication', { autoIncrement: true });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const all = await new Promise((res, rej) => {
      const q = db.transaction('Authentication').objectStore('Authentication').getAll();
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    let key = all[0];
    if (!key) {
      const { privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' }, true, ['sign', 'verify']);
      key = new Uint8Array(await crypto.subtle.exportKey('pkcs8', privateKey));
      await new Promise((res, rej) => {
        const tx = db.transaction('Authentication', 'readwrite');
        tx.objectStore('Authentication').add(key);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    }
    db.close();
    return { b64: btoa(String.fromCharCode(...key)), host: location.hostname };
  });
  const pub = adbGeneratePublicKey(new Uint8Array(Buffer.from(b64, 'base64')));
  return `${Buffer.from(pub).toString('base64')} ThinkSmart Flash@${host}`;
}

let shot = 0;
const capture = (page, name) => page.screenshot({ path: join(out, `${String(++shot).padStart(2, '0')}-${name}.png`), timeout: 15_000 }).catch(() => log(`(screenshot ${name} failed)`));
const FAIL = /Stopped:|failed|doesn’t match|didn’t|No answer|Another program/;
async function waitText(page, re, ms) {
  const until = Date.now() + ms;
  let last = '';
  for (;;) {
    const t = await page.evaluate(() => document.body.innerText);
    const tail = t.split('\n').filter(Boolean).slice(-1)[0] ?? '';
    if (tail !== last) { last = tail; log(`  … ${tail.slice(0, 160)}`); }
    if (re.test(t)) return t;
    const err = await page.evaluate(() => document.querySelector('.card-bad, .card-stop, [role=alert]')?.innerText ?? '');
    if (err && FAIL.test(err)) throw new Error(`page shows an error: ${err.slice(0, 400)}`);
    if (Date.now() > until) throw new Error(`timeout waiting for ${re}`);
    await sleep(1000);
  }
}
async function click(page, name) {
  await page.getByRole('button', { name, exact: typeof name === 'string' }).filter({ visible: true }).first().click({ timeout: 15_000 });
  log(`click "${name}"`);
}

let keyLine = null;
async function main() {
  // 1. The key survives a restart of the app (same origin → same IndexedDB).
  let { browser, page } = await launch();
  const k1 = await pageKeyLine(page);
  await quit(browser);
  ({ browser, page } = await launch());
  const k2 = await pageKeyLine(page);
  log(k1 === k2 ? 'ADB key kept across restarts: OK' : 'ADB key CHANGED across restarts');
  if (k1 !== k2) throw new Error('the page lost its ADB key on restart');
  if (keyCheckOnly) { await quit(browser); return; }

  // 2. The full update wizard against the real unit.
  keyLine = k2;
  adb('root');
  await sleep(2000);
  adb('wait-for-device');
  adb('shell', `grep -qF '${keyLine.split(' ')[0]}' /data/misc/adb/adb_keys || echo '${keyLine}' >> /data/misc/adb/adb_keys`);
  log('page key added to adb_keys');
  execFileSync('adb', ['kill-server']);
  await sleep(3000);

  if (setTag) await page.locator('select').first().selectOption(setTag);
  await capture(page, 'home');
  // The button in the "Newest build" card (the selected set), not the one in the GitHub card.
  const want = (setTag ?? '').replace(/^flash-images-build/, 'b');
  const btn = page.locator('section', { hasText: 'Newest build' }).getByRole('button', { name: /^Update a ThinkSmart to/ });
  const label = (await btn.innerText()).trim();
  if (setTag && !label.endsWith(want)) throw new Error(`the update button says "${label}", expected ${want}`);
  await btn.click();
  log(`click "${label}"`);
  await waitText(page, /Device verified/, 180_000);
  await capture(page, 'detect');
  await click(page, 'Continue to backup');
  await waitText(page, /Use this backup|Back up now/, 30_000);
  await capture(page, 'backup');
  await click(page, 'Use this backup');
  await waitText(page, /Flash device/, 30_000);
  await capture(page, 'flash-ready');
  await click(page, 'Flash device');
  await waitText(page, /Writing to the device/, 60_000);
  await sleep(20_000);
  await capture(page, 'flash-writing');
  await waitText(page, /VERIFY OK/, 600_000);
  await capture(page, 'verify');
  await click(page, 'Reboot the device');
  await waitText(page, /LineageOS 24 is running/, 600_000);
  await capture(page, 'boot');
  await click(page, 'Check setup items');
  await waitText(page, /Apply \d+ items|nothing to apply|All set/i, 60_000);
  const apply = page.getByRole('button', { name: /^Apply \d+ items/ });
  if (await apply.count()) {
    await apply.first().click();
    await waitText(page, /Applied and verified|verification found a problem/, 600_000);
  }
  await capture(page, 'setup');
  await click(page, 'Finish');
  await waitText(page, /Report saved/, 30_000);
  await capture(page, 'done');
  log('wizard complete');
  await quit(browser);
}

function removeKey() {
  if (!keyLine) return;
  const k = keyLine.split(' ')[0];
  try {
    execFileSync('adb', ['start-server']);
    execFileSync('timeout', ['300', 'adb', '-s', serial, 'wait-for-device']);
    adb('root');
    execFileSync('sleep', ['3']);
    execFileSync('timeout', ['60', 'adb', '-s', serial, 'wait-for-device']);
    adb('shell', `grep -vF '${k}' /data/misc/adb/adb_keys > /data/local/tmp/k; cat /data/local/tmp/k > /data/misc/adb/adb_keys; rm /data/local/tmp/k`);
    const still = adb('shell', `grep -cF '${k}' /data/misc/adb/adb_keys || true`).trim();
    log(still === '0' ? 'page key removed from the unit' : 'STILL THERE: remove "ThinkSmart Flash@127.0.0.1" from /data/misc/adb/adb_keys');
    // `adb root` restarted adbd, which takes shizuku_server down with it: start it again, as the wizard did.
    log(adb('shell', 'p=$(pm path moe.shizuku.privileged.api); p=${p#package:}; [ -n "$p" ] && "${p%base.apk}lib/arm64/libshizuku.so" >/dev/null 2>&1; sleep 2; pidof shizuku_server >/dev/null && echo shizuku-running || echo shizuku-not-running').trim());
  } catch (e) {
    log(`key cleanup failed: ${e.message}`);
  }
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  log(`FAILED: ${e.message}`);
  if (proc && proc.exitCode === null) {
    try {
      const b = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`);
      const p = b.contexts().flatMap((c) => c.pages())[0];
      if (p) { await capture(p, 'failure'); writeFileSync(join(out, 'failure.txt'), await p.evaluate(() => document.body.innerText)); }
      await quit(b);
    } catch { proc.kill('SIGKILL'); }
  }
} finally {
  removeKey();
}
process.exit(code);
