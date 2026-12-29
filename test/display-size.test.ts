import { describe, expect, test } from "vitest";
import { join } from "node:path";
import { getVideoResolution } from "../src/resolver";

const fixture = (name: string) => join(import.meta.dirname, "fixtures", name);

describe("displayWidth and displayHeight", () => {
  test.each([
    ["h264_1080p.mp4", [1920, 1080], [1920, 1080]],
    ["display/rotated.mp4", [320, 180], [180, 320]],
    ["display/anamorphic.mp4", [360, 288], [512, 288]],
    ["display/anamorphic.mkv", [360, 288], [512, 288]],
    ["display/anamorphic_rotated.mp4", [360, 288], [288, 512]],
    ["master.m3u8", [1920, 1080], [1920, 1080]],
  ])("%s", async (name, coded, display) => {
    const info = await getVideoResolution(fixture(name));
    expect([info.width, info.height]).toEqual(coded);
    expect([info.displayWidth, info.displayHeight]).toEqual(display);
  });

  test.each([
    [
      "tall pixels add height",
      'width="720" height="480" sar="8:9"',
      [720, 540],
    ],
    ["a par that rounds the width", 'width="854" height="480"', [854, 480]],
    ["a par that rounds the height", 'width="1280" height="721"', [1280, 721]],
  ])("DASH: %s", async (_name, attributes, display) => {
    const mpd = `<MPD><Period><AdaptationSet mimeType="video/mp4" par="16:9">
<Representation ${attributes}/></AdaptationSet></Period></MPD>`;
    const info = await getVideoResolution(new Blob([mpd]));
    expect([info.displayWidth, info.displayHeight]).toEqual(display);
  });
});
