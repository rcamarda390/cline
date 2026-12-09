import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import "should"
import { vertexGlobalModels } from "@shared/api"
import { VertexHandler } from "../vertex"

describe("VertexHandler", () => {
	it("supports Gemini 3.5 Flash model metadata", () => {
		const handler = new VertexHandler({
			vertexProjectId: "test-project",
			vertexRegion: "global",
			apiModelId: "gemini-3.5-flash",
		})

		const model = handler.getModel()
		model.id.should.equal("gemini-3.5-flash")
		model.info.contextWindow!.should.equal(1_048_576)
		model.info.inputPrice!.should.equal(1.5)
		model.info.outputPrice!.should.equal(9)
		model.info.cacheReadsPrice!.should.equal(0.15)
		model.info.supportsGlobalEndpoint!.should.equal(true)
		model.info.supportsReasoning!.should.equal(true)
		vertexGlobalModels.should.have.property("gemini-3.5-flash")
	})
})

describe("VertexHandler 1-hour prompt cache", () => {
	const createAsyncIterable = () => ({
		[Symbol.asyncIterator]: async function* () {},
	})

	async function captureRequest(usePromptCache1h: boolean) {
		const handler = new VertexHandler({
			vertexProjectId: "test-project",
			vertexRegion: "global",
			apiModelId: "claude-sonnet-4-6",
			usePromptCache: true,
			usePromptCache1h,
		})
		const create = sinon.stub().resolves(createAsyncIterable())
		sinon.stub(handler as unknown as { ensureAnthropicClient: () => unknown }, "ensureAnthropicClient").returns({
			beta: { messages: { create } },
		})
		for await (const _chunk of handler.createMessage("system prompt", [
			{ role: "user", content: "first" },
			{ role: "assistant", content: "reply" },
			{ role: "user", content: "second" },
		])) {
		}
		return create.firstCall.args[0] as Record<string, any>
	}

	afterEach(() => sinon.restore())

	it("sends ttl 1h on the system breakpoint and message breakpoints when enabled", async () => {
		const body = await captureRequest(true)
		body.system[0].cache_control.should.deepEqual({ type: "ephemeral", ttl: "1h" })
		body.messages[2].content[0].cache_control.should.deepEqual({ type: "ephemeral", ttl: "1h" })
	})

	it("omits ttl when disabled", async () => {
		const body = await captureRequest(false)
		body.system[0].cache_control.should.deepEqual({ type: "ephemeral" })
		body.messages[2].content[0].cache_control.should.deepEqual({ type: "ephemeral" })
	})
})

describe("VertexHandler keep cache warm", () => {
	afterEach(() => sinon.restore())

	const makeHandler = (options: Record<string, unknown> = {}) =>
		new VertexHandler({
			vertexProjectId: "test-project",
			vertexRegion: "global",
			apiModelId: "claude-sonnet-4-6",
			usePromptCache: true,
			promptCacheKeepWarm: true,
			...options,
		})

	it("reports the TTL only for Claude models with the setting and prompt caching on", () => {
		;(makeHandler().getCacheKeepAliveTtlSeconds() as number).should.equal(300)
		;(makeHandler({ usePromptCache1h: true }).getCacheKeepAliveTtlSeconds() as number).should.equal(3600)
		;(makeHandler({ promptCacheKeepWarm: false }).getCacheKeepAliveTtlSeconds() === undefined).should.be.true()
		;(makeHandler({ apiModelId: "gemini-2.5-pro" }).getCacheKeepAliveTtlSeconds() === undefined).should.be.true()
		;(makeHandler({ thinkingBudgetTokens: 2048 }).getCacheKeepAliveTtlSeconds() === undefined).should.be.true()
	})

	it("resends the request with max_tokens 1 and the abort signal", async () => {
		const handler = makeHandler()
		const create = sinon.stub()
		create.onFirstCall().resolves({ [Symbol.asyncIterator]: async function* () {} })
		create.onSecondCall().resolves({
			[Symbol.asyncIterator]: async function* () {
				yield { type: "message_start", message: { usage: { input_tokens: 2, cache_read_input_tokens: 20_000 } } }
			},
		})
		sinon.stub(handler as unknown as { ensureAnthropicClient: () => unknown }, "ensureAnthropicClient").returns({
			beta: { messages: { create } },
		})
		const messages = [
			{ role: "user" as const, content: "first" },
			{ role: "assistant" as const, content: "reply" },
			{ role: "user" as const, content: "second" },
		]
		for await (const _chunk of handler.createMessage("system prompt", messages)) {
		}
		const controller = new AbortController()
		const usage = await handler.keepCacheWarm("system prompt", messages, undefined, controller.signal)

		const { max_tokens: _a, ...realRest } = create.firstCall.args[0]
		const { max_tokens: pingMaxTokens, ...pingRest } = create.secondCall.args[0]
		pingMaxTokens.should.equal(1)
		pingRest.should.deepEqual(realRest)
		create.secondCall.args[1].signal.should.equal(controller.signal)
		create.secondCall.args[1].maxRetries.should.equal(0)
		;(create.firstCall.args[1].maxRetries === undefined).should.be.true()
		usage.cacheReadTokens.should.equal(20_000)
	})
})
