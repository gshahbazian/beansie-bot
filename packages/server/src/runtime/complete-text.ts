import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";

export interface TextRequest {
  readonly systemPrompt: string;
  readonly prompt: string;
}

export const completeText = async (
  models: Models,
  model: Model<Api>,
  { systemPrompt, prompt }: TextRequest,
  signal: AbortSignal | undefined,
) => {
  const options: SimpleStreamOptions = { cacheRetention: "none" };
  if (signal !== undefined) {
    options.signal = signal;
  }
  const message = await models.completeSimple(
    model,
    {
      systemPrompt,
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      tools: [],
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
