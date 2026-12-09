import type { ModelInfo } from "@shared/api"
import { isClaudeOpusAdaptiveThinkingModel, resolveClaudeOpusAdaptiveThinking } from "@shared/utils/reasoning-support"
import type { ClineStorageMessage } from "@/shared/messages/content"
import type { ClineTool } from "@/shared/tools"
import { calculateApiCostAnthropic } from "@/utils/cost"
import type { ApiHandler } from "./index"
import type { ApiStream } from "./transform/stream"

/** Per-request overrides that turn a normal request into a keep-warm ping. */
export interface KeepAliveRequestOverrides {
	maxTokens: number
	abortSignal: AbortSignal
}

/** Output tokens a keep-warm ping may produce. Must stay above 0 for streaming requests. */
export const KEEP_ALIVE_MAX_TOKENS = 1

export interface CacheKeepAliveUsage {
	inputTokens: number
	outputTokens: number
	cacheWriteTokens: number
	cacheReadTokens: number
	totalCost: number
}

/**
 * Providers that can re-send a request's cached prefix to refresh the prompt cache TTL.
 */
export interface CacheKeepAliveHandler {
	/**
	 * Seconds the prompt cache lives for the current settings, or undefined when keep-warm cannot run
	 * (setting off, prompt caching off, unsupported model, or extended thinking on).
	 */
	getCacheKeepAliveTtlSeconds(): number | undefined
	/** Re-sends the request with max_tokens 1 and returns its usage. Never retried. */
	keepCacheWarm(
		systemPrompt: string,
		messages: ClineStorageMessage[],
		tools: ClineTool[] | undefined,
		abortSignal: AbortSignal,
	): Promise<CacheKeepAliveUsage>
}

export function isCacheKeepAliveHandler(api: ApiHandler): api is ApiHandler & CacheKeepAliveHandler {
	const candidate = api as Partial<CacheKeepAliveHandler>
	return typeof candidate.getCacheKeepAliveTtlSeconds === "function" && typeof candidate.keepCacheWarm === "function"
}

/**
 * Same rule the Claude handlers use to turn extended or adaptive thinking on.
 * Keep-warm is skipped while thinking is on: thinking needs max_tokens above its budget,
 * so a cheap 1-token ping would have to change the request and miss the cache.
 */
export function isClaudeThinkingEnabled(
	capabilityModelId: string,
	info: ModelInfo,
	thinkingBudgetTokens: number | undefined,
	reasoningEffort: string | undefined,
): boolean {
	const budgetTokens = thinkingBudgetTokens || 0
	if (isClaudeOpusAdaptiveThinkingModel(capabilityModelId)) {
		return resolveClaudeOpusAdaptiveThinking(reasoningEffort, budgetTokens).enabled === true
	}
	return (info.supportsReasoning ?? false) && budgetTokens > 0
}

/** Drains a keep-warm stream and sums its usage. Uses provider cost when reported, else Anthropic-style pricing. */
export async function collectKeepAliveUsage(stream: ApiStream, info: ModelInfo): Promise<CacheKeepAliveUsage> {
	const usage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 }
	let reportedCost: number | undefined
	for await (const chunk of stream) {
		// Bedrock reports stream errors (throttling, validation) as "[ERROR] ..." text instead of throwing.
		if (chunk.type === "text" && chunk.text.startsWith("[ERROR]")) {
			throw new Error(chunk.text)
		}
		if (chunk.type !== "usage") {
			continue
		}
		usage.inputTokens += chunk.inputTokens || 0
		usage.outputTokens += chunk.outputTokens || 0
		usage.cacheWriteTokens += chunk.cacheWriteTokens || 0
		usage.cacheReadTokens += chunk.cacheReadTokens || 0
		if (typeof chunk.totalCost === "number") {
			reportedCost = (reportedCost ?? 0) + chunk.totalCost
		}
	}
	const totalCost =
		reportedCost ??
		calculateApiCostAnthropic(info, usage.inputTokens, usage.outputTokens, usage.cacheWriteTokens, usage.cacheReadTokens)
	return { ...usage, totalCost }
}
