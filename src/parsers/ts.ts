import { MediaParseError } from "../errors";
import type { AudioTrack, ParsedMetadata, SubtitleTrack } from "../types";
import { getAspectRatio } from "../utils/aspect-ratio";
import { readU16BE } from "../utils/binary";
import { isHdrTransfer } from "../utils/hdr";
import { normalizeLanguage } from "../utils/manifest";
import { avcCodec, hevcCodec } from "./codec-config";
import type { SequenceInfo } from "./sps";
import { hevcProfileTierLevel, parseAvcSps, parseHevcSps } from "./sps";

const SYNC_BYTE = 0x47;
const PACKET_SIZE = 188;
// Blu-ray and AVCHD (.m2ts) put a 4-byte timestamp before every packet, and
// broadcast captures can keep 16 bytes of error correction after it.
const STRIDES = [PACKET_SIZE, 192, 204];
// Enough to tell a transport stream from data that happens to contain 0x47.
const SYNC_PACKETS = 5;
const MIN_PACKETS = 3;

const PAT_PID = 0;
const PAT_TABLE = 0x00;
const PMT_TABLE = 0x02;

const PTS_CLOCK = 90_000;
const PTS_WRAP = 2 ** 33;

interface Layout {
  /** Offset of the first sync byte. */
  start: number;
  stride: number;
}

interface Packet {
  /** The payload begins a new PES packet or table section. */
  isStart: boolean;
  isScrambled: boolean;
  payload: Uint8Array;
}

/** Packets by PID, in stream order. */
type Packets = Map<number, Packet[]>;

interface ElementaryStream {
  type: number;
  pid: number;
  descriptors: Map<number, Uint8Array>;
}

interface Program {
  /** Blu-ray gives the private stream types a meaning of its own. */
  isBluRay: boolean;
  streams: ElementaryStream[];
}

export function isTransportStream(data: Uint8Array): boolean {
  return findLayout(data) !== undefined;
}

/**
 * Parses an MPEG transport stream. The tail only supplies the last timestamp;
 * without it the duration stays undefined.
 */
export function parseTS(head: Uint8Array, tail?: Uint8Array): ParsedMetadata {
  const packets = readPackets(head);
  const programs = readPrograms(packets);
  const program = programs.find((p) => p.streams.some(isVideo));
  const video = program?.streams.find(isVideo);
  const describe = video && VIDEO_CODECS.get(video.type);
  if (!program || !describe) {
    throw new MediaParseError("No video track found in MPEG-TS file", {
      context: { format: "ts", reason: "no-video-track" },
    });
  }

  const description = describe(readElementaryStream(packets, video.pid));
  if (!description) {
    throw new MediaParseError(
      "No sequence header found in the MPEG-TS video track",
      { context: { format: "ts", reason: "no-dimensions" } },
    );
  }

  const { codec, sequence } = description;
  const { width, height, sampleAspectRatio: sar } = sequence;
  const { streams, isBluRay } = program;
  const timestamps = readTimestamps(packets, video.pid);
  const framerate = pictureRate(sequence, timestamps);
  const audioTracks = streams.flatMap((s) => audioTrack(packets, s, isBluRay));
  const subtitleTracks = streams.flatMap(subtitleTracksOf);
  const isEncrypted = streams.some(
    (s) =>
      ENCRYPTED_TYPES.has(s.type) ||
      packets.get(s.pid)?.some((p) => p.isScrambled),
  );

  return {
    width,
    height,
    aspectRatio: sar && getAspectRatio(width * sar[0], height * sar[1]),
    duration:
      tail &&
      duration(
        timestamps,
        readTimestamps(readPackets(tail), video.pid),
        framerate,
      ),
    codec,
    framerate: framerate && Math.round(framerate * 1000) / 1000,
    hdr: isHdrTransfer(sequence.transfer ?? 0),
    bitDepth: sequence.bitDepth,
    encrypted: isEncrypted || undefined,
    audioTracks: audioTracks.length > 0 ? audioTracks : undefined,
    subtitleTracks: subtitleTracks.length > 0 ? subtitleTracks : undefined,
  };
}

