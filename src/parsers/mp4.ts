import { MediaParseError } from "../errors";
import type { AudioTrack, ParsedMetadata, SubtitleTrack } from "../types";
import { getAspectRatio } from "../utils/aspect-ratio";
import {
  readFourCC,
  readI32BE as readI32,
  readU16BE as readU16,
  readU32BE as readU32,
  readU64BE as readU64,
} from "../utils/binary";
import { isDefiniteHdrCodec, isHdrTransfer } from "../utils/hdr";
import {
  av1Codec,
  avcCodec,
  type CodecInfo,
  dolbyVisionCodec,
  hevcCodec,
  mp4aCodec,
  vp9Codec,
} from "./codec-config";

interface Box {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

const CONTAINER_TYPES = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "mvex",
  "moof",
  "traf",
  "edts",
  "dinf",
  "sinf",
  "schi",
  "udta",
  "wave",
]);

const ENCRYPTED_ENTRIES = new Set(["encv", "enca"]);

function readBoxHeader(data: Uint8Array, offset: number): Box | null {
  if (offset + 8 > data.length) return null;

  const size32 = readU32(data, offset);
  const type = readFourCC(data, offset + 4);

  if (size32 === 1) {
    if (offset + 16 > data.length) return null;
    const size64 = readU64(data, offset + 8);
    return { type, offset, size: size64, headerSize: 16 };
  }

  if (size32 === 0) {
    return { type, offset, size: data.length - offset, headerSize: 8 };
  }

  return { type, offset, size: size32, headerSize: 8 };
}

function* iterateBoxes(
  data: Uint8Array,
  start: number,
  end: number,
): Generator<Box> {
  let pos = start;
  while (pos < end) {
    const box = readBoxHeader(data, pos);
    if (!box || box.size < 8) break;
    // A box reaching past its parent would be walked again from every ancestor.
    box.size = Math.min(box.size, end - pos);
    yield box;
    pos += box.size;
  }
}

