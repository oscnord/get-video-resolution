import { describe, expect, mock, test } from "bun:test";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { UnsupportedSourceError } from "../src/errors";
import { getVideoResolution } from "../src/resolver";

const fixture = (name: string) => join(import.meta.dir, "fixtures", name);
const mp4 = fixture("h264_1080p.mp4");

const serve = (body: string | Uint8Array) =>
  mock((_url: string, _init?: RequestInit) =>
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
