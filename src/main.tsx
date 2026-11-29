import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScaledClock } from './core/clock.ts';
import type { ImageSet } from './core/types.ts';
import { FlashSession } from './flows/session.ts';
import { BrowserHost } from './host/host.ts';
import { SimGateway } from './sim/device.ts';
import { SAMPLE_SETS, SimVerifier, simLoader } from './sim/host.ts';
import { scenarioById } from './sim/scenarios.ts';
import { App } from './ui/App.tsx';
import './ui/styles.css';

/**
 * P0: the device is always simulated. Real USB (WebUSB Sahara/Firehose, fastboot, adb) arrives in P1–P4
 * behind the same DeviceGateway interface. The image sets are real: they come from your flash/ folder.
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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
