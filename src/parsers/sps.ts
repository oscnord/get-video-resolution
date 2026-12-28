import { BitReader } from "../utils/bit-reader";

/** What a sequence header says about the picture. */
export interface SequenceInfo {
  width: number;
  height: number;
  bitDepth: number;
  /** Sample aspect ratio, when declared. */
  sampleAspectRatio?: [number, number];
  /** ITU-T H.273 transfer characteristics, when declared. */
  transfer?: number;
  framerate?: number;
}

// Profiles whose SPS carries the chroma format, bit depth and scaling lists.
const AVC_HIGH_PROFILES = new Set([
  100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135,
]);
const CHROMA_444 = 3;

/** H.264 sequence parameter set, from its NAL header byte (ITU-T H.264 7.3.2.1). */
export function parseAvcSps(nal: Uint8Array): SequenceInfo | undefined {
  const r = new BitReader(removeEmulationPrevention(nal.subarray(1)));
  const profile = r.bits(8);
  r.skip(16); // constraint flags, level
  r.unsignedGolomb(); // seq_parameter_set_id

  let chromaFormat = 1;
  let bitDepth = 8;
  if (AVC_HIGH_PROFILES.has(profile)) {
    chromaFormat = r.unsignedGolomb();
    if (chromaFormat === CHROMA_444) r.skip(1); // separate_colour_plane_flag
    bitDepth = r.unsignedGolomb() + 8;
    r.unsignedGolomb(); // bit_depth_chroma_minus8
    r.skip(1); // qpprime_y_zero_transform_bypass_flag
    if (r.flag()) skipAvcScalingLists(r, chromaFormat === CHROMA_444 ? 12 : 8);
  }

  r.unsignedGolomb(); // log2_max_frame_num_minus4
  skipAvcPictureOrderCount(r);
  r.unsignedGolomb(); // max_num_ref_frames
  r.skip(1); // gaps_in_frame_num_value_allowed_flag

  const widthInMacroblocks = r.unsignedGolomb() + 1;
  const heightInMapUnits = r.unsignedGolomb() + 1;
  const fieldsPerMapUnit = r.flag() ? 1 : 2;
  if (fieldsPerMapUnit === 2) r.skip(1); // mb_adaptive_frame_field_flag
  r.skip(1); // direct_8x8_inference_flag

  const crop = readCropping(r, chromaFormat);
  const width = widthInMacroblocks * 16 - crop.horizontal;
  const height = (heightInMapUnits * 16 - crop.vertical) * fieldsPerMapUnit;

  const picture = r.flag() ? readVuiPicture(r) : undefined;
  // H.264 counts fields, so a frame lasts two ticks.
  const ticksPerSecond = picture && readTiming(r);

  return validate(r, {
    width,
    height,
    bitDepth,
    sampleAspectRatio: picture?.sampleAspectRatio,
    transfer: picture?.transfer,
    framerate: ticksPerSecond && ticksPerSecond / 2,
  });
}

/** Encoders insert a 3 after two zero bytes, so data never looks like a start code. */
function removeEmulationPrevention(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  let length = 0;
  let zeros = 0;
  for (const byte of data) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out[length++] = byte;
  }
  return out.subarray(0, length);
}

function skipAvcScalingLists(r: BitReader, count: number): void {
  for (let i = 0; i < count; i++) {
    if (r.flag()) skipAvcScalingList(r, i < 6 ? 16 : 64);
  }
}

function skipAvcScalingList(r: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let i = 0; i < size && next !== 0; i++) {
    next = (last + r.signedGolomb() + 256) % 256;
    last = next || last;
  }
}

function skipAvcPictureOrderCount(r: BitReader): void {
  const type = r.unsignedGolomb();
  if (type === 0) r.unsignedGolomb(); // log2_max_pic_order_cnt_lsb_minus4
  if (type !== 1) return;

  r.skip(1); // delta_pic_order_always_zero_flag
  r.signedGolomb(); // offset_for_non_ref_pic
  r.signedGolomb(); // offset_for_top_to_bottom_field
  const cycle = r.unsignedGolomb();
  for (let i = 0; i < cycle && !r.overrun; i++) r.signedGolomb();
}

/** Cropping offsets in luma samples. They are coded in chroma samples. */
function readCropping(
  r: BitReader,
  chromaFormat: number,
): { horizontal: number; vertical: number } {
  if (!r.flag()) return { horizontal: 0, vertical: 0 };
  const unitX = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
  const unitY = chromaFormat === 1 ? 2 : 1;
  const [left, right, top, bottom] = [0, 0, 0, 0].map(() => r.unsignedGolomb());
  return {
    horizontal: (left + right) * unitX,
    vertical: (top + bottom) * unitY,
  };
}

// ITU-T H.273 sample aspect ratios, by aspect_ratio_idc.
const SAMPLE_ASPECT_RATIOS: ReadonlyArray<[number, number] | undefined> = [
  undefined,
  [1, 1],
  [12, 11],
  [10, 11],
  [16, 11],
  [40, 33],
  [24, 11],
  [20, 11],
  [32, 11],
  [80, 33],
  [18, 11],
  [15, 11],
  [64, 33],
  [160, 99],
  [4, 3],
  [3, 2],
  [2, 1],
];
const EXTENDED_SAR = 255;

/** The part of the VUI that H.264 and HEVC share. */
function readVuiPicture(
  r: BitReader,
): Pick<SequenceInfo, "sampleAspectRatio" | "transfer"> {
  const sampleAspectRatio = r.flag() ? readSampleAspectRatio(r) : undefined;
  if (r.flag()) r.skip(1); // overscan_appropriate_flag
  const transfer = r.flag() ? readTransfer(r) : undefined;
  if (r.flag()) {
    r.unsignedGolomb(); // chroma_sample_loc_type_top_field
    r.unsignedGolomb(); // chroma_sample_loc_type_bottom_field
  }
  return { sampleAspectRatio, transfer };
}

function readSampleAspectRatio(r: BitReader): [number, number] | undefined {
  const index = r.bits(8);
  if (index !== EXTENDED_SAR) return SAMPLE_ASPECT_RATIOS[index];
  const horizontal = r.bits(16);
  const vertical = r.bits(16);
  return horizontal && vertical ? [horizontal, vertical] : undefined;
}

function readTransfer(r: BitReader): number | undefined {
  r.skip(4); // video_format, video_full_range_flag
  if (!r.flag()) return undefined;
  r.skip(8); // colour_primaries
  const transfer = r.bits(8);
  r.skip(8); // matrix_coeffs
  return transfer;
}

function readTiming(r: BitReader): number | undefined {
  if (!r.flag()) return undefined;
  const unitsInTick = r.bits(32);
  const timeScale = r.bits(32);
  return unitsInTick && timeScale ? timeScale / unitsInTick : undefined;
}

function validate(r: BitReader, info: SequenceInfo): SequenceInfo | undefined {
  const isPlausible =
    !r.overrun && info.width > 0 && info.height > 0 && info.bitDepth <= 16;
  return isPlausible ? info : undefined;
}