// --- Packets ---------------------------------------------------------------

/** The data may start in the middle of a packet. */
function findLayout(data: Uint8Array, from = 0): Layout | undefined {
  const end = from + STRIDES[STRIDES.length - 1];
  for (let start = from; start < end; start++) {
    const stride = STRIDES.find((s) => isInSync(data, start, s));
    if (stride) return { start, stride };
  }
  return undefined;
}

function isInSync(data: Uint8Array, start: number, stride: number): boolean {
  const complete = Math.floor((data.length - start - PACKET_SIZE) / stride) + 1;
  // A file shorter than the usual check has to start with a whole packet.
  const isShort = complete < SYNC_PACKETS;
  if (isShort && (complete < MIN_PACKETS || start >= 5)) return false;
  for (let i = 0; i < Math.min(complete, SYNC_PACKETS); i++) {
    if (!isPacketHeader(data, start + i * stride)) return false;
  }
  return true;
}

/** Every packet carries a payload, an adaptation field, or both. */
function isPacketHeader(data: Uint8Array, pos: number): boolean {
  return data[pos] === SYNC_BYTE && (data[pos + 3] & 0x30) !== 0;
}

function readPackets(data: Uint8Array): Packets {
  const packets: Packets = new Map();
  const last = data.length - PACKET_SIZE;
  let layout = findLayout(data);
  let pos = layout?.start ?? 0;
  while (layout && pos <= last) {
    if (data[pos] !== SYNC_BYTE) {
      // Bytes were lost or added. Pick up again at the next packets.
      layout = findLayout(data, pos);
      pos = layout?.start ?? 0;
      continue;
    }
    addPacket(packets, data.subarray(pos, pos + PACKET_SIZE));
    pos += layout.stride;
  }
  return packets;
}

function addPacket(packets: Packets, data: Uint8Array): void {
  const packet = readPacket(data);
  if (!packet) return;
  const pid = readU16BE(data, 1) & 0x1fff;
  const known = packets.get(pid);
  if (known) known.push(packet);
  else packets.set(pid, [packet]);
}

