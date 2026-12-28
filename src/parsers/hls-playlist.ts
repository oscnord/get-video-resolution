import { ManifestParseError, MediaParseError } from "../errors";
import type { Resolution, VideoInfo } from "../types";
import type { FetchOptions, Playlist } from "../utils/fetch";
import { loadPlaylist, MANIFEST_SIZE_CAP } from "../utils/fetch";
import type { ByteRange } from "../utils/range-reader";
import { isHttpUrl } from "../utils/source";
import { parseHeader } from "./file";
import type { RawVariant } from "./hls";
import {
  describeVariants,
  extractAudioTracks,
  extractRawVariants,
  isEncrypted,
} from "./hls";
import { isAudioCodec, parseAttrs, splitCodecs } from "./hls-helpers";

// Each variant costs two requests. Real playlists have about ten.
const MAX_OPENED_VARIANTS = 16;

export async function parseHls(
  source: string,
  options: FetchOptions,
): Promise<VideoInfo[]> {
  return await parsePlaylist(await loadPlaylist(source, options), options);
}

/** Parses a playlist, opening its media only when no resolution is declared. */
export async function parsePlaylist(
  playlist: Playlist,
  options: FetchOptions,
): Promise<VideoInfo[]> {
  const variants = extractRawVariants(playlist.content);
  const declared = variants.filter(hasSize);
  if (declared.length > 0) return describeVariants(playlist.content, declared);
  try {
    return variants.length > 0
      ? await openVariants(playlist, variants, options)
      : [await openMedia(playlist, options)];
  } catch (error) {
    if (!(error instanceof MediaParseError)) throw error;
    throw failure(
      `its media cannot be read: ${error.message}`,
      playlist,
      error,
    );
  }
}

function hasSize(variant: RawVariant): variant is RawVariant & Resolution {
  return variant.width !== undefined && variant.height !== undefined;
}

async function openVariants(
  master: Playlist,
  variants: RawVariant[],
  options: FetchOptions,
): Promise<VideoInfo[]> {
  const candidates = variants.filter((v) => !isAudioOnly(v));
  // Variants that differ only in audio group share a playlist.
  const urls = await Promise.all(
    candidates.map((v) => resolveReference(v.uri, master, MANIFEST_SIZE_CAP)),
  );
  const distinct = [...new Set(urls)];
  if (distinct.length > MAX_OPENED_VARIANTS) {
    throw failure(`${distinct.length} variants are too many to open`, master);
  }

  const opened = await Promise.all(
    distinct.map((url) => openVariant(url, options)),
  );
  const media = new Map(distinct.map((url, i) => [url, opened[i]]));
  const videos = candidates.flatMap((variant, i) => {
    const info = media.get(urls[i]);
    return info ? [{ variant, info }] : [];
  });
  if (videos.length === 0) {
    throw failure("none of its variants has video", master);
  }

  const { content } = master;
  const hasRenditions = extractAudioTracks(content).length > 0;
  const sized = videos.map(({ variant, info }) => ({
    ...variant,
    width: info.width,
    height: info.height,
  }));
  return describeVariants(content, sized).map((declared, i) =>
    combine(declared, videos[i].info, videos[i].variant, hasRenditions),
  );
}

function isAudioOnly(variant: RawVariant): boolean {
  const codecs = splitCodecs(variant.codecs);
  return codecs.length > 0 && codecs.every(isAudioCodec);
}

/** Undefined for media without video, such as an audio-only variant. */
async function openVariant(
  url: string,
  options: FetchOptions,
): Promise<VideoInfo | undefined> {
  const playlist = await loadPlaylist(url, options);
  try {
    return await openMedia(playlist, options);
  } catch (error) {
    if (isWithoutVideo(error)) return undefined;
    throw error;
  }
}

function isWithoutVideo(error: unknown): boolean {
  return (
    error instanceof MediaParseError &&
    error.context?.reason === "no-video-track"
  );
}

/** Media says most, but only the master names its renditions and bitrates. */
function combine(
  declared: VideoInfo,
  info: VideoInfo,
  { videoRange }: RawVariant,
  hasRenditions: boolean,
): VideoInfo {
  return {
    ...info,
    bitrate: declared.bitrate,
    framerate: info.framerate ?? declared.framerate,
    hdr: videoRange ?? info.hdr,
    encrypted: declared.encrypted ?? info.encrypted,
    audioTracks: hasRenditions
      ? declared.audioTracks
      : (info.audioTracks ?? declared.audioTracks),
    subtitleTracks: declared.subtitleTracks ?? info.subtitleTracks,
  };
}

