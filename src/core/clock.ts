/** Time source for flows. The simulator runs on a scaled clock so a 2-minute flash takes seconds. */
export interface Clock {
  /** Milliseconds, monotonic. In a scaled clock this is "device time". */
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

export class ScaledClock implements Clock {
  private readonly start = performance.now();
  /** scale 10 = ten times faster than real time. */
  constructor(public scale = 1) {}

  now(): number {
    return (performance.now() - this.start) * this.scale;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, Math.max(0, ms / this.scale));
      const onAbort = () => {
        clearTimeout(t);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export const realClock: Clock = new ScaledClock(1);
