import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { realClock, ScaledClock } from './core/clock.ts';
import type { ImageSet } from './core/types.ts';
import { FlashSession } from './flows/session.ts';
import { BrowserHost, StreamingVerifier } from './host/host.ts';
import { adbGeneratePublicKey, type AdbPrivateKey } from '@yume-chan/adb';
import AdbWebCredentialStore from '@yume-chan/adb-credential-web';
import { UsbGateway } from './usb/webusb-gateway.ts';
import { SimGateway } from './sim/device.ts';
import { SAMPLE_SETS, SimVerifier, simLoader } from './sim/host.ts';
import { scenarioById } from './sim/scenarios.ts';
import { App } from './ui/App.tsx';
import './ui/styles.css';

/**
 * Real device (WebUSB) by default; `?sim=1` or `?scenario=…` runs the simulator instead.
 * P1: the real path is read-only (EDL detect, loader, GPT, backup). Writing arrives in P3, ADB/fastboot in P4.
 * The image sets are real either way: they come from your flash/ folder.
 */
class SimHost extends BrowserHost {
  constructor(private readonly scenarioLoader: ReturnType<typeof simLoader>) {
    super({ sim: true });
  }
  override async listSets(): Promise<ImageSet[]> {
    const real = await super.listSets().catch(() => []);
    return real.length ? real : SAMPLE_SETS;
  }
  override async getLoader() {
    return this.scenarioLoader;
  }
}

function createSession(scenarioId: string, speed: number): FlashSession {
  const clock = new ScaledClock(speed);
  const scenario = scenarioById(scenarioId);
  let session: FlashSession | null = null;
  const gateway = new SimGateway(scenario, clock, {
    commitForSystemSha: (sha) => session?.getSnapshot().sets.find((s) => s.files.some((f) => f.sha256 === sha))?.commit?.sha ?? null,
  });
  session = new FlashSession({ gateway, host: new SimHost(simLoader(scenario.loader)), verifier: new SimVerifier(clock, scenario.imageCorrupt), clock });
  return session;
}

function createRealSession(): FlashSession {
  const host = new BrowserHost({ sim: false });
  let session: FlashSession | null = null;
  const gateway = new UsbGateway({
    usb: navigator.usb,
    loaderBytes: (info) => host.getLoaderBytes(info),
    // This browser's own ADB key (IndexedDB). The device asks once to allow it.
    adbCredentials: new AdbWebCredentialStore('ThinkSmart Flash'),
    log: (text) => session?.log(text),
    onPermissionNeeded: (mode) => session?.setUsbPermissionNeeded(mode),
    onAdbAuthWaiting: (w) => session?.setAdbAuthWaiting(w),
  });
  session = new FlashSession({ gateway, host, verifier: new StreamingVerifier(host), clock: realClock });
  return session;
}

function RealRoot() {
  const session = useMemo(createRealSession, []);
  if (import.meta.env.DEV) ((window as unknown as Record<string, Record<string, unknown>>).__flashDev ??= {}).session = session;
  return <App session={session} sim={null} />;
}

function Root() {
  const params = new URLSearchParams(location.search);
  const [cfg, setCfg] = useState({ scenario: params.get('scenario') ?? 'update', speed: Number(params.get('speed') ?? 5), n: 0 });
  const session = useMemo(() => createSession(cfg.scenario, cfg.speed), [cfg]);
  const sim = {
    scenario: cfg.scenario,
    speed: cfg.speed,
    restart: (scenario: string, speed: number) => {
      session.stop();
      const u = new URL(location.href);
      u.searchParams.set('scenario', scenario);
      u.searchParams.set('speed', String(speed));
      history.replaceState(null, '', u);
      setCfg((c) => ({ scenario, speed, n: c.n + 1 }));
    },
  };
  return <App key={cfg.n} session={session} sim={sim} />;
}

const theme = new URLSearchParams(location.search).get('theme');
if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;

// Dev builds only (stripped from production): lets the Electron hardware harness (tests/e2e/electron-real.mjs)
// read this page's ADB public key, so it can be put on a test unit the way "Always allow" would.
if (import.meta.env.DEV) {
  const w = window as unknown as Record<string, Record<string, unknown>>;
  w.__flashDev = {
    ...w.__flashDev,
    /** Screen, busy flag, error and the last log lines of the running wizard. */
    state() {
      const s = (w.__flashDev!.session as { getSnapshot(): { screen: string; busy: boolean; error: unknown; logs: string[]; attention: unknown; usbPermissionNeeded: unknown } } | undefined)?.getSnapshot();
      return s ? { screen: s.screen, busy: s.busy, error: s.error, attention: s.attention, perm: s.usbPermissionNeeded, logs: s.logs.slice(-8) } : null;
    },
    async adbKeyLine(): Promise<string> {
      const store = new AdbWebCredentialStore('ThinkSmart Flash');
      let key: AdbPrivateKey | undefined;
      for await (const k of store.iterateKeys()) { key = k; break; }
      key ??= await store.generateKey();
      const pub = adbGeneratePublicKey(key.buffer);
      return `${btoa(String.fromCharCode(...pub))} ${key.name ?? 'thinksmart-flash'}`;
    },
  };
}

const params = new URLSearchParams(location.search);
const simulated = params.get('sim') === '1' || params.has('scenario') || !('usb' in navigator);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {simulated ? <Root /> : <RealRoot />}
  </StrictMode>,
);
