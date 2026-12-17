import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime"
import { bedrockModels } from "@shared/api"
import should from "should"
import type { ClineStorageMessage } from "@/shared/messages/content"
import { mockFetchForTesting } from "@/shared/net"
import { AnthropicHandler } from "../anthropic"
import { AwsBedrockHandler, type AwsBedrockHandlerOptions } from "../bedrock"

/**
 * Prompt-cache regressions asserted on the serialized wire body, not on intermediate objects:
 * Bedrock requests go through the real AWS SDK serializer (captured in a custom requestHandler),
 * Anthropic requests through the real Anthropic SDK (captured with mockFetchForTesting).
 * Credentials and keys are synthetic.
 */

const SYSTEM = "You are Cline. SYSTEM_PROMPT_SENTINEL"
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

class WireCaptured extends Error {}

/** An autonomous Cline tool loop: every tool result is a user-role message, as Cline stores them. */
function buildAgentLoop(iterations: number): ClineStorageMessage[] {
	const messages: ClineStorageMessage[] = [
		{ role: "user", content: [{ type: "text", text: "<task>Investigate the repository and fix the failing test.</task>" }] },
	]
	for (let i = 1; i <= iterations; i++) {
		const id = `toolu_${String(i).padStart(3, "0")}`
		const kind = i % 7
		if (kind === 1) {
			// Two parallel tool calls in one assistant turn, answered by consecutive tool_result blocks.
			messages.push({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `reasoning ${i}`, signature: `sig-${i}` },
					{ type: "text", text: `Reading two files (${i}).` },
					{ type: "tool_use", id: `${id}a`, name: "read_file", input: { path: `src/a${i}.ts` } },
					{ type: "tool_use", id: `${id}b`, name: "read_file", input: { path: `src/b${i}.ts` } },
				],
			})
			messages.push({
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: `${id}a`, content: `FILE_CONTENT_${i}_A` },
					{ type: "tool_result", tool_use_id: `${id}b`, content: [{ type: "text", text: `FILE_CONTENT_${i}_B` }] },
					{ type: "text", text: `<environment_details>iteration ${i}</environment_details>` },
				],
			})
			continue
		}
		messages.push({
			role: "assistant",
			content: [
				{ type: "text", text: `Step ${i}.` },
				{ type: "tool_use", id, name: kind === 4 ? "use_mcp_tool" : "execute_command", input: { command: `step ${i}` } },
			],
		})
		const result =
			kind === 2
				? { type: "tool_result" as const, tool_use_id: id, content: "", is_error: false } // empty output
				: kind === 3
					? { type: "tool_result" as const, tool_use_id: id, content: "COMMAND_ERROR exit 1", is_error: true }
					: kind === 4
						? {
								type: "tool_result" as const,
								tool_use_id: id,
								content: [
									{ type: "text" as const, text: JSON.stringify({ mcp: `MCP_RESULT_${i}`, items: [1, 2] }) },
								],
							}
						: kind === 5
							? {
									type: "tool_result" as const,
									tool_use_id: id,
									content: [
										{ type: "text" as const, text: "screenshot" },
										{
											type: "image" as const,
											source: { type: "base64" as const, media_type: "image/png" as const, data: PNG_1PX },
										},
									],
								}
							: kind === 6
								? { type: "tool_result" as const, tool_use_id: id, content: "x".repeat(200_000) } // large output
								: { type: "tool_result" as const, tool_use_id: id, content: `COMMAND_RESULT_${i}` }
		messages.push({ role: "user", content: [result] })
	}
	return messages
}

/** Indices of user-role messages in a serialized message list. */
const userIndices = (wireMessages: any[]) => wireMessages.flatMap((message, index) => (message.role === "user" ? [index] : []))

async function captureBedrockWire(options: Partial<AwsBedrockHandlerOptions>, messages: ClineStorageMessage[]): Promise<any> {
	const handler = new AwsBedrockHandler({ awsRegion: "us-gov-west-1", awsAuthentication: "credentials", ...options })
	let body: string | undefined
	handler["getBedrockClient"] = async () =>
		new BedrockRuntimeClient({
			region: "us-gov-west-1",
			maxAttempts: 1,
			credentials: { accessKeyId: "AKIASYNTHETICTEST000", secretAccessKey: "synthetic-secret-for-tests" },
			requestHandler: {
				handle: async (request: { body?: unknown }) => {
					body =
						typeof request.body === "string" ? request.body : Buffer.from(request.body as Uint8Array).toString("utf8")
					throw new WireCaptured("captured")
				},
			} as any,
		})
	try {
		for await (const _ of handler.createMessage(SYSTEM, messages)) {
			// drain
		}
	} catch (error) {
		if (!(error instanceof WireCaptured)) {
			throw error
		}
	}
	should.exist(body, "no Bedrock request was serialized")
	return JSON.parse(body as string)
}

