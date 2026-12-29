import { describe, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ManifestParseError,
  NetworkError,
  VideoResolutionError,
} from "../src/errors";
import { isEncrypted } from "../src/parsers/hls";
import { getVideoResolution } from "../src/resolver";

const fixture = (name: string) =>
  readFile(join(import.meta.dirname, "fixtures", name));
const segment = await fixture("ts/h264_anamorphic_10bit.mpegts");
const hevcSegment = await fixture("ts/hevc_hlg.mpegts");
const mp4 = await fixture("h264_1080p.mp4");

const media = (uri: string, tags = "") => `#EXTM3U
#EXT-X-TARGETDURATION:6
${tags}
#EXTINF:6.0,
${uri}
#EXTINF:3.5,
next.ts
#EXT-X-ENDLIST`;

/** A web server with these files. Records what was asked for. */
function web(files: Record<string, string | Uint8Array>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const body = files[url];
    if (body === undefined) return new Response("", { status: 404 });
    const bytes = Buffer.from(body as string);
    const range = new Headers(init?.headers).get("range");
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range ?? "") ?? [];
    if (from === undefined) return new Response(bytes);
    const part = bytes.subarray(Number(from), Number(to) + 1);
    const headers = { "content-range": `bytes ${from}-${to}/${bytes.length}` };
    return new Response(part, { status: 206, headers });
  });
}

const urls = (fetch: ReturnType<typeof web>) =>
  fetch.mock.calls.map(([url]) => url);

