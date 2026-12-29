import { describe, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MediaParseError } from "../src/errors";
import { parseHevcSps } from "../src/parsers/sps";
import { getVideoResolution } from "../src/resolver";

const fixture = (name: string) =>
  join(import.meta.dirname, "fixtures", "ts", name);

const NULL_PACKET = Buffer.alloc(188, 0xff);
NULL_PACKET.set([0x47, 0x1f, 0xff, 0x10]);

/** The fixture with `megabytes` of padding packets halfway through. */
async function padded(name: string, megabytes: number): Promise<Buffer> {
  const data = await readFile(fixture(name));
  const middle = Math.floor(data.length / 188 / 2) * 188;
  const count = Math.ceil((megabytes * 1024 * 1024) / 188);
  return Buffer.concat([
    data.subarray(0, middle),
    ...new Array(count).fill(NULL_PACKET),
    data.subarray(middle),
  ]);
}

const PROGRAM_MAP_PID = 0x1000;

/** A packet that ends with this table data. */
function tablePacket(payload: Buffer): Buffer {
  const packet = Buffer.alloc(188, 0xff);
  const stuffing = 188 - 5 - payload.length;
  packet.set([0x47, 0x40 | (PROGRAM_MAP_PID >> 8), 0, 0x30, stuffing, 0]);
  packet.set(payload, 188 - payload.length);
  return packet;
}

function programMap(
  streams: { type: number; pid: number; descriptors: number[] }[],
): Buffer {
  const body = streams.flatMap(({ type, pid, descriptors }) => [
    type,
    0xe0 | (pid >> 8),
    pid & 0xff,
    0xf0,
    descriptors.length,
    ...descriptors,
  ]);
  const header = [
    0x02,
    0xb0,
    13 + body.length,
    0,
    1,
    0xc1,
    0,
    0,
    0xe1,
    0,
    0xf0,
  ];
  return Buffer.from([...header, 0, ...body, 0, 0, 0, 0]);
}

/** The H.264 fixture with these packets instead of its own program map. */
async function withProgramMap(map: Buffer[]): Promise<Buffer> {
  const data = await readFile(fixture("h264_anamorphic_10bit.mpegts"));
  const packets = Array.from({ length: data.length / 188 }, (_, i) =>
    data.subarray(i * 188, (i + 1) * 188),
  );
  const isMap = (p: Buffer) => (p.readUInt16BE(1) & 0x1fff) === PROGRAM_MAP_PID;
  const first = packets.findIndex(isMap);
  const before = packets.slice(0, first);
  const after = packets.slice(first).filter((p) => !isMap(p));
  return Buffer.concat([...before, ...map, ...after]);
}

