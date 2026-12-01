// The desktop app (PLAN.md §12): the same page and the same companion server as browser mode, inside
// Electron. The server runs in this process on a fixed 127.0.0.1 port (see startOnStablePort); the page talks to the ThinkSmart
// with Chromium's own WebUSB. The app answers the device chooser itself, for the pinned ThinkSmart IDs only,
// so there is no picker, not even after EDL re-enumerates.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, Menu, session, shell } from 'electron';
import { startServer, type Config, type RunningServer } from '../server/index.ts';
import { DEVICE } from '../src/core/device-profile.ts';

const APP_NAME = 'ThinkSmart Flash';
app.setName(APP_NAME);

interface UsbIds { vendorId: number; productId: number; productName?: string }
/** EDL, lk2nd fastboot, and the ThinkSmart's ADB device (generic Google IDs, so also its product string). */
function isThinkSmart(d: UsbIds): boolean {
  const { edl, lk2ndFastboot } = DEVICE.usb;
  if (d.vendorId === edl.vendorId && d.productId === edl.productId) return true;
  if (d.vendorId === lk2ndFastboot.vendorId && d.productId === lk2ndFastboot.productId) return true;
  return /thinkview|thinksmart/i.test(d.productName ?? '');
}

/** Defaults for people without the developer folders; Settings changes them (saved in userData/config.json). */
function defaults(): Partial<Config> {
  const base = join(homedir(), 'ThinkSmartFlash');
  // Someone who used the shell tools before already has the loader here.
  const legacyLoader = join(homedir(), 'ThinkSmartView/image/prog_emmc_firehose_8953_ddr.mbn');
  return {
    port: 0,
    flashDir: join(base, 'image-sets'),
    backupsDir: join(base, 'backups'),
    loaderPath: existsSync(legacyLoader) ? legacyLoader : join(base, 'loader/prog_emmc_firehose_8953_ddr.mbn'),
    apkDir: join(base, 'downloads'),
    // Without a build PC, new builds come from the image-set releases.
    releaseRepo: 'druby-luke/thinksmart-view-lineageos24',
  };
}

let server: RunningServer | null = null;
let win: BrowserWindow | null = null;
const smoke = process.env.THINKSMART_SMOKE; // e2e: load, screenshot to this path, quit
const t0 = Date.now();
/** Smoke mode: breadcrumbs with timestamps, so a CI log shows where startup stops. */
const crumb = (what: string) => { if (smoke) process.stdout.write(`smoke +${((Date.now() - t0) / 1000).toFixed(1)}s ${what}\n`); };
crumb('main module loaded');
/**
 * The page's origin is http://127.0.0.1:<port>, and the browser keeps everything per origin: the page's ADB key
 * (IndexedDB), its settings and the USB permissions. A new port every launch would mean a new ADB key, so the
 * ThinkSmart would ask "Allow USB debugging?" every time. So the app keeps one port (port.json in userData) and
 * only picks another (and remembers it) when something else has taken it. Smoke runs use any free port.
 */
async function startOnStablePort(userData: string): Promise<RunningServer> {
  const { readFileSync, writeFileSync, mkdirSync } = await import('node:fs');
  const opts = { root: app.getAppPath(), defaults: defaults(), localConfigPath: join(userData, 'config.json'), simDir: join(userData, 'simulator') };
  if (smoke) return startServer({ ...opts, port: 0 });
  const file = join(userData, 'port.json');
  let port = PREFERRED_PORT;
  try {
    const p = Number((JSON.parse(readFileSync(file, 'utf8')) as { port?: unknown }).port);
    if (Number.isInteger(p) && p > 1024 && p < 65536) port = p;
  } catch { /* first launch */ }
  let s: RunningServer;
  try {
    s = await startServer({ ...opts, port });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    console.warn(`port ${port} is in use; picking another one (the device may ask to allow USB debugging once more)`);
    s = await startServer({ ...opts, port: 0 });
  }
  if (s.port !== port || !existsSync(file)) {
    mkdirSync(userData, { recursive: true });
    writeFileSync(file, JSON.stringify({ port: s.port }) + '\n');
  }
  return s;
}
const PREFERRED_PORT = 47878;

// In smoke mode, keep the server's warnings for the report (a GUI app's console isn't visible on Windows CI).
const warnings: string[] = [];
if (smoke) {
  const warn = console.warn.bind(console);
  console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); warn(...a); };
}

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

/**
 * Linux without the rpm/deb (AppImage, or `pnpm app`): offer to install the udev rule that lets the logged-in
 * user reach the ThinkSmart, with one password prompt (pkexec). Skipped when any rule already covers EDL.
 */
