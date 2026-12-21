import { describe, expect, it } from "vitest";
import { SignalingClient, SignalingTimeoutError } from "./signalingClient";

describe("SignalingClient HTTP body timeout & AbortSignal (P2-01)", () => {
  it("throws SignalingTimeoutError when response headers arrive but body read stalls", async () => {
    const stallingFetch: typeof fetch = async () =>
      ({
        ok: true,
        status: 200,
        text: () => new Promise<string>(() => {}), // Body stalls forever after headers
        json: () => new Promise<unknown>(() => {}),
      }) as unknown as Response;

    const client = new SignalingClient({
      apiBaseUrl: "http://127.0.0.1/api",
      fetchImpl: stallingFetch,
      timeoutMs: 80,
    });

    const started = Date.now();
    await expect(
      client.pollSignals({
        roomId: "room-1",
        peerId: "p1",
        token: "tok",
        afterId: 0,
        ackId: 0,
      })
    ).rejects.toBeInstanceOf(SignalingTimeoutError);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("aborts immediately via caller AbortSignal while response body is stalled", async () => {
    const stallingFetch: typeof fetch = async () =>
      ({
        ok: true,
        status: 200,
        text: () => new Promise<string>(() => {}),
        json: () => new Promise<unknown>(() => {}),
      }) as unknown as Response;

    const client = new SignalingClient({
      apiBaseUrl: "http://127.0.0.1/api",
      fetchImpl: stallingFetch,
      timeoutMs: 5000,
    });

    const callerAbort = new AbortController();
    const promise = client.heartbeat({
      roomId: "room-1",
      peerId: "p1",
      token: "tok",
      afterId: 0,
      signal: callerAbort.signal,
    });

    setTimeout(() => callerAbort.abort(), 30);
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });
});
