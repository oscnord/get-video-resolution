import { defineConfig } from "tsdown";

export default defineConfig({
  entry: "src/index.ts",
  format: ["esm", "cjs"],
  platform: "neutral",
  deps: { neverBundle: /^node:/ },
  sourcemap: true,
  dts: true,
  failOnWarn: true,
});
