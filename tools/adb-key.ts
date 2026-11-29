// Node tools only: use the key the system adb already uses (~/.android/adbkey, PKCS#8 PEM), so a unit
// that trusts this computer needs no new "Allow USB debugging?" tap. Read-only: never generates or writes.
// The page uses its own key in IndexedDB instead (AdbWebCredentialStore).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AdbCredentialStore, AdbPrivateKey } from '@yume-chan/adb';

export class SystemAdbKeyStore implements AdbCredentialStore {
  constructor(private readonly path = join(homedir(), '.android/adbkey')) {}
  generateKey(): AdbPrivateKey {
    throw new Error(`No usable key in ${this.path}; run the system adb once to create one.`);
  }
  *iterateKeys(): Iterable<AdbPrivateKey> {
    const pem = readFileSync(this.path, 'utf8');
    const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    yield { buffer: new Uint8Array(Buffer.from(b64, 'base64')), name: 'system adb key' };
  }
}
