Consolidate the memory files above using the conversations above.

- `MEMORY.md` holds durable facts about the owner: identity, preferences, and standing rules.
- `projects.md` holds active repositories, local paths, and project conventions.
- `environment.md` holds machine setup, installed tools, workflows, and contacts.
- `short-term.md` is rolling working memory for the last few days: active focus and open loops.

Promote lasting facts from `short-term.md` and the conversations into the long-term files, update anything that changed, and prune stale, duplicated, or resolved items. Keep `short-term.md` to what still matters in the next few days. Keep each file's leading `# Title` heading and use short Markdown bullets.

Stay within these budgets: each long-term file at most {{longTermMaxLines}} lines and {{longTermMaxBytes}} bytes, `short-term.md` at most {{shortTermMaxLines}} lines and {{shortTermMaxBytes}} bytes, and all four files together at most {{maxTotalBytes}} bytes.

Respond with only a JSON object with exactly these string fields, each non-empty:

- `memoryMd`: the full new `MEMORY.md`
- `projectsMd`: the full new `projects.md`
- `environmentMd`: the full new `environment.md`
- `shortTermMd`: the full new `short-term.md`
- `changelog`: Markdown bullets describing what you promoted, updated, and pruned
- `summary`: one or two sentences for the owner describing this run
