import type { ApiConfiguration, ModelInfo } from "./api"
import type { ClineMessage } from "./ExtensionMessage"
import type { Mode } from "./storage/types"

/**
 * Prompt-cache time-to-live as Cline sends requests today.
 * `approx` marks best-effort / implicit caches whose lifetime the provider does not guarantee.
 */
export interface CacheTtl {
	seconds: number
	approx: boolean
}

const ONE_HOUR: CacheTtl = { seconds: 3600, approx: false }
const FIVE_MINUTES: CacheTtl = { seconds: 300, approx: false }
const FIVE_MINUTES_APPROX: CacheTtl = { seconds: 300, approx: true }
const THIRTY_MINUTES: CacheTtl = { seconds: 1800, approx: false }

const isClaudeModel = (modelId: string) => /claude|anthropic/i.test(modelId)

/** OpenAI GPT-5.6+ guarantees >= 30m retention; earlier models are best effort. */
function getOpenAiGptTtl(modelId: string): CacheTtl | undefined {
	const match = /gpt-(\d+)(?:\.(\d+))?/i.exec(modelId)
	if (!match) {
		return undefined
	}
	const major = Number(match[1])
	const minor = Number(match[2] ?? 0)
	return major > 5 || (major === 5 && minor >= 6) ? THIRTY_MINUTES : FIVE_MINUTES_APPROX
}

/**
 * Bedrock accepts `cachePoint.ttl: "1h"` only for these Claude models (AWS prompt-caching model table);
 * older models reject the field with a ValidationException.
 */
const BEDROCK_1H_TTL_MODEL_PATTERN =
	/claude-(?:fable|mythos)|claude-(?:opus|sonnet|haiku)-5|claude-opus-4-[5-9]|claude-sonnet-4-[6-9]|claude-haiku-4-5/i

/**
 * Whether Cline can send 1-hour prompt-cache breakpoints for this provider/model.
 * Scope: Anthropic direct, Vertex (Claude), Bedrock (Claude models that support it).
 */
export function supportsPromptCache1h(provider: string | undefined, modelId: string | undefined): boolean {
	const id = modelId ?? ""
	switch (provider) {
		case "anthropic":
			return true
		case "vertex":
			return isClaudeModel(id)
		case "bedrock":
			return BEDROCK_1H_TTL_MODEL_PATTERN.test(id)
		default:
			return false
	}
}

/**
 * Model ID that decides cache behavior. A Bedrock custom model is an ARN that doesn't name the model,
 * so its configured base model is used instead.
 */
export function getCacheCapabilityModelId(
	provider: string | undefined,
	modelId: string | undefined,
	bedrockCustom: { awsBedrockCustomSelected?: boolean; awsBedrockCustomModelBaseId?: string },
): string | undefined {
	return provider === "bedrock" && bedrockCustom.awsBedrockCustomSelected && bedrockCustom.awsBedrockCustomModelBaseId
		? bedrockCustom.awsBedrockCustomModelBaseId
		: modelId
}

/**
 * Whether "Keep cache warm while idle" can run: Claude models on providers whose handler resends the
 * request with max_tokens 1 (Anthropic, Vertex, Bedrock Converse). The handler still skips it when thinking is on.
 */
export function supportsCacheKeepWarm(provider: string | undefined, modelId: string | undefined): boolean {
	const id = modelId ?? ""
	switch (provider) {
		case "anthropic":
			return true
		case "vertex":
			return isClaudeModel(id)
		case "bedrock":
			return /claude/i.test(id)
		default:
			return false
	}
}

/** Resolves the "Use 1-hour prompt cache" preference for a mode (mirrors the usePromptCache plan/act split). */
export function resolvePromptCache1hPreference(
	configuration: ApiConfiguration | undefined,
	mode: Mode,
	planActSeparateModelsSetting: boolean | undefined,
): boolean {
	const value = planActSeparateModelsSetting
		? mode === "plan"
			? configuration?.planModeUsePromptCache1h
			: configuration?.actModeUsePromptCache1h
		: configuration?.usePromptCache1h
	return value === true
}

