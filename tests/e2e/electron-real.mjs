// Hardware harness: the real page in Electron's Chromium, so navigator.usb (not node-usb) talks to a real
// ThinkSmart. Electron lets us answer the WebUSB chooser in code, which headless Chrome can't.
//
// It drives the whole wizard by clicking, like a person: Update → detect (ADB → lk2nd → EDL) → existing
// backup → flash → VERIFY OK → reboot → boot checks → setup (kiosk preset) → finish. A screenshot per stage.
//
// The page has its own ADB key (IndexedDB). On a test unit with root adb the harness adds that key to
// /data/misc/adb/adb_keys (what "Always allow" does) and removes it again at the end.
//
//   pnpm dev   (other terminal),  then:
//   ANDROID_SERIAL=<serial> pnpm exec electron tests/e2e/electron-real.mjs <outDir> [setTag]
// WRITES TO THE DEVICE (an update: system, vendor, boot). Only on a test unit with a verified backup.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';

const out = process.argv[2] ?? '.sim/electron';
const setTag = process.argv[3] ?? null;
const serial = process.env.ANDROID_SERIAL;
const base = process.env.FLASH_URL ?? 'http://localhost:8787';
if (!serial) throw new Error('set ANDROID_SERIAL to the test unit');
mkdirSync(out, { recursive: true });

const t0 = Date.now();
const log = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s ${m}`);
const adb = (...a) => execFileSync('adb', ['-s', serial, ...a], { encoding: 'utf8' });

let win;
let shot = 0;
// Offscreen rendering (see the window options) so capturePage works without showing a window; a hidden
// normal window stops producing frames and capturePage then waits forever.
const capture = async (name) => {
  const img = await Promise.race([win.webContents.capturePage(), new Promise((r) => setTimeout(() => r(null), 10_000))]);
  if (img) writeFileSync(join(out, `${String(++shot).padStart(2, '0')}-${name}.png`), img.toPNG());
  else log(`(screenshot ${name} timed out)`);
};
const js = (code, ms = 15_000) => Promise.race([
  win.webContents.executeJavaScript(code),
  new Promise((_, rej) => setTimeout(() => rej(new Error(`page did not answer within ${ms / 1000} s: ${code.slice(0, 60)}`)), ms)),
]);
let lastState = '';
const bodyText = () => js('document.body.innerText');
async function waitText(re, timeoutMs, failRe = /Stopped:|failed|doesn’t match|didn’t|No answer|Another program/) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const st = JSON.stringify(await js('window.__flashDev.state()'));
    if (st !== lastState) {
      lastState = st;
      const o = JSON.parse(st);
      if (o) log(`  [${o.screen}${o.busy ? ' busy' : ''}${o.attention ? ` attention=${o.attention}` : ''}${o.perm ? ` perm=${o.perm}` : ''}] ${o.logs.at(-1) ?? ''}${o.error ? ` ERROR ${JSON.stringify(o.error).slice(0, 300)}` : ''}`);
    }
    const t = await bodyText();
    if (re.test(t)) return t;
    const err = await js(`(document.querySelector('.card-bad, .card-stop, [role=alert]')?.innerText ?? '')`);
    if (err && failRe.test(err)) throw new Error(`page shows an error: ${err.slice(0, 400)}`);
    if (Date.now() > until) throw new Error(`timeout waiting for ${re}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