describe("MPEG-TS", () => {
  test("H.264: 10-bit, anamorphic, with a tagged AAC track", async () => {
    const info = await getVideoResolution(
      fixture("h264_anamorphic_10bit.mpegts"),
    );
    expect(info).toMatchObject({
      width: 360,
      height: 288,
      displayWidth: 512,
      aspectRatio: "16:9",
      codec: "avc1.6e0015",
      bitDepth: 10,
      framerate: 25,
      hdr: false,
      audioTracks: [{ codec: "mp4a.40.2", channels: 2, language: "swe" }],
    });
    expect(info.duration).toBeCloseTo(0.4, 5);
  });

  test("HEVC: HDR from the transfer characteristics", async () => {
    const info = await getVideoResolution(fixture("hevc_hlg.mpegts"));
    expect(info).toMatchObject({
      width: 640,
      height: 360,
      codec: "hvc1.2.4.L90.90",
      bitDepth: 10,
      framerate: 50,
      hdr: true,
      audioTracks: [{ codec: "mp2", channels: 2 }],
    });
  });

  test("MPEG-2 in the 192-byte packets of an .m2ts file", async () => {
    const info = await getVideoResolution(fixture("mpeg2.m2ts"));
    expect(info).toMatchObject({
      width: 720,
      height: 576,
      aspectRatio: "16:9",
      codec: "mp2v",
      framerate: 25,
      audioTracks: [{ codec: "ac-3" }],
    });
  });

  test("the duration survives the 33-bit clock wrapping around", async () => {
    const info = await getVideoResolution(fixture("clock_wrap.mpegts"));
    expect(info.duration).toBeCloseTo(0.4, 5);
  });

  test("a recording that starts in the middle of a packet", async () => {
    const data = await readFile(fixture("h264_anamorphic_10bit.mpegts"));
    const cut = Buffer.concat([data.subarray(100, 188), data]);
    expect((await getVideoResolution(cut)).width).toBe(360);
  });

  test("the duration of a large file comes from its last packets", async () => {
    const data = await padded("h264_anamorphic_10bit.mpegts", 3);
    const info = await getVideoResolution(new Blob([data]));
    expect(info.duration).toBeCloseTo(0.4, 5);
  });

  test("a stream that is cut short has no duration instead of a wrong one", async () => {
    const data = await padded("h264_anamorphic_10bit.mpegts", 3);
    const info = await getVideoResolution(new Blob([data]).stream());
    expect(info.width).toBe(360);
    expect(info.duration).toBeUndefined();
  });

  test("a program map that ends in the packet where the next one starts", async () => {
    const map = programMap([{ type: 0x1b, pid: 0x100, descriptors: [] }]);
    const split = 20;
    const data = await withProgramMap([
      tablePacket(Buffer.concat([Buffer.of(0), map.subarray(0, split)])),
      tablePacket(
        Buffer.concat([Buffer.of(map.length - split), map.subarray(split)]),
      ),
    ]);
    expect((await getVideoResolution(data)).width).toBe(360);
  });

  test("only real audio and subtitles are listed as tracks", async () => {
    const languageEntry = (code: string, ...rest: number[]) => [
      ...Buffer.from(code),
      ...rest,
    ];
    const dvb = [
      ...languageEntry("eng", 0x10, 0, 1, 0, 1),
      ...languageEntry("fre", 0x10, 0, 2, 0, 2),
    ];
    const [initialPage, subtitlePage] = [1 << 3, 2 << 3];
    const teletext = [
      ...languageEntry("swe", initialPage, 0),
      ...languageEntry("fin", subtitlePage, 0x99),
    ];
    const adMarkers = { type: 0x86, pid: 0x200, descriptors: [] };
    const map = programMap([
      { type: 0x1b, pid: 0x100, descriptors: [] },
      adMarkers,
      { type: 0x06, pid: 0x201, descriptors: [0x59, dvb.length, ...dvb] },
      {
        type: 0x06,
        pid: 0x202,
        descriptors: [0x56, teletext.length, ...teletext],
      },
    ]);
    const data = await withProgramMap([
      tablePacket(Buffer.concat([Buffer.of(0), map])),
    ]);
    const info = await getVideoResolution(data);
    expect(info.audioTracks).toBeUndefined();
    expect(info.subtitleTracks).toEqual([
      { codec: "dvbsub", language: "eng" },
      { codec: "dvbsub", language: "fre" },
      { codec: "teletext", language: "fin" },
    ]);
  });

  test("a radio service before the television service", async () => {
    const info = await getVideoResolution(fixture("radio_first.mpegts"));
    expect(info).toMatchObject({ width: 160, height: 96, codec: "mp2v" });
  });

  test("the frame rate is measured when the declared clock is not one", async () => {
    const info = await getVideoResolution(fixture("loose_clock.mpegts"));
    expect(info.framerate).toBe(23.976);
  });

  test("a recording that starts long before its first keyframe", async () => {
    const data = await readFile(fixture("h264_anamorphic_10bit.mpegts"));
    const tables = data.subarray(0, 3 * 188);
    const wait = new Array(9000).fill(NULL_PACKET);
    const late = Buffer.concat([tables, ...wait, data.subarray(3 * 188)]);
    expect((await getVideoResolution(late)).width).toBe(360);
  });

  test("an MP4 that starts with a large box full of 0x47", async () => {
    const mp4 = await readFile(
      join(import.meta.dirname, "fixtures", "h264_1080p.mp4"),
    );
    const padding = Buffer.alloc(1024 * 1024 + 4096, 0x47);
    padding.writeUInt32BE(padding.length, 0);
    padding.write("free", 4);
    const info = await getVideoResolution(Buffer.concat([padding, mp4]));
    expect(info.width).toBe(1920);
  });

  test("a missing byte costs one packet, not the rest of the file", async () => {
    const data = await readFile(fixture("h264_anamorphic_10bit.mpegts"));
    const lost = 188 * 4 + 50;
    const damaged = Buffer.concat([
      data.subarray(0, lost),
      data.subarray(lost + 1),
    ]);
    const sound = Buffer.concat([data.subarray(0, 188 * 3), damaged]);
    expect((await getVideoResolution(sound)).duration).toBeCloseTo(0.4, 5);
  });

  test("an MPEG-2 recording that starts between two sequence headers", async () => {
    const data = await readFile(fixture("radio_first.mpegts"));
    const first = data.indexOf(Buffer.from([0, 0, 1, 0xb3]));
    const start = Math.floor(first / 188) * 188;
    const pid = data.readUInt16BE(start + 1) & 0x1fff;
    const picture = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0, 0]);
    const pictureExtension = [0, 0, 1, 0xb5, 0x8f, 0xff, 0xf7, 0x5d, 0x80];
    const packet = tablePacket(
      Buffer.concat([picture, Buffer.from(pictureExtension)]),
    );
    packet.writeUInt16BE(0x4000 | pid, 1);
    const cut = Buffer.concat([
      data.subarray(0, start),
      packet,
      data.subarray(start),
    ]);
    const info = await getVideoResolution(cut);
    expect(info.codec).toBe("mp2v");
  });

  test("a transport stream without tables is reported as having no video", async () => {
    const nulls = Buffer.concat(new Array(20).fill(NULL_PACKET));
    const error = await getVideoResolution(nulls).catch((e) => e);
    expect(error).toBeInstanceOf(MediaParseError);
    expect(error.context).toEqual({ format: "ts", reason: "no-video-track" });
  });
});

