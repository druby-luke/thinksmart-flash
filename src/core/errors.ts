/**
 * Every failure the user can see has a code. The UI maps each code to a card that says
 * what happened, whether the device is safe, and the one action that helps (PLAN.md §4).
 */
export type FlashErrorCode =
  | 'usb-claimed'
  | 'usb-protocol'
  | 'device-timeout'
  | 'multiple-devices'
  | 'wrong-device'
  | 'edl-stale'
  | 'gpt-mismatch'
  | 'loader-missing'
  | 'loader-wrong-device'
  | 'loader-unknown'
  | 'image-corrupt'
  | 'image-set-invalid'
  | 'readback-mismatch'
  | 'disconnected-during-write'
  | 'boot-timeout'
  | 'backup-required'
  | 'gate'
  | 'setup-failed'
  | 'cancelled'
  | 'internal';

/** What state the device is in after the failure. Drives the badge on the error card. */
export type DeviceSafety = 'untouched' | 'partial-write' | 'written-unverified' | 'written-verified';

export class FlashError extends Error {
  readonly code: FlashErrorCode;
  readonly safety: DeviceSafety;
  readonly details: Record<string, unknown>;

  constructor(code: FlashErrorCode, message: string, safety: DeviceSafety, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'FlashError';
    this.code = code;
    this.safety = safety;
    this.details = details;
  }
}

export function asFlashError(e: unknown): FlashError {
  if (e instanceof FlashError) return e;
  if (e instanceof DOMException && e.name === 'AbortError') return new FlashError('cancelled', 'Stopped by you.', 'untouched');
  return new FlashError('internal', e instanceof Error ? e.message : String(e), 'untouched');
}
