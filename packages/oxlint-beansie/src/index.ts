import { eslintCompatPlugin } from "@oxlint/plugins";

import { noCommentsRule } from "./no-comments.ts";

const beansiePlugin = eslintCompatPlugin({
  meta: { name: "beansie" },
  rules: {
    "no-comments": noCommentsRule,
  },
});

export default beansiePlugin;