function findBox(
  data: Uint8Array,
  start: number,
  end: number,
  type: string,
): Box | null {
  for (const box of iterateBoxes(data, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

function findBoxRecursive(
  data: Uint8Array,
  start: number,
  end: number,
  type: string,
): Box | null {
  for (const box of iterateBoxes(data, start, end)) {
    if (box.type === type) return box;
    if (CONTAINER_TYPES.has(box.type)) {
      const found = findBoxRecursive(
        data,
        box.offset + box.headerSize,
        box.offset + box.size,
        type,
      );
      if (found) return found;
    }
  }
  return null;
}

function getTrackHandler(data: Uint8Array, trak: Box): string | null {
  const trakStart = trak.offset + trak.headerSize;
  const trakEnd = trak.offset + trak.size;

  const mdia = findBox(data, trakStart, trakEnd, "mdia");
  if (!mdia) return null;

  const hdlr = findBox(
    data,
    mdia.offset + mdia.headerSize,
    mdia.offset + mdia.size,
    "hdlr",
  );
  if (!hdlr) return null;

  const handlerOffset = hdlr.offset + hdlr.headerSize + 8;
  if (handlerOffset + 4 > data.length) return null;

  return readFourCC(data, handlerOffset);
}

function parseMdhd(
  data: Uint8Array,
  box: Box,
): { timescale: number; duration?: number; language?: string } | null {
  const start = box.offset + box.headerSize;
  if (start >= data.length) return null;

  const version = data[start];

  if (version === 0) {
    if (start + 22 > data.length) return null;
    return {
      timescale: readU32(data, start + 12),
      duration: declaredDuration(readU32(data, start + 16), 0xffffffff),
      language: decodePackedLanguage(data, start + 20),
    };
  }

  if (start + 34 > data.length) return null;
  return {
    timescale: readU32(data, start + 20),
    duration: declaredDuration(
      readU64(data, start + 24),
      Number.MAX_SAFE_INTEGER, // what readU64 returns for all-ones
    ),
    language: decodePackedLanguage(data, start + 32),
  };
}

/** Zero (fragmented files) and all-ones both mean the duration is not declared. */
function declaredDuration(
  duration: number,
  unknown: number,
): number | undefined {
  return duration === 0 || duration === unknown ? undefined : duration;
}

/** Fragmented files may declare their length in `mehd`, in movie time. */
function fragmentedDuration(
  data: Uint8Array,
  moovStart: number,
  moovEnd: number,
): number | undefined {
  const mehd = findBoxRecursive(data, moovStart, moovEnd, "mehd");
  const mvhd = findBox(data, moovStart, moovEnd, "mvhd");
  // Up to the timescale, mvhd and mdhd share a layout.
  const timescale = mvhd ? parseMdhd(data, mvhd)?.timescale : undefined;
  if (!mehd || !timescale) return undefined;

  const start = mehd.offset + mehd.headerSize;
  const is64Bit = data[start] === 1;
  if (mehd.size < mehd.headerSize + (is64Bit ? 12 : 8)) return undefined;
  const duration = is64Bit
    ? declaredDuration(readU64(data, start + 4), Number.MAX_SAFE_INTEGER)
    : declaredDuration(readU32(data, start + 4), 0xffffffff);
  return duration && duration / timescale;
}

function decodePackedLanguage(
  data: Uint8Array,
  offset: number,
): string | undefined {
  const packed = readU16(data, offset);
  if (packed === 0 || packed === 0x7fff) return undefined;

  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  const lang = String.fromCharCode(c1, c2, c3);

  return lang === "und" ? undefined : lang;
}

function parseTkhdRotation(data: Uint8Array, box: Box): number | undefined {
  const start = box.offset + box.headerSize;
  if (start >= data.length) return undefined;

  const version = data[start];
  const matrixOffset = start + (version === 0 ? 40 : 52);
  if (matrixOffset + 36 > data.length) return undefined;

  const a = readI32(data, matrixOffset) / 65536;
  const b = readI32(data, matrixOffset + 4) / 65536;

  const degrees = Math.round(Math.atan2(b, a) * (180 / Math.PI));
  return degrees < 0 ? degrees + 360 : degrees;
}

function parseStts(
  data: Uint8Array,
  box: Box,
  timescale: number,
): number | undefined {
  const start = box.offset + box.headerSize;
  const end = Math.min(box.offset + box.size, data.length);
  // version(1) + flags(3) + entry_count(4)
  if (start + 8 > end) return undefined;

  const entryCount = readU32(data, start + 4);

  let samples = 0;
  let ticks = 0;
  for (let i = 0; i < entryCount; i++) {
    const entry = start + 8 + i * 8;
    if (entry + 8 > end) break;
    const count = readU32(data, entry);
    samples += count;
    ticks += count * readU32(data, entry + 4);
  }

  if (samples === 0 || ticks === 0) return undefined;

  return (samples * timescale) / ticks;
}

// The first sample entry, bounded to the stsd box. Callers must still check
// `size` before reading fields past the 8-byte box header.
function firstSampleEntry(data: Uint8Array, stsd: Box): Box | null {
  const start = stsd.offset + stsd.headerSize;
  const stsdEnd = Math.min(stsd.offset + stsd.size, data.length);
  // version(1) + flags(3) + entry_count(4) = 8 bytes, then the first entry
  if (start + 8 > stsdEnd) return null;
  if (readU32(data, start + 4) === 0) return null;

  const entry = readBoxHeader(data, start + 8);
  if (!entry || entry.size < 8 || entry.offset + entry.size > stsdEnd)
    return null;

  return entry;
}

function parseDimensions(
  data: Uint8Array,
  stsd: Box,
): { width: number; height: number; fourcc: string } | null {
  const entry = firstSampleEntry(data, stsd);
  if (!entry || entry.size < 36) return null;

  return {
    width: readU16(data, entry.offset + 32),
    height: readU16(data, entry.offset + 34),
    fourcc: entry.type,
  };
}

function parsePasp(
  data: Uint8Array,
  stsd: Box,
): { hSpacing: number; vSpacing: number } | null {
  const entry = firstSampleEntry(data, stsd);
  if (!entry || entry.size < 86) return null;

  const pasp = findBox(
    data,
    entry.offset + 86,
    entry.offset + entry.size,
    "pasp",
  );
  if (!pasp || pasp.size < 16) return null;

  const hSpacing = readU32(data, pasp.offset + pasp.headerSize);
  const vSpacing = readU32(data, pasp.offset + pasp.headerSize + 4);
  if (hSpacing === 0 || vSpacing === 0) return null;

  return { hSpacing, vSpacing };
}

function parseColr(data: Uint8Array, stsd: Box): boolean | null {
  const entryBox = firstSampleEntry(data, stsd);
  if (!entryBox || entryBox.size < 86) return null;

  // Child boxes of visual sample entry start at +86 from entry box start
  const childrenStart = entryBox.offset + 86;
  const childrenEnd = entryBox.offset + entryBox.size;

  const colr = findBox(data, childrenStart, childrenEnd, "colr");
  if (!colr) return null;

  const colrData = colr.offset + colr.headerSize;
  if (colrData + 8 > data.length) return null;

  const colrType = readFourCC(data, colrData);
  if (colrType !== "nclx") return null;

  return isHdrTransfer(readU16(data, colrData + 6));
}

/** Dolby Vision with a compatible base layer keeps the plain HEVC entry name. */
function hasDolbyVisionConfig(data: Uint8Array, stsd: Box): boolean {
  const entry = firstSampleEntry(data, stsd);
  if (!entry) return false;
  const end = entry.offset + entry.size;
  return ["dvcC", "dvvC"].some((type) =>
    findBox(data, entry.offset + 86, end, type),
  );
}

const boxBody = (data: Uint8Array, box: Box): Uint8Array =>
  data.subarray(box.offset + box.headerSize, box.offset + box.size);

/** Encryption renames the sample entry and keeps the real format in `frma`. */
function originalFormat(
  data: Uint8Array,
  entry: Box,
  childrenStart: number,
): string {
  if (!ENCRYPTED_ENTRIES.has(entry.type)) return entry.type;
  const end = entry.offset + entry.size;
  const frma = findBoxRecursive(data, childrenStart, end, "frma");
  return frma && frma.size >= 12
    ? readFourCC(data, frma.offset + frma.headerSize)
    : entry.type;
}

function isEncryptedTrak(data: Uint8Array, trak: Box): boolean {
  const start = trak.offset + trak.headerSize;
  const stsd = findBoxRecursive(data, start, trak.offset + trak.size, "stsd");
  const entry = stsd ? firstSampleEntry(data, stsd) : null;
  return entry !== null && ENCRYPTED_ENTRIES.has(entry.type);
}

function parseCodecInfo(data: Uint8Array, stsd: Box): CodecInfo {
  const entryBox = firstSampleEntry(data, stsd);
  if (!entryBox || entryBox.size < 86) return { codec: "unknown" };

  const childrenStart = entryBox.offset + 86;
  const childrenEnd = entryBox.offset + entryBox.size;
  const fourcc = originalFormat(data, entryBox, childrenStart);
  const config = (type: string): Uint8Array | undefined => {
    const box = findBox(data, childrenStart, childrenEnd, type);
    return box ? boxBody(data, box) : undefined;
  };

  switch (fourcc) {
    case "avc1":
    case "avc3":
      return avcCodec(fourcc, config("avcC"));
    case "hvc1":
    case "hev1":
      return hevcCodec(fourcc, config("hvcC"));
    case "dvh1":
    case "dvhe":
      return dolbyVisionCodec(
        fourcc,
        config("dvcC") ?? config("dvvC"),
        config("hvcC"),
      );
    case "av01":
      return av1Codec(config("av1C"));
    case "vp09":
      return vp9Codec(config("vpcC"));
    default:
      return { codec: fourcc };
  }
}

// QuickTime versions 1 and 2 extend the sound entry before its child boxes.
// Version 2 states its own size.
function audioChildrenStart(
  data: Uint8Array,
  entry: Box,
  version: number,
): number {
  if (version === 2) return entry.offset + readU32(data, entry.offset + 36);
  return entry.offset + (version === 1 ? 52 : 36);
}

function parseAudioCodec(
  data: Uint8Array,
  entry: Box,
  version: number,
): string {
  const start = audioChildrenStart(data, entry, version);
  const format = originalFormat(data, entry, start);
  if (format !== "mp4a") return format;

  const end = entry.offset + entry.size;
  const esds = findBoxRecursive(data, start, end, "esds");
  return mp4aCodec(esds ? boxBody(data, esds) : undefined);
}

function parseAudioSampleEntry(
  data: Uint8Array,
  stsd: Box,
): { codec: string; channels: number } | null {
  const entryBox = firstSampleEntry(data, stsd);
  if (!entryBox) return null;

  // Audio sample entry layout:
  //   +0..7   box header (size + fourcc)
  //   +8..13  6 reserved
  //   +14..15 data_reference_index
  //   +16..17 version (QuickTime sound sample description; 0 in ISO BMFF)
  //
  // For version 0/1 the channelcount lives at body+16 (= entry+24) as a 16-bit
  // BE int. For QuickTime v2 that field is a sentinel (always 3), and the real
  // channel count is a 32-bit BE int at body+40 (= entry+48).
  if (entryBox.size < 18) return null;
  //
  // An stsd of version 1 marks the ISO layout, where the entry's own version 1
  // does not add the QuickTime fields.
  const isoEntry = data[stsd.offset + stsd.headerSize] === 1;
  const version = isoEntry ? 0 : readU16(data, entryBox.offset + 16);

  if (version === 2) {
    if (entryBox.size < 52) return null;
    return {
      codec: parseAudioCodec(data, entryBox, version),
      channels: readU32(data, entryBox.offset + 48),
    };
  }

  if (entryBox.size < 26) return null;
  return {
    codec: parseAudioCodec(data, entryBox, version),
    channels: readU16(data, entryBox.offset + 24),
  };
}

function parseAudioTrak(data: Uint8Array, trak: Box): AudioTrack {
  const trakStart = trak.offset + trak.headerSize;
  const trakEnd = trak.offset + trak.size;

  const stsd = findBoxRecursive(data, trakStart, trakEnd, "stsd");
  const mdhd = findBoxRecursive(data, trakStart, trakEnd, "mdhd");

  const mdhdInfo = mdhd ? parseMdhd(data, mdhd) : null;
  const audio = stsd ? parseAudioSampleEntry(data, stsd) : null;

  return {
    codec: audio?.codec,
    language: mdhdInfo?.language,
    channels: audio?.channels,
  };
}

function parseSubtitleEntryCodec(
  data: Uint8Array,
  stsd: Box,
): string | undefined {
  return firstSampleEntry(data, stsd)?.type;
}

function parseSubtitleTrak(data: Uint8Array, trak: Box): SubtitleTrack {
  const trakStart = trak.offset + trak.headerSize;
  const trakEnd = trak.offset + trak.size;
  const stsd = findBoxRecursive(data, trakStart, trakEnd, "stsd");
  const mdhd = findBoxRecursive(data, trakStart, trakEnd, "mdhd");
  const mdhdInfo = mdhd ? parseMdhd(data, mdhd) : null;
  return {
    codec: stsd ? parseSubtitleEntryCodec(data, stsd) : undefined,
    language: mdhdInfo?.language,
  };
}

export function parseMP4(data: Uint8Array): ParsedMetadata {
  const moov = findBox(data, 0, data.length, "moov");
  if (!moov) {
    throw new MediaParseError("No moov box found — not a valid MP4 file", {
      context: { format: "mp4", reason: "no-moov" },
    });
  }

  const moovStart = moov.offset + moov.headerSize;
  const moovEnd = moov.offset + moov.size;

  const videoTraks: Box[] = [];
  const audioTraks: Box[] = [];
  const subtitleTraks: Box[] = [];
  for (const box of iterateBoxes(data, moovStart, moovEnd)) {
    if (box.type !== "trak") continue;
    const handler = getTrackHandler(data, box);
    if (handler === "vide") videoTraks.push(box);
    else if (handler === "soun") audioTraks.push(box);
    else if (handler === "subt" || handler === "text" || handler === "sbtl")
      subtitleTraks.push(box);
  }
  const [videoTrak] = videoTraks;
  if (!videoTrak) {
    throw new MediaParseError("No video track found in MP4 file", {
      context: { format: "mp4", reason: "no-video-track" },
    });
  }

  const trakStart = videoTrak.offset + videoTrak.headerSize;
  const trakEnd = videoTrak.offset + videoTrak.size;

  const mdhd = findBoxRecursive(data, trakStart, trakEnd, "mdhd");
  const timing = mdhd ? parseMdhd(data, mdhd) : null;
  const duration =
    timing?.duration && timing.timescale > 0
      ? timing.duration / timing.timescale
      : fragmentedDuration(data, moovStart, moovEnd);

  const stsd = findBoxRecursive(data, trakStart, trakEnd, "stsd");
  if (!stsd) {
    throw new MediaParseError(
      "No sample description (stsd) found in video track",
      { context: { format: "mp4", reason: "no-sample-description" } },
    );
  }

  const dims = parseDimensions(data, stsd);
  if (!dims) {
    throw new MediaParseError("Could not read video dimensions from stsd", {
      context: { format: "mp4", reason: "no-dimensions" },
    });
  }

  const stts = findBoxRecursive(data, trakStart, trakEnd, "stts");
  const framerate =
    stts && timing ? parseStts(data, stts, timing.timescale) : undefined;

  const codecInfo = parseCodecInfo(data, stsd);
  const codec = codecInfo.codec === "unknown" ? undefined : codecInfo.codec;
  const bitDepth = codecInfo.bitDepth;

  // colr box is the authoritative HDR signal (PQ/HLG transfer characteristics).
  // When colr is missing, only fall back to codec strings that unambiguously
  // indicate HDR (Dolby Vision). Probable-but-ambiguous patterns like Main 10
  // are NOT used here, so SDR Main 10 sources don't get falsely flagged.
  const colrHdr = parseColr(data, stsd);
  const hdr =
    colrHdr || isDefiniteHdrCodec(codec) || hasDolbyVisionConfig(data, stsd);

  const tkhd = findBox(data, trakStart, trakEnd, "tkhd");
  const rotation = tkhd ? parseTkhdRotation(data, tkhd) : undefined;

  const audioTracks = audioTraks.map((t) => parseAudioTrak(data, t));
  const subtitleTracks = subtitleTraks.map((t) => parseSubtitleTrak(data, t));

  const encrypted = [...videoTraks, ...audioTraks].some((t) =>
    isEncryptedTrak(data, t),
  );

  const pasp = parsePasp(data, stsd);

  return {
    width: dims.width,
    height: dims.height,
    aspectRatio: pasp
      ? getAspectRatio(dims.width * pasp.hSpacing, dims.height * pasp.vSpacing)
      : undefined,
    duration,
    codec,
    framerate: framerate ? Math.round(framerate * 1000) / 1000 : undefined,
    hdr,
    rotation,
    bitDepth,
    encrypted: encrypted || undefined,
    audioTracks: audioTracks.length > 0 ? audioTracks : undefined,
    subtitleTracks: subtitleTracks.length > 0 ? subtitleTracks : undefined,
  };
}
