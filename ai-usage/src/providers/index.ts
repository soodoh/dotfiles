import type { ProviderId } from "../types";
import { anthropic } from "./anthropic";
import { antigravity } from "./antigravity";
import { copilot } from "./copilot";
import { llmHub } from "./llm-hub";
import { openai } from "./openai";
import { openrouter } from "./openrouter";
import type { Provider } from "./types";

export const PROVIDERS: Record<ProviderId, Provider> = {
	copilot,
	openai,
	anthropic,
	openrouter,
	"llm-hub": llmHub,
	antigravity,
};
