import { readU16BE, readU32BE } from "../utils/binary";
import { parseAvcSps } from "./sps";

export interface CodecInfo {
  codec: string;
  bitDepth?: number;
}

// Matroska muxers sometimes store a raw bitstream where the record belongs, so
// each builder checks the leading bytes before trusting the rest.

const hex = (n: number): string => n.toString(16).padStart(2, "0");
const decimal = (n: number): string => n.toString().padStart(2, "0");

// High 10, High 4:2:2, High 4:4:4 Predictive, CAVLC 4:4:4 Intra. Every other
// H.264 profile is 8-bit by definition.
const HIGH_BIT_DEPTH_AVC_PROFILES = new Set([110, 122, 244, 44]);

/** AVCDecoderConfigurationRecord: the MP4 `avcC` body and Matroska CodecPrivate. */
export function avcCodec(fourcc: string, config?: Uint8Array): CodecInfo {
  if (!config || config.length < 4 || config[0] !== 1) return { codec: fourcc };
  return {
    codec: `${fourcc}.${hex(config[1])}${hex(config[2])}${hex(config[3])}`,
    bitDepth: avcBitDepth(config),
  };
}

function avcBitDepth(config: Uint8Array): number | undefined {
  if (!HIGH_BIT_DEPTH_AVC_PROFILES.has(config[1])) return 8;

  // The depth sits behind the SPS and PPS lists: chroma_format, then luma depth.
  const ppsList = skipParameterSets(config, 6, config[5] & 0x1f);
  const extension = skipParameterSets(config, ppsList + 1, config[ppsList]);
  if (extension + 1 >= config.length) return firstSpsBitDepth(config);
  return (config[extension + 1] & 0x07) + 8;
}

/** Older muxers end the record after the PPS list. */
function firstSpsBitDepth(config: Uint8Array): number | undefined {
  const end = 8 + readU16BE(config, 6);
  if ((config[5] & 0x1f) === 0 || end > config.length) return undefined;
  return parseAvcSps(config.subarray(8, end))?.bitDepth;
}

function skipParameterSets(
  config: Uint8Array,
  start: number,
  count: number,
): number {
  let pos = start;
  for (let i = 0; i < count && pos < config.length; i++) {
    pos += 2 + readU16BE(config, pos);
  }
  return pos;
}

/** HEVCDecoderConfigurationRecord: the MP4 `hvcC` body and Matroska CodecPrivate. */
export function hevcCodec(fourcc: string, config?: Uint8Array): CodecInfo {
  const profileIdc = config ? config[1] & 0x1f : 0;
  if (!config || config.length < 13 || profileIdc === 0)
    return { codec: fourcc };

  const profileSpace = config[1] >> 6;
  const spaceChar =
    profileSpace === 0 ? "" : String.fromCharCode(0x40 + profileSpace);
  const tierChar = config[1] & 0x20 ? "H" : "L";
  const compatibility = reverseBits32(readU32BE(config, 2));

  const constraints = Array.from(config.subarray(6, 12));
  while (constraints.at(-1) === 0) constraints.pop();

  return {
    codec: [
      fourcc,
      `${spaceChar}${profileIdc}`,
      compatibility.toString(16).toUpperCase(),
      `${tierChar}${config[12]}`,
      ...constraints.map((b) => b.toString(16).toUpperCase()),
    ].join("."),
    bitDepth: hevcBitDepth(config, profileIdc),
  };
}

function hevcBitDepth(config: Uint8Array, profileIdc: number): number {
  if (config.length >= 18) return (config[17] & 0x07) + 8;
  return profileIdc === 2 ? 10 : 8;
}

function reverseBits32(n: number): number {
  let result = 0;
  for (let i = 0; i < 32; i++) {
    result = (result << 1) | (n & 1);
    n >>>= 1;
  }
  return result >>> 0;
}

/** `dvcC`/`dvvC` name the Dolby Vision profile; the bit depth is in the base layer. */
export function dolbyVisionCodec(
  fourcc: string,
  config?: Uint8Array,
  baseLayer?: Uint8Array,
): CodecInfo {
  const { bitDepth } = hevcCodec(fourcc, baseLayer);
  if (!config || config.length < 4) return { codec: fourcc, bitDepth };

  const profile = config[2] >> 1;
  const level = ((config[2] & 0x01) << 5) | (config[3] >> 3);
  return { codec: `${fourcc}.${decimal(profile)}.${decimal(level)}`, bitDepth };
}

const AV1_MARKER_AND_VERSION = 0x81;

/** AV1CodecConfigurationRecord: the MP4 `av1C` body and Matroska CodecPrivate. */
export function av1Codec(config?: Uint8Array): CodecInfo {
  if (!config || config.length < 4 || config[0] !== AV1_MARKER_AND_VERSION)
    return { codec: "av01" };

  const profile = config[1] >> 5;
  const level = config[1] & 0x1f;
  const tier = config[2] & 0x80 ? "H" : "M";
  const highBitDepth = config[2] & 0x40 ? 10 : 8;
  const bitDepth = highBitDepth === 10 && config[2] & 0x20 ? 12 : highBitDepth;

  return {
    codec: `av01.${profile}.${decimal(level)}${tier}.${decimal(bitDepth)}`,
    bitDepth,
  };
}