describe("HEVC sequence header", () => {
  const HLG = 18;
  const golomb = (value: number) => {
    const code = (value + 1).toString(2);
    return "0".repeat(code.length - 1) + code;
  };
  const bytes = (bits: string) => {
    const filled = bits.padEnd(Math.ceil(bits.length / 8) * 8, "0");
    return filled.match(/.{8}/g)?.map((b) => Number.parseInt(b, 2)) ?? [];
  };

  test("a predicted reference set whose shift cancels a picture out", () => {
    const profile = `00000001${"01".repeat(48)}`;
    const size = [0, 1, 640, 360].map(golomb).join("");
    const depth = `0${golomb(2)}${golomb(2)}`; // no cropping, 10 bits
    const tools = `${golomb(4)}1${golomb(0).repeat(3)}${golomb(0).repeat(6)}0000`;
    const explicit = `${golomb(1)}${golomb(0)}${golomb(0)}1`; // [-1]
    const shifted = `10${golomb(0)}11`; // by +1: 0 is dropped, +1 stays
    const shiftedAgain = `10${golomb(0)}11`; // reads one flag per picture kept
    const sets = golomb(3) + explicit + shifted + shiftedAgain;
    const byte = (value: number) => value.toString(2).padStart(8, "0");
    const colour = `1${byte(9)}${byte(HLG)}${byte(9)}`;
    // Present; no aspect ratio or overscan; a video signal with colour.
    const vui = `10011010${colour}`;
    const bits = `${profile}${size}${depth}${tools}${sets}000${vui}${"0".repeat(64)}`;
    const sps = parseHevcSps(new Uint8Array([0x42, 1, ...bytes(bits)]));
    expect(sps).toMatchObject({ width: 640, height: 360, bitDepth: 10 });
    expect(sps?.transfer).toBe(HLG);
  });
});
