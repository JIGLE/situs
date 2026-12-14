import { describe, expect, it } from "vitest";

import { createPacer, MAX_RATE_LIMIT_RETRIES, retryAfterMs } from "./pace";

/** A clock that moves only when the pacer waits, so the test reads the waits it asked for. */
function clock() {
  let t = 1_000_000;
  const waits: number[] = [];
  return {
    now: () => t,
    wait: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
    waits,
  };
}

const ok = () => Promise.resolve(new Response("{}", { status: 200 }));
const limited = (seconds?: string) => () =>
  Promise.resolve(
    new Response("{}", { status: 429, headers: seconds ? { "Retry-After": seconds } : {} }),
  );

describe("createPacer: a folder of recibos within the server's request limit", () => {
  it("sends the first request at once and each next one a gap later", async () => {
    const c = clock();
    const pacer = createPacer(700, c.now, c.wait);
    await pacer.send(ok);
    await pacer.send(ok);
    await pacer.send(ok);
    expect(c.waits).toEqual([700, 700]);
  });

  it("waits out a 429 for its Retry-After and tries again", async () => {
    const c = clock();
    const pacer = createPacer(700, c.now, c.wait);
    let calls = 0;
    const heard: number[] = [];
    const res = await pacer.send(
      () => (calls++ === 0 ? limited("30")() : ok()),
      (ms) => heard.push(ms),
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(heard).toEqual([30_000]);
  });

  it("gives up after a few 429s and answers the last one", async () => {
    const c = clock();
    const pacer = createPacer(700, c.now, c.wait);
    let calls = 0;
    const res = await pacer.send(() => {
      calls += 1;
      return limited("1")();
    });
    expect(res.status).toBe(429);
    expect(calls).toBe(MAX_RATE_LIMIT_RETRIES + 1);
  });

  it("reads a missing or odd Retry-After as a minute", () => {
    expect(retryAfterMs(new Response(null, { status: 429 }))).toBe(60_000);
    expect(
      retryAfterMs(new Response(null, { status: 429, headers: { "Retry-After": "soon" } })),
    ).toBe(60_000);
  });
});
