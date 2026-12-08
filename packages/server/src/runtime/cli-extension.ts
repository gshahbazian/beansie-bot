import {
  AgentDoc,
  CompactionTask,
  defineExtension,
  GenerationTask,
  hook,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { Effect, Schema } from "effect";
import type { Api, Message, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";

import {
  authorizeCliRequest,
  CliRequest,
  isCliModel,
  renderHistory,
} from "./cli-providers/shared.ts";
import { BackendRouter } from "./models.ts";

const SUMMARY_SYSTEM_PROMPT =
  "You summarize conversations so another assistant can continue them. Do not continue the conversation or answer anything in it. Output only the summary.";

const SUMMARY_INSTRUCTIONS = [
  "Summarize the conversation above as a checkpoint for continuing the work.",
  "Cover the goal, the user's constraints and preferences, finished and unfinished work, key decisions, next steps, and any exact paths, names, commands, or errors still needed.",
  "If the conversation starts with an earlier summary, keep its information and fold the newer messages into it.",
].join(" ");

const MAX_TOOL_RESULT_CHARS = 2000;

const summarize = async (
  models: Models,
  model: Model<Api>,
  prompt: string,
  signal: AbortSignal | undefined,
) => {
  const options: SimpleStreamOptions = { cacheRetention: "none" };
  if (signal !== undefined) {
    options.signal = signal;
  }
  const message = await models.completeSimple(
    model,
    {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    },
    options,
  );
  signal?.throwIfAborted();
  if (message.stopReason !== "stop" || message.content.some((block) => block.type === "toolCall")) {
    return "";
  }
  const text = message.content.map((block) => (block.type === "text" ? block.text : ""));
  return text.join("\n").trim();
};

const summaryPrompt = (messages: ReadonlyArray<Message>, instructions: string | undefined) => {
  const sections = [renderHistory(messages, MAX_TOOL_RESULT_CHARS), SUMMARY_INSTRUCTIONS];
  if (instructions !== undefined) {
    sections.push(`Additional focus: ${instructions}`);
  }
  return sections.join("\n\n");
};

const lastAnsweredByCli = (messages: ReadonlyArray<Message>) => {
  const last = messages.findLast((message) => message.role === "assistant");
  return last !== undefined && isCliModel(last);
};

export const cliExtension = Effect.gen(function* () {
  const router = yield* BackendRouter;
  const runPromise = Effect.runPromiseWith(yield* Effect.context());
  const cliConversations = new Set<string>();

  const authorizeTurn = hook(GenerationTask, {
    beforeProviderRequest: async ({ payload }, api, context) => {
      if (!Schema.is(CliRequest)(payload)) {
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
      return { payload: authorizeCliRequest(payload, { cwd: agent.cwd ?? payload.cwd, turn }) };
    },
  });

  const compactNatively = hook(CompactionTask, {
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
        !lastAnsweredByCli(messages)
      ) {
        return undefined;
      }

      const configured = await runPromise(router.nativeModels());
      const candidates = currentIsNative ? [current, ...configured] : configured;
      const prompt = summaryPrompt(messages, instructions);
      for (const model of new Set(candidates)) {
        const summary = await summarize(api.models, model, prompt, context.abortSignal);
        if (summary !== "") {
          return { kind: "summary", summary };
        }
      }

      await runPromise(
        Effect.logWarning("Declined to compact a CLI session: no native model could summarize it", {
          conversationId: api.conversationId,
          reason,
          candidates: candidates.map((model) => `${model.provider}/${model.id}`),
        }),
      );
      return { kind: "decline" };
    },
  });

  return defineExtension({ name: "cli-providers", hooks: [authorizeTurn, compactNatively] });
});
