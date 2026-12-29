import { describe, expect, test, vi } from "vitest";
import { join } from "node:path";
import { ManifestParseError, NetworkError } from "../../src/errors";
import { parseFile } from "../../src/parsers/file";
import { loadManifest } from "../../src/utils/fetch";

const fixturesDir = join(import.meta.dirname, "..", "fixtures");

describe("loadManifest", () => {
  test("reads a local file", async () => {
    const content = await loadManifest(join(fixturesDir, "master.m3u8"), {});
    expect(content).toContain("#EXTM3U");
  });

  test("a missing local file is a library error that keeps the cause", async () => {
    const missing = join(fixturesDir, "missing.m3u8");
    const error = await loadManifest(missing, {}).catch((e) => e);
    expect(error).toBeInstanceOf(ManifestParseError);
    expect(error.cause.code).toBe("ENOENT");
  });

  test("fetches a remote URL", async () => {
    const mockFetch = vi.fn(() =>
      Promise.resolve(new Response("remote content", { status: 200 })),
    );
    const content = await loadManifest("https://example.com/test.m3u8", {
      fetch: mockFetch,
    });
    expect(content).toBe("remote content");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("throws NetworkError on non-ok response", async () => {
    const mockFetch = vi.fn(() =>
      Promise.resolve(new Response("", { status: 404 })),
    );
    await expect(
      loadManifest("https://example.com/test.m3u8", { fetch: mockFetch }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  test("throws NetworkError on fetch rejection", async () => {
    const mockFetch = vi.fn(() => Promise.reject(new Error("network down")));
    await expect(
      loadManifest("https://example.com/test.m3u8", { fetch: mockFetch }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  test("passes signal to fetch", async () => {
    const controller = new AbortController();
    const mockFetch = vi.fn(() =>
      Promise.resolve(new Response("ok", { status: 200 })),
    );
    await loadManifest("https://example.com/test.m3u8", {
      fetch: mockFetch,
      signal: controller.signal,
    });
    expect(mockFetch).toHaveBeenCalledWith("https://example.com/test.m3u8", {
      signal: controller.signal,
    });
  });

  test("creates timeout signal when timeout is set", async () => {
    const mockFetch = vi.fn(() =>
      Promise.resolve(new Response("ok", { status: 200 })),
    );
    await loadManifest("https://example.com/test.m3u8", {
      fetch: mockFetch,
      timeout: 5000,
    });
    const call = mockFetch.mock.calls[0];
    expect(call[1]).toHaveProperty("signal");
  });
});

describe("a failed request is a NetworkError for media files and manifests alike", () => {
  const load = {
    media: (fetch: any, signal?: AbortSignal) =>
      parseFile("https://example.com/v.mp4", { fetch, signal }),
    manifest: (fetch: any, signal?: AbortSignal) =>
      loadManifest("https://example.com/v.mpd", { fetch, signal }),
  };

  describe.each(["media", "manifest"] as const)("%s", (kind) => {
    test("when the connection fails", async () => {
      const cause = new TypeError("connection refused");
      const error = await load[kind](() => Promise.reject(cause)).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(NetworkError);
      expect(error.cause).toBe(cause);
    });

    test("when the body breaks off", async () => {
      const body = new ReadableStream({
        start: (controller) => controller.error(new Error("socket closed")),
      });
      const fetch = async () => new Response(body, { status: 206 });
      await expect(load[kind](fetch)).rejects.toBeInstanceOf(NetworkError);
    });

    test("without calling fetch when the signal has already fired", async () => {
      // A fired signal emits no event, so this fetch would never settle.
      const fetch = vi.fn(() => new Promise(() => {}));
      await expect(
        load[kind](fetch, AbortSignal.abort()),
      ).rejects.toBeInstanceOf(NetworkError);
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

test("timeout and signal combine where AbortSignal.any does not exist", async () => {
  const any = AbortSignal.any;
  const neverSettles = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const { signal } = init ?? {};
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  const load = (options: { signal: AbortSignal; timeout: number }) =>
    loadManifest("https://example.com/v.mpd", {
      ...options,
      fetch: neverSettles as typeof fetch,
    });
  try {
    (AbortSignal as { any?: unknown }).any = undefined;
    const controller = new AbortController();
    const manual = load({ signal: controller.signal, timeout: 60_000 });
    controller.abort(new Error("stopped by caller"));
    await expect(manual).rejects.toThrow("stopped by caller");

    const { signal } = new AbortController();
    const timedOut = await load({ signal, timeout: 5 }).catch((e) => e);
    expect(timedOut.cause.name).toBe("TimeoutError");
  } finally {
    AbortSignal.any = any;
  }
});