function readPacket(data: Uint8Array): Packet | undefined {
  const hasError = (data[1] & 0x80) !== 0;
  const hasPayload = (data[3] & 0x10) !== 0;
  if (hasError || !hasPayload) return undefined;

  const hasAdaptationField = (data[3] & 0x20) !== 0;
  return {
    isStart: (data[1] & 0x40) !== 0,
    isScrambled: (data[3] & 0xc0) !== 0,
    payload: data.subarray(hasAdaptationField ? 5 + data[4] : 4),
  };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

// --- Tables ----------------------------------------------------------------

/** Every program that has a complete map. */
function readPrograms(packets: Packets): Program[] {
  const programs: Program[] = [];
  const seen = new Set<number>();
  for (const pat of readSections(packets, PAT_PID, PAT_TABLE)) {
    for (let pos = 8; pos + 4 <= pat.length; pos += 4) {
      const pid = readU16BE(pat, pos + 2) & 0x1fff;
      // Program 0 points at the network table.
      if (readU16BE(pat, pos) === 0 || seen.has(pid)) continue;
      seen.add(pid);
      const [pmt] = readSections(packets, pid, PMT_TABLE);
      if (pmt) programs.push(readProgramMap(pmt));
    }
  }
  return programs;
}

/** The complete sections of a table that apply now, without their checksum. */
function* readSections(
  packets: Packets,
  pid: number,
  table: number,
): Generator<Uint8Array> {
  const own = packets.get(pid) ?? [];
  const starts = own.flatMap((p, i) => (p.isStart ? [i] : []));
  for (const [n, first] of starts.entries()) {
    const chunks = own.slice(first, starts[n + 1]).map((p) => p.payload);
    const data = concat([...chunks, sectionTail(own[starts[n + 1]])]);

    const start = 1 + data[0]; // pointer_field
    const length = 3 + (readU16BE(data, start + 1) & 0x0fff);
    const isComplete = data[start] === table && start + length <= data.length;
    const isCurrent = (data[start + 5] & 0x01) !== 0;
    if (isComplete && isCurrent) yield data.subarray(start, start + length - 4);
  }
}

/** A section may end in the packet where the next one starts. */
function sectionTail(next: Packet | undefined): Uint8Array {
  if (!next) return new Uint8Array();
  return next.payload.subarray(1, 1 + next.payload[0]);
}

function readProgramMap(pmt: Uint8Array): Program {
  const streams: ElementaryStream[] = [];
  let pos = 12 + (readU16BE(pmt, 10) & 0x0fff);
  const descriptors = readDescriptors(pmt.subarray(12, pos));
  while (pos + 5 <= pmt.length) {
    const end = pos + 5 + (readU16BE(pmt, pos + 3) & 0x0fff);
    streams.push({
      type: pmt[pos],
      pid: readU16BE(pmt, pos + 1) & 0x1fff,
      descriptors: readDescriptors(pmt.subarray(pos + 5, end)),
    });
    pos = end;
  }
  return { isBluRay: registrationOf(descriptors) === "HDMV", streams };
}

function registrationOf(descriptors: Map<number, Uint8Array>): string {
  const data = descriptors.get(REGISTRATION_DESCRIPTOR);
  return data ? ascii(data.subarray(0, 4)) : "";
}

function readDescriptors(data: Uint8Array): Map<number, Uint8Array> {
  const descriptors = new Map<number, Uint8Array>();
  for (let pos = 0; pos + 2 <= data.length; pos += 2 + data[pos + 1]) {
    descriptors.set(data[pos], data.subarray(pos + 2, pos + 2 + data[pos + 1]));
  }
  return descriptors;
}

// --- Elementary streams ----------------------------------------------------

/** Size of a PES header, or 0 when the payload does not start with one. */
function pesHeaderSize(payload: Uint8Array): number {
  const isPes = payload[0] === 0 && payload[1] === 0 && payload[2] === 1;
  return isPes && payload.length >= 9 ? 9 + payload[8] : 0;
}

/** Starts at the first PES packet, so a cut recording does not begin mid-frame. */
function readElementaryStream(packets: Packets, pid: number): Uint8Array {
  const own = packets.get(pid) ?? [];
  const first = own.findIndex((p) => p.isStart);
  return concat(
    own
      .slice(Math.max(first, 0))
      .filter((p) => !p.isScrambled)
      .map((p) => p.payload.subarray(p.isStart ? pesHeaderSize(p.payload) : 0)),
  );
}

function readTimestamps(packets: Packets, pid: number): number[] {
  return (packets.get(pid) ?? []).filter(hasTimestamp).map(({ payload: p }) => {
    const high = (p[9] >> 1) & 0x07;
    const middle = readU16BE(p, 10) >> 1;
    const low = readU16BE(p, 12) >> 1;
    return high * 2 ** 30 + middle * 2 ** 15 + low;
  });
}

function hasTimestamp({ isStart, isScrambled, payload }: Packet): boolean {
  const isReadable = isStart && !isScrambled && payload.length >= 14;
  return (
    isReadable && pesHeaderSize(payload) >= 14 && (payload[7] & 0x80) !== 0
  );
}

/** Distances to one timestamp, so a counter that wrapped still compares. */
function relativeTo(origin: number, timestamps: number[]): number[] {
  return timestamps.map(
    (t) => ((t - origin + PTS_WRAP * 1.5) % PTS_WRAP) - PTS_WRAP / 2,
  );
}

const smallest = (values: number[]) => values.reduce((a, b) => Math.min(a, b));
const largest = (values: number[]) => values.reduce((a, b) => Math.max(a, b));

/** From the first picture shown to the end of the last one. */
function duration(
  first: number[],
  last: number[],
  framerate: number | undefined,
): number | undefined {
  if (first.length === 0 || last.length === 0) return undefined;
  const start = smallest(relativeTo(first[0], first));
  const end = largest(relativeTo(first[0], last));
  const seconds = (end - start) / PTS_CLOCK + (framerate ? 1 / framerate : 0);
  return seconds > 0 ? seconds : undefined;
}

// Rounded clocks differ by far less than two real frame rates do.
const RATE_TOLERANCE = 0.02;

/** The declared rate, unless it is only a clock and the pictures disagree. */
function pictureRate(
  { framerate: declared, hasFixedRate }: SequenceInfo,
  timestamps: number[],
): number | undefined {
  if (declared && hasFixedRate) return declared;
  const measured = measureRate(timestamps);
  if (!declared || !measured) return declared ?? measured;
  const isConfirmed = Math.abs(declared / measured - 1) < RATE_TOLERANCE;
  return isConfirmed ? declared : measured;
}

/** From the typical distance between pictures, leaving out gaps. */
function measureRate(timestamps: number[]): number | undefined {
  if (timestamps.length < 3) return undefined;
  const sorted = relativeTo(timestamps[0], timestamps).sort((a, b) => a - b);
  const steps = sorted.slice(1).map((t, i) => t - sorted[i]);
  const ordered = steps.filter((d) => d > 0).sort((a, b) => a - b);
  if (ordered.length === 0) return undefined;
  const median = ordered[Math.floor(ordered.length / 2)];
  const typical = ordered.filter((d) => d > median / 2 && d < median * 1.5);
  const total = typical.reduce((sum, d) => sum + d, 0);
  return (PTS_CLOCK * typical.length) / total;
}

// --- Codecs ----------------------------------------------------------------

interface VideoDescription {
  codec: string;
  sequence: SequenceInfo;
}

type VideoDescriber = (stream: Uint8Array) => VideoDescription | undefined;

const VIDEO_CODECS = new Map<number, VideoDescriber>([
  [0x02, describeMpeg2],
  [0x1b, describeAvc],
  [0x24, describeHevc],
  [0xdb, describeAvc],
]);

const isVideo = (stream: ElementaryStream) => VIDEO_CODECS.has(stream.type);

// HLS SAMPLE-AES. The sequence header stays readable.
const ENCRYPTED_TYPES = new Set([0xdb, 0xcf, 0xc1, 0xc2]);

const AVC_SPS = 7;
const HEVC_SPS = 33;

function describeAvc(stream: Uint8Array): VideoDescription | undefined {
  const nal = findUnit(stream, (header) => (header & 0x1f) === AVC_SPS);
  const sequence = nal && parseAvcSps(nal);
  if (!sequence) return undefined;
  // avcC repeats the three bytes that follow the NAL header.
  const config = new Uint8Array([1, nal[1], nal[2], nal[3]]);
  return { codec: avcCodec("avc1", config).codec, sequence };
}

function describeHevc(stream: Uint8Array): VideoDescription | undefined {
  const nal = findUnit(stream, (header) => ((header >> 1) & 0x3f) === HEVC_SPS);
  const sequence = nal && parseHevcSps(nal);
  if (!sequence) return undefined;
  const config = new Uint8Array([1, ...hevcProfileTierLevel(nal)]);
  return { codec: hevcCodec("hvc1", config).codec, sequence };
}

/** The first Annex B unit whose header byte matches. */
function findUnit(
  stream: Uint8Array,
  matches: (header: number) => boolean,
): Uint8Array | undefined {
  let pos = nextStartCode(stream, 0);
  while (pos < stream.length) {
    const start = pos + 3;
    const end = nextStartCode(stream, start);
    if (start < end && matches(stream[start]))
      return stream.subarray(start, end);
    pos = end;
  }
  return undefined;
}

function nextStartCode(data: Uint8Array, from: number): number {
  for (let i = from; i + 3 <= data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) return i;
  }
  return data.length;
}

