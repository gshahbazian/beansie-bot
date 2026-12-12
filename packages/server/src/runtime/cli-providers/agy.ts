import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";

import { acpConversation } from "./acp.ts";
import { createCliProvider, toCliModel, toDefaultCliModel, withSystemBlock } from "./shared.ts";
import type { McpTurnHandle } from "../../mcp/service.ts";
import type { AuthorizedCliRequest, CliAdapter, CliProviderOptions } from "./shared.ts";

const PROVIDER_ID = "cli-agy";
const CLI_NAME = "Antigravity CLI";

const invocation = (request: AuthorizedCliRequest, mcp: McpTurnHandle | undefined) => {
  const permissionArgs = request.toolsEnabled ? ["--dangerously-skip-permissions"] : ["--sandbox"];
  const conversation = acpConversation({
    request,
    mcp,
    prompt: withSystemBlock(request),
    cliName: CLI_NAME,
  });
  return { args: ["acp", ...permissionArgs], conversation };
};

const adapter: CliAdapter = {
  id: PROVIDER_ID,
  name: CLI_NAME,
  models: [
    toDefaultCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-neon")),
    toCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-neon")),
    toCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-carbon")),
    toCliModel(PROVIDER_ID, getBuiltinModel("google", "gemini-4-hydrogen")),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-opus-5-5")),
    toCliModel(PROVIDER_ID, getBuiltinModel("anthropic", "claude-sonnet-5-5")),
  ],
  supportsMcp: true,
  invocation,
};

export const agyCliProvider = (options: CliProviderOptions) => createCliProvider(adapter, options);
