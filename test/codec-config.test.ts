import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { vp9CodecFromFeatures } from "../src/parsers/codec-config";
import { parseFile } from "../src/parsers/file";

const fixture = (name: string) =>
  join(import.meta.dir, "fixtures", "codecs", name);

describe("codec strings and bit depth come from the codec configuration", () => {
  test.each([
    ["h264_10bit.mp4", "avc1.6e000c", 10, "mp4a.40.2"],
    ["h264_10bit.mkv", "avc1.6e000c", 10, "mp4a.40.2"],
    ["aac_wave.mov", "avc1.64000c", 8, "mp4a.40.2"],
    ["hevc_hev1.mp4", "hev1.2.4.L60.90", 10, undefined],
    ["hevc.mkv", "hvc1.2.4.L60.90", 10, undefined],
    ["av1.mkv", "av01.0.00M.10", 10, undefined],
    ["vp9_10bit_mp3.mp4", "vp09.02.11.10", 10, "mp4a.6B"],
  ])("%s", async (name, codec, bitDepth, audioCodec) => {
    const info = await parseFile(fixture(name), {});
    expect(info.codec).toBe(codec);
    expect(info.bitDepth).toBe(bitDepth);
    expect(info.audioTracks?.[0].codec).toBe(audioCodec);
  });

  test("Dolby Vision uses its own configuration, and counts as HDR", async () => {
    const data = await readFile(fixture("hevc_hev1.mp4"));
    data.write("dvh1", data.indexOf("hev1"), "latin1");
    const btrt = data.indexOf("btrt");
    data.write("dvcC", btrt, "latin1");
    // version 1.0, profile 5, level 6
    data.set([1, 0, 0x0a, 0x35], btrt + 4);

    const info = await parseFile(data, {});
    expect(info.codec).toBe("dvh1.05.06");
    expect(info.hdr).toBe(true);
    expect(info.bitDepth).toBe(10);
  });
});

test("an encrypted MP4 reports the original codecs and encrypted: true", async () => {
  const info = await parseFile(fixture("h264_cenc.mp4"), {});
  expect(info.codec).toBe("avc1.64000c");
  expect(info.audioTracks?.[0].codec).toBe("mp4a.40.2");
  expect(info.encrypted).toBe(true);
});

test("a fragmented MP4 without a declared duration reports undefined, not 0", async () => {
  const info = await parseFile(fixture("h264_fragmented.mp4"), {});
  expect(info.width).toBe(320);
  expect(info.duration).toBeUndefined();
});

describe("WebM VP9 codec features", () => {
  test("a complete set builds the full codec string", () => {
    const features = new Uint8Array([1, 1, 2, 2, 1, 31, 3, 1, 10, 4, 1, 1]);
    expect(vp9CodecFromFeatures(features)).toEqual({
      codec: "vp09.02.31.10",
      bitDepth: 10,
    });
  });

  test("a missing level leaves the short string instead of inventing one", () => {
    const features = new Uint8Array([1, 1, 0, 3, 1, 8]);
    expect(vp9CodecFromFeatures(features).codec).toBe("vp09");
  });
});
