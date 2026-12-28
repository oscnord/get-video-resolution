import { parseDash } from "./parsers/dash";
import { parseHls } from "./parsers/hls-playlist";
import { parseMedia } from "./parsers/media";
import type {
  GetVideoResolutionOptions,
  ResolvedVideoInfo,
  VideoInfo,
  VideoSource,
} from "./types";
import { withDisplaySize } from "./utils/display-size";
import type { FetchOptions } from "./utils/fetch";
import { buildSignal } from "./utils/fetch";
import type { ResolvedSource } from "./utils/source";
import { isHttpUrl, resolveSource, withoutQuery } from "./utils/source";

/**
 * Get the resolution of a video from a file path, URL, or binary data.
 *
 * `.m3u8` and `.mpd` sources are read as HLS and DASH manifests. Anything else
 * is identified by its content.
 */
export async function getVideoResolution(
  source: VideoSource,
  options: GetVideoResolutionOptions & { pick: "all" },
): Promise<ResolvedVideoInfo[]>;
export async function getVideoResolution(
  source: VideoSource,
  options?: GetVideoResolutionOptions,
): Promise<ResolvedVideoInfo>;
export async function getVideoResolution(
  source: VideoSource,
  options: GetVideoResolutionOptions = {},
): Promise<ResolvedVideoInfo | ResolvedVideoInfo[]> {
  const resolved = resolveSource(source);
  const variants = await readVariants(
    resolved,
    sharedSignal(resolved, options),
  );
  return pickVariants(variants.map(withDisplaySize), options.pick);
}

/** One signal for every request, so `timeout` covers the whole call. */
function sharedSignal(
  source: ResolvedSource,
  options: FetchOptions,
): FetchOptions {
  const isRemote = typeof source === "string" && isHttpUrl(source);
  if (!isRemote) return options;
  return { fetch: options.fetch, ...buildSignal(options) };
}

async function readVariants(
  source: ResolvedSource,
  options: FetchOptions,
): Promise<VideoInfo[]> {
  if (typeof source !== "string") return await parseMedia(source, options);

  const manifest = manifestFromExtension(source);
  if (manifest === "hls") return await parseHls(source, options);
  if (manifest === "dash") return await parseDash(source, options);
  return await parseMedia(source, options);
}

type ManifestType = "hls" | "dash";

function manifestFromExtension(source: string): ManifestType | undefined {
  const path = withoutQuery(source).toLowerCase();
  if (path.endsWith(".m3u8")) return "hls";
  if (path.endsWith(".mpd")) return "dash";
  return undefined;
}

function pickVariants(
  variants: ResolvedVideoInfo[],
  pick: GetVideoResolutionOptions["pick"],
): ResolvedVideoInfo | ResolvedVideoInfo[] {
  if (pick === "all") return variants;
  const wantHigher = pick !== "lowest";
  return variants.reduce((best, current) => {
    const cmp = compareVariants(current, best);
    if (wantHigher ? cmp > 0 : cmp < 0) return current;
    return best;
  });
}

function compareVariants(a: VideoInfo, b: VideoInfo): number {
  const areaDiff = a.width * a.height - b.width * b.height;
  if (areaDiff !== 0) return areaDiff;
  // Tie on resolution: prefer higher bitrate as the proxy for quality.
  return (a.bitrate ?? 0) - (b.bitrate ?? 0);
}