async function offerUdevRule(): Promise<void> {
  if (process.platform !== 'linux' || smoke) return;
  const { readdirSync, readFileSync, copyFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const covered = ['/etc/udev/rules.d', '/usr/lib/udev/rules.d', '/lib/udev/rules.d'].some((dir) => {
    try {
      return readdirSync(dir).some((f) => f.endsWith('.rules') && /05c6[^\n]*9008/i.test(readFileSync(join(dir, f), 'utf8')));
    } catch {
      return false;
    }
  });
  if (covered) return;
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['Install USB access rule', 'Not now'],
    defaultId: 0,
    cancelId: 1,
    title: APP_NAME,
    message: 'Allow this app to reach the ThinkSmart over USB?',
    detail: 'Linux needs a small udev rule (/etc/udev/rules.d/60-thinksmart-flash.rules) so the tool can talk to the device in EDL, fastboot and ADB mode without root. You will be asked for your password once.',
  });
  if (choice !== 0) return;
  // The AppImage's files are only readable by this user, so hand pkexec a copy in /tmp.
  const tmp = join(mkdtempSync(join(tmpdir(), 'thinksmart-')), '60-thinksmart-flash.rules');
  copyFileSync(join(process.resourcesPath, 'udev/60-thinksmart-flash.rules'), tmp);
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync('pkexec', ['sh', '-c', `install -D -m 0644 '${tmp}' /etc/udev/rules.d/60-thinksmart-flash.rules && udevadm control --reload-rules && udevadm trigger --subsystem-match=usb --action=change`], { encoding: 'utf8' });
  if (r.status !== 0) {
    dialog.showMessageBoxSync({ type: 'warning', title: APP_NAME, message: 'The USB rule was not installed.', detail: `${r.stderr || r.error?.message || 'Cancelled.'}\nYou can install it later; see the README.` });
  }
}

async function main() {
  if (smoke) {
    // A smoke test must never hang a CI job: whatever happens, stop after 90 s with a report.
    setTimeout(() => {
      void import('node:fs').then(({ writeFileSync }) => {
        writeFileSync(`${smoke}.txt`, ['smoke: TIMEOUT after 90 s', ...warnings].join('\n') + '\n');
        console.log('smoke: TIMEOUT after 90 s');
        app.exit(2);
      });
    }, 90_000);
  }
  await app.whenReady();
  crumb('app ready');
  await offerUdevRule();
  const userData = app.getPath('userData');
  server = await startOnStablePort(userData);
  const origin = new URL(server.url).origin;
  crumb(`server on ${server.url}`);

  const ses = session.defaultSession;
  ses.on('select-usb-device', (event, details, callback) => {
    event.preventDefault();
    const d = details.deviceList.filter(isThinkSmart);
    callback(d.length === 1 ? d[0]!.deviceId : undefined); // several → none: the page says "unplug the others"
  });
  ses.setDevicePermissionHandler((d) => d.deviceType === 'usb' && d.origin === origin && isThinkSmart(d.device as unknown as UsbIds));
  // Our own page only: USB (the pinned IDs, above), notifications, and writing to the clipboard (Copy buttons).
  const sameOrigin = (url: string) => { try { return new URL(url).origin === origin; } catch { return false; } };
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => requestingOrigin === origin && ['usb', 'notifications', 'clipboard-sanitized-write'].includes(permission));
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(sameOrigin(wc.getURL()) && ['notifications', 'clipboard-sanitized-write'].includes(permission)));

  win = new BrowserWindow({
    width: 1320,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    title: APP_NAME,
    show: !smoke,
    backgroundColor: '#F4F6F8',
    icon: join(app.getAppPath(), 'build/icon.png'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, ...(smoke ? { offscreen: true } : {}) },
  });
  win.removeMenu();
  // Only our page in the window; everything else (GitHub links, docs) opens in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!sameOrigin(url)) {
      e.preventDefault();
      if (url.startsWith('https://')) void shell.openExternal(url);
    }
  });
  // The page asks before unloading while it writes or backs up.
  win.webContents.on('will-prevent-unload', (e) => {
    const choice = dialog.showMessageBoxSync(win!, {
      type: 'warning',
      buttons: ['Keep running', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      title: APP_NAME,
      message: 'A step is still running.',
      detail: 'Quitting while the device is being written can leave a partition incomplete. The device then stays in EDL and can be flashed again.',
    });
    if (choice === 1) e.preventDefault();
  });
  win.on('closed', () => { win = null; });

  crumb('window created');
  await win.loadURL(`${server.url}/${smoke ? '?theme=light' : ''}`);
  crumb('page loaded');
  if (smoke) {
    // The start screen must really render (a 403 or a blank page also gives a screenshot).
    const ready = 'document.body.innerText.includes("Newest build") && document.body.innerText.includes("Settings")';
    let ok = false;
    for (let i = 0; i < 80 && !(ok = await win.webContents.executeJavaScript(ready)); i++) await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => setTimeout(r, 1000));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(smoke, (await win.webContents.capturePage()).toPNG());
    const text = String(await win.webContents.executeJavaScript('document.body.innerText')).slice(0, 200).replace(/\s+/g, ' ');
    const line = `smoke: ${server.url} ${ok ? 'ok' : `FAILED, page says: ${text}`}; screenshot ${smoke}`;
    console.log(line);
    writeFileSync(`${smoke}.txt`, [line, ...warnings].join('\n') + '\n');
    app.exit(ok ? 0 : 1);
  }
}

Menu.setApplicationMenu(null);
app.on('window-all-closed', () => {
  void server?.close();
  app.quit();
});
// No top-level await: Electron emits 'ready' only after the main module has finished evaluating.
main().catch((e) => {
  dialog.showErrorBox(APP_NAME, `Could not start: ${e instanceof Error ? e.stack ?? e.message : e}`);
  app.exit(1);
});
