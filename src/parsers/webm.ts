import { MediaParseError } from "../errors";
import type { AudioTrack, ParsedMetadata, SubtitleTrack } from "../types";
import { getAspectRatio } from "../utils/aspect-ratio";
import { isDefiniteHdrCodec } from "../utils/hdr";
import {
  aacCodec,
  av1Codec,
  avcCodec,
  type CodecInfo,
  hevcCodec,
  isAacConfig,
  vp9CodecFromFeatures,
} from "./codec-config";

const MAX_VINT_SIZE = 6; // 6 bytes = 2^48-1, safely within Number.MAX_SAFE_INTEGER

// Matroska element IDs
export const EBML_MAGIC = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const INFO_ID = 0x1549a966;
const TIMESTAMP_SCALE_ID = 0x2ad7b1;
const DURATION_ID = 0x4489;
const TRACKS_ID = 0x1654ae6b;
const TRACK_ENTRY_ID = 0xae;
const TRACK_TYPE_ID = 0x83;
const CODEC_ID_ID = 0x86;
const CODEC_PRIVATE_ID = 0x63a2;
const VIDEO_ID = 0xe0;
const PIXEL_WIDTH_ID = 0xb0;
const PIXEL_HEIGHT_ID = 0xba;
const DISPLAY_WIDTH_ID = 0x54b0;
const DISPLAY_HEIGHT_ID = 0x54ba;
const DISPLAY_UNIT_ID = 0x54b2;
const CROP_BOTTOM_ID = 0x54aa;
const CROP_TOP_ID = 0x54bb;
const CROP_LEFT_ID = 0x54cc;
const CROP_RIGHT_ID = 0x54dd;
const VIDEO_NUMBER_IDS = new Set([
  PIXEL_WIDTH_ID,
  PIXEL_HEIGHT_ID,
  DISPLAY_WIDTH_ID,
  DISPLAY_HEIGHT_ID,
  DISPLAY_UNIT_ID,
  CROP_BOTTOM_ID,
  CROP_TOP_ID,
  CROP_LEFT_ID,
  CROP_RIGHT_ID,
]);
const DEFAULT_DURATION_ID = 0x23e383;
const LANGUAGE_ID = 0x22b59c;
const AUDIO_ID = 0xe1;
const CHANNELS_ID = 0x9f;

interface VINTResult {
  value: number;
  length: number;
}

function readVINT(data: Uint8Array, offset: number): VINTResult | null {
  if (offset >= data.length) return null;

  const first = data[offset];
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length++;
    mask >>= 1;
  }

  if (length > 8 || offset + length > data.length) return null;

  let value = first & (mask - 1);
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[offset + i];
  }

  // Values past Number.MAX_SAFE_INTEGER are EBML "unknown size" sentinels.
  // Callers handle that via the >= MAX_SAFE_INTEGER comparison.
  if (!Number.isFinite(value)) return null;

  return { value, length };
}

function readElementID(data: Uint8Array, offset: number): VINTResult | null {
  if (offset >= data.length) return null;

  const first = data[offset];
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while (length <= 4 && (first & mask) === 0) {
    length++;
    mask >>= 1;
  }

  if (length > 4 || offset + length > data.length) return null;

  let value = first;
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[offset + i];
  }

  return { value, length };
}

function readUint(data: Uint8Array, offset: number, size: number): number {
  if (size > MAX_VINT_SIZE) {
    throw new MediaParseError(
      `EBML uint size ${size} exceeds safe integer range`,
      { context: { format: "webm" } },
    );
  }
  let value = 0;
  for (let i = 0; i < size; i++) {
    value = value * 256 + data[offset + i];
  }
  return value;
}

function readFloat(data: Uint8Array, offset: number, size: number): number {
  const view = new DataView(data.buffer, data.byteOffset + offset, size);
  if (size === 4) return view.getFloat32(0);
  if (size === 8) return view.getFloat64(0);
  return 0;
}

function readString(data: Uint8Array, offset: number, size: number): string {
  let str = "";
  for (let i = 0; i < size; i++) {
    if (data[offset + i] === 0) break;
    str += String.fromCharCode(data[offset + i]);
  }
  return str;
}

