/**
 * Width/height pair. Re-exported for callers that want to type a resolution
 * tuple without pulling the full `VideoInfo`.
 */
export interface Resolution {
  width: number;
  height: number;
}

/**
 * Metadata about a video. `width` and `height` are the coded size. Optional
 * fields are populated when the source carries the information.
 */
export interface VideoInfo extends Resolution {
  /** Width as rendered, after pixel aspect ratio and rotation. */
  displayWidth?: number;
  /** Height as rendered, after pixel aspect ratio and rotation. */
  displayHeight?: number;
  /** Duration in seconds. */
  duration?: number;
  /** RFC 6381 codec string, e.g. `"avc1.640028"`, `"hvc1.1.6.L150.B0"`. */
  codec?: string;
  /** Frames per second. */
  framerate?: number;
  /** Bits per second. Populated for HLS/DASH variants only. */
  bitrate?: number;
  /** Reduced display aspect ratio, e.g. `"16:9"`. Accounts for non-square pixels. */
  aspectRatio?: string;
  /** True for HDR (HLG, HDR10, Dolby Vision). Requires an explicit signal — a 10-bit profile alone does not count. */
  hdr?: boolean;
  /** Display rotation in degrees: 0, 90, 180, 270. */
  rotation?: number;
  /** Color depth: 8, 10, or 12. Best-effort for HEVC. */
  bitDepth?: number;
  /** True when DRM/encryption is detected (HLS, DASH and MP4). */
  encrypted?: boolean;
  /** Audio tracks discovered in the source. */
  audioTracks?: AudioTrack[];
  /** Subtitle tracks discovered in the source. */
  subtitleTracks?: SubtitleTrack[];
}

/** What `getVideoResolution` returns. The display size is always known. */
export interface ResolvedVideoInfo extends VideoInfo {
  displayWidth: number;
  displayHeight: number;
}

/** Internal shape returned by file parsers, used to compose `VideoInfo`. */
export interface ParsedMetadata {
  width: number;
  height: number;
  /** Set only when the container signals non-square pixels; otherwise derived from width/height. */
  aspectRatio?: string;
  duration?: number;
  codec?: string;
  framerate?: number;
  hdr: boolean;
  rotation?: number;
  bitDepth?: number;
  encrypted?: boolean;
  audioTracks?: AudioTrack[];
  subtitleTracks?: SubtitleTrack[];
}

/** A single audio track. */
export interface AudioTrack {
  /** Codec string, e.g. `"mp4a.40.2"`, `"opus"`, `"ac-3"`. */
  codec?: string;
  /** ISO 639 language code, e.g. `"en"`, `"sv"`. `"und"` is normalized away. */
  language?: string;
  /** Channel count, e.g. 2 (stereo), 6 (5.1). */
  channels?: number;
}

/** A single subtitle track (HLS/DASH manifests only). */
export interface SubtitleTrack {
  /** ISO 639 language code. */
  language?: string;
  /** Codec string, e.g. `"wvtt"` (WebVTT), `"stpp"` (TTML/IMSC). */
  codec?: string;
}

/**
 * A file path, an http(s) or file URL, or the bytes themselves. Node's `Buffer`
 * is covered by `ArrayBufferView`.
 */
export type VideoSource =
  string | URL | ArrayBuffer | ArrayBufferView | Blob | ReadableStream;

/** Options accepted by `getVideoResolution`. */
export interface GetVideoResolutionOptions {
  /**
   * Abort all network requests this many milliseconds after the call started.
   * Combines with `signal`: whichever fires first aborts.
   */
  timeout?: number;
  /**
   * AbortSignal for manual cancellation. Aborts every network request issued
   * during this call (probe, tail Range, manifest GET).
   */
  signal?: AbortSignal;
  /**
   * Replacement `fetch` implementation, e.g. for adding auth headers or
   * routing through a proxy. Used for every network request the library makes.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * For HLS/DASH manifests with multiple variants:
   * - `"highest"` (default) returns the highest-resolution variant.
   * - `"lowest"` returns the lowest-resolution variant.
   * - `"all"` returns every variant as `VideoInfo[]`.
   */
  pick?: "highest" | "lowest" | "all";
  /** @deprecated Has no effect. Manifests are recognized by their content. */
  sniff?: boolean;
}
