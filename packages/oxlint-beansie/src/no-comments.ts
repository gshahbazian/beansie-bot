import { defineRule } from "@oxlint/plugins";

const OXLINT_SUPPRESSION_PATTERN = /^oxlint-(?:disable(?:-next-line|-line|-file)?|enable)(?:\s|$)/u;

const isAllowedComment = (value: string): boolean => OXLINT_SUPPRESSION_PATTERN.test(value.trim());

export const noCommentsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow prose comments in TypeScript files; only oxlint directives are allowed.",
    },
    messages: {
      disallowedComment:
        "Comments are disallowed in TypeScript files. Only oxlint suppression directives are permitted.",
    },
  },
  createOnce(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== "Line" && comment.type !== "Block") {
            continue;
          }
          if (isAllowedComment(comment.value)) {
            continue;
          }
          context.report({
            loc: comment.loc,
            messageId: "disallowedComment",
          });
        }
      },
    };
  },
});