const CODEC_MAP: Record<string, string> = {
  V_VP8: "vp08",
  V_VP9: "vp09",
  V_AV1: "av01",
  "V_MPEG4/ISO/AVC": "avc1",
  "V_MPEGH/ISO/HEVC": "hvc1",
  "V_MPEG4/ISO/SP": "mp4v",
  "V_MPEG4/ISO/ASP": "mp4v",
  V_MPEG1: "mp1v",
  V_MPEG2: "mp2v",
  V_THEORA: "theora",
  A_AAC: "aac",
  "A_AAC/MPEG4/LC": "aac",
  "A_AAC/MPEG2/LC": "aac",
  A_OPUS: "opus",
  A_VORBIS: "vorbis",
  A_AC3: "ac-3",
  A_EAC3: "ec-3",
  A_FLAC: "flac",
  A_DTS: "dts",
  A_PCM_INT_LIT: "pcm",
  A_PCM_FLOAT_IEEE: "pcm",
  "S_TEXT/UTF8": "srt",
  "S_TEXT/ASCII": "srt",
  "S_TEXT/SSA": "ssa",
  "S_TEXT/ASS": "ass",
  "S_TEXT/WEBVTT": "wvtt",
  S_VOBSUB: "vobsub",
  "S_HDMV/PGS": "pgs",
  "S_HDMV/TEXTST": "textst",
};

function mapCodecId(codecId: string): string {
  return CODEC_MAP[codecId] ?? codecId;
}

function describeVideoCodec(
  codecId: string,
  codecPrivate?: Uint8Array,
): CodecInfo {
  switch (codecId) {
    case "V_MPEG4/ISO/AVC":
      return avcCodec("avc1", codecPrivate);
    case "V_MPEGH/ISO/HEVC":
      return hevcCodec("hvc1", codecPrivate);
    case "V_AV1":
      return av1Codec(codecPrivate);
    case "V_VP9":
      return vp9CodecFromFeatures(codecPrivate);
    default: {
      const codec = mapCodecId(codecId);
      return { codec, bitDepth: inferBitDepth(codec) };
    }
  }
}

function describeAudioCodec(
  codecId: string,
  codecPrivate?: Uint8Array,
): string {
  // Only plain A_AAC defines CodecPrivate, and it may be stored compressed.
  if (codecId === "A_AAC" && codecPrivate && isAacConfig(codecPrivate))
    return aacCodec(codecPrivate);
  return mapCodecId(codecId);
}

interface VideoTrackInfo {
  width: number;
  height: number;
  aspectRatio?: string;
  codecId?: string;
  codecPrivate?: Uint8Array;
  defaultDuration?: number;
}

interface AudioTrackInfo {
  codecId?: string;
  codecPrivate?: Uint8Array;
  language?: string;
  channels?: number;
}

interface SubtitleTrackInfo {
  codecId?: string;
  language?: string;
}

type ParsedTrack =
  | { type: "video"; info: VideoTrackInfo }
  | { type: "audio"; info: AudioTrackInfo }
  | { type: "subtitle"; info: SubtitleTrackInfo }
  | null;

function parseTrackEntry(
  data: Uint8Array,
  start: number,
  end: number,
): ParsedTrack {
  let trackType: number | null = null;
  let codecId: string | undefined;
  let codecPrivate: Uint8Array | undefined;
  let defaultDuration: number | undefined;
  let language: string | undefined;
  let width = 0;
  let height = 0;
  let aspectRatio: string | undefined;
  let channels: number | undefined;

  let pos = start;
  while (pos < end) {
    const id = readElementID(data, pos);
    if (!id) break;
    pos += id.length;

    const size = readVINT(data, pos);
    if (!size) break;
    pos += size.length;

    const elementEnd = pos + size.value;
    if (elementEnd > end) break;

    switch (id.value) {
      case TRACK_TYPE_ID:
        trackType = readUint(data, pos, size.value);
        break;
      case CODEC_ID_ID:
        codecId = readString(data, pos, size.value);
        break;
      case CODEC_PRIVATE_ID:
        codecPrivate = data.subarray(pos, elementEnd);
        break;
      case DEFAULT_DURATION_ID:
        defaultDuration = readUint(data, pos, size.value);
        break;
      case LANGUAGE_ID:
        language = readString(data, pos, size.value);
        break;
      case VIDEO_ID:
        ({ width, height, aspectRatio } = parseVideoElement(
          data,
          pos,
          elementEnd,
        ));
        break;
      case AUDIO_ID:
        channels = parseAudioChannels(data, pos, elementEnd);
        break;
    }

    pos = elementEnd;
  }

  if (trackType === 1 && width > 0 && height > 0) {
    return {
      type: "video",
      info: {
        width,
        height,
        aspectRatio,
        codecId,
        codecPrivate,
        defaultDuration,
      },
    };
  }
  if (trackType === 2) {
    return {
      type: "audio",
      info: { codecId, codecPrivate, language, channels },
    };
  }
  // Matroska TrackType 0x11 = subtitle
  if (trackType === 0x11) {
    return { type: "subtitle", info: { codecId, language } };
  }
  return null;
}

