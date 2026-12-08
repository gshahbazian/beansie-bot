import { RuleTester } from "oxlint/plugins-dev";

import { noCommentsRule } from "./no-comments.ts";

new RuleTester().run("no-comments", noCommentsRule, {
  valid: [
    "const answer = 42;",
    "// oxlint-disable-next-line no-console\nconsole.log(1);",
    "/* oxlint-disable no-console */\nconsole.log(1);\n/* oxlint-enable no-console */",
    "const x = 1; // oxlint-disable-line no-unused-vars",
    "// oxlint-disable-file\nconst y = 2;",
  ],
  invalid: [
    {
      code: "// explanatory prose\nconst answer = 42;",
      errors: [{ messageId: "disallowedComment" }],
    },
    {
      code: "/** JSDoc comment */\nexport const answer = 42;",
      errors: [{ messageId: "disallowedComment" }],
    },
    {
      code: "/* block comment */\nconst answer = 42;",
      errors: [{ messageId: "disallowedComment" }],
    },
    {
      code: "// eslint-disable-next-line no-console\nconsole.log(1);",
      errors: [{ messageId: "disallowedComment" }],
    },
    {
      code: "// oxlint-disable-next-line-fake\nconst answer = 42;",
      errors: [{ messageId: "disallowedComment" }],
    },
  ],
});