const bedrockCachePoints = (wire: any) => [
	...(wire.system ?? []).filter((block: any) => block.cachePoint),
	...wire.messages.flatMap((message: any) => message.content.filter((block: any) => block.cachePoint)),
]

describe("Prompt cache wire format", () => {
	describe("Bedrock Converse (Claude)", () => {
		const claude = { apiModelId: "anthropic.claude-sonnet-5-5", awsBedrockUsePromptCache: true }

		it("advances both message checkpoints to the latest tool results on every step of a 28-iteration tool loop", async () => {
			const full = buildAgentLoop(28)
			for (let length = 1; length <= full.length; length += 2) {
				const wire = await captureBedrockWire(claude, full.slice(0, length))
				const users = userIndices(wire.messages)
				const withCache = wire.messages.flatMap((message: any, index: number) =>
					message.content.some((block: any) => block.cachePoint) ? [index] : [],
				)
				withCache.should.deepEqual(users.slice(-2), `checkpoints at prefix length ${length}`)
				for (const index of withCache) {
					const content = wire.messages[index].content
					// The checkpoint is the last block, after the tool results and any trailing text.
					content[content.length - 1].should.deepEqual({ cachePoint: { type: "default" } })
					content.length.should.be.above(1)
				}
				wire.system.should.deepEqual([{ text: SYSTEM }, { cachePoint: { type: "default" } }])
				bedrockCachePoints(wire).length.should.be.belowOrEqual(4)
			}
		})

		it("keeps tool results, errors, MCP JSON, images and large outputs intact around the checkpoint", async () => {
			const wire = await captureBedrockWire(claude, buildAgentLoop(28))
			const toolResults = wire.messages.flatMap((message: any) =>
				message.content.filter((block: any) => block.toolResult).map((block: any) => block.toolResult),
			)
			toolResults.length.should.equal(32) // 28 iterations, 4 of them with two parallel calls
			toolResults.filter((result: any) => result.status === "error").length.should.equal(4)
			JSON.stringify(wire).should.containEql("MCP_RESULT_4")
			toolResults
				.some((result: any) => result.content.some((part: any) => part.image?.source?.bytes === PNG_1PX))
				.should.be.true()
			toolResults.some((result: any) => result.content.some((part: any) => part.text?.length === 200_000)).should.be.true()
			// Reasoning blocks are not replayed through Converse and leave no empty assistant turn.
			JSON.stringify(wire).should.not.containEql("reasoning 1")
			for (const message of wire.messages) {
				message.content.length.should.be.above(0)
			}
		})

		it("follows user interruptions, resumed tasks and compacted histories", async () => {
			const compacted: ClineStorageMessage[] = [
				{ role: "user", content: "[Context summary] COMPACTION_SUMMARY_SENTINEL" },
				{ role: "assistant", content: "Continuing." },
				...buildAgentLoop(3).slice(1),
				{ role: "user", content: [{ type: "text", text: "[TASK RESUMPTION] interrupted by user" }] },
			]
			const wire = await captureBedrockWire(claude, compacted)
			const users = userIndices(wire.messages)
			for (const index of users.slice(-2)) {
				wire.messages[index].content.at(-1).should.deepEqual({ cachePoint: { type: "default" } })
			}
			wire.messages[0].content.should.deepEqual([{ text: "[Context summary] COMPACTION_SUMMARY_SENTINEL" }])
		})

		it("sends the 1h TTL on every checkpoint, and none when caching is off", async () => {
			const loop = buildAgentLoop(4)
			const hour = await captureBedrockWire({ ...claude, usePromptCache1h: true }, loop)
			const points = bedrockCachePoints(hour)
			points.length.should.equal(3)
			for (const point of points) {
				point.should.deepEqual({ cachePoint: { type: "default", ttl: "1h" } })
			}
			const off = await captureBedrockWire({ ...claude, awsBedrockUsePromptCache: false, usePromptCache1h: true }, loop)
			bedrockCachePoints(off).length.should.equal(0)
		})

		it("keeps checkpoints for custom inference profile ARNs and passes the ARN through unchanged", async () => {
			const arn = "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/synthetic"
			const handler = new AwsBedrockHandler({
				awsRegion: "us-gov-west-1",
				apiModelId: arn,
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: "anthropic.claude-haiku-5-5" as any,
				awsBedrockUsePromptCache: true,
			})
			let path: string | undefined
			let body: string | undefined
			handler["getBedrockClient"] = async () =>
				new BedrockRuntimeClient({
					region: "us-gov-west-1",
					maxAttempts: 1,
					credentials: { accessKeyId: "AKIASYNTHETICTEST000", secretAccessKey: "synthetic-secret-for-tests" },
					requestHandler: {
						handle: async (request: { path: string; body: string }) => {
							path = request.path
							body = request.body
							throw new WireCaptured("captured")
						},
					} as any,
				})
			await (async () => {
				for await (const _ of handler.createMessage(SYSTEM, buildAgentLoop(2))) {
					// drain
				}
			})().catch((error) => {
				if (!(error instanceof WireCaptured)) {
					throw error
				}
			})
			decodeURIComponent(path as string).should.containEql(arn)
			bedrockCachePoints(JSON.parse(body as string)).length.should.equal(3)
		})

		it("sends no cachePoint to Claude models without Bedrock prompt-cache support", async () => {
			const unsupported = Object.entries(bedrockModels)
				.filter(([id, info]) => id.startsWith("anthropic.") && !info.supportsPromptCache)
				.map(([id]) => id)
			unsupported.length.should.be.above(0)
			for (const apiModelId of unsupported) {
				const wire = await captureBedrockWire({ apiModelId, awsBedrockUsePromptCache: true }, buildAgentLoop(3))
				bedrockCachePoints(wire).length.should.equal(0, apiModelId)
			}
		})
	})

	describe("Bedrock Converse (OpenAI GPT-5.x)", () => {
		for (const apiModelId of ["openai.gpt-5.6-terra", "openai.gpt-5.6-terra:1m", "openai.gpt-5.6-luna", "openai.gpt-5.4"]) {
			it(`${apiModelId}: no cache metadata, unchanged reasoning fields and tool loop`, async () => {
				const wire = await captureBedrockWire(
					{ apiModelId, awsBedrockUsePromptCache: true, usePromptCache1h: true, reasoningEffort: "high" },
					buildAgentLoop(8),
				)
				bedrockCachePoints(wire).length.should.equal(0)
				JSON.stringify(wire).should.not.match(/cachePoint|cache_control|cacheControl/)
				wire.additionalModelRequestFields.should.deepEqual({ reasoning: { effort: "high" } })
				wire.system.should.deepEqual([{ text: SYSTEM }])
				wire.messages.flatMap((m: any) => m.content.filter((b: any) => b.toolResult)).length.should.equal(10) // iterations 1 and 8 make two parallel calls
			})
		}

		it("keeps the configured context windows of the fork's GPT-5.x and Claude 5.5 models", () => {
			const windows: Record<string, number> = {}
			for (const id of [
				"openai.gpt-5.6-terra",
				"openai.gpt-5.6-terra:1m",
				"openai.gpt-5.6-luna",
				"openai.gpt-5.4",
				"anthropic.claude-sonnet-5-5",
				"anthropic.claude-haiku-5-5",
			]) {
				windows[id] = (bedrockModels as Record<string, { contextWindow?: number }>)[id].contextWindow as number
			}
			windows.should.deepEqual({
				"openai.gpt-5.6-terra": 272_000,
				"openai.gpt-5.6-terra:1m": 900_000,
				"openai.gpt-5.6-luna": 272_000,
				"openai.gpt-5.4": 272_000,
				"anthropic.claude-sonnet-5-5": 200_000,
				"anthropic.claude-haiku-5-5": 200_000,
			})
		})
	})

	describe("Bedrock usage accounting", () => {
		async function usageFor(
			apiModelId: string,
			usage: Record<string, number>,
			options: Partial<AwsBedrockHandlerOptions> = {},
		) {
			const handler = new AwsBedrockHandler({
				awsRegion: "us-east-1",
				apiModelId,
				awsBedrockUsePromptCache: true,
				...options,
			})
			handler["getBedrockClient"] = async () =>
				({
					send: async () => ({
						stream: (async function* () {
							yield { messageStop: { stopReason: "end_turn" } }
							yield { metadata: { usage } }
						})(),
					}),
				}) as any
			const chunks: any[] = []
			for await (const chunk of handler.createMessage(SYSTEM, [{ role: "user", content: "hi" }])) {
				chunks.push(chunk)
			}
			return { chunk: chunks.find((c) => c.type === "usage"), info: handler.getModel().info }
		}

		it("bills Converse inputTokens as non-cached input, without subtracting cache tokens again", async () => {
			// Bedrock: inputTokens excludes cache reads/writes; total input = inputTokens + cacheRead + cacheWrite.
			const { chunk, info } = await usageFor("anthropic.claude-sonnet-5-5", {
				inputTokens: 1_200,
				outputTokens: 300,
				cacheReadInputTokens: 50_000,
				cacheWriteInputTokens: 1_500,
			})
			chunk.inputTokens.should.equal(1_200)
			chunk.cacheReadTokens.should.equal(50_000)
			chunk.cacheWriteTokens.should.equal(1_500)
			const expected =
				(1_200 * info.inputPrice! +
					300 * info.outputPrice! +
					1_500 * info.cacheWritesPrice! +
					50_000 * info.cacheReadsPrice!) /
				1_000_000
			chunk.totalCost.should.be.approximately(expected, 1e-12)
		})

		it("bills 1h cache writes at the 1h write price", async () => {
			const { chunk, info } = await usageFor(
				"anthropic.claude-sonnet-5-5",
				{ inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 10_000 },
				{ usePromptCache1h: true },
			)
			chunk.totalCost.should.be.approximately((10 * info.inputPrice! + 10_000 * info.cacheWritesPrice!) / 1_000_000, 1e-12)
			info.cacheWritesPrice!.should.equal(info.inputPrice! * 2)
		})

		it("leaves cost unchanged for models that report no cache tokens", async () => {
			const { chunk, info } = await usageFor("openai.gpt-5.6-terra", { inputTokens: 5_000, outputTokens: 700 })
			chunk.totalCost.should.be.approximately((5_000 * info.inputPrice! + 700 * info.outputPrice!) / 1_000_000, 1e-12)
		})
	})

	describe("Anthropic Messages API", () => {
		async function captureAnthropicWire(options: Record<string, unknown>, messages: ClineStorageMessage[]): Promise<any> {
			const handler = new AnthropicHandler({ apiKey: "sk-ant-synthetic-test-key", ...options })
			let body: string | undefined
			const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
				body = init?.body as string
				return new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
					{
						status: 400,
						headers: { "content-type": "application/json" },
					},
				)
			}) as typeof fetch
			await mockFetchForTesting(fakeFetch, async () => {
				try {
					for await (const _ of handler.createMessage(SYSTEM, messages)) {
						// drain
					}
				} catch {
					// expected: the fake endpoint rejects after capture
				}
			})
			should.exist(body, "no Anthropic request was sent")
			return JSON.parse(body as string)
		}

		const markers = (wire: any) =>
			wire.messages.flatMap((message: any, index: number) =>
				Array.isArray(message.content) && message.content.some((block: any) => block.cache_control) ? [index] : [],
			)

		it("moves cache_control to the latest tool results through a 28-iteration tool loop", async () => {
			const full = buildAgentLoop(28)
			for (const length of [1, 3, 15, 31, full.length]) {
				const wire = await captureAnthropicWire(
					{ apiModelId: "claude-sonnet-5-5", usePromptCache: true },
					full.slice(0, length),
				)
				markers(wire).should.deepEqual(userIndices(wire.messages).slice(-2))
				for (const index of markers(wire)) {
					wire.messages[index].content.at(-1).cache_control.should.deepEqual({ type: "ephemeral" })
				}
				wire.system.should.deepEqual([{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }])
			}
		})

		it("uses the 1h TTL on every breakpoint and sends none when caching is off", async () => {
			const loop = buildAgentLoop(4)
			const hour = await captureAnthropicWire(
				{ apiModelId: "claude-sonnet-5-5", usePromptCache: true, usePromptCache1h: true },
				loop,
			)
			JSON.stringify(hour)
				.match(/"cache_control":\{"type":"ephemeral","ttl":"1h"\}/g)!
				.length.should.equal(3)
			JSON.stringify(hour).should.not.match(/"cache_control":\{"type":"ephemeral"\}/)
			const off = await captureAnthropicWire({ apiModelId: "claude-sonnet-5-5", usePromptCache: false }, loop)
			JSON.stringify(off).should.not.containEql("cache_control")
		})
	})
})
