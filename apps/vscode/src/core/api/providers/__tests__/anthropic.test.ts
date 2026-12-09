import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import should from "should"
import { anthropicModels } from "@shared/api"
import { ANTHROPIC_FAST_MODE_BETA, AnthropicHandler } from "../anthropic"

describe("AnthropicHandler", () => {
	afterEach(() => {
		sinon.restore()
	})

	const createAsyncIterable = (data: readonly unknown[] = []) => ({
		[Symbol.asyncIterator]: async function* () {
			yield* data
		},
	})

	describe("getModel", () => {
		it("should return the fast mode model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-6:fast",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-4-6:fast")
			result.info.should.deepEqual(anthropicModels["claude-opus-4-6:fast"])
		})

		it("should return the 1m fast mode model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-6:1m:fast",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-4-6:1m:fast")
			result.info.should.deepEqual(anthropicModels["claude-opus-4-6:1m:fast"])
		})

		it("should return the 4.7 model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-7",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-4-7")
			result.info.should.deepEqual(anthropicModels["claude-opus-4-7"])
		})

		it("should return the 4.7 1m model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-7:1m",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-4-7:1m")
			result.info.should.deepEqual(anthropicModels["claude-opus-4-7:1m"])
		})

		it("should return the Opus 5 model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-5",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-5")
			result.info.should.deepEqual(anthropicModels["claude-opus-5"])
		})

		it("should return the Opus 5 1m model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-5:1m",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-5:1m")
			result.info.should.deepEqual(anthropicModels["claude-opus-5:1m"])
		})

		it("should return the 4.8 model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-8",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-4-8")
			result.info.should.deepEqual(anthropicModels["claude-opus-4-8"])
		})

		it("should return the 4.8 1m model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-8:1m",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-opus-4-8:1m")
			result.info.should.deepEqual(anthropicModels["claude-opus-4-8:1m"])
		})

		it("should return the Fable 5 model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-fable-5",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-fable-5")
			result.info.should.deepEqual(anthropicModels["claude-fable-5"])
		})

		it("should return the Fable 5 1m model when configured", () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-fable-5:1m",
			})

			const result = handler.getModel()

			result.id.should.equal("claude-fable-5:1m")
			result.info.should.deepEqual(anthropicModels["claude-fable-5:1m"])
		})
	})

	describe("createMessage", () => {
		it("should route fast mode requests through the beta messages API", async () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-6:fast",
			})

			const standardCreate = sinon.stub().resolves(createAsyncIterable())
			const betaCreate = sinon.stub().callsFake(function (this: { _client?: object }, _params: unknown) {
				should.exist(this._client)
				return Promise.resolve(createAsyncIterable())
			})

			sinon.stub(handler as unknown as { ensureClient: () => unknown }, "ensureClient").returns({
				messages: {
					create: standardCreate,
				},
				beta: {
					messages: {
						_client: {},
						create: betaCreate,
					},
				},
			})

			for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
			}

			sinon.assert.notCalled(standardCreate)
			sinon.assert.calledOnce(betaCreate)
			sinon.assert.calledWithMatch(betaCreate, {
				model: "claude-opus-4-6",
				betas: [ANTHROPIC_FAST_MODE_BETA],
				speed: "fast",
				stream: true,
			})
		})

		it("should include the 1m beta when routing 1m fast mode requests through the beta messages API", async () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-6:1m:fast",
			})

			const standardCreate = sinon.stub().resolves(createAsyncIterable())
			const betaCreate = sinon.stub().callsFake(function (this: { _client?: object }, _params: unknown) {
				should.exist(this._client)
				return Promise.resolve(createAsyncIterable())
			})

			sinon.stub(handler as unknown as { ensureClient: () => unknown }, "ensureClient").returns({
				messages: {
					create: standardCreate,
				},
				beta: {
					messages: {
						_client: {},
						create: betaCreate,
					},
				},
			})

			for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
			}

			sinon.assert.notCalled(standardCreate)
			sinon.assert.calledOnce(betaCreate)
			sinon.assert.calledWithMatch(betaCreate, {
				model: "claude-opus-4-6",
				betas: [ANTHROPIC_FAST_MODE_BETA, "context-1m-2025-08-07"],
				speed: "fast",
				stream: true,
			})
		})

		it("should include the 1m beta header for Claude Opus 4.7 1m requests", async () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-7:1m",
				reasoningEffort: "high",
			})

			const standardCreate = sinon.stub().resolves(createAsyncIterable())

			sinon.stub(handler as unknown as { ensureClient: () => unknown }, "ensureClient").returns({
				messages: {
					create: standardCreate,
				},
				beta: {
					messages: {
						_client: {},
						create: sinon.stub().resolves(createAsyncIterable()),
					},
				},
			})

			for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
			}

			sinon.assert.calledOnce(standardCreate)
			const requestBody = standardCreate.firstCall.args[0] as Record<string, any>
			const requestOptions = standardCreate.firstCall.args[1] as Record<string, any>
			requestBody.model.should.equal("claude-opus-4-7")
			requestBody.thinking.should.deepEqual({ type: "adaptive" })
			requestOptions.should.deepEqual({
				headers: {
					"anthropic-beta": "context-1m-2025-08-07",
				},
			})
		})

		it("should use adaptive thinking and output_config for Claude Opus adaptive models", async () => {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-opus-4-7",
				reasoningEffort: "xhigh",
			})

			const standardCreate = sinon.stub().resolves(createAsyncIterable())

			sinon.stub(handler as unknown as { ensureClient: () => unknown }, "ensureClient").returns({
				messages: {
					create: standardCreate,
				},
				beta: {
					messages: {
						_client: {},
						create: sinon.stub().resolves(createAsyncIterable()),
					},
				},
			})

			for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
			}

			sinon.assert.calledOnce(standardCreate)
			const requestBody = standardCreate.firstCall.args[0] as Record<string, any>
			requestBody.should.have.property("thinking")
			requestBody.thinking.should.deepEqual({ type: "adaptive" })
			requestBody.should.have.property("output_config")
			requestBody.output_config.should.deepEqual({ effort: "xhigh" })
			should(requestBody.temperature).equal(undefined)
		})
	})
	describe("1-hour prompt cache", () => {
		async function captureRequest(usePromptCache1h: boolean | undefined) {
			const handler = new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-sonnet-4-6",
				usePromptCache: true,
				usePromptCache1h,
			})
			const standardCreate = sinon.stub().resolves(createAsyncIterable())
			sinon.stub(handler as unknown as { ensureClient: () => unknown }, "ensureClient").returns({
				messages: { create: standardCreate },
				beta: { messages: { _client: {}, create: sinon.stub().resolves(createAsyncIterable()) } },
			})
			const messages = [
				{ role: "user" as const, content: "first" },
				{ role: "assistant" as const, content: "reply" },
				{ role: "user" as const, content: "second" },
			]
			for await (const _chunk of handler.createMessage("system prompt", messages)) {
			}
			return { body: standardCreate.firstCall.args[0] as Record<string, any>, handler }
		}

		const cacheControls = (body: Record<string, any>) => [
			body.system[0].cache_control,
			...body.messages.flatMap((m: any) =>
				Array.isArray(m.content) ? m.content.filter((b: any) => b.cache_control).map((b: any) => b.cache_control) : [],
			),
		]

		it("puts ttl 1h on the system and message breakpoints when enabled", async () => {
			const { body } = await captureRequest(true)
			const controls = cacheControls(body)
			controls.length.should.equal(3)
			for (const control of controls) {
				control.should.deepEqual({ type: "ephemeral", ttl: "1h" })
			}
		})

		it("keeps the default 5m breakpoints when disabled", async () => {
			const { body } = await captureRequest(false)
			for (const control of cacheControls(body)) {
				control.should.deepEqual({ type: "ephemeral" })
			}
		})

		it("prices cache writes at 2x input only while 1h is active", async () => {
			const base = anthropicModels["claude-sonnet-4-6"]
			const on = new AnthropicHandler({ apiModelId: "claude-sonnet-4-6", usePromptCache: true, usePromptCache1h: true })
			on.getModel().info.cacheWritesPrice!.should.equal(base.inputPrice! * 2)
			const cacheOff = new AnthropicHandler({
				apiModelId: "claude-sonnet-4-6",
				usePromptCache: false,
				usePromptCache1h: true,
			})
			cacheOff.getModel().info.should.equal(base)
		})
	})

	describe("keep cache warm", () => {
		const makeHandler = (options: Record<string, unknown> = {}) =>
			new AnthropicHandler({
				apiKey: "test-api-key",
				apiModelId: "claude-sonnet-4-6",
				usePromptCache: true,
				promptCacheKeepWarm: true,
				...options,
			})

		it("reports the TTL only when the setting, prompt caching and a non-thinking request allow it", () => {
			;(makeHandler().getCacheKeepAliveTtlSeconds() as number).should.equal(300)
			;(makeHandler({ usePromptCache1h: true }).getCacheKeepAliveTtlSeconds() as number).should.equal(3600)
			should.not.exist(makeHandler({ promptCacheKeepWarm: false }).getCacheKeepAliveTtlSeconds())
			should.not.exist(makeHandler({ usePromptCache: false }).getCacheKeepAliveTtlSeconds())
			should.not.exist(makeHandler({ thinkingBudgetTokens: 2048 }).getCacheKeepAliveTtlSeconds())
			should.not.exist(makeHandler({ apiModelId: "claude-opus-4-6:fast" }).getCacheKeepAliveTtlSeconds())
		})

		it("resends the cached request with max_tokens 1 and the abort signal, and returns its usage", async () => {
			const handler = makeHandler()
			const usageStream = [
				{
					type: "message_start",
					message: { usage: { input_tokens: 4, output_tokens: 0, cache_read_input_tokens: 40_000 } },
				},
				{ type: "message_delta", usage: { output_tokens: 1 } },
			]
			const create = sinon.stub()
			create.onFirstCall().resolves(createAsyncIterable())
			create.onSecondCall().resolves(createAsyncIterable(usageStream))
			sinon.stub(handler as unknown as { ensureClient: () => unknown }, "ensureClient").returns({
				messages: { create },
				beta: { messages: { _client: {}, create: sinon.stub() } },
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

			const [realBody] = create.firstCall.args
			const [pingBody, pingOptions] = create.secondCall.args
			pingBody.max_tokens.should.equal(1)
			const { max_tokens: _a, ...realRest } = realBody
			const { max_tokens: _b, ...pingRest } = pingBody
			pingRest.should.deepEqual(realRest)
			pingOptions.signal.should.equal(controller.signal)
			pingOptions.maxRetries.should.equal(0)
			should.not.exist(create.firstCall.args[1]?.maxRetries)
			usage.should.containDeep({ inputTokens: 4, outputTokens: 1, cacheReadTokens: 40_000, cacheWriteTokens: 0 })
			usage.totalCost.should.be.above(0)
		})
	})
})