/**
 * Model info with cache-write prices replaced by the 1-hour rate (2x base input; 5m writes are 1.25x).
 * Cline uses one TTL for every breakpoint in a request, so all cache writes are billed at this rate.
 */
export function withPromptCache1hPricing(info: ModelInfo): ModelInfo {
	return {
		...info,
		cacheWritesPrice: info.inputPrice !== undefined ? info.inputPrice * 2 : info.cacheWritesPrice,
		tiers: info.tiers?.map((tier) => ({
			...tier,
			cacheWritesPrice: tier.inputPrice !== undefined ? tier.inputPrice * 2 : tier.cacheWritesPrice,
		})),
	}
}

/**
 * Returns the prompt-cache TTL for a provider/model, or undefined when the provider
 * documents none (Gemini implicit, DeepSeek, xAI, Mistral, GLM/Z.ai, LM Studio, ...).
 * `use1h` reflects the "Use 1-hour prompt cache" setting; it applies only where supported.
 */
export function getCacheTtl(provider: string | undefined, modelId: string | undefined, use1h = false): CacheTtl | undefined {
	const id = modelId ?? ""
	if (use1h && supportsPromptCache1h(provider, id)) {
		return ONE_HOUR
	}
	switch (provider) {
		case "anthropic":
			return FIVE_MINUTES
		case "cline":
			// Cline's inference provider reports cache usage for every model: Claude 5m breakpoints,
			// OpenAI GPT by version, and approximate 5m for the rest (implicit provider caches).
			if (isClaudeModel(id)) {
				return FIVE_MINUTES
			}
			return getOpenAiGptTtl(id) ?? FIVE_MINUTES_APPROX
		case "vertex":
		case "bedrock":
		case "openrouter":
			// Only Claude models get cache_control / cachePoint breakpoints (5m ephemeral, refreshed on hit).
			return isClaudeModel(id) ? FIVE_MINUTES : undefined
		case "openai-native":
			return getOpenAiGptTtl(id)
		case "moonshot":
		case "qwen":
			// Automatic caching; providers document ~5m but Cline sends no explicit breakpoint.
			return FIVE_MINUTES_APPROX
		case "ollama":
			// Model stays loaded (KV cache kept) for the default 5m keep_alive.
			return FIVE_MINUTES
		default:
			return undefined
	}
}

export interface LastApiReqInfo {
	/** Request start time (ms) — the `api_req_started` message timestamp. */
	ts: number
	cacheReads: number
	cacheWrites: number
	/**
	 * True while no usage has been recorded yet (no cost and no cancel reason).
	 * Note: some providers (Anthropic) record cost at stream start, so a request with cost can still be streaming;
	 * getCacheTimerState also checks for a trailing partial message.
	 */
	inFlight: boolean
	/** Keep-warm pings recorded on this request (see ClineCacheKeepAliveInfo). */
	keepAlive?: { pings: number; cap: number; lastTs: number }
}

/**
 * Finds the most recent `api_req_started` message and, when that one is still in flight,
 * also the most recent finalized request (which carries the cache usage numbers).
 */
export function findLastApiRequests(messages: ClineMessage[]): { last?: LastApiReqInfo; lastFinished?: LastApiReqInfo } {
	let last: LastApiReqInfo | undefined
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (message.type !== "say" || message.say !== "api_req_started" || !message.text) {
			continue
		}
		let parsed: {
			cacheReads?: unknown
			cacheWrites?: unknown
			cost?: unknown
			cancelReason?: unknown
			keepAlive?: { pings?: unknown; cap?: unknown; lastTs?: unknown }
		}
		try {
			parsed = JSON.parse(message.text)
		} catch {
			continue
		}
		const info: LastApiReqInfo = {
			ts: message.ts,
			cacheReads: typeof parsed.cacheReads === "number" ? parsed.cacheReads : 0,
			cacheWrites: typeof parsed.cacheWrites === "number" ? parsed.cacheWrites : 0,
			inFlight: parsed.cost === undefined && parsed.cancelReason === undefined,
		}
		const keepAlive = parsed.keepAlive
		if (
			keepAlive &&
			typeof keepAlive.pings === "number" &&
			typeof keepAlive.cap === "number" &&
			typeof keepAlive.lastTs === "number"
		) {
			info.keepAlive = { pings: keepAlive.pings, cap: keepAlive.cap, lastTs: keepAlive.lastTs }
		}
		if (!last) {
			last = info
		}
		if (!info.inFlight) {
			return { last, lastFinished: info }
		}
	}
	return { last }
}