const MPEG2_SEQUENCE_HEADER = 0xb3;
const MPEG2_EXTENSION = 0xb5;
const MPEG2_SEQUENCE_EXTENSION = 1;
const MPEG2_FRAME_RATES = [
  0,
  24_000 / 1001,
  24,
  25,
  30_000 / 1001,
  30,
  50,
  60_000 / 1001,
  60,
];
const MPEG2_DISPLAY_RATIOS: ReadonlyArray<[number, number] | undefined> = [
  undefined,
  undefined,
  [4, 3],
  [16, 9],
  [221, 100],
];

function describeMpeg2(stream: Uint8Array): VideoDescription | undefined {
  const header = findUnit(stream, (code) => code === MPEG2_SEQUENCE_HEADER);
  if (!header || header.length < 5) return undefined;

  const headerStart = header.byteOffset - stream.byteOffset;
  const extension = readMpeg2Extension(stream.subarray(headerStart));
  const width = (header[1] << 4) + (header[2] >> 4) + (extension?.width ?? 0);
  const height =
    ((header[2] & 0x0f) << 8) + header[3] + (extension?.height ?? 0);
  if (width === 0 || height === 0) return undefined;

  // MPEG-1 has no extension, and other meanings for the aspect ratio code.
  const isMpeg1 = extension === undefined;
  const display = isMpeg1 ? undefined : MPEG2_DISPLAY_RATIOS[header[4] >> 4];
  return {
    codec: isMpeg1 ? "mp1v" : "mp2v",
    sequence: {
      width,
      height,
      bitDepth: 8,
      sampleAspectRatio: display && [display[0] * height, display[1] * width],
      framerate:
        MPEG2_FRAME_RATES[header[4] & 0x0f] * (extension?.rate ?? 1) ||
        undefined,
      hasFixedRate: true,
    },
  };
}

