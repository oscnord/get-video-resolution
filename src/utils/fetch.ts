import {
  ManifestParseError,
  NetworkError,
  VideoResolutionError,
} from "../errors";
import { isHttpUrl, toFsPath } from "./source";

export interface FetchOptions {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  timeout?: number;
}

// Hard cap on manifest body size to protect against pathological/hostile servers.
// 10 MB comfortably exceeds any real-world HLS or DASH manifest.
export const MANIFEST_SIZE_CAP = 10 * 1024 * 1024;

export function buildSignal(options: FetchOptions): {
  signal: AbortSignal | undefined;
} {
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  if (options.timeout) signals.push(timeoutSignal(options.timeout));
  if (signals.length === 0) return { signal: undefined };
  if (signals.length === 1) return { signal: signals[0] };
  return { signal: anySignal(signals) };
}

/** `AbortSignal.any` is missing before Node 18.17 and Safari 17.4. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  if (AbortSignal.any) return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    const abort = () => controller.abort(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

function timeoutSignal(timeout: number): AbortSignal {
  try {
    return AbortSignal.timeout(timeout);
  } catch (error) {
    throw new VideoResolutionError(`Invalid timeout: ${timeout}`, {
      cause: error,
    });
  }
}

/**
 * Sends a request and reads its body with `read`. Any failure on the way is a
 * NetworkError that keeps the original as its cause.
 */
export async function request<T>(
  url: string,
  init: RequestInit,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  try {
    // A signal that has already fired emits no event, so a custom fetch that
    // only listens for one would never settle.
    init.signal?.throwIfAborted();
    return await read(await fetchFn(url, init));
  } catch (error) {
    if (error instanceof NetworkError) throw error;
    throw new NetworkError(
      `Failed to fetch ${url}: ${error instanceof Error ? error.message : error}`,
      { cause: error, context: { source: url } },
    );
  }
}

export interface Playlist {
  content: string;
  /** Where it was read from, after redirects. Bytes have no address. */
  url?: string;
}

/** The address after redirects. Only the web counts, whatever a custom fetch says. */
export function finalUrl(response: Response, url: string): string {
  return isHttpUrl(response.url ?? "") ? response.url : url;
}

export async function loadManifest(
  source: string,
  options: FetchOptions,
): Promise<string> {
  return (await loadPlaylist(source, options)).content;
}

export async function loadPlaylist(
  source: string,
  options: FetchOptions,
): Promise<Playlist> {
  if (isHttpUrl(source)) return await fetchRemote(source, options);

  const { readFile } = await import("node:fs/promises");
  try {
    const content = await readFile(toFsPath(source), "utf-8");
    return { content, url: source };
  } catch (error) {
    throw new ManifestParseError(
      `Failed to read ${source}: ${(error as Error).message}`,
      { cause: error, context: { source } },
    );
  }
}

async function fetchRemote(
  url: string,
  options: FetchOptions,
): Promise<Playlist> {
  const { signal } = buildSignal(options);

  return await request(url, { signal }, options.fetch, async (response) => {
    if (!response.ok) {
      throw new NetworkError(`Failed to fetch ${url}: HTTP ${response.status}`);
    }

    const contentLength = response.headers.get("content-length");
    if (contentLength) {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > MANIFEST_SIZE_CAP) {
        throw new NetworkError(
          `Manifest at ${url} exceeds ${MANIFEST_SIZE_CAP} bytes (got ${declared})`,
        );
      }
    }

    const content = await readBodyCapped(response, url);
    return { content, url: finalUrl(response, url) };
  });
}

async function readBodyCapped(
  response: Response,
  url: string,
): Promise<string> {
  if (!response.body) return await response.text();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MANIFEST_SIZE_CAP) {
        throw new NetworkError(
          `Manifest at ${url} exceeds ${MANIFEST_SIZE_CAP} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder("utf-8").decode(buf);
}
