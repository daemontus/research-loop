/**
 * The Provider limits themselves: the adaptive backoff schedule, the
 * classification of a failed request, the semaphore, the request budget and
 * the stream wrapper around them.
 *
 * These are pure unit tests of `src/providers/limits.ts` with a scripted
 * stream function in place of a Provider, so they can use milliseconds and
 * assert exact attempt counts and delays. `test/provider-limits.test.ts` is
 * the end-to-end half: a real daemon, real Sessions and the faux Provider.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import {
  ProviderLimiters,
  ProviderLimiter,
  RequestWindow,
  Semaphore,
  WaitAbortedError,
  backoffDelay,
  classifyErrorText,
  classifyFailure,
  defaultLimits,
  effectiveLimits,
  fauxLimits,
  limitedStream,
  retryAfterMs,
  sleep,
} from "../src/providers/limits.ts";
import { conversationHeader } from "../src/providers/service.ts";

const MODEL = {
  id: "m1",
  name: "m1",
  api: "faux",
  provider: "faux",
  baseUrl: "http://localhost:0",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
} as Model<"faux">;

const CONTEXT = { messages: [] } as unknown as Parameters<StreamFn>[1];

function okMessage(text = "fine"): AssistantMessage {
  return fauxAssistantMessage([fauxText(text)], { stopReason: "stop" });
}

function errorMessage(errorMessage: string): AssistantMessage {
  return fauxAssistantMessage("", { stopReason: "error", errorMessage });
}

/** A stream function that answers with `script` in order, one entry per call. */
function scripted(
  script: Array<AssistantMessage | (() => Promise<AssistantMessage>)>,
): { stream: StreamFn; calls: () => number } {
  let calls = 0;
  const stream: StreamFn = () => {
    const step = script[calls] ?? errorMessage("the script ran out");
    calls += 1;
    const out: AssistantMessageEventStream = createAssistantMessageEventStream();
    void (async () => {
      const message = typeof step === "function" ? await step() : step;
      out.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        out.push({ type: "error", reason: message.stopReason, error: message });
        out.end(message);
        return;
      }
      out.push({ type: "done", reason: "stop", message });
      out.end(message);
    })();
    return out;
  };
  return { stream, calls: () => calls };
}

/** Consume a stream: the number of events and the final message. */
async function drain(stream: AssistantMessageEventStream): Promise<{ events: number; final: AssistantMessage }> {
  let events = 0;
  for await (const _event of stream) events += 1;
  return { events, final: await stream.result() };
}

function limiterWith(overrides: Partial<ReturnType<typeof defaultLimits>>, hooks: { random?: () => number } = {}) {
  const limits = { ...defaultLimits(), ...overrides, perModel: overrides.perModel ?? {} };
  return new ProviderLimiter("p", limits, { ...hooks });
}

test("the backoff schedule doubles from the base delay up to the cap, with jitter", () => {
  const policy = { baseMs: 100, maxMs: 800, jitter: 0 };
  assert.deepEqual([0, 1, 2, 3, 4, 9].map((attempt) => backoffDelay(attempt, policy)), [100, 200, 400, 800, 800, 800]);
  // +-20% jitter at the extremes, as v1 had it.
  assert.equal(backoffDelay(0, { baseMs: 1000, maxMs: 30_000, jitter: 0.2 }, () => 0), 800);
  assert.equal(backoffDelay(0, { baseMs: 1000, maxMs: 30_000, jitter: 0.2 }, () => 0.999999), 1200);
  assert.equal(backoffDelay(3, { baseMs: 0, maxMs: 1000, jitter: 0 }), 0, "a zero base never waits");
  // v1's defaults spend an 8 h outage budget in dozens of attempts, not thousands.
  let spent = 0;
  let attempts = 0;
  while (spent < 8 * 3600 * 1000) {
    spent += backoffDelay(attempts, { baseMs: 5000, maxMs: 900_000, jitter: 0 });
    attempts += 1;
  }
  assert.ok(attempts > 30 && attempts < 60, `v1's outage schedule: ${attempts} attempts`);
});

