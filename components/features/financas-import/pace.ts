/**
 * Paces the requests a bulk recibo upload makes. Every API route under `withRateLimit`
 * (`lib/utils/rate-limit.ts`) shares one budget per address: 100 requests a minute, and each
 * recibo takes two (read, then register). A folder of recibos sent as fast as the server answers
 * would spend the whole budget, and every screen of the app would answer 429 until the minute ran
 * out. So requests leave at most one per `gap` (about 85 a minute at the default, leaving room for
 * the rest of the app), and a 429 that still comes waits for the server's `Retry-After` and tries
 * again, a few times, rather than failing the recibo.
 */

export const REQUEST_GAP_MS = 700;
export const MAX_RATE_LIMIT_RETRIES = 3;
const DEFAULT_RETRY_AFTER_S = 60;

export interface Pacer {
  /** Sends one request in its turn; `onWait` hears how long a 429 makes it wait. */
  send(request: () => Promise<Response>, onWait?: (ms: number) => void): Promise<Response>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The wait a 429 asks for, in milliseconds: its `Retry-After` seconds, else a minute. */
export function retryAfterMs(res: Response): number {
  const seconds = Number(res.headers.get("Retry-After"));
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER_S) * 1000;
}

export function createPacer(
  gap = REQUEST_GAP_MS,
  now: () => number = Date.now,
  wait: (ms: number) => Promise<void> = sleep,
): Pacer {
  let nextSlot = 0;
  const turn = async () => {
    const at = Math.max(now(), nextSlot);
    nextSlot = at + gap;
    const delay = at - now();
    if (delay > 0) await wait(delay);
  };
  return {
    async send(request, onWait) {
      for (let attempt = 0; ; attempt += 1) {
        await turn();
        const res = await request();
        if (res.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) return res;
        const ms = retryAfterMs(res);
        // Nothing else leaves before the budget is back: the next request would only be refused.
        nextSlot = Math.max(nextSlot, now() + ms);
        onWait?.(ms);
        await wait(ms);
      }
    },
  };
}

/** The one pacer every recibo request on this page goes through. */
export const reciboPacer = createPacer();