/** Reads the header of a media playlist's first segment. */
async function openMedia(
  playlist: Playlist,
  options: FetchOptions,
): Promise<VideoInfo> {
  const header = findHeader(playlist);
  if (header.isUnreadable) {
    throw failure("its segments are encrypted (AES-128)", playlist);
  }
  const url = await resolveReference(header.uri, playlist);
  const info = await parseHeader(url, options, header.range);
  return {
    ...info,
    duration: playlistDuration(playlist.content),
    encrypted: isEncrypted(playlist.content) || info.encrypted,
  };
}

interface Header {
  uri: string;
  range?: ByteRange;
  isUnreadable: boolean;
}

/** The initialization section, or the first segment when there is none. */
function findHeader(playlist: Playlist): Header {
  // Without this check, any line of any text would pass for a segment.
  if (!playlist.content.trimStart().startsWith("#EXTM3U"))
    throw failure("it is not a playlist", playlist);

  let isUnreadable = false;
  let range: ByteRange | undefined;
  let map: Header | undefined;
  for (const line of playlist.content.split(/\r?\n/)) {
    const uri = segmentUri(line);
    if (uri) return map ?? { uri, range, isUnreadable };

    const [, tag, value] = /^#(EXT-X-[A-Z-]+):(.*)/.exec(line) ?? [];
    if (tag === "EXT-X-KEY")
      isUnreadable = parseAttrs(value).get("METHOD") === "AES-128";
    if (tag === "EXT-X-BYTERANGE") range = parseByteRange(value);
    if (tag === "EXT-X-MAP") map = parseMap(value, isUnreadable);
  }
  throw failure("it lists no media", playlist);
}

function parseMap(value: string, isUnreadable: boolean): Header | undefined {
  const attrs = parseAttrs(value);
  const uri = attrs.get("URI");
  const range = parseByteRange(attrs.get("BYTERANGE"));
  return uri ? { uri, range, isUnreadable } : undefined;
}

function segmentUri(line: string): string | undefined {
  const uri = line.trim();
  return uri.startsWith("#") ? undefined : uri;
}

/** `<length>[@<offset>]` */
function parseByteRange(value: string | undefined): ByteRange | undefined {
  const [, length, start] = /^(\d+)(?:@(\d+))?/.exec(value?.trim() ?? "") ?? [];
  if (!length) return undefined;
  return { start: Number(start ?? 0), length: Number(length) };
}

/** A playlist without an end tag is live, so its length is not known. */
function playlistDuration(content: string): number | undefined {
  if (!/^#EXT-X-ENDLIST\s*$/m.test(content)) return undefined;
  let total = 0;
  for (const [, seconds] of content.matchAll(/^#EXTINF:\s*([\d.]+)/gm))
    total += Number(seconds) || 0;
  return total > 0 ? Math.round(total * 1000) / 1000 : undefined;
}

/**
 * A playlist only leads to its own kind of source: from the web to the web, and
 * from disk to disk. An untrusted one can then neither read local files nor
 * reach into a private network.
 */
async function resolveReference(
  uri: string,
  playlist: Playlist,
  maxSize = Number.POSITIVE_INFINITY,
): Promise<string> {
  const base = playlist.url ? await toUrl(playlist.url) : undefined;
  const target = base && joinUrl(uri, base);
  if (!base || !target || !isSameKind(base, target)) {
    throw failure(`"${uri}" cannot be opened from it`, playlist);
  }
  if (target.protocol === "file:") await requireFile(target, playlist, maxSize);
  return target.href;
}

/** A pipe or device could block forever. */
async function requireFile(
  target: URL,
  playlist: Playlist,
  maxSize: number,
): Promise<void> {
  const { stat } = await import("node:fs/promises");
  const stats = await stat(target).catch((error) => {
    throw failure(`"${target.pathname}" is missing`, playlist, error);
  });
  if (!stats.isFile())
    throw failure(`"${target.pathname}" is not a file`, playlist);
  if (stats.size > maxSize)
    throw failure(`"${target.pathname}" is too large`, playlist);
}

function joinUrl(uri: string, base: URL): URL | undefined {
  try {
    return new URL(uri, base);
  } catch {
    return undefined;
  }
}

function isSameKind(base: URL, target: URL): boolean {
  if (isHttpUrl(base.href)) return isHttpUrl(target.href);
  // A file URL with a host is a network share.
  return target.protocol === "file:" && target.host === base.host;
}

async function toUrl(source: string): Promise<URL> {
  if (/^(https?|file):/i.test(source)) return new URL(source);
  const { pathToFileURL } = await import("node:url");
  return pathToFileURL(source);
}

function failure(
  reason: string,
  playlist: Playlist,
  cause?: unknown,
): ManifestParseError {
  return new ManifestParseError(
    `No RESOLUTION found in HLS manifest, and ${reason}`,
    { cause, context: { format: "hls", source: playlist.url } },
  );
}