test("a retry-after hint is read from the error text, in seconds or milliseconds", () => {
  assert.equal(retryAfterMs('429 {"error":"rate limited","retry_after": 12}'), 12_000);
  assert.equal(retryAfterMs("Too many requests. Retry-After: 12"), 12_000);
  assert.equal(retryAfterMs("please retry after 1.5 seconds"), 1500);
  assert.equal(retryAfterMs("retry-after: 250ms"), 250);
  assert.equal(retryAfterMs("HTTP 503"), 0);
});

test("throttling, outages and fatal errors are told apart", () => {
  assert.equal(classifyFailure(okMessage()), "fatal", "a good answer is not a failure kind");
  assert.equal(classifyFailure({ stopReason: "aborted", errorMessage: "Request was aborted" }), "abort");
  for (const text of [
    "429 Too Many Requests",
    "HTTP 429: rate limit exceeded",
    "You have reached your usage limit for this 5-hour window",
    "429 You exceeded your current quota, please check your plan and billing details",
    "the provider is overloaded",
  ]) {
    assert.equal(classifyErrorText(text), "throttle", text);
  }
  for (const text of [
    "503 Service Unavailable",
    "502 Bad Gateway",
    "the engine failed this request: the KV pool cannot hold it (pool or table exhausted)",
    "terminated",
    "fetch failed",
    "socket hang up",
    "Internal server error",
  ]) {
    assert.equal(classifyErrorText(text), "outage", text);
  }
  for (const text of [
    "No more faux responses queued",
    "400 Bad Request: unknown parameter",
    "429 insufficient_quota: quota exceeded",
    "402 Insufficient Balance",
    "401 Unauthorized: invalid x-api-key",
    "maximum context length exceeded",
  ]) {
    assert.equal(classifyErrorText(text), "fatal", text);
  }
});

