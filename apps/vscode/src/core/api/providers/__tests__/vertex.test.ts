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
