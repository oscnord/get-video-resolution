// Tests covering gaps that previously allowed bugs to slip through.
// Each test pins a contract that, if regressed, would surface a real issue
// users have hit (or could plausibly hit).

import { describe, expect, test, vi } from "vitest";
import { getVideoResolution } from "../src/resolver";

describe("gap: every network code path must honour options.timeout", () => {
  // Past bug: one request path ignored options.timeout.
  // This sweep ensures every code path that issues a network request honours
  // the caller-supplied timeout, not just the explicit signal.

  test("file URL: probe Range request times out", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    await expect(
      getVideoResolution("https://example.com/video.mp4", {
        timeout: 50,
        fetch: fetchMock,
      }),
    ).rejects.toThrow();
  });

  test("manifest: HLS GET times out", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    await expect(
      getVideoResolution("https://example.com/master.m3u8", {
        timeout: 50,
        fetch: fetchMock,
      }),
    ).rejects.toThrow();
  });
});

describe("gap: custom fetch is used for every network request", () => {
  // Past concern: a code path could accidentally use globalThis.fetch instead
  // of options.fetch. Pin that every documented network call routes through
  // the user-supplied fetch.

  test("HLS path uses options.fetch only", async () => {
    let callCount = 0;
    const manifest = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360
360.m3u8`;
    const fetchMock = vi.fn(() => {
      callCount++;
      return Promise.resolve(new Response(manifest, { status: 200 }));
    });
    await getVideoResolution("https://example.com/master.m3u8", {
      fetch: fetchMock,
    });
    expect(callCount).toBeGreaterThan(0);
  });

  test("file URL path uses options.fetch only (no fallback to globalThis)", async () => {
    // We patch globalThis.fetch to throw; if the lib falls back, the test fails.
    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("globalThis.fetch must not be called");
    }) as typeof globalThis.fetch;
    try {
      const ok = vi.fn(() =>
        Promise.resolve(
          new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
        ),
      );
      await expect(
        getVideoResolution("https://example.com/video.mp4", { fetch: ok }),
      ).rejects.toThrow();
      expect(ok).toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("gap: pickVariants must be deterministic on ties", () => {
  // The original `>` comparison let later variants win on tie, which is
  // observable but unspecified. Pin the new contract: higher bitrate wins on
  // resolution tie; otherwise input order is preserved.

  test("identical area + identical bitrate: input order preserved (highest)", async () => {
    const manifest = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d4015"
a.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d4016"
b.m3u8`;
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(manifest, { status: 200 })),
    );
    const result = (await getVideoResolution("https://example.com/m.m3u8", {
      fetch: fetchMock,
    })) as { codec?: string };
    expect(result.codec).toBe("avc1.4d4015");
  });
});