test("a throttled request backs off, grows the delay, and succeeds on a retry", async () => {
  const limiter = limiterWith(
    { throttle: { baseMs: 20, maxMs: 200, maxRetries: 3, jitter: 0 } },
    { random: () => 0.5 },
  );
  const { stream, calls } = scripted([
    errorMessage("429 Too Many Requests"),
    errorMessage("429 Too Many Requests"),
    okMessage("finally"),
  ]);
  const wrapped = limitedStream({ limiter, modelId: "m1", underlying: stream });
  const startedAt = Date.now();
  const { final, events } = await drain(wrapped(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
  const elapsed = Date.now() - startedAt;

  assert.equal(final.stopReason, "stop");
  assert.equal(calls(), 3, "two retries after the first throttle");
  // The failed attempts are invisible: no start, no error — just the answer.
  assert.equal(events, 2, "one start and one done event reached the Agent loop");
  // 20 ms then 40 ms: the delay grew because the throttle level rose.
  assert.ok(elapsed >= 55, `the backoff was waited out (${elapsed} ms)`);
  assert.ok(elapsed < 2000, `and not more than that (${elapsed} ms)`);
  assert.equal(limiter.diagnostics().throttleLevel, 1, "two throttles, one success: the level halves");
});

test("a throttle with a retry-after hint waits at least that long, and gives up after maxRetries", async () => {
  const limiter = limiterWith({ throttle: { baseMs: 1, maxMs: 10_000, maxRetries: 1, jitter: 0 } });
  const { stream, calls } = scripted([
    errorMessage("429 Too Many Requests; retry after 0.15 seconds"),
    errorMessage("429 Too Many Requests"),
    okMessage(),
  ]);
  const wrapped = limitedStream({ limiter, modelId: "m1", underlying: stream });
  const startedAt = Date.now();
  const { final } = await drain(wrapped(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
  const elapsed = Date.now() - startedAt;
  assert.equal(calls(), 2, "one retry, then the second throttle is the answer");
  assert.equal(final.stopReason, "error");
  assert.match(final.errorMessage ?? "", /429/);
  assert.ok(elapsed >= 140, `the retry-after hint was honoured (${elapsed} ms)`);
});

test("a successful request lowers the throttle level again (adaptive)", async () => {
  const limiter = limiterWith({
    throttle: { baseMs: 5, maxMs: 1000, maxRetries: 5, jitter: 0 },
    outage: { baseMs: 1, maxMs: 10, budgetMs: 1000, jitter: 0 },
  });
  // Two throttles then a success raises the level to 1 (2 throttles - 1 success).
  const first = scripted([errorMessage("429"), errorMessage("429"), okMessage()]);
  await drain(limitedStream({ limiter, modelId: "m1", underlying: first.stream })(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
  assert.equal(limiter.diagnostics().throttleLevel, 1);
  // Each further success relaxes it by one, down to zero.
  for (const expected of [0, 0]) {
    const next = scripted([okMessage()]);
    await drain(limitedStream({ limiter, modelId: "m1", underlying: next.stream })(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
    assert.equal(limiter.diagnostics().throttleLevel, expected);
  }
});

test("an outage is retried with growing waits until the budget runs out", async () => {
  const limiter = limiterWith({
    outage: { baseMs: 10, maxMs: 1000, budgetMs: 60, jitter: 0 },
    throttle: { baseMs: 1, maxMs: 10, maxRetries: 0, jitter: 0 },
  });
  const busy = errorMessage("503 Service Unavailable");
  const { stream, calls } = scripted(Array.from({ length: 20 }, () => busy));
  const wrapped = limitedStream({ limiter, modelId: "m1", underlying: stream });
  const { final } = await drain(wrapped(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
  assert.equal(final.stopReason, "error");
  assert.match(final.errorMessage ?? "", /503/);
  assert.ok(calls() > 1 && calls() < 10, `retried a few times, not forever: ${calls()}`);
  // The Operator tries again later: the next request gets retries of its own
  // instead of failing at once because an old outage had used up the budget.
  const before = calls();
  await drain(wrapped(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
  assert.ok(calls() - before > 1, "a request after giving up is retried again");
});

test("an outage retry succeeds once the provider answers again, and clears the outage", async () => {
  const limiter = limiterWith({
    outage: { baseMs: 5, maxMs: 100, budgetMs: 5000, jitter: 0 },
    throttle: { baseMs: 1, maxMs: 10, maxRetries: 0, jitter: 0 },
  });
  const { stream, calls } = scripted([errorMessage("503 Service Unavailable"), errorMessage("terminated"), okMessage()]);
  const { final } = await drain(
    limitedStream({ limiter, modelId: "m1", underlying: stream })(MODEL, CONTEXT, {}) as AssistantMessageEventStream,
  );
  assert.equal(final.stopReason, "stop");
  assert.equal(calls(), 3);
  assert.equal(limiter.diagnostics().outage, null, "a successful request clears the outage");
});

test("a fatal error is handed to the Agent loop at once, without a retry", async () => {
  const limiter = limiterWith({ throttle: { baseMs: 1, maxMs: 10, maxRetries: 5, jitter: 0 } });
  const { stream, calls } = scripted([errorMessage("No more faux responses queued"), okMessage()]);
  const { final } = await drain(
    limitedStream({ limiter, modelId: "m1", underlying: stream })(MODEL, CONTEXT, {}) as AssistantMessageEventStream,
  );
  assert.equal(calls(), 1, "no retry for a fatal error");
  assert.equal(final.stopReason, "error");
  assert.match(final.errorMessage ?? "", /No more faux responses queued/);
});

test("a request too long for the model is no outage, however the Provider words it", async () => {
  for (const text of [
    "400 Provider returned error: This endpoint's maximum context length is 131072 tokens",
    "Your input exceeds the context window of this model. Please adjust your input and try again.",
    "500 the request exceeds the available context size, try increasing it",
  ]) {
    const { stream, calls } = scripted([errorMessage(text), okMessage()]);
    const { final } = await drain(
      limitedStream({ limiter: limiterWith({}), modelId: "m1", underlying: stream })(MODEL, CONTEXT, {}) as AssistantMessageEventStream,
    );
    assert.equal(calls(), 1, text);
    assert.equal(final.errorMessage, text);
  }
});

test("a 429 that the Agent is aborted during does not wait out its backoff", async () => {
  const limiter = limiterWith(
    { throttle: { baseMs: 60_000, maxMs: 60_000, maxRetries: 3, jitter: 0 } },
    { random: () => 0.5 },
  );
  const { stream } = scripted([errorMessage("429 Too Many Requests")]);
  const controller = new AbortController();
  const wrapped = limitedStream({ limiter, modelId: "m1", underlying: stream });
  const pending = wrapped(MODEL, CONTEXT, { signal: controller.signal }) as AssistantMessageEventStream;
  const startedAt = Date.now();
  setTimeout(() => controller.abort(), 30);
  const { final } = await drain(pending);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2000, `the backoff was cancelled at once (${elapsed} ms)`);
  assert.equal(final.stopReason, "aborted");
});

test("the semaphore lets one request in at a time and reports who is waiting", async () => {
  const limiter = limiterWith({ concurrency: 1 });
  const order: string[] = [];
  const waiting: boolean[] = [];
  const agent = { onWait: (value: boolean) => waiting.push(value) };
  const release = async (tag: string, ms: number): Promise<void> => {
    const lease = await limiter.enter("m1", new AbortController().signal, agent);
    order.push(`${tag}:in`);
    await sleep(ms);
    lease.release();
    order.push(`${tag}:out`);
  };
  await Promise.all([release("a", 40), release("b", 10), release("c", 10)]);
  assert.deepEqual(order, ["a:in", "a:out", "b:in", "b:out", "c:in", "c:out"], "the semaphore serialises them");
  assert.ok(waiting.includes(true) && waiting.includes(false), "the waiters reported queued and then done");
});

test("a slot is released after a failed request, so the next request gets it", async () => {
  const limiter = limiterWith({ concurrency: 1, throttle: { baseMs: 1, maxMs: 10, maxRetries: 0, jitter: 0 } });
  const { stream } = scripted([errorMessage("429 Too Many Requests"), okMessage()]);
  const wrapped = limitedStream({ limiter, modelId: "m1", underlying: stream });
  const failed = await drain(wrapped(MODEL, CONTEXT, {}) as AssistantMessageEventStream);
  assert.equal(failed.final.stopReason, "error");
  // If the failed request had kept its slot this would never return.
  const lease = await limiter.enter("m1", new AbortController().signal);
  lease.release();
});

test("the request budget delays requests beyond it, and the wait is cancellable", async () => {
  const limiter = limiterWith({ requestBudget: { requests: 2, windowMs: 120 } });
  const signal = new AbortController().signal;
  const startedAt = Date.now();
  for (let index = 0; index < 2; index += 1) {
    const lease = await limiter.enter("m1", signal);
    lease.release();
  }
  assert.ok(Date.now() - startedAt < 100, "the first two requests go out at once");
  const third = await limiter.enter("m1", signal);
  third.release();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 100, `the third request waited for the next window (${elapsed} ms)`);
  assert.ok(elapsed < 2000, `and only for that (${elapsed} ms)`);

  // A request waiting for the window is cancellable.
  const tight = limiterWith({ requestBudget: { requests: 1, windowMs: 5000 } });
  (await tight.enter("m1", signal)).release();
  const controller = new AbortController();
  const startedWaitingAt = Date.now();
  const waiting = tight.enter("m1", controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(waiting, (error: unknown) => error instanceof WaitAbortedError);
  assert.ok(Date.now() - startedWaitingAt < 2000, "the window wait was cancelled at once");
});

test("a per-model override beats the Provider's limits, in both directions", async () => {
  const limits = {
    ...defaultLimits(),
    concurrency: 2,
    perModel: {
      tight: { concurrency: 1 },
      loose: { concurrency: 5 },
    },
  };
  assert.equal(effectiveLimits(limits, "other").concurrency, 2);
  assert.equal(effectiveLimits(limits, "tight").concurrency, 1);
  assert.equal(effectiveLimits(limits, "loose").concurrency, 5);
  assert.equal(effectiveLimits(limits, "other").throttle.baseMs, defaultLimits().throttle.baseMs);

  // A provider-wide limit of 2, and a model whose own limit is 1: the model
  // never has two requests in flight, while another model can have two.
  const limiter = new ProviderLimiter("p", limits);
  const signal = new AbortController().signal;
  const first = await limiter.enter("tight", signal);
  let secondDone = false;
  const second = limiter.enter("tight", signal).then((lease) => {
    secondDone = true;
    return lease;
  });
  await sleep(40);
  assert.equal(secondDone, false, "the overridden model waits for its own slot");
  // Another model still gets in: the Provider's two slots are free.
  const other = await limiter.enter("other", signal);
  first.release();
  (await second).release();
  other.release();
});

test("a per-model budget applies on top of the Provider's", async () => {
  const limits = {
    ...defaultLimits(),
    requestBudget: { requests: 10, windowMs: 1000 },
    perModel: { slow: { requestBudget: { requests: 1, windowMs: 60 } } },
  };
  const limiter = new ProviderLimiter("p", limits);
  const signal = new AbortController().signal;
  const startedAt = Date.now();
  (await limiter.enter("slow", signal)).release();
  const second = await limiter.enter("slow", signal);
  second.release();
  assert.ok(Date.now() - startedAt >= 40, "the model's own budget held the second request back");
  // The Provider budget is untouched by the model's, so another model is free.
  (await limiter.enter("other", signal)).release();
});

test("a paused Session's wait holds no slot, and the slot goes to the next request", async () => {
  const limiter = limiterWith({ concurrency: 1 });
  let paused = true;
  const gateWaiters: Array<() => void> = [];
  const agent = {
    isPaused: () => paused,
    waitWhilePaused: (signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (!paused) {
          resolve();
          return;
        }
        const wake = (): void => {
          paused = false;
          resolve();
        };
        gateWaiters.push(wake);
        signal.addEventListener("abort", () => reject(new WaitAbortedError()), { once: true });
      }),
  };
  const signal = new AbortController().signal;
  const parked = limiter.enter("m1", signal, agent);
  // Another request (not paused) takes the only slot meanwhile.
  const lease = await limiter.enter("m1", signal);
  await sleep(20);
  // Resume the paused one: it waits for the slot, it does not steal it.
  for (const wake of gateWaiters.splice(0)) wake();
  let parkedDone = false;
  void parked.then((held) => {
    parkedDone = true;
    held.release();
  });
  await sleep(30);
  assert.equal(parkedDone, false, "the resumed request waits for the slot");
  lease.release();
  await sleep(30);
  assert.equal(parkedDone, true, "and gets it once the other request is done");
});

test("a request paused while it queued gives its slot back before it parks", async () => {
  const limiter = limiterWith({ concurrency: 1 });
  const signal = new AbortController().signal;
  // Hold the only slot.
  const held = await limiter.enter("m1", signal);
  let paused = false;
  const gateResolvers: Array<() => void> = [];
  const agent = {
    isPaused: () => paused,
    waitWhilePaused: () =>
      new Promise<void>((resolve) => {
        if (!paused) {
          resolve();
          return;
        }
        gateResolvers.push(() => {
          paused = false;
          resolve();
        });
      }),
  };
  // The queued request: it is waiting for the slot.
  const queued = limiter.enter("m1", signal, agent);
  await sleep(20);
  // The Operator pauses the Session, and the slot frees up.
  paused = true;
  held.release();
  await sleep(20);
  // The paused request must have given the slot back: another request gets it.
  const next = await limiter.enter("m1", signal);
  next.release();
  // Resume: the parked request proceeds and finishes.
  for (const wake of gateResolvers.splice(0)) wake();
  const lease = await queued;
  lease.release();
});

test("a request aborted while it queued never acquires the slot", async () => {
  const limiter = limiterWith({ concurrency: 1 });
  const signal = new AbortController().signal;
  const held = await limiter.enter("m1", signal);
  const controller = new AbortController();
  const queued = limiter.enter("m1", controller.signal);
  await sleep(10);
  controller.abort();
  await assert.rejects(queued, (error: unknown) => error instanceof WaitAbortedError);
  // The aborted wait did not take a slot: a fresh request gets the freed one
  // the moment the holder gives it back, with nothing in between.
  held.release();
  const next = await limiter.enter("m1", signal);
  next.release();
});

test("the request window counts what it granted, refunds a cancelled reservation and rolls over", async () => {
  const signal = new AbortController().signal;
  const window = new RequestWindow({ requests: 2, windowMs: 80 });
  assert.equal(window.waitMs(), 0, "an empty window is open");
  const first = await window.reserve(signal);
  const second = await window.reserve(signal);
  assert.equal(window.snapshot().used, 2);
  const wait = window.waitMs();
  assert.ok(wait > 0 && wait <= 80, `a third request would wait for the next window (${wait} ms)`);

  // A reservation whose request never went out is given back.
  second();
  assert.equal(window.snapshot().used, 1);
  const startedAt = Date.now();
  await window.reserve(signal);
  assert.ok(Date.now() - startedAt < 40, "the refunded request left room in the window");
  assert.equal(window.snapshot().used, 2);

  // The window is spent again: the next request waits for it to roll over.
  await window.reserve(signal);
  assert.ok(Date.now() - startedAt >= 70, "the rolled-over window had to be waited for");
  assert.equal(window.snapshot().used, 1, "the new window counts from the first request in it");
  void first;
  assert.equal(window.budget.windowMs, 80);
});

test("the semaphore releases only once per slot and grants waiting requests in order", async () => {
  const semaphore = new Semaphore(1);
  const signal = new AbortController().signal;
  const first = await semaphore.acquire(signal);
  assert.equal(semaphore.inFlight, 1);
  assert.equal(semaphore.waiting, 0);
  const order: number[] = [];
  const waiters = [1, 2].map((index) =>
    semaphore.acquire(signal).then((slot) => {
      order.push(index);
      slot.release();
    }),
  );
  await sleep(10);
  assert.equal(semaphore.waiting, 2);
  first.release();
  first.release(); // a second release must not free a slot that is not held
  await Promise.all(waiters);
  assert.deepEqual(order, [1, 2], "FIFO");
  assert.equal(semaphore.inFlight, 0);

  // An abort while waiting rejects and does not leak the queue.
  const held = await semaphore.acquire(signal);
  const controller = new AbortController();
  const cancelled = semaphore.acquire(controller.signal);
  controller.abort();
  await assert.rejects(cancelled, (error: unknown) => error instanceof WaitAbortedError);
  held.release();
  assert.equal(semaphore.inFlight, 0);
});

test("raising the concurrency limit grants every waiting request it now allows", async () => {
  const semaphore = new Semaphore(1);
  const signal = new AbortController().signal;
  const held = await semaphore.acquire(signal);
  const order: number[] = [];
  const waiters = [1, 2, 3].map((index) =>
    semaphore.acquire(signal).then((slot) => {
      order.push(index);
      return slot;
    }),
  );
  await sleep(10);
  assert.equal(semaphore.waiting, 3);
  semaphore.setLimit(4);
  const slots = await Promise.all(waiters);
  assert.deepEqual(order, [1, 2, 3], "all three waiting requests went through at once, in order");
  assert.equal(semaphore.inFlight, 4, "the held slot plus the three newly granted ones");
  for (const slot of slots) slot.release();
  held.release();
  assert.equal(semaphore.inFlight, 0);

  // A raise that frees one more slot grants one more waiter, in order.
  semaphore.setLimit(1);
  const one = await semaphore.acquire(signal);
  const extra = semaphore.acquire(signal);
  const third = semaphore.acquire(signal);
  await sleep(10);
  assert.equal(semaphore.waiting, 2);
  semaphore.setLimit(2);
  const extraSlot = await extra;
  assert.equal(semaphore.inFlight, 2);
  assert.equal(semaphore.waiting, 1, "the second waiter still waits for a slot");
  extraSlot.release();
  one.release();
  const thirdSlot = await third;
  thirdSlot.release();
  assert.equal(semaphore.inFlight, 0);
});

test("limiters are shared per Provider and follow a limits change", async () => {
  const registry = new ProviderLimiters();
  const limits = { ...defaultLimits(), concurrency: 1 };
  const first = registry.for("p", limits);
  const second = registry.for("p", limits);
  assert.equal(first, second, "one limiter per Provider, shared by every Session");
  const signal = new AbortController().signal;
  const held = await first.enter("m1", signal);
  // Raise the limit through the record: waiting requests go through at once.
  registry.for("p", { ...limits, concurrency: 2 });
  const lease = await first.enter("m1", signal);
  lease.release();
  held.release();
  assert.equal(registry.has("p"), true);
  assert.deepEqual(fauxLimits().perModel, {});
});

test("a custom endpoint at OpenCode gets the header its prompt cache is found by, and no other endpoint does", () => {
  assert.deepEqual(conversationHeader("https://opencode.ai/zen/go/v1", "agt_1"), { headers: { "x-opencode-session": "agt_1" } });
  assert.deepEqual(conversationHeader("https://example.com/v1", "agt_1"), {});
  assert.deepEqual(conversationHeader("https://notopencode.ai/v1", "agt_1"), {});
  assert.deepEqual(conversationHeader("https://opencode.ai/zen/go/v1", undefined), {});
});
