import { describe, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  av1Codec,
  avcCodec,
  hevcCodec,
  mp4aCodec,
  vp9Codec,
  vp9CodecFromFeatures,
} from "../src/parsers/codec-config";
import { parseFile } from "../src/parsers/file";
import { parseMP4 } from "../src/parsers/mp4";

const fixture = (name: string) =>
  join(import.meta.dirname, "fixtures", "codecs", name);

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

test("H.264 bit depth is read from the SPS when avcC leaves it out", async () => {
  const data = await readFile(fixture("h264_10bit.mkv"));
  const start = data.indexOf(Buffer.from([1, 0x6e, 0, 0x0c, 0xff, 0xe1]));
  const spsLength = data.readUInt16BE(start + 6);
  const ppsLength = data.readUInt16BE(start + 8 + spsLength + 1);
  const avcC = data.subarray(start, start + 8 + spsLength + 3 + ppsLength);
  expect(avcCodec("avc1", avcC)).toEqual({
    codec: "avc1.6e000c",
    bitDepth: 10,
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

test("a corrupt Matroska duration is undefined, not Infinity", async () => {
  const data = await readFile(fixture("hevc.mkv"));
  const duration = data.indexOf(Buffer.from([0x44, 0x89, 0x88]));
  data.writeDoubleBE(Number.POSITIVE_INFINITY, duration + 3);
  expect((await parseFile(data, {})).duration).toBeUndefined();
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

  test("the bit depth survives a missing level", () => {
    const features = new Uint8Array([1, 1, 2, 3, 1, 10]);
    expect(vp9CodecFromFeatures(features).bitDepth).toBe(10);
  });
});

describe("bytes that are not a usable configuration give the short codec string", () => {
  const annexB = [0, 0, 0, 1, 0x67, 0x64, 0, 0x28, 0xac, 0xd9, 0x40, 0x78, 2];
  const rawObu = [0x0a, 0x0b, 0, 0, 0, 0x2d];

  test.each([
    ["Annex B H.264", avcCodec("avc1", new Uint8Array(annexB)), "avc1"],
    ["Annex B HEVC", hevcCodec("hvc1", new Uint8Array(annexB)), "hvc1"],
    ["a raw AV1 OBU", av1Codec(new Uint8Array(rawObu)), "av01"],
    ["an all-zero vpcC", vp9Codec(new Uint8Array(12)), "vp09"],
  ])("%s", (_name, info, codec) => {
    expect(info).toEqual({ codec, bitDepth: undefined });
  });

  test("an empty AAC configuration does not borrow the next descriptor", () => {
    const decoderConfig = [0x04, 15, 0x40, ...new Array(12).fill(0), 0x05, 0];
    const esds = [0, 0, 0, 0, 0x03, 23, 0, 0, 0, ...decoderConfig, 6, 1, 2];
    expect(mp4aCodec(new Uint8Array(esds))).toBe("mp4a.40");
  });
});

test("Dolby Vision stays HDR when colr leaves the transfer unspecified", async () => {
  const data = await readFile(fixture("hevc_hev1.mp4"));
  data.write("dvh1", data.indexOf("hev1"), "latin1");
  const pasp = data.indexOf("pasp");
  data.write("dvcC", pasp, "latin1");
  data.set([1, 0, 0x0a, 0x35], pasp + 4);
  const btrt = data.indexOf("btrt");
  data.write("colrnclx", btrt, "latin1");
  data.set([0, 2, 0, 2, 0, 2, 0], btrt + 8);

  const info = await parseFile(data, {});
  expect(info.codec).toBe("dvh1.05.06");
  expect(info.hdr).toBe(true);
});

test("a Dolby Vision record on a plain HEVC entry counts as HDR", async () => {
  const data = await readFile(fixture("hevc_hev1.mp4"));
  data.write("dvvC", data.indexOf("btrt"), "latin1");
  const info = await parseFile(data, {});
  expect(info.codec).toBe("hev1.2.4.L60.90");
  expect(info.hdr).toBe(true);
});

test("Matroska keeps the generic AAC name unless CodecPrivate is an AAC config", async () => {
  const original = await readFile(fixture("h264_10bit.mkv"));
  const config = original.lastIndexOf(Buffer.from([0x63, 0xa2])) + 3;

  const compressed = Buffer.from(original);
  compressed.set([0x78, 0x9c], config);
  const info = await parseFile(compressed, {});
  expect(info.audioTracks?.[0].codec).toBe("aac");
});

test("an ISO version 1 audio entry keeps its boxes where version 0 has them", async () => {
  const data = await readFile(fixture("h264_10bit.mp4"));
  data[data.lastIndexOf("stsd") + 4] = 1;
  data[data.lastIndexOf("mp4a") + 13] = 1;
  const info = await parseFile(data, {});
  expect(info.audioTracks?.[0]).toMatchObject({
    codec: "mp4a.40.2",
    channels: 2,
  });
});

const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n];
const box = (type: string, body: number[]) => [
  ...u32(8 + body.length),
  ...Buffer.from(type, "latin1"),
  ...body,
];

function videoTrak(format: string, mdhd = box("mdhd", new Array(24).fill(0))) {
  const entry = new Array(78).fill(0);
  entry[24] = 7; // 1920x1080 at the visual sample entry offsets
  entry[25] = 0x80;
  entry[26] = 4;
  entry[27] = 0x38;
  const stsd = box("stsd", [...u32(0), ...u32(1), ...box(format, entry)]);
  const hdlr = box("hdlr", [...u32(0), ...u32(0), ...Buffer.from("vide")]);
  const minf = box("minf", box("stbl", stsd));
  return box("trak", box("mdia", [...mdhd, ...hdlr, ...minf]));
}

test("encryption on a later video track still marks the file encrypted", () => {
  const moov = box("moov", [...videoTrak("avc1"), ...videoTrak("encv")]);
  expect(parseMP4(new Uint8Array(moov)).encrypted).toBe(true);
});

describe("only the all-ones value of its own width means an unknown duration", () => {
  const ones = 0xffffffff;
  const version0 = (duration: number[]) =>
    box("mdhd", [
      ...new Array(12).fill(0),
      ...u32(90000),
      ...duration,
      ...u32(0),
    ]);
  const version1 = (duration: number[]) =>
    box("mdhd", [
      ...u32(0x01000000),
      ...new Array(16).fill(0),
      ...u32(90000),
      ...duration,
      ...u32(0),
    ]);

  test.each([
    ["32-bit all-ones", version0(u32(ones)), undefined],
    ["64-bit all-ones", version1([...u32(ones), ...u32(ones)]), undefined],
    ["64-bit 0xffffffff", version1([...u32(0), ...u32(ones)]), ones / 90000],
  ])("%s", (_name, mdhd, duration) => {
    const moov = box("moov", videoTrak("avc1", mdhd));
    expect(parseMP4(new Uint8Array(moov)).duration).toBe(duration);
  });
});

test("a fragmented file takes its duration from mehd, in the movie timescale", () => {
  const mvhd = box("mvhd", [...new Array(12).fill(0), ...u32(1000), ...u32(0)]);
  const mvex = box("mvex", box("mehd", [...u32(0), ...u32(60_000)]));
  const mdhd = box("mdhd", [
    ...new Array(12).fill(0),
    ...u32(90_000),
    ...u32(0),
    ...u32(0),
  ]);
  const moov = box("moov", [...mvhd, ...videoTrak("avc1", mdhd), ...mvex]);
  expect(parseMP4(new Uint8Array(moov)).duration).toBe(60);
});

test("boxes that claim to be larger than their parent are parsed in linear time", () => {
  // Each pair of overlapping headers used to double the work.
  const overlapping = Array.from({ length: 56 }, (_, i) => [
    ...u32(i % 2 ? 16 : 32),
    ...Buffer.from("schi", "latin1"),
  ]).flat();
  const hdlr = box("hdlr", [...u32(0), ...u32(0), ...Buffer.from("vide")]);
  const trak = box("trak", box("mdia", [...hdlr, ...overlapping]));

  const started = performance.now();
  expect(() => parseMP4(new Uint8Array(box("moov", trak)))).toThrow();
  expect(performance.now() - started).toBeLessThan(100);
});
