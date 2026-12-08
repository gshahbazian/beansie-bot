import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

const effectPackageGlobs = ["packages/server/src/**/*.ts"];

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "**/dist/**"],
  jsPlugins: ["./packages/oxlint-beansie/src/index.ts"],
  rules: {
    ...cloudflare.rules,
    "beansie/no-comments": "error",
  },
  overrides: [
    ...(cloudflare.overrides ?? []),
    {
      files: ["packages/oxlint-effect/**/*.ts"],
      rules: {
        "beansie/no-comments": "off",
      },
    },
    {
      files: effectPackageGlobs,
      jsPlugins: ["./packages/oxlint-effect/src/index.ts"],
      rules: {
        "anti-slop-effect/no-manual-effect-error-tag": "error",
        "anti-slop-effect/no-manual-tag-comparison": "error",
        "anti-slop-effect/no-manual-tagged-construction": "error",
        "anti-slop-effect/no-service-constructor-imports": "error",
        "anti-slop-effect/prefer-effect-match": "error",
      },
    },
  ],
});
