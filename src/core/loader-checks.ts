import { KNOWN_GOOD_LOADERS } from './device-profile.ts';
import type { LoaderInfo } from './types.ts';

export type LoaderVerdict =
  | { ok: true; knownGood: true; note: string }
  | { ok: true; knownGood: false; note: string }
  | { ok: false; reason: 'not-a-loader' | 'wrong-device'; note: string };

/**
 * Checks 1-3 from PLAN.md §10. Check 4 (showing the result) is the UI's job.
 *  1. structure: 32-bit ARM ELF with a hash segment and a certificate chain
 *  2. device match: root certificate sha256 == the PK_HASH the device reports in Sahara
 *  3. known-good list: an unknown file with a matching root is allowed after a typed confirmation
 */
export function checkLoader(loader: LoaderInfo, devicePkHash: string): LoaderVerdict {
  if (!loader.isArmElf32 || loader.segments < 3 || loader.certificates < 2) {
    return { ok: false, reason: 'not-a-loader', note: 'Not a signed 32-bit ARM Firehose programmer.' };
  }
  if (loader.rootCertSha256.toLowerCase() !== devicePkHash.toLowerCase()) {
    return { ok: false, reason: 'wrong-device', note: 'Signed with a key that is not this device’s. The boot ROM would refuse it.' };
  }
  const known = KNOWN_GOOD_LOADERS[loader.sha256.toLowerCase()];
  if (known) return { ok: true, knownGood: true, note: known };
  return { ok: true, knownGood: false, note: 'Lenovo-signed for this device, but this exact file has not been tested with the tool.' };
}
