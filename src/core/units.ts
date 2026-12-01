// The units registry and the update gate (PLAN.md §11, "Several units" and "Rollback"). Pure logic, shared by
// the companion server (units.json) and the page.

import type { ImageSet } from './types.ts';

export interface Installed {
  tag: string;
  build: number | null;
  commit: string | null;
  at: string;
  /** Every partition read back OK. */
  verified: boolean;
  /** Seconds to sys.boot_completed; null = didn't boot (or not checked). */
  bootSeconds: number | null;
  /** App + native crashes in the first minute after boot; absent/null = not checked (older records). */
  crashes?: number | null;
}

export interface Unit {
  /** Sahara serial (0x…): what EDL reports; the key. */
  serial: string;
  /** Android's ro.serialno, for the setup-only path (no EDL). */
  adbSerial?: string;
  name: string;
  /** The test unit gets new builds first; the others only after it has run them (the gate). */
  role: 'test' | 'normal';
  installed?: Installed;
  /** Oldest first. */
  history: Installed[];
}

/** A run counts (for the gate, as "installed", as a rollback target) when everything read back, Android booted, and nothing crashed in the first minute. */
export const isGoodInstall = (i: Installed) => i.verified && i.bootSeconds !== null && !(i.crashes && i.crashes > 0);
const good = isGoodInstall;

/** The set ran fine on the test unit (tool history), or the shell pipeline verified it (flash-summary.txt). */
export function testedOnTestUnit(set: ImageSet, units: Unit[]): boolean {
  if (set.verdict?.result === 'FAIL') return false; // rejected by the test pipeline, however well it flashed
  const viaTool = units.some((u) => u.role === 'test' && u.history.some((h) => h.tag === set.tag && good(h)));
  return viaTool || set.verifiedOnTestUnit;
}

export interface Gate {
  /** This unit isn't the test unit and the test unit hasn't run this set yet (or the test pipeline rejected it). */
  untested: boolean;
  /** Why it counts as untested when the test pipeline rejected it, e.g. "app_crashes 62 (limit 3)". */
  rejected: string[] | null;
  /** The unit runs a newer build than the set. */
  downgrade: { from: string; to: string } | null;
}

/**
 * `onDevice` is what the unit runs according to its own boot partition (src/flows/installed.ts); it wins over
 * the registry, which misses installs done by the shell tools or another PC.
 */
export function gateFor(unit: Unit | null, set: ImageSet, units: Unit[], onDevice?: { tag: string; build: number | null } | null): Gate {
  // No test unit yet (the very first unit): nothing to wait for, that unit becomes the test unit.
  const hasTestUnit = units.some((u) => u.role === 'test');
  const untested = hasTestUnit && unit?.role !== 'test' && !testedOnTestUnit(set, units);
  const from = onDevice ?? unit?.installed;
  const downgrade = from && from.build !== null && set.build !== null && set.build < from.build ? { from: from.tag, to: set.tag } : null;
  const rejected = set.verdict?.result === 'FAIL' ? set.verdict.problems : null;
  return { untested, downgrade, rejected };
}

/** The newest set this unit ran successfully before `current`, still in flash/ (the rollback target). */
export function previousGood(unit: Unit | null, current: string, sets: ImageSet[]): ImageSet | null {
  if (!unit) return null;
  for (const h of [...unit.history].reverse()) {
    if (h.tag === current || !good(h)) continue;
    const s = sets.find((x) => x.tag === h.tag);
    if (s) return s;
  }
  return null;
}

export const buildLabel = (tag: string) => tag.replace(/^flash-images-/, '').replace(/^build/, 'b');
