import type { WritablePartition } from '../core/device-profile.ts';

/** A scripted device. Each knob reproduces one situation from the error board (design/mockups/Errors). */
export interface SimScenario {
  id: string;
  label: string;
  description: string;
  /** What is plugged in when the user clicks Connect. 'none' = needs the manual EDL button combination. */
  start: 'adb' | 'fastboot' | 'edl' | 'none';
  /** Android currently installed (null = LineageOS 15.1/stock: no usable adb for us). */
  installed: { lineage: string; commit: string | null } | null;
  kioskSatelliteInstalled: boolean;
  claimFails?: boolean;
  edlNeverAppears?: boolean;
  twoFastbootDevices?: boolean;
  gptMismatch?: boolean;
  loader?: 'known-good' | 'unknown' | 'wrong-device' | 'missing';
  imageCorrupt?: string;
  readbackMismatch?: WritablePartition;
  disconnectDuring?: { partition: WritablePartition; at: number };
  bootTimeout?: boolean;
  /** App crashes in the crash buffer after boot (a build that boots but keeps crashing). */
  appCrashes?: number;
  /** Permissions this KS build does not request (pm grant fails, shown as skipped). */
  notRequested?: string[];
}

const b32 = { lineage: '24.0-20261129-UNOFFICIAL-thinksmart', commit: '3f27bc3' };

export const SCENARIOS: SimScenario[] = [
  { id: 'update', label: 'Update from b32', description: 'LineageOS 24 b32 with Kiosk Satellite, everything works.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, notRequested: ['READ_MEDIA_VISUAL_USER_SELECTED'] },
  { id: 'clean-from-151', label: 'Clean install from 15.1', description: 'LineageOS 15.1: enter EDL by hand, then a clean install.', start: 'none', installed: null, kioskSatelliteInstalled: false, notRequested: ['READ_MEDIA_VISUAL_USER_SELECTED', 'NEARBY_WIFI_DEVICES'] },
  { id: 'usb-claimed', label: 'USB claimed', description: 'Another program (host adb) holds the interface.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, claimFails: true },
  { id: 'edl-timeout', label: 'EDL never appears', description: 'Bad cable or USB 3 port: no 05c6:9008.', start: 'none', installed: null, kioskSatelliteInstalled: false, edlNeverAppears: true },
  { id: 'two-fastboot', label: 'Two devices', description: 'A second phone in fastboot.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, twoFastbootDevices: true },
  { id: 'gpt-mismatch', label: 'Non-stock layout', description: 'vendor starts at another sector.', start: 'edl', installed: null, kioskSatelliteInstalled: false, gptMismatch: true },
  { id: 'loader-wrong', label: 'Wrong loader', description: 'Programmer signed for another device.', start: 'edl', installed: null, kioskSatelliteInstalled: false, loader: 'wrong-device' },
  { id: 'loader-unknown', label: 'Untested loader', description: 'Lenovo-signed, but not on the known-good list.', start: 'edl', installed: null, kioskSatelliteInstalled: false, loader: 'unknown' },
  { id: 'image-corrupt', label: 'Corrupt download', description: 'system.img does not match SHA256SUMS.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, imageCorrupt: 'system.img' },
  { id: 'readback-mismatch', label: 'Readback mismatch', description: 'vendor reads back differently.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, readbackMismatch: 'vendor' },
  { id: 'disconnect', label: 'Unplugged while writing', description: 'USB drops at 61 % of vendor.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, disconnectDuring: { partition: 'vendor', at: 0.61 } },
  { id: 'crashes', label: 'Boots, apps crash', description: 'Written, verified and booted, but SystemUI keeps crashing in the first minute (like b46).', start: 'adb', installed: b32, kioskSatelliteInstalled: true, appCrashes: 5 },
  { id: 'boot-timeout', label: 'No boot', description: 'Written and verified, but Android never finishes booting.', start: 'adb', installed: b32, kioskSatelliteInstalled: true, bootTimeout: true },
];

export function scenarioById(id: string | null | undefined): SimScenario {
  return SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0]!;
}
