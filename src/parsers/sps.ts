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
  /** False when `framerate` is only the clock that pictures are timed with. */
  hasFixedRate?: boolean;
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
    hasFixedRate: ticksPerSecond !== undefined && r.flag(),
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

/** HEVC sequence parameter set, from its NAL header (ITU-T H.265 7.3.2.2). */
export function parseHevcSps(nal: Uint8Array): SequenceInfo | undefined {
  const r = new BitReader(removeEmulationPrevention(nal.subarray(2)));
  r.skip(4); // sps_video_parameter_set_id
  const maxSubLayers = r.bits(3); // sps_max_sub_layers_minus1
  r.skip(1); // sps_temporal_id_nesting_flag
  skipProfileTierLevel(r, maxSubLayers);
  r.unsignedGolomb(); // sps_seq_parameter_set_id

  const chromaFormat = r.unsignedGolomb();
  if (chromaFormat === CHROMA_444) r.skip(1); // separate_colour_plane_flag
  const codedWidth = r.unsignedGolomb();
  const codedHeight = r.unsignedGolomb();
  const crop = readCropping(r, chromaFormat);
  const bitDepth = r.unsignedGolomb() + 8;
  r.unsignedGolomb(); // bit_depth_chroma_minus8

  skipHevcCodingTools(r, maxSubLayers);
  const picture = r.flag() ? readVuiPicture(r) : undefined;
  if (picture) {
    r.skip(3); // neutral_chroma, field_seq, frame_field_info flags
    if (r.flag()) skipGolombs(r, 4); // default display window
  }

  return validate(r, {
    width: codedWidth - crop.horizontal,
    height: codedHeight - crop.vertical,
    bitDepth,
    sampleAspectRatio: picture?.sampleAspectRatio,
    transfer: picture?.transfer,
    framerate: picture && readTiming(r),
  });
}

/**
 * The 12 bytes from general_profile_space to general_level_idc. `hvcC` stores
 * the same bytes after its version.
 */
export function hevcProfileTierLevel(nal: Uint8Array): Uint8Array {
  return removeEmulationPrevention(nal.subarray(2)).subarray(1, 13);
}

function skipGolombs(r: BitReader, count: number): void {
  for (let i = 0; i < count; i++) r.unsignedGolomb();
}

function skipProfileTierLevel(r: BitReader, maxSubLayers: number): void {
  r.skip(96); // general profile, tier and level
  const present: Array<[boolean, boolean]> = [];
  for (let i = 0; i < maxSubLayers; i++) present.push([r.flag(), r.flag()]);
  if (maxSubLayers > 0) r.skip((8 - maxSubLayers) * 2); // reserved_zero_2bits
  for (const [hasProfile, hasLevel] of present)
    r.skip((hasProfile ? 88 : 0) + (hasLevel ? 8 : 0));
}

/** Everything between the bit depth and the VUI. None of it describes the picture. */
function skipHevcCodingTools(r: BitReader, maxSubLayers: number): void {
  const pictureOrderBits = r.unsignedGolomb() + 4;
  const orderedLayers = r.flag() ? maxSubLayers + 1 : 1;
  skipGolombs(r, orderedLayers * 3);
  skipGolombs(r, 6); // block sizes and transform hierarchy
  if (r.flag() && r.flag()) skipHevcScalingLists(r);
  r.skip(2); // amp_enabled_flag, sample_adaptive_offset_enabled_flag
  if (r.flag()) {
    r.skip(8); // pcm bit depths
    skipGolombs(r, 2);
    r.skip(1); // pcm_loop_filter_disabled_flag
  }
  skipShortTermReferenceSets(r);
  if (r.flag()) {
    const longTermPictures = r.unsignedGolomb();
    if (longTermPictures <= 32)
      r.skip(longTermPictures * (pictureOrderBits + 1));
  }
  r.skip(2); // temporal_mvp, strong_intra_smoothing flags
}

function skipHevcScalingLists(r: BitReader): void {
  for (let size = 0; size < 4; size++) {
    const matrices = size === 3 ? 2 : 6;
    for (let matrix = 0; matrix < matrices; matrix++)
      skipHevcScalingList(r, size);
  }
}

function skipHevcScalingList(r: BitReader, size: number): void {
  const isExplicit = r.flag();
  if (!isExplicit) {
    r.unsignedGolomb(); // scaling_list_pred_matrix_id_delta
    return;
  }
  if (size > 1) r.signedGolomb(); // scaling_list_dc_coef_minus8
  skipGolombs(r, Math.min(64, 16 << (size * 2)));
}

// The specification allows 64 sets of at most 16 pictures.
const MAX_REFERENCE_SETS = 64;
const MAX_REFERENCE_PICTURES = 16;

function skipShortTermReferenceSets(r: BitReader): void {
  const sets = Math.min(r.unsignedGolomb(), MAX_REFERENCE_SETS);
  let deltas: number[] = [];
  for (let i = 0; i < sets && !r.overrun; i++) {
    const isPredicted = i > 0 && r.flag();
    deltas = isPredicted
      ? readPredictedReferenceSet(r, deltas)
      : readExplicitReferenceSet(r);
  }
}

/** Distances to the reference pictures: earlier ones first, nearest first. */
function readExplicitReferenceSet(r: BitReader): number[] {
  const earlier = r.unsignedGolomb();
  const later = r.unsignedGolomb();
  return [...readDistances(r, earlier, -1), ...readDistances(r, later, 1)];
}

function readDistances(r: BitReader, count: number, sign: number): number[] {
  const distances: number[] = [];
  let distance = 0;
  for (let i = 0; i < Math.min(count, MAX_REFERENCE_PICTURES); i++) {
    distance += sign * (r.unsignedGolomb() + 1);
    r.skip(1); // used_by_curr_pic_flag
    distances.push(distance);
  }
  return distances;
}

/** Shifts the previous set, keeping the pictures that are flagged. */
function readPredictedReferenceSet(r: BitReader, previous: number[]): number[] {
  const sign = r.flag() ? -1 : 1;
  const shift = sign * (r.unsignedGolomb() + 1);
  const shifted = [...previous, 0].flatMap((distance) => {
    const isKept = r.flag() || r.flag(); // used_by_curr_pic, use_delta flags
    return isKept ? [distance + shift] : [];
  });
  return [
    ...shifted.filter((d) => d < 0).sort((a, b) => b - a),
    ...shifted.filter((d) => d > 0).sort((a, b) => a - b),
  ];
}