/**
 * The high bits of the size, and a factor for unusual frame rates. Takes the
 * stream from its sequence header, which the extension follows.
 */
function readMpeg2Extension(
  stream: Uint8Array,
): { width: number; height: number; rate: number } | undefined {
  const unit = findUnit(stream, (code) => code === MPEG2_EXTENSION);
  const isSequence = unit && unit[1] >> 4 === MPEG2_SEQUENCE_EXTENSION;
  if (!isSequence || unit.length < 7) return undefined;
  return {
    width: (((unit[2] & 0x01) << 1) | (unit[3] >> 7)) << 12,
    height: ((unit[3] >> 5) & 0x03) << 12,
    rate: (((unit[6] >> 5) & 0x03) + 1) / ((unit[6] & 0x1f) + 1),
  };
}

type AudioFormat = Pick<AudioTrack, "codec" | "channels">;

// Stream types whose frames start with a header worth reading.
const AUDIO_FRAME_READERS = new Map<
  number,
  (stream: Uint8Array) => AudioFormat | undefined
>([
  [0x03, readMpegAudio],
  [0x04, readMpegAudio],
  [0x0f, readAdts],
  [0xcf, readAdts],
]);
const AUDIO_CODECS = new Map<number, string | undefined>([
  // MPEG audio of any layer. The frame header tells which.
  [0x03, undefined],
  [0x04, undefined],
  [0x0f, "mp4a"],
  [0x11, "mp4a"],
  [0x81, "ac-3"],
  [0x87, "ec-3"],
  [0xc1, "ac-3"],
  [0xc2, "ec-3"],
  [0xcf, "mp4a"],
]);
// Elsewhere these types mean other things, such as advertising markers.
const BLU_RAY_AUDIO_CODECS = new Map([
  [0x80, "pcm"],
  [0x81, "ac-3"],
  [0x82, "dts"],
  [0x83, "truehd"],
  [0x84, "ec-3"],
  [0x85, "dts"],
  [0x86, "dts"],
]);

// DVB carries these as private data (type 0x06), named by a descriptor.
const PRIVATE_DATA = 0x06;
const AUDIO_DESCRIPTORS = new Map([
  [0x6a, "ac-3"],
  [0x7a, "ec-3"],
  [0x7b, "dts"],
]);
const DVB_SUBTITLE_DESCRIPTOR = 0x59;
const TELETEXT_DESCRIPTOR = 0x56;
const REGISTRATION_DESCRIPTOR = 0x05;
const LANGUAGE_DESCRIPTOR = 0x0a;
const PGS_SUBTITLES = 0x90;

const ascii = (data: Uint8Array): string => String.fromCharCode(...data);