async function click(label) {
  const ok = await js(`(() => {
    const want = ${JSON.stringify(label)};
    const b = [...document.querySelectorAll('button')].find((x) => !x.disabled && (want.startsWith('/') ? new RegExp(want.slice(1, -1)).test(x.innerText) : x.innerText.trim() === want));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!ok) throw new Error(`no enabled button ${label}`);
  log(`click "${label}"`);
}

let keyLine = null;
/** Starts shizuku_server the way the wizard does (no single quotes: it goes inside sh -c '...'). */
const SHIZUKU_START = 'p=$(pm path moe.shizuku.privileged.api); p=${p#package:}; [ -n "$p" ] && "${p%base.apk}lib/arm64/libshizuku.so" >/dev/null 2>&1; sleep 2; pidof shizuku_server >/dev/null && echo shizuku-running || echo shizuku-not-running';
async function run() {
  const ses = session.defaultSession;
  // The chooser: pick the (single) ThinkSmart that matches the page's filter.
  ses.on('select-usb-device', (event, details, callback) => {
    event.preventDefault();
    const d = details.deviceList[0];
    log(`chooser: ${details.deviceList.map((x) => `${x.productName ?? '?'} ${x.vendorId.toString(16)}:${x.productId.toString(16)}`).join(', ') || 'empty'} → ${d ? d.productName : 'cancel'}`);
    callback(d?.deviceId);
  });
  // Treat permissions like a browser that remembers them (EDL re-enumeration included).
  ses.setPermissionCheckHandler(() => true);
  ses.setDevicePermissionHandler(() => true);

  win = new BrowserWindow({ show: false, width: 1280, height: 1000, webPreferences: { backgroundThrottling: false, offscreen: true } });
  win.webContents.setFrameRate(10);
  win.webContents.on('console-message', (e) => log(`console ${e.level}: ${String(e.message).slice(0, 300)}`));
  win.webContents.on('render-process-gone', (_e, d) => log(`RENDERER GONE: ${JSON.stringify(d)}`));
  win.webContents.on('unresponsive', () => log('RENDERER UNRESPONSIVE'));
  await win.loadURL(`${base}/?theme=light`);
  await waitText(/Newest build/, 20_000);
  if (setTag) {
    await js(`(() => { const s = document.querySelector('select'); s.value = ${JSON.stringify(setTag)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  }

  // Trust this page's ADB key on the test unit (as "Always allow" would), via the system adb as root.
  keyLine = await js('window.__flashDev.adbKeyLine()');
  adb('root');
  execFileSync('sleep', ['2']);
  adb('wait-for-device');
  adb('shell', `grep -qF '${keyLine.split(' ')[0]}' /data/misc/adb/adb_keys || echo '${keyLine}' >> /data/misc/adb/adb_keys`);
  log(`page key added to adb_keys (${keyLine.split(' ')[1]})`);
  execFileSync('adb', ['kill-server']); // it would hold the USB interface
  // `adb root` restarted adbd, so the device re-enumerated; give USB a moment to settle.
  await new Promise((r) => setTimeout(r, 3000));

  await capture('home');
  await click('/^Update a ThinkSmart to/');
  await waitText(/Device verified/, 180_000);
  await capture('detect');
  await click('Continue to backup');
  await waitText(/Use this backup|Back up now/, 30_000);
  await capture('backup');
  await click('Use this backup');
  await waitText(/Flash device/, 30_000);
  await capture('flash-ready');
  await click('Flash device');
  await waitText(/Writing to the device/, 60_000);
  await new Promise((r) => setTimeout(r, 20_000));
  await capture('flash-writing');
  await waitText(/VERIFY OK/, 600_000);
  await capture('verify');
  await click('Reboot the device');
  await waitText(/LineageOS 24 is running/, 600_000);
  await capture('boot');
  await click('Check setup items');
  await waitText(/Apply \d+ items/, 30_000);
  await click('/^Apply \\d+ items/');
  await waitText(/Applied and verified|verification found a problem/, 600_000);
  await capture('setup');
  await click('Finish');
  await waitText(/Report saved/, 30_000);
  await capture('done');
  log('wizard complete');
}

/**
 * Takes the page's key off the unit again. Electron keeps the USB interface until the whole app has exited
 * (closing the window isn't enough), and an adb server started before that never sees the device. So this
 * runs as a detached shell that waits for this process to end; it writes its result to key-cleanup.txt.
 */
function removeKey() {
  if (!keyLine) return;
  const k = keyLine.split(' ')[0];
  keyLine = null;
  const result = join(out, 'key-cleanup.txt');
  const script = [
    `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; sleep 2`,
    'adb kill-server; adb start-server',
    `timeout 300 adb -s ${serial} wait-for-device && adb -s ${serial} root && sleep 3 && timeout 60 adb -s ${serial} wait-for-device`,
    `adb -s ${serial} shell "grep -vF '${k}' /data/misc/adb/adb_keys > /data/local/tmp/k && cat /data/local/tmp/k > /data/misc/adb/adb_keys && rm /data/local/tmp/k"`,
    `if adb -s ${serial} shell "grep -qF '${k}' /data/misc/adb/adb_keys"; then echo "STILL THERE: remove 'ThinkSmart Flash@localhost' from /data/misc/adb/adb_keys" > '${result}'; else echo "page key removed" > '${result}'; fi`,
    // `adb root` restarted adbd, which takes shizuku_server down with it: start it again, as the wizard did.
    `adb -s ${serial} shell '${SHIZUKU_START}' >> '${result}'`,
  ].join('\n');
  spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
  log(`key cleanup runs after exit; result in ${result}`);
}
process.on('SIGTERM', () => { log('SIGTERM'); win?.destroy(); removeKey(); app.exit(2); });

// No top-level await: Electron emits 'ready' only after the main module has finished evaluating.
app.whenReady().then(async () => {
  let code = 0;
  try {
    await run();
  } catch (e) {
    code = 1;
    log(`FAILED: ${e.message}`);
    if (win) await capture('failure').catch(() => undefined);
    if (win) writeFileSync(join(out, 'failure.txt'), await bodyText().catch(() => ''));
  } finally {
    win?.destroy();
    removeKey();
    app.exit(code);
  }
});