function parseVideoElement(
  data: Uint8Array,
  start: number,
  end: number,
): { width: number; height: number; aspectRatio?: string } {
  const fields = new Map<number, number>();
  let pos = start;
  while (pos < end) {
    const id = readElementID(data, pos);
    if (!id) break;
    pos += id.length;

    const size = readVINT(data, pos);
    if (!size) break;
    pos += size.length;

    const elementEnd = pos + size.value;
    if (elementEnd > end) break;

    if (VIDEO_NUMBER_IDS.has(id.value))
      fields.set(id.value, readUint(data, pos, size.value));

    pos = elementEnd;
  }

  const field = (id: number) => fields.get(id) ?? 0;
  const width = field(PIXEL_WIDTH_ID) || field(DISPLAY_WIDTH_ID);
  const height = field(PIXEL_HEIGHT_ID) || field(DISPLAY_HEIGHT_ID);
  return { width, height, aspectRatio: declaredRatio(field, width, height) };
}

const UNIT_PIXELS = 0;
const UNIT_UNKNOWN = 4;

/**
 * The display fields may be pixels, centimetres, inches or a bare ratio, so only
 * their ratio is used. They describe the picture without its cropped edges; the
 * result is for the whole coded picture.
 */
function declaredRatio(
  field: (id: number) => number,
  width: number,
  height: number,
): string | undefined {
  const visibleWidth = width - field(CROP_LEFT_ID) - field(CROP_RIGHT_ID);
  const visibleHeight = height - field(CROP_TOP_ID) - field(CROP_BOTTOM_ID);
  const unit = field(DISPLAY_UNIT_ID);
  const isDeclared =
    unit !== UNIT_UNKNOWN &&
    (field(DISPLAY_WIDTH_ID) > 0 || field(DISPLAY_HEIGHT_ID) > 0);
  if (!isDeclared || visibleWidth <= 0 || visibleHeight <= 0) return undefined;

  // An omitted axis defaults to the visible picture, but only in pixels.
  const isPixels = unit === UNIT_PIXELS;
  const displayWidth = field(DISPLAY_WIDTH_ID) || (isPixels ? visibleWidth : 0);
  const displayHeight =
    field(DISPLAY_HEIGHT_ID) || (isPixels ? visibleHeight : 0);
  return getAspectRatio(
    displayWidth * visibleHeight * width,
    displayHeight * visibleWidth * height,
  );
}

function parseAudioChannels(
  data: Uint8Array,
  start: number,
  end: number,
): number | undefined {
  let pos = start;
  while (pos < end) {
    const id = readElementID(data, pos);
    if (!id) break;
    pos += id.length;

    const size = readVINT(data, pos);
    if (!size) break;
    pos += size.length;

    const elementEnd = pos + size.value;
    if (elementEnd > end) break;

    if (id.value === CHANNELS_ID) return readUint(data, pos, size.value);

    pos = elementEnd;
  }
  return undefined;
}

function inferBitDepth(codec: string | undefined): number | undefined {
  if (codec === "vp08" || codec === "theora") return 8;
  return undefined;
}

interface SegmentInfo {
  timestampScale: number;
  duration?: number;
}

function parseInfoElement(
  data: Uint8Array,
  start: number,
  end: number,
): SegmentInfo {
  let timestampScale = 1_000_000; // default: 1ms
  let duration: number | undefined;

  let pos = start;
  while (pos < end) {
    const id = readElementID(data, pos);
    if (!id) break;
    pos += id.length;

    const size = readVINT(data, pos);
    if (!size) break;
    pos += size.length;

    const elementEnd = pos + size.value;
    if (elementEnd > end) break;

    if (id.value === TIMESTAMP_SCALE_ID) {
      timestampScale = readUint(data, pos, size.value);
    } else if (id.value === DURATION_ID) {
      duration = readFloat(data, pos, size.value);
    }

    pos = elementEnd;
  }

  return { timestampScale, duration };
}