export type CacheTimerKind = "inflight" | "warm" | "expiring" | "cold"

export interface CacheTimerState {
	kind: CacheTimerKind
	/** Seconds left before the cache entry expires (0 when cold, undefined while in flight). */
	remainingSeconds?: number
	/** Cached prefix size from the last finished request. */
	cachedTokens: number
	/** Estimated extra cost (USD) to rewrite the cached prefix once it is cold. */
	rebuildCost?: number
	/** Keep-warm pings sent since the last request, and the cap. */
	keepAlive?: { pings: number; cap: number }
}

/** Below this many seconds (last 25% of the TTL) the chip switches to the "expiring" warning. */
export const getExpiringThresholdSeconds = (ttlSeconds: number) => ttlSeconds / 4

export type CacheTimerColor = "green" | "yellow" | "red" | "flash"

/** Countdown color by share of the TTL used: green to 50%, yellow to 75%, red above, flashing red above 95%. */
export function getCacheTimerColor(remainingSeconds: number, ttlSeconds: number): CacheTimerColor {
	const used = 1 - remainingSeconds / ttlSeconds
	if (used > 0.95) {
		return "flash"
	}
	if (used > 0.75) {
		return "red"
	}
	return used > 0.5 ? "yellow" : "green"
}

/**
 * Pure state calculation for the prompt-cache timer chip.
 * Returns undefined when the chip should be hidden.
 */
export function getCacheTimerState(params: {
	messages: ClineMessage[]
	ttl: CacheTtl | undefined
	now: number
	cacheWritesPrice?: number
	cacheReadsPrice?: number
}): CacheTimerState | undefined {
	const { messages, ttl, now, cacheWritesPrice, cacheReadsPrice } = params
	if (!ttl) {
		return undefined
	}
	const { last, lastFinished } = findLastApiRequests(messages)
	if (!last || !lastFinished) {
		return undefined
	}
	const cachedTokens = lastFinished.cacheReads + lastFinished.cacheWrites
	if (cachedTokens <= 0) {
		return undefined
	}
	const rebuildCost =
		typeof cacheWritesPrice === "number" && typeof cacheReadsPrice === "number"
			? (cachedTokens * Math.max(0, cacheWritesPrice - cacheReadsPrice)) / 1_000_000
			: undefined

	// A trailing partial message means the model is still streaming, even if usage (and cost) already arrived.
	const isStreaming = messages.length > 0 && messages[messages.length - 1].partial === true
	if (last.inFlight || isStreaming) {
		return { kind: "inflight", cachedTokens, rebuildCost }
	}

	// Timer runs from request (or keep-warm ping) start: conservative, since the provider refreshes on hit at processing time.
	const refreshedAt = Math.max(last.ts, last.keepAlive?.lastTs ?? 0)
	const remainingSeconds = Math.max(0, Math.ceil((refreshedAt + ttl.seconds * 1000 - now) / 1000))
	let kind: CacheTimerKind
	if (remainingSeconds <= 0) {
		kind = "cold"
	} else if (remainingSeconds <= getExpiringThresholdSeconds(ttl.seconds)) {
		kind = "expiring"
	} else {
		kind = "warm"
	}
	const keepAlive =
		last.keepAlive && last.keepAlive.pings > 0 ? { pings: last.keepAlive.pings, cap: last.keepAlive.cap } : undefined
	return { kind, remainingSeconds, cachedTokens, rebuildCost, keepAlive }
}

/** Formats seconds as m:ss (or h:mm:ss for >= 1 hour). */
export function formatCacheCountdown(totalSeconds: number): string {
	const s = Math.max(0, Math.floor(totalSeconds))
	const hours = Math.floor(s / 3600)
	const minutes = Math.floor((s % 3600) / 60)
	const seconds = String(s % 60).padStart(2, "0")
	return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`
}