describe("HLS that does not declare a resolution", () => {
  test("a media playlist: metadata from the first segment, duration from the playlist", async () => {
    const fetch = web({
      "https://cdn.example/v/index.m3u8": media("seg/0.ts?a=1"),
      "https://cdn.example/v/seg/0.ts?a=1": segment,
    });
    const info = await getVideoResolution("https://cdn.example/v/index.m3u8", {
      fetch: fetch as any,
    });
    expect(info).toMatchObject({
      width: 360,
      height: 288,
      displayWidth: 512,
      codec: "avc1.6e0015",
      duration: 9.5,
      audioTracks: [{ codec: "mp4a.40.2", language: "swe" }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("a live playlist has no duration", async () => {
    const live = media("0.ts").replace("#EXT-X-ENDLIST", "");
    const info = await getVideoResolution("https://cdn.example/live.m3u8", {
      fetch: web({
        "https://cdn.example/live.m3u8": live,
        "https://cdn.example/0.ts": segment,
      }) as any,
    });
    expect(info.width).toBe(360);
    expect(info.duration).toBeUndefined();
  });

  test("a master playlist: every variant is opened, audio-only ones are left out", async () => {
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="sv",CHANNELS="6",URI="a.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,AUDIO="a"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
audio.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000000,FRAME-RATE=50,AUDIO="a"
high.m3u8`;
    const variants = await getVideoResolution("https://cdn.example/m.m3u8", {
      pick: "all",
      fetch: web({
        "https://cdn.example/m.m3u8": master,
        "https://cdn.example/low.m3u8": media("low.ts"),
        "https://cdn.example/low.ts": segment,
        "https://cdn.example/high.m3u8": media("high.ts"),
        "https://cdn.example/high.ts": hevcSegment,
      }) as any,
    });
    const audioTracks = [{ language: "sv", channels: 6 }];
    expect(variants).toMatchObject([
      { width: 360, bitrate: 900000, duration: 9.5, audioTracks },
      { width: 640, bitrate: 4000000, hdr: true, audioTracks },
    ]);
  });

  test("an fMP4 playlist whose init section sits inside a larger file", async () => {
    const offset = 5000;
    const file = Buffer.concat([Buffer.alloc(offset, 1), mp4]);
    const map = `#EXT-X-MAP:URI="replaced.mp4"
#EXT-X-MAP:URI="all.mp4",BYTERANGE="${mp4.length}@${offset}"`;
    const info = await getVideoResolution("https://cdn.example/i.m3u8", {
      fetch: web({
        "https://cdn.example/i.m3u8": media("all.mp4", map),
        "https://cdn.example/all.mp4": file,
      }) as any,
    });
    expect(info).toMatchObject({ width: 1920, duration: 9.5 });
  });

  test("references are resolved against the address after a redirect", async () => {
    const files = web({ "https://edge.example/x/0.ts": segment });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== "https://cdn.example/i.m3u8") return await files(url, init);
      const response = new Response(media("0.ts"));
      const final = { value: "https://edge.example/x/i.m3u8" };
      return Object.defineProperty(response, "url", final);
    });
    const info = await getVideoResolution("https://cdn.example/i.m3u8", {
      fetch: fetch as any,
    });
    expect(info.width).toBe(360);
  });

  test("a playlist on disk with its segments next to it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gvr hls-"));
    try {
      await writeFile(join(dir, "index.m3u8"), media("0.ts"));
      await writeFile(join(dir, "0.ts"), segment);
      const info = await getVideoResolution(join(dir, "index.m3u8"));
      expect(info.width).toBe(360);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("AES-128 segments fail with the reason", async () => {
    const key = '#EXT-X-KEY:METHOD=AES-128,URI="k"';
    const files = { "https://cdn.example/i.m3u8": media("0.ts", key) };
    await expect(
      getVideoResolution("https://cdn.example/i.m3u8", {
        fetch: web(files) as any,
      }),
    ).rejects.toThrow(/AES-128/);
  });

  test("a missing segment is a NetworkError", async () => {
    const files = { "https://cdn.example/i.m3u8": media("gone.ts") };
    await expect(
      getVideoResolution("https://cdn.example/i.m3u8", {
        fetch: web(files) as any,
      }),
    ).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("playlists that cannot be read", () => {
  const load = (files: Record<string, string | Uint8Array>, options = {}) => {
    const fetch = web(files);
    const url = "https://cdn.example/i.m3u8";
    return {
      fetch,
      info: getVideoResolution(url, { ...options, fetch: fetch as any }),
    };
  };

  test("an error page instead of a playlist is not followed", async () => {
    const page = "<!DOCTYPE html>\n<p>Sign in</p>";
    const { fetch, info } = load({ "https://cdn.example/i.m3u8": page });
    await expect(info).rejects.toBeInstanceOf(ManifestParseError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("the text of a file that is no playlist stays out of the error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gvr-"));
    try {
      const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nnotes.txt";
      await writeFile(join(dir, "i.m3u8"), master);
      await writeFile(join(dir, "notes.txt"), "secret: a/b\n");
      const error = await getVideoResolution(join(dir, "i.m3u8")).catch(
        (e) => e,
      );
      expect(error).toBeInstanceOf(ManifestParseError);
      expect(error.message).not.toContain("secret");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("a variant with a broken segment fails instead of disappearing", async () => {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=9
high.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1
low.m3u8`;
    const { info } = load({
      "https://cdn.example/i.m3u8": master,
      "https://cdn.example/high.m3u8": media("high.ts"),
      "https://cdn.example/high.ts": "<html>",
      "https://cdn.example/low.m3u8": media("low.ts"),
      "https://cdn.example/low.ts": segment,
    });
    await expect(info).rejects.toBeInstanceOf(ManifestParseError);
  });

  test("tags that only look like an end or key tag change nothing", async () => {
    const content = `${media("0.ts").replace("#EXT-X-ENDLIST", "#EXT-X-ENDLIST-NOTE")}
## was #EXT-X-KEY:METHOD=AES-128`;
    const { info } = load({
      "https://cdn.example/i.m3u8": content,
      "https://cdn.example/0.ts": segment,
    });
    expect((await info).duration).toBeUndefined();
    expect((await info).encrypted).toBeUndefined();
  });

  test("a call aborted without a reason is still a NetworkError", async () => {
    const controller = new AbortController();
    controller.abort(null);
    const { info } = load({}, { signal: controller.signal });
    await expect(info).rejects.toBeInstanceOf(NetworkError);
  });

  test("a very long key line does not block", () => {
    const line = "#EXT-X-KEY:".repeat(40_000);
    const started = performance.now();
    isEncrypted(`#EXTM3U\n${line}`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

test("lines between a variant and its URI are skipped, and audio variants left out", async () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=9

# comment
v.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1
a.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5
./v.m3u8`;
  const fetch = web({
    "https://cdn.example/m.m3u8": master,
    "https://cdn.example/v.m3u8": media("v.ts"),
    "https://cdn.example/v.ts": segment,
    "https://cdn.example/a.m3u8": media("audio?id=1"),
    "https://cdn.example/audio?id=1": Buffer.from("ID3 packed audio"),
  });
  const variants = await getVideoResolution("https://cdn.example/m.m3u8", {
    pick: "all",
    fetch: fetch as any,
  });
  expect(variants.map((v) => v.width)).toEqual([360, 360]);
  expect(fetch).toHaveBeenCalledTimes(5);
});

test("an encrypted fMP4 is reported when only its header says so", async () => {
  const init = await fixture("codecs/h264_cenc.mp4");
  const info = await getVideoResolution("https://cdn.example/i.m3u8", {
    fetch: web({
      "https://cdn.example/i.m3u8": media("0.m4s", '#EXT-X-MAP:URI="init.mp4"'),
      "https://cdn.example/init.mp4": init,
    }) as any,
  });
  expect(info.encrypted).toBe(true);
});

describe("where a playlist can lead", () => {
  const REFUSED = /cannot be opened from it/;
  const path = join(import.meta.dirname, "fixtures", "h264_1080p.mp4");

  test.each([`file://${path}`, "ftp://cdn.example/0.ts", "data:video/mp2t,"])(
    "from the web to %s: refused",
    async (uri) => {
      const files = { "https://cdn.example/i.m3u8": media(uri) };
      const fetch = web(files);
      await expect(
        getVideoResolution("https://cdn.example/i.m3u8", {
          fetch: fetch as any,
        }),
      ).rejects.toThrow(REFUSED);
      expect(urls(fetch)).toEqual(["https://cdn.example/i.m3u8"]);
    },
  );

  test("a response that claims to come from disk does not change the rule", async () => {
    const fetch = vi.fn(async () => {
      const response = new Response(media(path));
      return Object.defineProperty(response, "url", {
        value: "file:///i.m3u8",
      });
    });
    await expect(
      getVideoResolution("https://cdn.example/i.m3u8", { fetch: fetch as any }),
    ).rejects.toBeInstanceOf(VideoResolutionError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("from the web to an absolute path: stays on the web", async () => {
    const fetch = web({ "https://cdn.example/i.m3u8": media(path) });
    await expect(
      getVideoResolution("https://cdn.example/i.m3u8", { fetch: fetch as any }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  test.each(["http://10.0.0.1/0.ts", "//10.0.0.1/0.ts"])(
    "from disk or bytes to %s: refused without a request",
    async (uri) => {
      const fetch = web({});
      const dir = await mkdtemp(join(tmpdir(), "gvr-"));
      try {
        const file = join(dir, "upload.mp4");
        await writeFile(file, media(uri));
        for (const source of [file, Buffer.from(media(uri))]) {
          const result = getVideoResolution(source, { fetch: fetch as any });
          await expect(result).rejects.toThrow(REFUSED);
        }
      } finally {
        await rm(dir, { recursive: true });
      }
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  test("a playlist that lists itself, or thousands of variants, ends", async () => {
    const self = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\ni.m3u8";
    const many = `#EXTM3U\n${Array.from({ length: 5000 }, (_, i) => `#EXT-X-STREAM-INF:BANDWIDTH=1\n${i}.m3u8`).join("\n")}`;
    for (const content of [self, many]) {
      const fetch = web({ "https://cdn.example/i.m3u8": content });
      await expect(
        getVideoResolution("https://cdn.example/i.m3u8", {
          fetch: fetch as any,
        }),
      ).rejects.toBeInstanceOf(VideoResolutionError);
      expect(fetch.mock.calls.length).toBeLessThan(5);
    }
  });
});
