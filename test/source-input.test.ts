import { describe, expect, test, vi } from "vitest";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import {
  ManifestParseError,
  MediaParseError,
  UnsupportedSourceError,
} from "../src/errors";
import { getVideoResolution } from "../src/resolver";

const fixture = (name: string) => join(import.meta.dirname, "fixtures", name);
const mp4 = fixture("h264_1080p.mp4");

const serve = (body: string | Uint8Array) =>
  vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(new Response(body)),
  );

describe("every way of naming a source", () => {
  test.each([
    ["a path without ./", relative(process.cwd(), mp4)],
    ["a file: URL string", pathToFileURL(mp4).href],
    ["a file: URL object", pathToFileURL(mp4)],
  ])("%s", async (_name, source) => {
    expect((await getVideoResolution(source)).width).toBe(1920);
  });

  test("a file: URL is percent-decoded", async () => {
    await expect(
      getVideoResolution("file:///missing/my%20video.mp4"),
    ).rejects.toThrow("/missing/my video.mp4");
  });

  test("an http URL object", async () => {
    const fetch = serve(await readFile(mp4));
    const url = new URL("https://example.com/video.mp4");
    const info = await getVideoResolution(url, { fetch: fetch as any });
    expect(info.width).toBe(1920);
    expect(fetch.mock.calls[0][0]).toBe("https://example.com/video.mp4");
  });

  test("an ArrayBuffer", async () => {
    const buffer = new Uint8Array(await readFile(mp4)).buffer;
    expect((await getVideoResolution(buffer)).width).toBe(1920);
  });

  test("an ArrayBuffer from another realm, such as an iframe", async () => {
    const bytes = await readFile(mp4);
    const buffer = runInNewContext(`new ArrayBuffer(${bytes.length})`);
    new Uint8Array(buffer).set(bytes);
    expect((await getVideoResolution(buffer)).width).toBe(1920);
  });

  test("a scheme in capitals", async () => {
    const fetch = serve(await readFile(mp4)) as any;
    const info = await getVideoResolution("HTTPS://example.com/v", { fetch });
    expect(info.width).toBe(1920);
  });

  test("a file name with # or ? in it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gvr-"));
    try {
      const path = join(dir, "take.mpd#1?.mp4");
      await copyFile(mp4, path);
      expect((await getVideoResolution(path)).width).toBe(1920);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test.each([
    "ftp://example.com/a.mp4",
    "s3://bucket/a.mp4",
    "data:video/mp4,",
    new URL("x://example.com/a.mp4"),
  ])("%s is rejected as unsupported", async (source) => {
    await expect(getVideoResolution(source)).rejects.toBeInstanceOf(
      UnsupportedSourceError,
    );
  });
});

describe("manifests are recognized by content", () => {
  test("an XML error page is not mistaken for a manifest", async () => {
    const body =
      '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>';
    await expect(
      getVideoResolution("https://example.com/v/1", {
        fetch: serve(body) as any,
      }),
    ).rejects.toBeInstanceOf(MediaParseError);
  });

  const hls = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
360p.m3u8`;
  const dash = `<?xml version="1.0"?>
<!-- packaged -->
<MPD mediaPresentationDuration="PT30S"><Period><AdaptationSet mimeType="video/mp4">
<Representation width="1280" height="720" bandwidth="2800000"/>
</AdaptationSet></Period></MPD>`;

  test("HLS from a URL without an extension, in a single request", async () => {
    const fetch = serve(hls);
    const variants = await getVideoResolution("https://example.com/play/1", {
      fetch: fetch as any,
      pick: "all",
    });
    expect(variants.map((v) => v.height)).toEqual([1080, 360]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("DASH from a URL without an extension", async () => {
    const info = await getVideoResolution("https://example.com/play/1", {
      fetch: serve(dash) as any,
    });
    expect(info.height).toBe(720);
    expect(info.duration).toBe(30);
  });

  test("HLS from bytes, honouring pick", async () => {
    const info = await getVideoResolution(new Blob([hls]), { pick: "lowest" });
    expect(info.height).toBe(360);
  });

  test("a manifest with a byte order mark", async () => {
    const info = await getVideoResolution(Buffer.from(`\uFEFF${hls}`));
    expect(info.height).toBe(1080);
  });

  test("a manifest larger than the probe is read to the end", async () => {
    const padding = `#${"x".repeat(1000)}\n`.repeat(1500);
    const info = await getVideoResolution(
      Buffer.from(hls.replace("#EXTM3U\n", `#EXTM3U\n${padding}`)),
    );
    expect(info.height).toBe(1080);
  });

  const padding = `#${"x".repeat(1000)}\n`;
  const long = (lines: number) =>
    Buffer.from(hls.replace("#EXTM3U\n", `#EXTM3U\n${padding.repeat(lines)}`));

  test("a server that sends less than the range it was asked for", async () => {
    const body = long(300);
    const fetch = vi.fn((_url: string, init?: RequestInit) => {
      const isRanged = new Headers(init?.headers).has("range");
      if (!isRanged) return Promise.resolve(new Response(body));
      const headers = { "content-range": `bytes 0-65535/${body.length}` };
      return Promise.resolve(
        new Response(body.subarray(0, 65536), { status: 206, headers }),
      );
    });
    const info = await getVideoResolution("https://example.com/play/1", {
      fetch: fetch as any,
    });
    expect(info.height).toBe(1080);
  });

  test("a manifest too large for a stream fails instead of losing variants", async () => {
    const stream = new Blob([hls, "\n", long(2500)]).stream();
    await expect(getVideoResolution(stream)).rejects.toBeInstanceOf(
      ManifestParseError,
    );
  });

  test("the root element decides, past any comment and never inside one", async () => {
    const comment = `<!-- ${"x".repeat(5000)} -->`;
    const commented = Buffer.from(dash.replace("<!-- packaged -->", comment));
    expect((await getVideoResolution(commented)).height).toBe(720);

    const log = Buffer.from(`<log><!-- ${dash} --></log>`);
    await expect(getVideoResolution(log)).rejects.toBeInstanceOf(
      MediaParseError,
    );
  });
});

test("options for requests do not affect a source that makes none", async () => {
  const options = { timeout: Number.POSITIVE_INFINITY };
  expect((await getVideoResolution(mp4, options)).width).toBe(1920);
});
