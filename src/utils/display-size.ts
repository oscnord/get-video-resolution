import type { ResolvedVideoInfo, VideoInfo } from "../types";

/** Adds the size a player renders at: pixel aspect ratio first, then rotation. */
export function withDisplaySize(info: VideoInfo): ResolvedVideoInfo {
  const [width, height] = squarePixelSize(info);
  const isSideways = info.rotation === 90 || info.rotation === 270;
  return {
    ...info,
    displayWidth: isSideways ? height : width,
    displayHeight: isSideways ? width : height,
  };
}

/** Scales up along one axis, as browsers do, so no coded detail is lost. */
function squarePixelSize({
  width,
  height,
  aspectRatio,
}: VideoInfo): [number, number] {
  if (!aspectRatio) return [width, height];
  const [horizontal, vertical] = aspectRatio.split(":").map(Number);
  const fullWidth = (height * horizontal) / vertical;
  const fullHeight = (width * vertical) / horizontal;

  // 854x480 is declared as 16:9 but is really 853.3 wide. A one-pixel
  // difference is that rounding, not a pixel aspect ratio.
  const isSquare =
    Math.abs(fullWidth - width) <= 1 || Math.abs(fullHeight - height) <= 1;
  if (isSquare) return [width, height];
  return fullWidth > width
    ? [Math.round(fullWidth), height]
    : [width, Math.round(fullHeight)];
}
