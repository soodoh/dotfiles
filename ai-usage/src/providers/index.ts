import type { ProviderId } from "../types";
import { anthropic } from "./anthropic";
import { antigravity } from "./antigravity";
import { llmHub, openrouter } from "./api-key";
import { copilot } from "./copilot";
import { openai } from "./openai";
import type { Provider } from "./types";

export const PROVIDERS: Record<ProviderId, Provider> = {
	copilot,
	openai,
	anthropic,
	openrouter,
	"llm-hub": llmHub,
	antigravity,
};
