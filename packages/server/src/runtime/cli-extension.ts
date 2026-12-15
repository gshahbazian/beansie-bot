import {
  AgentDoc,
  CompactionTask,
  defineExtension,
  GenerationTask,
  hook,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { Effect, Option, Schema } from "effect";
import type { Message } from "@earendil-works/pi-ai";

import { errorForLog } from "../logging.ts";
import { BeansieMcpService } from "../mcp/service.ts";
import { getPrompt, renderPrompt } from "../prompts.ts";
import { GatewayDb } from "../storage/gateway-db.ts";
import {
  authorizeCliRequest,
  CliRequest,
  formatCliToolContext,
  hasCliToolContext,
  includeCliToolContext,
  isCliModel,
  renderHistory,
} from "./cli-providers/shared.ts";
import { completeText } from "./complete-text.ts";
import { BackendRouter, preferNative } from "./models.ts";

const SUMMARY_SYSTEM_PROMPT = getPrompt("compaction/system");
const SUMMARY_INSTRUCTIONS = getPrompt("compaction/instructions");

const MAX_TOOL_RESULT_CHARS = 2000;

const summaryPrompt = (messages: ReadonlyArray<Message>, instructions: string | undefined) => {
  const sections = [
    renderHistory(messages.map(includeCliToolContext), MAX_TOOL_RESULT_CHARS),
    SUMMARY_INSTRUCTIONS,
  ];
  if (instructions !== undefined) {
    sections.push(renderPrompt("compaction/focus", { instructions }));
  }
  return sections.join("\n\n");
};

const lastAnsweredByCli = (messages: ReadonlyArray<Message>) => {
  const last = messages.findLast((message) => message.role === "assistant");
  return last !== undefined && isCliModel(last);
};

export const cliExtension = Effect.fnUntraced(function* (blocked: ReadonlyMap<string, Error>) {
  const router = yield* BackendRouter;
  const mcp = yield* BeansieMcpService;
  const db = yield* GatewayDb;
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  const cliConversations = new Set<string>();

  const preserveToolContext = Effect.fnUntraced(
    function* (conversationId: string, requestId: string, text: string) {
      const channel = yield* db.findChannelBySession(conversationId);
      if (Option.isSome(channel)) {
        yield* db.enqueuePassiveNote({
          discordChannelId: channel.value.discordChannelId,
          requestId,
          content: formatCliToolContext(text),
        });
      }
    },
    Effect.catch((error) =>
      Effect.logWarning("Could not save tool results from the failed CLI turn", errorForLog(error)),
    ),
  );

  const authorizeTurn = hook(GenerationTask, {
    beforeRequest: ({ messages }, api, context) => {
      if (blocked.has(String(api.conversationId))) {
        return runPromise(Effect.never, { signal: context.abortSignal });
      }
      return { messages: messages.map(includeCliToolContext) };
    },
    beforeProviderRequest: async ({ payload }, api, context) => {
      if (!Schema.is(CliRequest)(payload) || blocked.has(String(api.conversationId))) {
        return undefined;
      }
      cliConversations.add(String(api.conversationId));
      const agent = await api.snapshot(AgentDoc, api.conversationId, context);
      const live = await api.snapshot(LiveDoc, api.conversationId, context);
      if (agent === undefined || live?.run === undefined) {
        return undefined;
      }
      const turn = {
        conversationId: String(api.conversationId),
        submissionIds: live.run.inputs.map(String),
      };
      const requestId = `cli-tool-context:${turn.conversationId}:${live.run.taskId}:${live.generation?.attempt ?? 1}`;
      const grant = {
        cwd: agent.cwd ?? payload.cwd,
        turn,
        registerMcpTurn: mcp.registerTurn(turn),
        preserveToolContext: (text: string) =>
          preserveToolContext(turn.conversationId, requestId, text),
      };
      return { payload: authorizeCliRequest(payload, grant) };
    },
  });

  const compactCliSession = hook(CompactionTask, {
    beforeCompact: async ({ messages, instructions, reason }, api, context) => {
      const conversationKey = String(api.conversationId);
      const agent = await api.snapshot(AgentDoc, api.conversationId, context);
      const ref = agent?.model;
      const current = ref && api.models.getModel(ref.provider, ref.modelId);
      const currentIsNative = current !== undefined && !isCliModel(current);
      if (current !== undefined && isCliModel(current)) {
        cliConversations.add(conversationKey);
      }
      if (
        currentIsNative &&
        !cliConversations.has(conversationKey) &&
        !lastAnsweredByCli(messages) &&
        !messages.some(hasCliToolContext)
      ) {
        return undefined;
      }

      const configured = await runPromise(router.textModels());
      const candidates = preferNative(
        current === undefined ? configured : [current, ...configured],
      );
      const prompt = summaryPrompt(messages, instructions);
      const failures: Array<string> = [];
      for (const model of candidates) {
        const request = { systemPrompt: SUMMARY_SYSTEM_PROMPT, prompt };
        const summary = await completeText(api.models, model, request, context.abortSignal).catch(
          (error: unknown) => {
            context.abortSignal?.throwIfAborted();
            failures.push(`${model.provider}/${model.id}: ${errorForLog(error)}`);
            return "";
          },
        );
        if (summary !== "") {
          return { kind: "summary", summary };
        }
      }

      await runPromise(
        Effect.logWarning("Declined to compact a CLI session: no model could summarize it", {
          conversationId: api.conversationId,
          reason,
          candidates: candidates.map((model) => `${model.provider}/${model.id}`),
          failures,
        }),
      );
      return { kind: "decline" };
    },
  });

  return defineExtension({ name: "cli-providers", hooks: [authorizeTurn, compactCliSession] });
});
