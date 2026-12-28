import { ManifestParseError } from "../errors";
import type { VideoInfo } from "../types";
import type { FetchOptions } from "../utils/fetch";
import { loadManifest } from "../utils/fetch";
import type { RangeReader } from "../utils/range-reader";
import { PROBE_SIZE } from "../utils/range-reader";
import type { ResolvedSource } from "../utils/source";
import { parseDashManifest } from "./dash";
import { parseContainer, withProbe } from "./file";
import { parseHlsManifest } from "./hls";

/** Parses a source whose name says nothing: a media file, or a manifest. */
export async function parseMedia(
  source: ResolvedSource,
  options: FetchOptions,
): Promise<VideoInfo[]> {
  return await withProbe(source, options, async (reader, probe) => {
    const manifest = detectManifest(probe);
    if (!manifest) return [await parseContainer(reader, probe)];

    const content = await readManifest(source, options, reader, probe);
    const name = typeof source === "string" ? source : undefined;
    return manifest === "hls"
      ? parseHlsManifest(content, name)
      : parseDashManifest(content, name);
  });
}

function detectManifest(probe: Uint8Array): "hls" | "dash" | undefined {
  const head = decode(probe.subarray(0, 1024)).trimStart();
  if (head.startsWith("#EXTM3U")) return "hls";
  if (head.startsWith("<") && hasMpdRoot(decode(probe))) return "dash";
  return undefined;
}

/** Looks past the XML declaration, doctype and comments. */
function hasMpdRoot(xml: string): boolean {
  let pos = xml.indexOf("<");
  while (pos >= 0 && /[?!]/.test(xml[pos + 1])) {
    const close = xml.startsWith("<!--", pos) ? "-->" : ">";
    const end = xml.indexOf(close, pos);
    pos = end < 0 ? end : xml.indexOf("<", end);
  }
  return pos >= 0 && /^<MPD[\s>]/.test(xml.slice(pos, pos + 5));
}

/** Drops a leading byte order mark. */
function decode(data: Uint8Array): string {
  return new TextDecoder().decode(data);
}

async function readManifest(
  source: ResolvedSource,
  options: FetchOptions,
  reader: RangeReader,
  probe: Uint8Array,
): Promise<string> {
  if (reader.isTruncated) {
    throw new ManifestParseError(
      "Manifest is too large to read from a stream. Pass a URL, Blob or Buffer instead.",
    );
  }
  const size = await reader.size();
  if (size !== undefined && probe.length >= size) return decode(probe);
  // A server may send less than the range it was asked for.
  if (typeof source === "string") return await loadManifest(source, options);
  return decode(await reader.read(0, size ?? PROBE_SIZE));
}
