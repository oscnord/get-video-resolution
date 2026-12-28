import {
  ManifestParseError,
  MediaParseError,
  NetworkError,
  UnsupportedSourceError,
  VideoResolutionError,
} from "./errors";
import { getVideoResolution } from "./resolver";

export type {
  AudioTrack,
  GetVideoResolutionOptions,
  Resolution,
  ResolvedVideoInfo,
  SubtitleTrack,
  VideoInfo,
  VideoSource,
} from "./types";
export {
  getVideoResolution,
  ManifestParseError,
  MediaParseError,
  NetworkError,
  UnsupportedSourceError,
  VideoResolutionError,
};