export function parseWebM(data: Uint8Array): ParsedMetadata {
  let pos = 0;

  // Validate EBML header
  const headerId = readElementID(data, pos);
  if (!headerId || headerId.value !== EBML_MAGIC) {
    throw new MediaParseError("Not a valid EBML file", {
      context: { format: "webm" },
    });
  }
  pos += headerId.length;

  const headerSize = readVINT(data, pos);
  if (!headerSize)
    throw new MediaParseError("Invalid EBML header size", {
      context: { format: "webm" },
    });
  pos += headerSize.length + headerSize.value;

  // Find Segment
  const segId = readElementID(data, pos);
  if (!segId || segId.value !== SEGMENT_ID) {
    throw new MediaParseError("No Segment element found", {
      context: { format: "webm" },
    });
  }
  pos += segId.length;

  const segSize = readVINT(data, pos);
  if (!segSize)
    throw new MediaParseError("Invalid Segment size", {
      context: { format: "webm" },
    });
  pos += segSize.length;

  // EBML unknown size: all data bits set to 1. For any VINT length,
  // this produces a value >= 2^49-1, well beyond any real file size.
  const isUnknownSize = segSize.value >= Number.MAX_SAFE_INTEGER;
  const segEnd = isUnknownSize ? data.length : pos + segSize.value;

  // Walk top-level Segment children
  let info: SegmentInfo = { timestampScale: 1_000_000 };
  let videoTrack: VideoTrackInfo | null = null;
  const audioTracks: AudioTrackInfo[] = [];
  const subtitleTracks: SubtitleTrackInfo[] = [];
  let foundInfo = false;

  while (pos < segEnd) {
    const id = readElementID(data, pos);
    if (!id) break;
    pos += id.length;

    const size = readVINT(data, pos);
    if (!size) break;
    pos += size.length;

    const elementEnd = pos + size.value;
    if (elementEnd > data.length) break;

    if (id.value === INFO_ID) {
      info = parseInfoElement(data, pos, elementEnd);
      foundInfo = true;
    } else if (id.value === TRACKS_ID) {
      let tPos = pos;
      while (tPos < elementEnd) {
        const tId = readElementID(data, tPos);
        if (!tId) break;
        tPos += tId.length;

        const tSize = readVINT(data, tPos);
        if (!tSize) break;
        tPos += tSize.length;

        const tEnd = tPos + tSize.value;

        if (tId.value === TRACK_ENTRY_ID) {
          const track = parseTrackEntry(data, tPos, tEnd);
          if (track?.type === "video" && !videoTrack) videoTrack = track.info;
          else if (track?.type === "audio") audioTracks.push(track.info);
          else if (track?.type === "subtitle") subtitleTracks.push(track.info);
        }

        tPos = tEnd;
      }
    }

    if (videoTrack && foundInfo) break;

    pos = elementEnd;
  }

  if (!videoTrack) {
    throw new MediaParseError("No video track found in WebM/MKV file", {
      context: { format: "webm" },
    });
  }

  const { codec, bitDepth }: Partial<CodecInfo> = videoTrack.codecId
    ? describeVideoCodec(videoTrack.codecId, videoTrack.codecPrivate)
    : {};
  const framerate = videoTrack.defaultDuration
    ? Math.round((1e9 / videoTrack.defaultDuration) * 1000) / 1000
    : undefined;
  const seconds = ((info.duration ?? 0) * info.timestampScale) / 1e9;
  const duration =
    Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;

  const mappedAudio: AudioTrack[] = audioTracks.map((t) => ({
    codec: t.codecId
      ? describeAudioCodec(t.codecId, t.codecPrivate)
      : undefined,
    language: t.language && t.language !== "und" ? t.language : undefined,
    channels: t.channels,
  }));
  const mappedSubtitles: SubtitleTrack[] = subtitleTracks.map((t) => ({
    codec: t.codecId ? mapCodecId(t.codecId) : undefined,
    language: t.language && t.language !== "und" ? t.language : undefined,
  }));

  return {
    width: videoTrack.width,
    height: videoTrack.height,
    aspectRatio: videoTrack.aspectRatio,
    duration,
    codec,
    framerate,
    hdr: isDefiniteHdrCodec(codec),
    bitDepth,
    audioTracks: mappedAudio.length > 0 ? mappedAudio : undefined,
    subtitleTracks: mappedSubtitles.length > 0 ? mappedSubtitles : undefined,
  };
}
