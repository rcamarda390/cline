import { strict as assert } from "node:assert"
import { describe, it } from "mocha"
import { formatCacheCountdown, getCacheTimerState, getCacheTtl } from "../cache-ttl"
import type { ClineMessage } from "../ExtensionMessage"

const req = (ts: number, data: Record<string, unknown>): ClineMessage => ({
	ts,
	type: "say",
	say: "api_req_started",
	text: JSON.stringify(data),
})

const START = 1_000_000

describe("getCacheTtl", () => {
	it("returns 5m for Anthropic and Claude on Bedrock/Vertex/OpenRouter/Cline", () => {
		assert.deepEqual(getCacheTtl("anthropic", "claude-sonnet-5-5"), { seconds: 300, approx: false })
		assert.equal(getCacheTtl("bedrock", "us.anthropic.claude-sonnet-5-5-v1:0")?.seconds, 300)
		assert.equal(getCacheTtl("vertex", "claude-opus-5-5@20260101")?.seconds, 300)
		assert.equal(getCacheTtl("openrouter", "anthropic/claude-sonnet-5")?.seconds, 300)
		assert.equal(getCacheTtl("cline", "anthropic/claude-opus-5.5")?.seconds, 300)
	})

	it("hides non-Claude models on multi-vendor providers", () => {
		assert.equal(getCacheTtl("bedrock", "openai.gpt-5.6-luna"), undefined)
		assert.equal(getCacheTtl("vertex", "gemini-3-pro"), undefined)
		assert.equal(getCacheTtl("openrouter", "google/gemini-3-pro"), undefined)
	})

	it("uses 30m for OpenAI GPT-5.6+ and approximate 5m before", () => {
		assert.deepEqual(getCacheTtl("openai-native", "gpt-5.6-sol"), { seconds: 1800, approx: false })
		assert.deepEqual(getCacheTtl("openai-native", "gpt-5.5"), { seconds: 300, approx: true })
		assert.deepEqual(getCacheTtl("openai-native", "gpt-5.1-codex"), { seconds: 300, approx: true })
	})

	it("returns undefined for providers without a documented TTL", () => {
		for (const provider of ["gemini", "deepseek", "xai", "mistral", "zai", "lmstudio", "openai", undefined]) {
			assert.equal(getCacheTtl(provider, "any-model"), undefined, String(provider))
		}
	})
})

describe("getCacheTimerState", () => {
	const ttl = getCacheTtl("anthropic", "claude-sonnet-5-5")
	const prices = { cacheWritesPrice: 3.75, cacheReadsPrice: 0.3 }

	it("is hidden when TTL unknown or no cache usage", () => {
		const messages = [req(START, { cacheReads: 1000, cacheWrites: 0, cost: 0.01 })]
		assert.equal(getCacheTimerState({ messages, ttl: undefined, now: START }), undefined)
		const noCache = [req(START, { cacheReads: 0, cacheWrites: 0, cost: 0.01 })]
		assert.equal(getCacheTimerState({ messages: noCache, ttl, now: START }), undefined)
		assert.equal(getCacheTimerState({ messages: [], ttl, now: START }), undefined)
	})

	it("counts down from the request start: warm, expiring, cold", () => {
		const messages = [req(START, { cacheReads: 90_000, cacheWrites: 10_000, cost: 0.05 })]
		const warm = getCacheTimerState({ messages, ttl, now: START + 10_000, ...prices })
		assert.equal(warm?.kind, "warm")
		assert.equal(warm?.remainingSeconds, 290)
		assert.equal(warm?.cachedTokens, 100_000)

		// Threshold for 5m is max(60, 300/3) = 100s
		assert.equal(getCacheTimerState({ messages, ttl, now: START + 199_000 })?.kind, "warm")
		assert.equal(getCacheTimerState({ messages, ttl, now: START + 200_000 })?.kind, "expiring")

		const cold = getCacheTimerState({ messages, ttl, now: START + 300_000, ...prices })
		assert.equal(cold?.kind, "cold")
		assert.equal(cold?.remainingSeconds, 0)
		// 100k tokens * (3.75 - 0.30) / 1M = $0.345
		assert.ok(Math.abs((cold?.rebuildCost ?? 0) - 0.345) < 1e-9)
	})

	it("shows in-flight while the newest request has no cost yet, using the previous request's cache", () => {
		const messages = [
			req(START, { cacheReads: 5000, cacheWrites: 0, cost: 0.01 }),
			{ ts: START + 1, type: "say", say: "text", text: "hi" } as ClineMessage,
			req(START + 60_000, { request: "..." }),
		]
		const state = getCacheTimerState({ messages, ttl, now: START + 61_000 })
		assert.equal(state?.kind, "inflight")
		assert.equal(state?.remainingSeconds, undefined)
		assert.equal(state?.cachedTokens, 5000)
	})

	it("stays in flight while streaming even after usage and cost were recorded at stream start", () => {
		const messages = [
			req(START, { cacheReads: 8000, cacheWrites: 200, cost: 0.004 }),
			{ ts: START + 1, type: "say", say: "text", text: "partial answer", partial: true } as ClineMessage,
		]
		const state = getCacheTimerState({ messages, ttl, now: START + 400_000 })
		assert.equal(state?.kind, "inflight")
		assert.equal(state?.cachedTokens, 8200)
	})

	it("treats cancelled requests as finished", () => {
		const messages = [req(START, { cacheReads: 0, cacheWrites: 4000, cost: 0.02, cancelReason: "user_cancelled" })]
		assert.equal(getCacheTimerState({ messages, ttl, now: START + 1000 })?.kind, "warm")
	})

	it("omits rebuild cost when prices are unknown", () => {
		const messages = [req(START, { cacheReads: 100, cacheWrites: 0, cost: 0 })]
		assert.equal(getCacheTimerState({ messages, ttl, now: START + 400_000 })?.rebuildCost, undefined)
	})
})

describe("formatCacheCountdown", () => {
	it("formats m:ss and h:mm:ss", () => {
		assert.equal(formatCacheCountdown(0), "0:00")
		assert.equal(formatCacheCountdown(65), "1:05")
		assert.equal(formatCacheCountdown(300), "5:00")
		assert.equal(formatCacheCountdown(3600), "1:00:00")
	})
})