/** VPCodecConfigurationRecord: the MP4 `vpcC` body, after its version and flags. */
export function vp9Codec(config?: Uint8Array): CodecInfo {
  if (!config || config.length < 7) return { codec: "vp09" };
  return vp9CodecInfo(config[4], config[5], config[6] >> 4);
}

const VP9_PROFILE = 1;
const VP9_LEVEL = 2;
const VP9_BIT_DEPTH = 3;

/** WebM stores VP9 configuration as optional (id, length, value) triplets. */
export function vp9CodecFromFeatures(features?: Uint8Array): CodecInfo {
  const values = new Map<number, number>();
  for (let pos = 0; features && pos + 2 < features.length; ) {
    values.set(features[pos], features[pos + 2]);
    pos += 2 + features[pos + 1];
  }

  return vp9CodecInfo(
    values.get(VP9_PROFILE),
    values.get(VP9_LEVEL),
    values.get(VP9_BIT_DEPTH),
  );
}

function vp9CodecInfo(
  profile: number | undefined,
  level: number | undefined,
  declaredDepth: number | undefined,
): CodecInfo {
  const bitDepth = vp9BitDepth(profile, declaredDepth);
  if (profile === undefined || !level || !bitDepth)
    return { codec: "vp09", bitDepth };
  return {
    codec: `vp09.${decimal(profile)}.${decimal(level)}.${decimal(bitDepth)}`,
    bitDepth,
  };
}

function vp9BitDepth(
  profile: number | undefined,
  declared: number | undefined,
): number | undefined {
  if (declared === 8 || declared === 10 || declared === 12) return declared;
  // Profiles 0 and 1 are 8-bit only, so WebM may leave the depth out.
  const impliesEightBit = declared === undefined && (profile ?? 2) < 2;
  return impliesEightBit ? 8 : undefined;
}

/** AudioSpecificConfig: the innermost `esds` payload and Matroska CodecPrivate. */
export function aacCodec(config: Uint8Array): string {
  return `mp4a.40.${audioObjectType(config)}`;
}

function audioObjectType(config: Uint8Array): number {
  const objectType = config[0] >> 3;
  if (objectType !== 31) return objectType;
  return 32 + (((config[0] & 0x07) << 3) | (config[1] >> 5));
}

// Main, LC, SSR, LTP, SBR, Scalable, the error resilient variants, PS, ELD, USAC.
const AAC_OBJECT_TYPES = new Set([
  1, 2, 3, 4, 5, 6, 17, 19, 20, 23, 29, 39, 42,
]);

export function isAacConfig(config: Uint8Array): boolean {
  return config.length >= 2 && AAC_OBJECT_TYPES.has(audioObjectType(config));
}

const ES_DESCRIPTOR = 0x03;
const DECODER_CONFIG_DESCRIPTOR = 0x04;
const DECODER_SPECIFIC_INFO = 0x05;
const OBJECT_TYPE_MPEG4_AUDIO = 0x40;

/** Codec string for an `mp4a` sample entry, from the body of its `esds` box. */
export function mp4aCodec(esds?: Uint8Array): string {
  if (!esds) return "mp4a";

  const es = readDescriptor(esds, 4);
  if (es.tag !== ES_DESCRIPTOR) return "mp4a";

  const flags = esds[es.start + 2];
  let pos = es.start + 3;
  if (flags & 0x80) pos += 2;
  if (flags & 0x40) pos += 1 + esds[pos];
  if (flags & 0x20) pos += 2;

  const decoder = readDescriptor(esds, pos);
  const objectType = esds[decoder.start];
  if (decoder.tag !== DECODER_CONFIG_DESCRIPTOR || !objectType) return "mp4a";
  if (objectType !== OBJECT_TYPE_MPEG4_AUDIO)
    return `mp4a.${hex(objectType).toUpperCase()}`;

  const specific = readDescriptor(esds, decoder.start + 13);
  const config = esds.subarray(specific.start, specific.end);
  if (specific.tag !== DECODER_SPECIFIC_INFO || config.length === 0)
    return "mp4a.40";
  return aacCodec(config);
}

function readDescriptor(
  data: Uint8Array,
  offset: number,
): { tag: number; start: number; end: number } {
  let pos = offset + 1;
  let size = data[pos] & 0x7f;
  // The size is 1-4 bytes, with the top bit set on every byte but the last.
  while (pos < offset + 4 && data[pos] & 0x80) {
    pos++;
    size = size * 128 + (data[pos] & 0x7f);
  }
  return { tag: data[offset], start: pos + 1, end: pos + 1 + size };
}
