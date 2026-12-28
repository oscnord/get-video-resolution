import { describe, expect, mock, test } from "bun:test";
import { getVideoResolution } from "../src/resolver";

describe("the deprecated sniff option", () => {
  test("HLS is still detected", async () => {
    const hlsManifest = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p/playlist.m3u8`;

    const mockFetch = mock(() => Promise.resolve(new Response(hlsManifest)));

    const result = await getVideoResolution(
      "https://example.com/stream?token=abc",
      { sniff: true, fetch: mockFetch },
    );
    expect(result.width).toBe(1920);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("DASH is still detected", async () => {
    const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT30S">
  <Period><AdaptationSet mimeType="video/mp4">
    <Representation width="1280" height="720" bandwidth="2800000" codecs="avc1.4d4020"/>
  </AdaptationSet></Period>
</MPD>`;

    const mockFetch = mock(() => Promise.resolve(new Response(mpd)));

    const result = await getVideoResolution(
      "https://example.com/stream?format=dash",
      { sniff: true, fetch: mockFetch },
    );
    expect(result.width).toBe(1280);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