function descriptorCodec(
  stream: ElementaryStream,
  codecs: Map<number, string>,
): string | undefined {
  if (stream.type !== PRIVATE_DATA) return undefined;
  return [...codecs].find(([tag]) => stream.descriptors.has(tag))?.[1];
}

function audioTrack(
  packets: Packets,
  stream: ElementaryStream,
  isBluRay: boolean,
): AudioTrack[] {
  const { type, pid, descriptors } = stream;
  const isOpus =
    type === PRIVATE_DATA && registrationOf(descriptors) === "Opus";
  const named =
    (isBluRay ? BLU_RAY_AUDIO_CODECS.get(type) : undefined) ??
    (isOpus ? "opus" : descriptorCodec(stream, AUDIO_DESCRIPTORS));
  if (!named && !AUDIO_CODECS.has(type)) return [];

  const codec = named ?? AUDIO_CODECS.get(type);
  const readFrame = AUDIO_FRAME_READERS.get(type);
  const format = readFrame?.(readElementaryStream(packets, pid));
  return [{ codec, ...format, language: languageOf(stream) }];
}

function readAdts(stream: Uint8Array): AudioFormat | undefined {
  const isSynced = stream[0] === 0xff && (stream[1] & 0xf6) === 0xf0;
  if (!isSynced || stream.length < 4) return undefined;
  const objectType = (stream[2] >> 6) + 1;
  const configuration = ((stream[2] & 0x01) << 2) | (stream[3] >> 6);
  return {
    codec: `mp4a.40.${objectType}`,
    // 7 means 7.1, and 0 means the layout is described elsewhere.
    channels: configuration === 7 ? 8 : configuration || undefined,
  };
}

const MPEG_AUDIO_LAYERS = [undefined, "mp3", "mp2", "mp1"];
const SINGLE_CHANNEL = 3;

function readMpegAudio(stream: Uint8Array): AudioFormat | undefined {
  const isSynced = stream[0] === 0xff && (stream[1] & 0xe0) === 0xe0;
  const codec = MPEG_AUDIO_LAYERS[(stream[1] >> 1) & 0x03];
  if (!isSynced || !codec || stream.length < 4) return undefined;
  return { codec, channels: stream[3] >> 6 === SINGLE_CHANNEL ? 1 : 2 };
}

// Entries are a language code followed by details about the pages.
const DVB_SUBTITLE_ENTRY = 8;
const TELETEXT_ENTRY = 5;
// Subtitles, and subtitles for hard of hearing. Other pages are not subtitles.
const TELETEXT_SUBTITLE_TYPES = new Set([2, 5]);

function subtitleTracksOf(stream: ElementaryStream): SubtitleTrack[] {
  if (stream.type === PGS_SUBTITLES)
    return [{ codec: "pgs", language: languageOf(stream) }];
  if (stream.type !== PRIVATE_DATA) return [];

  const entries = (tag: number, size: number) =>
    splitEntries(stream.descriptors.get(tag), size);
  const teletext = entries(TELETEXT_DESCRIPTOR, TELETEXT_ENTRY).filter((e) =>
    TELETEXT_SUBTITLE_TYPES.has(e[3] >> 3),
  );
  return [
    ...entries(DVB_SUBTITLE_DESCRIPTOR, DVB_SUBTITLE_ENTRY).map((e) => ({
      codec: "dvbsub",
      language: languageCode(e),
    })),
    ...teletext.map((e) => ({ codec: "teletext", language: languageCode(e) })),
  ];
}

function splitEntries(
  data: Uint8Array | undefined,
  size: number,
): Uint8Array[] {
  if (!data) return [];
  const count = Math.floor(data.length / size);
  return Array.from({ length: count }, (_, i) =>
    data.subarray(i * size, (i + 1) * size),
  );
}

function languageOf(stream: ElementaryStream): string | undefined {
  const descriptor = stream.descriptors.get(LANGUAGE_DESCRIPTOR);
  return descriptor && languageCode(descriptor);
}

function languageCode(data: Uint8Array): string | undefined {
  return data.length < 3
    ? undefined
    : normalizeLanguage(ascii(data.subarray(0, 3)));
}
