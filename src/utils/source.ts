import { UnsupportedSourceError } from "../errors";
import type { VideoSource } from "../types";

/** What the parsers accept: a path, an http(s) or file URL, or binary data. */
export type ResolvedSource = string | Uint8Array | Blob | ReadableStream;

// Two characters or more, so a Windows drive letter is not mistaken for one.
const URL_SCHEME = /^[a-z][a-z0-9+.-]+:/i;
const SUPPORTED_SCHEMES = /^(https?|file):/i;

export function resolveSource(source: VideoSource): ResolvedSource {
  if (isArrayBuffer(source)) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  if (source instanceof URL) return validateUrl(source);
  if (typeof source === "string") return validateString(source);
  return source;
}

/** `instanceof` misses buffers from another realm, such as an iframe. */
function isArrayBuffer(source: unknown): source is ArrayBuffer {
  return Object.prototype.toString.call(source) === "[object ArrayBuffer]";
}

function validateUrl(url: URL): string {
  if (!SUPPORTED_SCHEMES.test(url.href)) throw unsupported(url.href);
  return url.href;
}

function validateString(source: string): string {
  if (!source) throw new UnsupportedSourceError("Source is required");
  if (URL_SCHEME.test(source) && !SUPPORTED_SCHEMES.test(source))
    throw unsupported(source);
  return source;
}

function unsupported(source: string): UnsupportedSourceError {
  return new UnsupportedSourceError(
    `Unsupported source: "${source}". Expected a file path or an http(s) or file URL.`,
  );
}

/** The part that carries the file extension. Paths may contain `?` and `#`. */
export function withoutQuery(source: string): string {
  return SUPPORTED_SCHEMES.test(source) ? source.split(/[?#]/, 1)[0] : source;
}

/** `node:fs` opens file: URLs itself, but only as URL objects. */
export function toFsPath(source: string): string | URL {
  return /^file:/i.test(source) ? new URL(source) : source;
}

export function isHttpUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}
