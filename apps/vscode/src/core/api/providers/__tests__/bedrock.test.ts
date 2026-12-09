import { ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime"
import { bedrockModels, vertexGlobalModels, vertexModels, withBedrockRegionPricing } from "@shared/api"
import should from "should"
import { Readable } from "stream"
import { getContextWindowInfo } from "@/core/context/context-management/context-window-utils"
import type { ClineStorageMessage } from "@/shared/messages/content"
import type { AwsBedrockHandlerOptions } from "../bedrock"
import { AwsBedrockHandler, getBedrockOpenAiGpt5ReasoningFields, isBedrockOpenAiGpt5Model } from "../bedrock"

describe("AwsBedrockHandler", () => {
	// Helper function to create a mock stream
	function createMockStream(chunks: any[]): Readable {
		const stream = new Readable({
			objectMode: true,
			read() {
				if (chunks.length > 0) {
					this.push(chunks.shift())
				} else {
					this.push(null)
				}
			},
		})
		return stream
	}

	// Helper function to collect generator results
	async function collectGeneratorResults(generator: AsyncGenerator<any>): Promise<any[]> {
		const results: any[] = []
		for await (const item of generator) {
			results.push(item)
		}
		return results
	}

	// Mock AWS Bedrock client
	class MockBedrockClient {
		private streamChunks: any[]

		constructor(streamChunks: any[]) {
			this.streamChunks = streamChunks
		}

		async send(_command: any): Promise<any> {
			return {
				stream: createMockStream(this.streamChunks),
			}
		}
	}

	describe("withTempEnv", () => {
		// Store original env vars for cleanup
		const originalEnv: Record<string, string | undefined> = {}

		beforeEach(() => {
			// Store original values before each test
			originalEnv.TEST_VAR = process.env.TEST_VAR
			originalEnv.ANOTHER_VAR = process.env.ANOTHER_VAR
			originalEnv.VAR1 = process.env.VAR1
			originalEnv.VAR2 = process.env.VAR2
			originalEnv.VAR3 = process.env.VAR3
			originalEnv.UNDEFINED_VAR = process.env.UNDEFINED_VAR
		})

		afterEach(() => {
			// Restore original values after each test
			Object.entries(originalEnv).forEach(([key, value]) => {
				if (value === undefined) {
					delete process.env[key]
				} else {
					process.env[key] = value
				}
			})
		})

		it("should restore original environment variables after operation", async () => {
			// Set initial environment
			process.env.TEST_VAR = "original"
			process.env.ANOTHER_VAR = "another"

			// Store original values
			const originalTestVar = process.env.TEST_VAR
			const originalAnotherVar = process.env.ANOTHER_VAR

			await AwsBedrockHandler["withTempEnv"](
				() => {
					process.env.TEST_VAR = "modified"
					delete process.env.ANOTHER_VAR
				},
				async () => {
					// Verify environment is modified
					process.env.TEST_VAR!.should.equal("modified")
					should.not.exist(process.env.ANOTHER_VAR)
					return "test"
				},
			)

			// Verify environment is restored
			process.env.TEST_VAR!.should.equal(originalTestVar)
			process.env.ANOTHER_VAR!.should.equal(originalAnotherVar)
		})

		it("should handle undefined environment variables", async () => {
			await AwsBedrockHandler["withTempEnv"](
				() => {
					delete process.env.UNDEFINED_VAR
				},
				async () => {
					should.not.exist(process.env.UNDEFINED_VAR)
					return "test"
				},
			)

			// Verify undefined variable is not present
			should.not.exist(process.env.UNDEFINED_VAR)
		})

		it("should handle errors and still restore environment", async () => {
			// Set initial environment
			process.env.TEST_VAR = "original"

			try {
				await AwsBedrockHandler["withTempEnv"](
					() => {
						process.env.TEST_VAR = "modified"
					},
					async () => {
						throw new Error("Test error")
					},
				)
				should.fail(null, null, "Expected error was not thrown", "throw")
			} catch (error) {
				;(error as Error).message.should.equal("Test error")
			}

			// Verify environment is restored even after error
			process.env.TEST_VAR!.should.equal("original")
		})

		it("should handle multiple environment variable changes", async () => {
			// Set initial environment
			process.env.VAR1 = "original1"
			process.env.VAR2 = "original2"
			process.env.VAR3 = "original3"

			// Store original values
			const originalVar1 = process.env.VAR1
			const originalVar2 = process.env.VAR2
			const originalVar3 = process.env.VAR3

			await AwsBedrockHandler["withTempEnv"](
				() => {
					process.env.VAR1 = "modified1"
					process.env.VAR2 = "modified2"
					delete process.env.VAR3
				},
				async () => {
					// Verify environment is modified
					process.env.VAR1!.should.equal("modified1")
					process.env.VAR2!.should.equal("modified2")
					should.not.exist(process.env.VAR3)
					return "test"
				},
			)

			// Verify environment is restored
			process.env.VAR1!.should.equal(originalVar1)
			process.env.VAR2!.should.equal(originalVar2)
			process.env.VAR3!.should.equal(originalVar3)
		})

		it("should work with AWS_PROFILE", async () => {
			process.env["AWS_PROFILE"] = "test-profile"

			const preAWSProfile = process.env["AWS_PROFILE"]

			await AwsBedrockHandler["withTempEnv"](
				() => {
					delete process.env["AWS_PROFILE"]
				},
				async () => {
					should.not.exist(process.env["AWS_PROFILE"])
					return "test"
				},
			)

			process.env["AWS_PROFILE"]!.should.equal(preAWSProfile)
		})

		it("should work with AWS_BEARER_TOKEN_BEDROCK", async () => {
			process.env["AWS_BEARER_TOKEN_BEDROCK"] = "test-key"

			const preAWSProfile = process.env["AWS_BEARER_TOKEN_BEDROCK"]

			await AwsBedrockHandler["withTempEnv"](
				() => {
					delete process.env["AWS_BEARER_TOKEN_BEDROCK"]
				},
				async () => {
					should.not.exist(process.env["AWS_BEARER_TOKEN_BEDROCK"])
					return "test"
				},
			)

			process.env["AWS_BEARER_TOKEN_BEDROCK"]!.should.equal(preAWSProfile)
		})
	})

	describe("model metadata parity", () => {
		it("should mark Bedrock Opus 4.7 variants as global-endpoint capable", () => {
			bedrockModels["anthropic.claude-opus-4-7"].supportsGlobalEndpoint.should.equal(true)
			bedrockModels["anthropic.claude-opus-4-7:1m"].supportsGlobalEndpoint.should.equal(true)
		})

		it("should mark Bedrock Opus 4.8 variants as global-endpoint capable", () => {
			bedrockModels["anthropic.claude-opus-4-8"].supportsGlobalEndpoint.should.equal(true)
			bedrockModels["anthropic.claude-opus-4-8:1m"].supportsGlobalEndpoint.should.equal(true)
		})

		it("should mark Bedrock Opus 5 variants as global-endpoint capable", () => {
			bedrockModels["anthropic.claude-opus-5"].supportsGlobalEndpoint.should.equal(true)
			bedrockModels["anthropic.claude-opus-5:1m"].supportsGlobalEndpoint.should.equal(true)
		})

		it("should mark Bedrock Fable 5 variants as global-endpoint capable", () => {
			bedrockModels["anthropic.claude-fable-5"].supportsGlobalEndpoint.should.equal(true)
			bedrockModels["anthropic.claude-fable-5:1m"].supportsGlobalEndpoint.should.equal(true)
		})

		it("should mark Bedrock Sonnet 5 variants as global-endpoint capable", () => {
			bedrockModels["anthropic.claude-sonnet-5"].supportsGlobalEndpoint.should.equal(true)
			bedrockModels["anthropic.claude-sonnet-5:1m"].supportsGlobalEndpoint.should.equal(true)
		})

		it("should include NVIDIA Nemotron 3 Super 120B with Bedrock limits and pricing", () => {
			const model = bedrockModels["nvidia.nemotron-super-3-120b"]
			model.maxTokens.should.equal(32_000)
			model.contextWindow.should.equal(256_000)
			model.supportsImages.should.equal(false)
			model.supportsPromptCache.should.equal(false)
			model.inputPrice.should.equal(0.18)
			model.outputPrice.should.equal(0.78)
			model.requiresNativeToolCalls.should.equal(true)
		})

		it("should include Vertex Opus 4.7 variants in the derived global model list", () => {
			vertexModels["claude-opus-4-7"].supportsGlobalEndpoint.should.equal(true)
			vertexModels["claude-opus-4-7:1m"].supportsGlobalEndpoint.should.equal(true)
			vertexGlobalModels.should.have.property("claude-opus-4-7")
			vertexGlobalModels.should.have.property("claude-opus-4-7:1m")
		})

		it("should include Vertex Opus 4.8 variants in the derived global model list", () => {
			vertexModels["claude-opus-4-8"].supportsGlobalEndpoint.should.equal(true)
			vertexModels["claude-opus-4-8:1m"].supportsGlobalEndpoint.should.equal(true)
			vertexGlobalModels.should.have.property("claude-opus-4-8")
			vertexGlobalModels.should.have.property("claude-opus-4-8:1m")
		})

		it("should include Vertex Opus 5 variants in the derived global model list", () => {
			vertexModels["claude-opus-5"].supportsGlobalEndpoint.should.equal(true)
			vertexModels["claude-opus-5:1m"].supportsGlobalEndpoint.should.equal(true)
			vertexGlobalModels.should.have.property("claude-opus-5")
			vertexGlobalModels.should.have.property("claude-opus-5:1m")
		})

		it("should include Vertex Fable 5 variants in the derived global model list", () => {
			vertexModels["claude-fable-5"].supportsGlobalEndpoint.should.equal(true)
			vertexModels["claude-fable-5:1m"].supportsGlobalEndpoint.should.equal(true)
			vertexGlobalModels.should.have.property("claude-fable-5")
			vertexGlobalModels.should.have.property("claude-fable-5:1m")
		})
	})

	const mockOptions: AwsBedrockHandlerOptions = {
		apiModelId: "anthropic.claude-3-7-sonnet-20250219-v1:0",
		awsRegion: "us-east-1",
		awsAccessKey: "test-key",
		awsSecretKey: "test-secret",
		awsSessionToken: "",
		awsUseProfile: false,
		awsProfile: "",
		awsBedrockApiKey: "",
		awsBedrockUsePromptCache: false,
		awsUseCrossRegionInference: false,
		awsUseGlobalInference: false,
		awsBedrockEndpoint: "",
		awsBedrockCustomSelected: false,
		awsBedrockCustomModelBaseId: undefined,
		thinkingBudgetTokens: 1600,
	}

	describe("Nemotron native tool calling", () => {
		it("should preserve an inference-profile ARN and emit a complete native execute_command call", async () => {
			const profileArn = "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/test-profile"
			const handler = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: profileArn,
				awsRegion: "us-gov-west-1",
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: "nvidia.nemotron-super-3-120b",
			})

			const mockChunks = [
				{ messageStart: { role: "assistant" } },
				{
					contentBlockStart: {
						contentBlockIndex: 0,
						start: { toolUse: { toolUseId: "tool-1", name: "execute_command" } },
					},
				},
				{
					contentBlockDelta: {
						contentBlockIndex: 0,
						delta: { toolUse: { input: '{"command":"pwd","requires_approval":false}' } },
					},
				},
				{ contentBlockStop: { contentBlockIndex: 0 } },
				{ messageStop: { stopReason: "tool_use" } },
			]

			let capturedCommand: ConverseStreamCommand | undefined
			handler["getBedrockClient"] = async () =>
				({
					send: async (command: ConverseStreamCommand) => {
						capturedCommand = command
						return { stream: createMockStream([...mockChunks]) }
					},
				}) as any

			const tools = [
				{
					name: "execute_command",
					description: "Execute a command",
					input_schema: {
						type: "object" as const,
						properties: {
							command: { type: "string" },
							requires_approval: { type: "boolean" },
						},
						required: ["command", "requires_approval"],
					},
				},
			]

			const results = await collectGeneratorResults(
				handler.createMessage("You are Cline.", [{ role: "user", content: "Show the directory" }], tools),
			)

			should.exist(capturedCommand)
			const input = capturedCommand!.input
			input.modelId!.should.equal(profileArn)
			input.inferenceConfig?.temperature?.should.equal(1)
			input.inferenceConfig?.topP?.should.equal(0.95)
			input.toolConfig?.tools?.should.have.length(1)
			const toolSpec = input.toolConfig?.tools?.[0]?.toolSpec
			should.exist(toolSpec)
			;(toolSpec as any).inputSchema.json.required.should.deepEqual(["command", "requires_approval"])

			results.should.have.length(1)
			results[0].type.should.equal("tool_calls")
			results[0].tool_call.function.name.should.equal("execute_command")
			JSON.parse(results[0].tool_call.function.arguments).should.deepEqual({
				command: "pwd",
				requires_approval: false,
			})
		})
	})

	describe("OpenAI GPT-5.x base inference models", () => {
		const gptIds = ["openai.gpt-5.6-luna", "openai.gpt-5.6-terra", "openai.gpt-5.4"] as const
		const profileArn = "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/gpt-profile"
		const tools = [
			{
				name: "execute_command",
				description: "Execute a command",
				input_schema: {
					type: "object" as const,
					properties: { command: { type: "string" }, requires_approval: { type: "boolean" } },
					required: ["command", "requires_approval"],
				},
			},
		]

		function capture(handler: AwsBedrockHandler, chunks: any[]) {
			const sent: any[] = []
			handler["getBedrockClient"] = async () =>
				({
					send: async (command: any) => {
						sent.push(command)
						return { stream: createMockStream([...chunks]) }
					},
				}) as any
			return sent
		}

		it("lists all three models in the Bedrock base inference model registry with AWS model-card limits", () => {
			const keys = Object.keys(bedrockModels)
			for (const id of gptIds) {
				keys.should.containEql(id)
				const m = bedrockModels[id]
				m.contextWindow.should.equal(272_000)
				m.maxTokens.should.equal(128_000)
				m.supportsImages.should.equal(true)
				m.supportsPromptCache.should.equal(false)
				m.tiers!.should.have.length(2)
				m.tiers![0].contextWindow.should.equal(272_000)
				m.supportsGlobalEndpoint!.should.equal(true)
			}
			bedrockModels["openai.gpt-5.6-luna"].inputPrice.should.equal(0.22)
			bedrockModels["openai.gpt-5.6-luna"].outputPrice.should.equal(1.32)
			bedrockModels["openai.gpt-5.6-terra"].inputPrice.should.equal(2.2)
			bedrockModels["openai.gpt-5.6-terra"].outputPrice.should.equal(13.2)
			bedrockModels["openai.gpt-5.4"].inputPrice.should.equal(2.75)
			bedrockModels["openai.gpt-5.4"].outputPrice.should.equal(16.5)
		})

		it("keeps existing GPT-OSS, NVIDIA and Claude entries", () => {
			for (const id of [
				"openai.gpt-oss-120b",
				"openai.gpt-oss-20b-1:0",
				"nvidia.nemotron-super-3-120b",
				"anthropic.claude-sonnet-5-5",
			]) {
				Object.keys(bedrockModels).should.containEql(id)
			}
		})

		for (const baseId of gptIds) {
			it(`streams native tool calls for ${baseId} through a custom application inference profile ARN`, async () => {
				const handler = new AwsBedrockHandler({
					...mockOptions,
					apiModelId: profileArn,
					awsRegion: "us-gov-west-1",
					awsUseCrossRegionInference: true,
					awsBedrockCustomSelected: true,
					awsBedrockCustomModelBaseId: baseId,
				})
				const govInfo = withBedrockRegionPricing(bedrockModels[baseId], "us-gov-west-1")
				handler.getModel().id.should.equal(profileArn)
				handler.getModel().info.should.deepEqual(govInfo)
				;(await handler.getModelId()).should.equal(profileArn)

				const sent = capture(handler, [
					{ messageStart: { role: "assistant" } },
					{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Checking." } } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{
						contentBlockStart: {
							contentBlockIndex: 1,
							start: { toolUse: { toolUseId: "call-1", name: "execute_command" } },
						},
					},
					{
						contentBlockDelta: {
							contentBlockIndex: 1,
							delta: { toolUse: { input: '{"command":"pwd","requires_approval":false}' } },
						},
					},
					{ contentBlockStop: { contentBlockIndex: 1 } },
					{ messageStop: { stopReason: "tool_use" } },
					{ metadata: { usage: { inputTokens: 1000, outputTokens: 100 } } },
				])

				const results = await collectGeneratorResults(
					handler.createMessage("You are Cline.", [{ role: "user", content: "Show the directory" }], tools),
				)

				sent.should.have.length(1)
				sent[0].should.be.instanceOf(ConverseStreamCommand)
				const input = sent[0].input
				input.modelId.should.equal(profileArn)
				input.inferenceConfig.should.deepEqual({ maxTokens: 128_000 })
				should.not.exist(input.additionalModelRequestFields)
				input.toolConfig.tools.should.have.length(1)

				const text = results.filter((r) => r.type === "text").map((r) => r.text)
				text.join("").should.equal("Checking.")
				const call = results.find((r) => r.type === "tool_calls")
				should.exist(call)
				call.tool_call.function.name.should.equal("execute_command")
				JSON.parse(call.tool_call.function.arguments).should.deepEqual({ command: "pwd", requires_approval: false })
				const usage = results.find((r) => r.type === "usage")
				usage.inputTokens.should.equal(1000)
				usage.totalCost.should.be.approximately(
					(1000 * bedrockModels[baseId].govCloudPricing!.inputPrice +
						100 * bedrockModels[baseId].govCloudPricing!.outputPrice) /
						1_000_000,
					1e-12,
				)
			})
		}

		const allGptIds = gptIds.flatMap((id) => [id, `${id}:1m`] as const)

		it("adds 272K base and 900K :1m entries that never exceed the shared 1.05M input+output limit", () => {
			for (const id of gptIds) {
				bedrockModels[`${id}:1m`].contextWindow.should.equal(900_000)
				bedrockModels[`${id}:1m`].maxTokens.should.equal(128_000)
				isBedrockOpenAiGpt5Model(`${id}:1m`).should.equal(true)
			}
			for (const id of allGptIds) {
				const info = bedrockModels[id]
				;(info.contextWindow + info.maxTokens).should.be.belowOrEqual(1_050_000)
				const { maxAllowedSize } = getContextWindowInfo({ getModel: () => ({ id, info }) } as any)
				;(maxAllowedSize + info.maxTokens).should.be.belowOrEqual(1_050_000)
			}
			isBedrockOpenAiGpt5Model("openai.gpt-oss-120b").should.equal(false)
		})

		it("uses GovCloud prices only in us-gov-* regions without mutating bedrockModels", () => {
			const expected = {
				"openai.gpt-5.6-luna": [0.27, 1.62, 0.027, 0.54, 2.43, 0.054],
				"openai.gpt-5.6-terra": [2.7, 16.2, 0.27, 5.4, 24.3, 0.54],
				"openai.gpt-5.4": [3.375, 20.25, 0.3375, 6.75, 30.375, 0.675],
			} as const
			for (const id of allGptIds) {
				const base = id.replace(":1m", "") as keyof typeof expected
				const [inP, outP, cacheP, inLong, outLong, cacheLong] = expected[base]
				const before = JSON.stringify(bedrockModels[id])
				const gov = new AwsBedrockHandler({ ...mockOptions, apiModelId: id, awsRegion: "us-gov-west-1" }).getModel().info
				gov.inputPrice!.should.equal(inP)
				gov.outputPrice!.should.equal(outP)
				gov.cacheReadsPrice!.should.equal(cacheP)
				gov.tiers![1].should.containDeep({ inputPrice: inLong, outputPrice: outLong, cacheReadsPrice: cacheLong })
				gov.contextWindow!.should.equal(bedrockModels[id].contextWindow)
				const commercial = new AwsBedrockHandler({ ...mockOptions, apiModelId: id, awsRegion: "us-east-1" }).getModel()
					.info
				commercial.should.equal(bedrockModels[id])
				JSON.stringify(bedrockModels[id]).should.equal(before)
			}
			// Models without govCloudPricing are unchanged in GovCloud.
			const claude = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: "anthropic.claude-sonnet-5-5",
				awsRegion: "us-gov-west-1",
			}).getModel().info
			claude.should.equal(bedrockModels["anthropic.claude-sonnet-5-5"])
		})

		it("bills GovCloud requests above 272K input at the gov long-context tier", async () => {
			const handler = new AwsBedrockHandler({ ...mockOptions, apiModelId: "openai.gpt-5.4:1m", awsRegion: "us-gov-west-1" })
			capture(handler, [
				{ messageStop: { stopReason: "end_turn" } },
				{ metadata: { usage: { inputTokens: 300_000, outputTokens: 1000 } } },
			])
			const results = await collectGeneratorResults(handler.createMessage("sys", [{ role: "user", content: "hi" }]))
			const usage = results.find((r) => r.type === "usage")
			usage.totalCost.should.be.approximately((300_000 * 6.75 + 1000 * 30.375) / 1_000_000, 1e-9)
		})

		it("strips :1m before sending non-custom IDs and passes custom ARNs through unchanged", async () => {
			const nonCustom = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: "openai.gpt-5.4:1m",
				awsRegion: "us-gov-west-1",
			})
			;(await nonCustom.getModelId()).should.equal("us-gov.openai.gpt-5.4:1m")
			const sent = capture(nonCustom, [{ messageStop: { stopReason: "end_turn" } }])
			await collectGeneratorResults(nonCustom.createMessage("sys", [{ role: "user", content: "hi" }]))
			sent[0].input.modelId.should.equal("us-gov.openai.gpt-5.4")

			const custom = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: profileArn,
				awsRegion: "us-gov-west-1",
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: "openai.gpt-5.6-terra:1m",
			})
			custom.getModel().info.contextWindow!.should.equal(900_000)
			const customSent = capture(custom, [{ messageStop: { stopReason: "end_turn" } }])
			await collectGeneratorResults(custom.createMessage("sys", [{ role: "user", content: "hi" }]))
			customSent[0].should.be.instanceOf(ConverseStreamCommand)
			customSent[0].input.modelId.should.equal(profileArn)
		})

		it("sends reasoning effort explicitly (including none) and nothing when unset or unsupported", async () => {
			for (const effort of ["none", "low", "medium", "high", "xhigh"]) {
				const handler = new AwsBedrockHandler({
					...mockOptions,
					apiModelId: "openai.gpt-5.6-luna",
					awsRegion: "us-gov-west-1",
					reasoningEffort: effort,
				})
				const sent = capture(handler, [{ messageStop: { stopReason: "end_turn" } }])
				await collectGeneratorResults(handler.createMessage("sys", [{ role: "user", content: "hi" }]))
				sent[0].input.additionalModelRequestFields.should.deepEqual({ reasoning: { effort } })
				should.not.exist(getBedrockOpenAiGpt5ReasoningFields(effort, false))
			}
			for (const effort of [undefined, "", "max", "bogus"]) {
				should.not.exist(getBedrockOpenAiGpt5ReasoningFields(effort))
				const handler = new AwsBedrockHandler({ ...mockOptions, apiModelId: "openai.gpt-5.4", reasoningEffort: effort })
				const sent = capture(handler, [{ messageStop: { stopReason: "end_turn" } }])
				await collectGeneratorResults(handler.createMessage("sys", [{ role: "user", content: "hi" }]))
				should.not.exist(sent[0].input.additionalModelRequestFields)
			}
		})

		it("routes bare GPT-5.x IDs through the us-gov. geo profile in GovCloud", async () => {
			for (const id of gptIds) {
				for (const awsUseCrossRegionInference of [false, true]) {
					const handler = new AwsBedrockHandler({
						...mockOptions,
						apiModelId: id,
						awsRegion: "us-gov-west-1",
						awsUseCrossRegionInference,
						awsUseGlobalInference: true,
					})
					;(await handler.getModelId()).should.equal(`us-gov.${id}`)
				}
			}
		})

		it("uses the global. profile outside GovCloud when global inference is enabled", async () => {
			for (const id of gptIds) {
				const handler = new AwsBedrockHandler({
					...mockOptions,
					apiModelId: id,
					awsRegion: "eu-west-1",
					awsUseCrossRegionInference: true,
					awsUseGlobalInference: true,
				})
				;(await handler.getModelId()).should.equal(`global.${id}`)
			}
		})

		it("replaces images inside tool results with text but keeps user images", async () => {
			const handler = new AwsBedrockHandler({ ...mockOptions, apiModelId: "openai.gpt-5.4", awsRegion: "us-gov-west-1" })
			const sent = capture(handler, [{ messageStop: { stopReason: "end_turn" } }])
			const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } } as any
			const messages: ClineStorageMessage[] = [
				{ role: "user", content: [{ type: "text", text: "look" }, image] },
				{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "browser_action", input: {} }] as any },
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }, image] }] as any,
				},
			]
			await collectGeneratorResults(handler.createMessage("sys", messages, tools))
			const msgs = sent[0].input.messages
			should.exist(msgs[0].content.find((b: any) => b.image))
			const toolResult = msgs[2].content[0].toolResult
			toolResult.content.should.have.length(2)
			toolResult.content.every((b: any) => !b.image).should.equal(true)
		})

		it("keeps GPT-OSS on the existing non-streaming Converse path", async () => {
			const handler = new AwsBedrockHandler({ ...mockOptions, apiModelId: "openai.gpt-oss-120b" })
			const sent: any[] = []
			handler["getBedrockClient"] = async () =>
				({
					send: async (command: any) => {
						sent.push(command)
						return { output: { message: { content: [{ text: "hi" }] } }, usage: { inputTokens: 1, outputTokens: 1 } }
					},
				}) as any
			await collectGeneratorResults(handler.createMessage("sys", [{ role: "user", content: "hi" }]))
			sent.should.have.length(1)
			sent[0].should.not.be.instanceOf(ConverseStreamCommand)
			sent[0].input.inferenceConfig.temperature.should.equal(0)
		})
	})

	describe("Nemotron </invoke> repetition containment", () => {
		const CLOSER = "</invoke>"
		const profileArn = "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/synthetic"
		const textChunk = (text: string, i = 0) => ({ contentBlockDelta: { contentBlockIndex: i, delta: { text } } })

		function makeHandler(baseId: string, chunks: any[], onReturn?: () => void) {
			const handler = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: profileArn,
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: baseId,
			})
			let sends = 0
			handler["getBedrockClient"] = async () =>
				({
					send: async () => {
						sends++
						const queue = [...chunks]
						return {
							stream: {
								[Symbol.asyncIterator]: () => ({
									next: async () =>
										queue.length ? { value: queue.shift(), done: false } : { value: undefined, done: true },
									return: async () => {
										onReturn?.()
										return { value: undefined, done: true }
									},
								}),
							},
						}
					},
				}) as any
			return { handler, sends: () => sends }
		}

		async function run(handler: AwsBedrockHandler) {
			const out: any[] = []
			let error: any
			try {
				for await (const c of handler.createMessage("sys", [{ role: "user", content: "hi" }])) out.push(c)
			} catch (e) {
				error = e
			}
			return { out, error }
		}

		it("stops a single delta containing a flood of closers, no retry, releases stream", async () => {
			let released = 0
			const { handler, sends } = makeHandler(
				"nvidia.nemotron-super-3-120b",
				[textChunk(`<invoke name="read_file">\n<parameter name="path">x.mjs</parameter>\n` + CLOSER.repeat(3000))],
				() => released++,
			)
			const { out, error } = await run(handler)
			should.exist(error)
			error.name.should.equal("NonRetriableStreamError")
			out.filter((c) => c.type === "tool_calls").should.have.length(0)
			sends().should.equal(1)
			released.should.equal(1)
		})

		it("detects closers split across tag boundaries and deltas", async () => {
			const parts: any[] = []
			const flood = CLOSER.repeat(30)
			for (let i = 0; i < flood.length; i += 4) parts.push(textChunk(flood.slice(i, i + 4)))
			const { handler, sends } = makeHandler("nvidia.nemotron-super-3-120b", parts)
			const { error } = await run(handler)
			error.name.should.equal("NonRetriableStreamError")
			sends().should.equal(1)
		})

		it("keeps ordinary text and a legitimate quoted invoke example intact", async () => {
			const chunks = [
				textChunk('Example: <invoke name="a"></invoke>\n'),
				textChunk(`${CLOSER} ${CLOSER}`),
				textChunk(" done <inv"),
				textChunk("oke> end"),
			]
			const { handler } = makeHandler("nvidia.nemotron-super-3-120b", chunks)
			const { out, error } = await run(handler)
			should.not.exist(error)
			out.map((c) => c.text)
				.join("")
				.should.containEql("done <invoke> end")
		})

		it("resets detector state between blocks and responses", async () => {
			const nineteen = CLOSER.repeat(19)
			const chunks = [textChunk(nineteen), { contentBlockStop: { contentBlockIndex: 0 } }, textChunk(nineteen, 1)]
			const first = makeHandler("nvidia.nemotron-super-3-120b", chunks)
			should.not.exist((await run(first.handler)).error)
			should.not.exist((await run(first.handler)).error)
		})

		it("assembles fragmented native toolUse JSON and keeps tool ids isolated", async () => {
			const chunks = [
				{ contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t1", name: "read_file" } } } },
				{ contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"path":' } } } },
				{ contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: "t2", name: "list_files" } } } },
				{ contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"path":"."}' } } } },
				{ contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '"x.mjs"}' } } } },
				{ contentBlockStop: { contentBlockIndex: 0 } },
				{ contentBlockStop: { contentBlockIndex: 1 } },
			]
			const { handler } = makeHandler("nvidia.nemotron-super-3-120b", chunks)
			const { out, error } = await run(handler)
			should.not.exist(error)
			const calls = out.filter((c) => c.type === "tool_calls").map((c) => c.tool_call.function)
			calls
				.filter((c) => c.id === "t1")
				.map((c) => c.arguments)
				.join("")
				.should.equal('{"path":"x.mjs"}')
			calls
				.filter((c) => c.id === "t2")
				.map((c) => c.arguments)
				.join("")
				.should.equal('{"path":"."}')
		})

		it("does not apply the guard to non-Nemotron models", async () => {
			const { handler } = makeHandler("anthropic.claude-sonnet-5", [textChunk(CLOSER.repeat(100))])
			const { out, error } = await run(handler)
			should.not.exist(error)
			out.should.have.length(1)
		})

		it("task-level retry gates recognise NonRetriableStreamError", () => {
			const src = require("fs").readFileSync(require("path").join(__dirname, "../../../task/index.ts"), "utf8")
			;(src.match(/instanceof NonRetriableStreamError/g) || []).length.should.equal(3)
		})
	})

	const mockModelInfo = {
		maxTokens: 8192,
		contextWindow: 200000,
		supportsPromptCache: true,
		supportsImages: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheReadsPrice: 0.3,
	}

	describe("adaptive thinking for custom Bedrock profiles", () => {
		const profileArn = "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/test-profile"

		async function captureAnthropicCommand(reasoningEffort: string) {
			const handler = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: profileArn,
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: "anthropic.claude-sonnet-5",
				reasoningEffort,
				thinkingBudgetTokens: 1600,
			})
			let capturedCommand: any
			handler["executeConverseStream"] = async function* (command: any) {
				capturedCommand = command
			}
			const generator = handler["createAnthropicMessage"]("system", [], profileArn, handler.getModel(), false)
			for await (const _ of generator) {
				// drain
			}
			return capturedCommand
		}

		it("should omit legacy thinking.type=enabled when Adaptive Thinking is none", async () => {
			const command = await captureAnthropicCommand("none")
			should.exist(command)
			should.not.exist(command.input.additionalModelRequestFields.thinking)
			should.not.exist(command.input.additionalModelRequestFields.output_config)
			should.not.exist(command.input.inferenceConfig.temperature)
		})

		it("should use adaptive thinking and output_config effort for profile ARNs", async () => {
			const command = await captureAnthropicCommand("medium")
			command.input.additionalModelRequestFields.thinking.should.deepEqual({ type: "adaptive" })
			command.input.additionalModelRequestFields.output_config.should.deepEqual({ effort: "medium" })
			should.not.exist(command.input.inferenceConfig.temperature)
		})
	})

	describe("1-hour prompt cache", () => {
		const profileArn = "arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/cache-profile"

		async function captureCommand(options: Partial<AwsBedrockHandlerOptions>) {
			const handler = new AwsBedrockHandler({ ...mockOptions, awsBedrockUsePromptCache: true, ...options })
			let capturedCommand: any
			handler["executeConverseStream"] = async function* (command: any) {
				capturedCommand = command
			}
			const messages = [
				{ role: "user" as const, content: "first" },
				{ role: "assistant" as const, content: "reply" },
				{ role: "user" as const, content: "second" },
			]
			const generator = handler["createAnthropicMessage"]("system", messages, "model", handler.getModel(), false)
			for await (const _ of generator) {
				// drain
			}
			return { command: capturedCommand, handler }
		}

		const cachePoints = (command: any) => [
			...command.input.system.filter((b: any) => b.cachePoint).map((b: any) => b.cachePoint),
			...command.input.messages.flatMap((m: any) =>
				m.content.filter((b: any) => b.cachePoint).map((b: any) => b.cachePoint),
			),
		]

		it("sends ttl 1h on every cache point when enabled for a supported Claude model", async () => {
			const { command } = await captureCommand({ apiModelId: "anthropic.claude-sonnet-5-5", usePromptCache1h: true })
			const points = cachePoints(command)
			points.length.should.equal(3)
			for (const point of points) {
				point.should.deepEqual({ type: "default", ttl: "1h" })
			}
		})

		it("omits ttl when the setting is off", async () => {
			const { command } = await captureCommand({ apiModelId: "anthropic.claude-sonnet-5-5", usePromptCache1h: false })
			for (const point of cachePoints(command)) {
				point.should.deepEqual({ type: "default" })
			}
		})

		it("omits ttl for Claude models Bedrock does not allow 1h on", async () => {
			const { command } = await captureCommand({
				apiModelId: "anthropic.claude-sonnet-4-20250514-v1:0",
				usePromptCache1h: true,
			})
			cachePoints(command).length.should.equal(3)
			for (const point of cachePoints(command)) {
				point.should.deepEqual({ type: "default" })
			}
		})

		it("uses the custom profile's base model to decide 1h support", async () => {
			const { command } = await captureCommand({
				apiModelId: profileArn,
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: "anthropic.claude-opus-5-5",
				usePromptCache1h: true,
			})
			for (const point of cachePoints(command)) {
				point.should.deepEqual({ type: "default", ttl: "1h" })
			}
		})

		it("bills cache writes at 2x input while 1h is active", () => {
			const base = new AwsBedrockHandler({ ...mockOptions, apiModelId: "anthropic.claude-sonnet-5-5" }).getModel().info
			const on = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: "anthropic.claude-sonnet-5-5",
				awsBedrockUsePromptCache: true,
				usePromptCache1h: true,
			}).getModel().info
			on.cacheWritesPrice!.should.equal(base.inputPrice! * 2)
			on.cacheReadsPrice!.should.equal(base.cacheReadsPrice!)
			on.inputPrice!.should.equal(base.inputPrice!)
		})
	})

	describe("keep cache warm", () => {
		const keepWarmOptions = {
			...mockOptions,
			apiModelId: "anthropic.claude-sonnet-5-5",
			awsBedrockUsePromptCache: true,
			promptCacheKeepWarm: true,
			thinkingBudgetTokens: 0,
		}

		it("reports the TTL only for Claude with prompt caching, the setting on and thinking off", () => {
			;(new AwsBedrockHandler(keepWarmOptions).getCacheKeepAliveTtlSeconds() as number).should.equal(300)
			;(
				new AwsBedrockHandler({ ...keepWarmOptions, usePromptCache1h: true }).getCacheKeepAliveTtlSeconds() as number
			).should.equal(3600)
			should.not.exist(
				new AwsBedrockHandler({ ...keepWarmOptions, promptCacheKeepWarm: false }).getCacheKeepAliveTtlSeconds(),
			)
			should.not.exist(
				new AwsBedrockHandler({ ...keepWarmOptions, awsBedrockUsePromptCache: false }).getCacheKeepAliveTtlSeconds(),
			)
			should.not.exist(
				new AwsBedrockHandler({ ...keepWarmOptions, apiModelId: "amazon.nova-pro-v1:0" }).getCacheKeepAliveTtlSeconds(),
			)
			should.not.exist(
				new AwsBedrockHandler({ ...keepWarmOptions, thinkingBudgetTokens: 2048 }).getCacheKeepAliveTtlSeconds(),
			)
		})

		it("uses the custom profile's base model to decide", () => {
			const handler = new AwsBedrockHandler({
				...keepWarmOptions,
				apiModelId: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/p",
				awsBedrockCustomSelected: true,
				awsBedrockCustomModelBaseId: "anthropic.claude-opus-5-5" as any,
			})
			;(handler.getCacheKeepAliveTtlSeconds() as number).should.equal(300)
		})

		it("sends the same Converse request with maxTokens 1 and the abort signal, and returns its usage", async () => {
			const handler = new AwsBedrockHandler(keepWarmOptions)
			const sent: Array<{ command: any; options: any }> = []
			handler["getBedrockClient"] = async () =>
				({
					send: async (command: any, options: any) => {
						sent.push({ command, options })
						return {
							stream: (async function* () {
								yield {
									metadata: { usage: { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 30_000 } },
								}
							})(),
						}
					},
				}) as any
			const messages: ClineStorageMessage[] = [
				{ role: "user", content: "first" },
				{ role: "assistant", content: "reply" },
				{ role: "user", content: "second" },
			]
			await collectGeneratorResults(handler.createMessage("system", messages))
			const controller = new AbortController()
			const usage = await handler.keepCacheWarm("system", messages, undefined, controller.signal)

			sent.should.have.length(2)
			const real = sent[0].command.input
			const ping = sent[1].command.input
			ping.inferenceConfig.maxTokens.should.equal(1)
			const { inferenceConfig: realInference, ...realRest } = real
			const { inferenceConfig: pingInference, ...pingRest } = ping
			pingRest.should.deepEqual(realRest)
			pingInference.should.deepEqual({ ...realInference, maxTokens: 1 })
			sent[1].options.abortSignal.should.equal(controller.signal)
			usage.should.containDeep({ inputTokens: 3, outputTokens: 1, cacheReadTokens: 30_000 })
		})

		it("throws on a stream error so keep-warm stops", async () => {
			const handler = new AwsBedrockHandler(keepWarmOptions)
			handler["getBedrockClient"] = async () =>
				({
					send: async () => ({
						stream: (async function* () {
							yield { throttlingException: { message: "Too many requests" } }
						})(),
					}),
				}) as any
			await handler
				.keepCacheWarm("system", [{ role: "user", content: "hi" }], undefined, new AbortController().signal)
				.should.be.rejectedWith(/Throttling/)
		})
	})

	describe("Claude Haiku 5.5 1M context", () => {
		it("should send the 1M beta with the stripped model id", async () => {
			const handler = new AwsBedrockHandler({
				...mockOptions,
				apiModelId: "anthropic.claude-haiku-5-5:1m",
				awsUseCrossRegionInference: false,
			})
			const rawModelId = await handler.getModelId()
			rawModelId.should.equal("anthropic.claude-haiku-5-5:1m")
			bedrockModels["anthropic.claude-haiku-5-5:1m"].contextWindow.should.equal(1_000_000)

			let capturedCommand: any
			handler["executeConverseStream"] = async function* (command: any) {
				capturedCommand = command
			}
			const generator = handler["createAnthropicMessage"](
				"system",
				[],
				"anthropic.claude-haiku-5-5",
				handler.getModel(),
				true,
			)
			for await (const _ of generator) {
				// drain
			}
			capturedCommand.input.modelId.should.equal("anthropic.claude-haiku-5-5")
			capturedCommand.input.additionalModelRequestFields.anthropic_beta.should.deepEqual(["context-1m-2025-08-07"])
		})
	})

	describe("executeConverseStream", () => {
		let handler: AwsBedrockHandler

		beforeEach(() => {
			handler = new AwsBedrockHandler(mockOptions)
		})

		describe("thinking response handling (new API structure)", () => {
			it("should handle thinking response in additionalModelResponseFields", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{
						metadata: {
							additionalModelResponseFields: {
								thinkingResponse: {
									reasoning: [
										{
											type: "text",
											text: "まず与えられた数値50.653の立方根を求める必要があります。",
											signature: "sig1",
										},
										{
											type: "text",
											text: "立方根を近似するために数値を3乗したときの誤差を調整していきます。",
											signature: "sig2",
										},
									],
								},
							},
						},
					},
					{ contentBlockDelta: { delta: { text: "50.653の立方根は約3.707です。" }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
					{ metadata: { usage: { inputTokens: 100, outputTokens: 50 } } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify thinking steps are yielded before the final answer
				results.should.have.length(4)
				results[0].type.should.equal("reasoning")
				results[0].reasoning.should.equal("まず与えられた数値50.653の立方根を求める必要があります。")
				results[1].type.should.equal("reasoning")
				results[1].reasoning.should.equal("立方根を近似するために数値を3乗したときの誤差を調整していきます。")
				results[2].type.should.equal("text")
				results[2].text.should.equal("50.653の立方根は約3.707です。")
				results[3].type.should.equal("usage")
			})

			it("should not parse thinking tags in text content", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					// Regular text that contains thinking tags should NOT be parsed as thinking
					{
						contentBlockDelta: {
							delta: { text: "Let me explain <thinking>this is not real thinking</thinking> in the text." },
							contentBlockIndex: 0,
						},
					},
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify that thinking tags are treated as regular text
				results.should.have.length(1)
				results[0].type.should.equal("text")
				results[0].text.should.equal("Let me explain <thinking>this is not real thinking</thinking> in the text.")
			})

			it("should handle thinking response with empty reasoning array", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{
						metadata: {
							additionalModelResponseFields: {
								thinkingResponse: {
									reasoning: [],
								},
							},
						},
					},
					{ contentBlockDelta: { delta: { text: "Direct response without thinking" }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify only text is returned when reasoning array is empty
				results.should.have.length(1)
				results[0].type.should.equal("text")
				results[0].text.should.equal("Direct response without thinking")
			})

			it("should handle thinking response interleaved with text chunks", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					// First, some thinking
					{
						metadata: {
							additionalModelResponseFields: {
								thinkingResponse: {
									reasoning: [{ type: "text", text: "Initial thought process", signature: "sig1" }],
								},
							},
						},
					},
					// Then some text
					{ contentBlockDelta: { delta: { text: "Based on my analysis" }, contentBlockIndex: 0 } },
					// More thinking
					{
						metadata: {
							additionalModelResponseFields: {
								thinkingResponse: {
									reasoning: [{ type: "text", text: "Additional consideration", signature: "sig2" }],
								},
							},
						},
					},
					// Final text
					{ contentBlockDelta: { delta: { text: ", here is the answer." }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify interleaved thinking and text
				results.should.have.length(4)
				results[0].type.should.equal("reasoning")
				results[0].reasoning.should.equal("Initial thought process")
				results[1].type.should.equal("text")
				results[1].text.should.equal("Based on my analysis")
				results[2].type.should.equal("reasoning")
				results[2].reasoning.should.equal("Additional consideration")
				results[3].type.should.equal("text")
				results[3].text.should.equal(", here is the answer.")
			})
		})

		describe("multiple content blocks", () => {
			it("should handle multiple content blocks (reasoning + text)", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					// Text block only - reasoning is now in additionalModelResponseFields
					{ contentBlockDelta: { delta: { text: "Here is " }, contentBlockIndex: 0 } },
					{ contentBlockDelta: { delta: { text: "my response" }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify text chunks are yielded correctly
				results.should.have.length(2)
				results[0].type.should.equal("text")
				results[0].text.should.equal("Here is ")
				results[1].type.should.equal("text")
				results[1].text.should.equal("my response")
			})

			it("should handle real-world Japanese content", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					// Text block with Japanese response
					{ contentBlockDelta: { delta: { text: "# 生成AIの仕組み - 10歳の君にも分かる説明" }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify Japanese content is handled correctly
				results.should.have.length(1)
				results[0].type.should.equal("text")
				results[0].text.should.equal("# 生成AIの仕組み - 10歳の君にも分かる説明")
			})

			it("should handle interleaved content blocks", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					// Interleaved text blocks
					{ contentBlockDelta: { delta: { text: "Text 1" }, contentBlockIndex: 0 } },
					{ contentBlockDelta: { delta: { text: " Text 2" }, contentBlockIndex: 0 } },
					// Stop blocks
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify text chunks are yielded correctly
				results.should.have.length(2)
				results[0].type.should.equal("text")
				results[0].text.should.equal("Text 1")
				results[1].type.should.equal("text")
				results[1].text.should.equal(" Text 2")
			})
		})

		describe("error handling", () => {
			it("should handle internalServerException", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{ internalServerException: { message: "Internal server error occurred" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify error was handled
				results.should.have.length(1)
				results[0].type.should.equal("text")
				results[0].text.should.equal("[ERROR] Internal server error: Internal server error occurred")
			})

			it("should handle throttlingException", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{ throttlingException: { message: "Rate limit exceeded" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify error was handled
				results.should.have.length(1)
				results[0].type.should.equal("text")
				results[0].text.should.equal("[ERROR] Throttling error: Rate limit exceeded")
			})
		})

		describe("usage tracking", () => {
			it("should track usage with cache tokens", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{ contentBlockDelta: { delta: { text: "Response" }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{ messageStop: { stopReason: "end_turn" } },
					{
						metadata: {
							usage: {
								inputTokens: 100,
								outputTokens: 50,
								cacheReadInputTokens: 20,
								cacheWriteInputTokens: 30,
							},
						},
					},
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				// Replace getBedrockClient with our mock
				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				// Restore original method
				handler["getBedrockClient"] = originalGetBedrockClient

				// Verify usage tracking
				results.should.have.length(2)
				results[0].type.should.equal("text")
				results[0].text.should.equal("Response")
				results[1].type.should.equal("usage")
				results[1].inputTokens.should.equal(100)
				results[1].outputTokens.should.equal(50)
				results[1].cacheReadTokens.should.equal(20)
				results[1].cacheWriteTokens.should.equal(30)
			})
		})

		describe("tool use handling", () => {
			it("should handle tool use content blocks", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{
						contentBlockStart: {
							contentBlockIndex: 1,
							start: { toolUse: { toolUseId: "tool-1", name: "read_file" } },
						},
					},
					{
						contentBlockDelta: {
							contentBlockIndex: 1,
							delta: { toolUse: { input: '{"path":' } },
						},
					},
					{
						contentBlockDelta: {
							contentBlockIndex: 1,
							delta: { toolUse: { input: '"test.ts"}' } },
						},
					},
					{ contentBlockStop: { contentBlockIndex: 1 } },
					{ messageStop: { stopReason: "tool_use" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				handler["getBedrockClient"] = originalGetBedrockClient

				results.should.have.length(2)
				results[0].type.should.equal("tool_calls")
				results[0].tool_call.function.id.should.equal("tool-1")
				results[0].tool_call.function.name.should.equal("read_file")
				results[0].tool_call.function.arguments.should.equal('{"path":')
				results[1].type.should.equal("tool_calls")
				results[1].tool_call.function.arguments.should.equal('"test.ts"}')
			})

			it("should handle multiple tool calls", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{
						contentBlockStart: {
							contentBlockIndex: 1,
							start: { toolUse: { toolUseId: "tool-1", name: "read_file" } },
						},
					},
					{
						contentBlockDelta: {
							contentBlockIndex: 1,
							delta: { toolUse: { input: '{"path":"a.ts"}' } },
						},
					},
					{ contentBlockStop: { contentBlockIndex: 1 } },
					{
						contentBlockStart: {
							contentBlockIndex: 2,
							start: { toolUse: { toolUseId: "tool-2", name: "read_file" } },
						},
					},
					{
						contentBlockDelta: {
							contentBlockIndex: 2,
							delta: { toolUse: { input: '{"path":"b.ts"}' } },
						},
					},
					{ contentBlockStop: { contentBlockIndex: 2 } },
					{ messageStop: { stopReason: "tool_use" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				handler["getBedrockClient"] = originalGetBedrockClient

				results.should.have.length(2)
				results[0].tool_call.function.id.should.equal("tool-1")
				results[1].tool_call.function.id.should.equal("tool-2")
			})

			it("should handle text and tool use interleaving", async () => {
				const mockChunks = [
					{ messageStart: { role: "assistant" } },
					{ contentBlockDelta: { delta: { text: "Checking" }, contentBlockIndex: 0 } },
					{ contentBlockStop: { contentBlockIndex: 0 } },
					{
						contentBlockStart: {
							contentBlockIndex: 1,
							start: { toolUse: { toolUseId: "tool-1", name: "read_file" } },
						},
					},
					{
						contentBlockDelta: {
							contentBlockIndex: 1,
							delta: { toolUse: { input: '{"path":"test.ts"}' } },
						},
					},
					{ contentBlockStop: { contentBlockIndex: 1 } },
					{ messageStop: { stopReason: "tool_use" } },
				]

				const mockClient = new MockBedrockClient(mockChunks)
				const command = new ConverseStreamCommand({ modelId: "test-model", messages: [] })

				const originalGetBedrockClient = handler["getBedrockClient"]
				handler["getBedrockClient"] = async () => mockClient as any

				const generator = handler["executeConverseStream"](command, mockModelInfo)
				const results = await collectGeneratorResults(generator)

				handler["getBedrockClient"] = originalGetBedrockClient

				results.should.have.length(2)
				results[0].type.should.equal("text")
				results[0].text.should.equal("Checking")
				results[1].type.should.equal("tool_calls")
			})
		})
	})

	describe("tool config mapping", () => {
		it("should map Anthropic tools to Bedrock toolConfig", () => {
			const handler = new AwsBedrockHandler(mockOptions)
			const toolConfig = handler["mapClineToolsToBedrockToolConfig"]([
				{
					name: "read_file",
					description: "Read a file",
					input_schema: {
						type: "object",
						properties: { path: { type: "string" } },
						required: ["path"],
					},
				},
			])

			toolConfig?.tools?.should.have.length(1)
			const spec = toolConfig?.tools?.[0]?.toolSpec
			spec?.should.not.be.undefined()
			spec?.name?.should.equal("read_file")
			spec?.description?.should.equal("Read a file")
			;(spec as any).inputSchema.json.should.deepEqual({
				type: "object",
				properties: { path: { type: "string" } },
				required: ["path"],
			})
		})

		it("should return undefined when tools is undefined or empty", () => {
			const handler = new AwsBedrockHandler(mockOptions)
			should.not.exist(handler["mapClineToolsToBedrockToolConfig"](undefined))
			should.not.exist(handler["mapClineToolsToBedrockToolConfig"]([]))
		})

		it("should silently drop tools without input_schema", () => {
			const handler = new AwsBedrockHandler(mockOptions)
			// A tool missing input_schema doesn't match the AnthropicTool type guard
			const toolConfig = handler["mapClineToolsToBedrockToolConfig"]([
				{ name: "bad_tool", description: "No schema" } as any,
			])
			// All tools filtered out → undefined
			should.not.exist(toolConfig)
		})
	})

	describe("formatMessagesForConverseAPI", () => {
		it("should format tool_use and tool_result blocks", () => {
			const handler = new AwsBedrockHandler(mockOptions)
			const messages: ClineStorageMessage[] = [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "tool-1",
							name: "read_file",
							input: { path: "test.ts" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool-1",
							content: "ok",
						},
					],
				},
			]

			const formatted = handler["formatMessagesForConverseAPI"](messages)
			const toolUseBlock = formatted[0].content?.[0]?.toolUse
			const toolResultBlock = formatted[1].content?.[0]?.toolResult
			toolUseBlock?.should.not.be.undefined()
			toolResultBlock?.should.not.be.undefined()
			toolUseBlock?.toolUseId?.should.equal("tool-1")
			toolResultBlock?.toolUseId?.should.equal("tool-1")
			toolResultBlock?.content?.[0]?.text?.should.equal("ok")
		})

		it("should format tool_result with array content", () => {
			const handler = new AwsBedrockHandler(mockOptions)
			const messages: ClineStorageMessage[] = [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool-2",
							content: [
								{ type: "text", text: "line 1" },
								{ type: "text", text: "line 2" },
							],
						},
					],
				},
			]

			const formatted = handler["formatMessagesForConverseAPI"](messages)
			const toolResult = formatted[0].content?.[0]?.toolResult
			toolResult?.toolUseId?.should.equal("tool-2")
			toolResult?.content?.should.have.length(2)
			toolResult?.content?.[0]?.text?.should.equal("line 1")
			toolResult?.content?.[1]?.text?.should.equal("line 2")
		})

		it("should map is_error to error status on tool_result", () => {
			const handler = new AwsBedrockHandler(mockOptions)
			const messages: ClineStorageMessage[] = [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool-3",
							content: "something went wrong",
							is_error: true,
						},
					],
				},
			]

			const formatted = handler["formatMessagesForConverseAPI"](messages)
			const toolResult = formatted[0].content?.[0]?.toolResult
			toolResult?.status?.should.equal("error")
			toolResult?.content?.[0]?.text?.should.equal("something went wrong")
		})
	})

	describe("getModelId", () => {
		it("should return raw model ID for custom models", async () => {
			const customOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsBedrockCustomSelected: true,
				apiModelId:
					"arn:aws:bedrock:us-west-2:123456789012:custom-model/anthropic.claude-3-5-sonnet-20241022-v2:0/Qk8MMyLmRd",
			}
			const customHandler = new AwsBedrockHandler(customOptions)

			const modelId = await customHandler.getModelId()
			modelId.should.equal(
				"arn:aws:bedrock:us-west-2:123456789012:custom-model/anthropic.claude-3-5-sonnet-20241022-v2:0/Qk8MMyLmRd",
			)
		})

		it("should not encode custom model IDs with slashes", async () => {
			const customOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsBedrockCustomSelected: true,
				apiModelId: "my-namespace/my-custom-model",
			}
			const customHandler = new AwsBedrockHandler(customOptions)

			const modelId = await customHandler.getModelId()
			modelId.should.equal("my-namespace/my-custom-model")
			modelId.should.not.match(/%2F/)
		})

		it("should apply cross-region prefix for non-custom models when enabled", async () => {
			const crossRegionOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsRegion: "us-west-2",
			}
			const crossRegionHandler = new AwsBedrockHandler(crossRegionOptions)

			const modelId = await crossRegionHandler.getModelId()
			modelId.should.equal("us.anthropic.claude-3-7-sonnet-20250219-v1:0")
		})

		it("should apply GovCloud geo inference prefix for Nemotron", async () => {
			const govOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				apiModelId: "nvidia.nemotron-super-3-120b",
				awsRegion: "us-gov-west-1",
			}
			const govHandler = new AwsBedrockHandler(govOptions)

			const modelId = await govHandler.getModelId()
			modelId.should.equal("us-gov.nvidia.nemotron-super-3-120b")
		})

		it("should keep Nemotron on GovCloud geo inference when global inference is requested", async () => {
			const govOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsUseGlobalInference: true,
				apiModelId: "nvidia.nemotron-super-3-120b",
				awsRegion: "us-gov-west-1",
			}
			const govHandler = new AwsBedrockHandler(govOptions)

			const modelId = await govHandler.getModelId()
			modelId.should.equal("us-gov.nvidia.nemotron-super-3-120b")
		})

		it("should apply GovCloud geo inference prefix for Claude 5.5 models", async () => {
			for (const apiModelId of ["anthropic.claude-sonnet-5-5", "anthropic.claude-haiku-5-5"]) {
				const govHandler = new AwsBedrockHandler({
					...mockOptions,
					awsUseCrossRegionInference: true,
					apiModelId,
					awsRegion: "us-gov-west-1",
				})

				const modelId = await govHandler.getModelId()
				modelId.should.equal(`us-gov.${apiModelId}`)
			}
		})

		it("should apply GovCloud prefix to Claude 5.5 models without the cross-region toggle", async () => {
			const govHandler = new AwsBedrockHandler({
				...mockOptions,
				awsUseCrossRegionInference: false,
				apiModelId: "anthropic.claude-sonnet-5-5",
				awsRegion: "us-gov-west-1",
			})

			const modelId = await govHandler.getModelId()
			modelId.should.equal("us-gov.anthropic.claude-sonnet-5-5")
		})

		it("should not use global inference for GovCloud Claude 5.5 models", async () => {
			const govHandler = new AwsBedrockHandler({
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsUseGlobalInference: true,
				apiModelId: "anthropic.claude-sonnet-5-5",
				awsRegion: "us-gov-west-1",
			})

			const modelId = await govHandler.getModelId()
			modelId.should.equal("us-gov.anthropic.claude-sonnet-5-5")
		})

		it("should apply EU cross-region prefix", async () => {
			const euOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsRegion: "eu-central-1",
			}
			const euHandler = new AwsBedrockHandler(euOptions)

			const modelId = await euHandler.getModelId()
			modelId.should.equal("eu.anthropic.claude-3-7-sonnet-20250219-v1:0")
		})

		it("should apply JP cross-region prefix for sonnet 4.5", async () => {
			const jpOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				apiModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
				awsRegion: "ap-northeast-1",
			}
			const jpHandler = new AwsBedrockHandler(jpOptions)

			const modelId = await jpHandler.getModelId()
			modelId.should.equal("jp.anthropic.claude-sonnet-4-5-20250929-v1:0")
		})

		it("should apply JP cross-region prefix for sonnet 4.6", async () => {
			const jpOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				apiModelId: "anthropic.claude-sonnet-4-6",
				awsRegion: "ap-northeast-1",
			}
			const jpHandler = new AwsBedrockHandler(jpOptions)

			const modelId = await jpHandler.getModelId()
			modelId.should.equal("jp.anthropic.claude-sonnet-4-6")
		})

		it("should apply JP cross-region prefix for sonnet 5", async () => {
			const jpOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				apiModelId: "anthropic.claude-sonnet-5",
				awsRegion: "ap-northeast-1",
			}
			const jpHandler = new AwsBedrockHandler(jpOptions)

			const modelId = await jpHandler.getModelId()
			modelId.should.equal("jp.anthropic.claude-sonnet-5")
		})

		it("should apply global cross-region prefix for supported models", async () => {
			const globalOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsUseGlobalInference: true,
				apiModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
				awsRegion: "ap-northeast-1",
			}
			const globalHandler = new AwsBedrockHandler(globalOptions)

			const modelId = await globalHandler.getModelId()
			modelId.should.equal("global.anthropic.claude-sonnet-4-5-20250929-v1:0")
		})

		it("should NOT apply global cross-region prefix for unsupported models", async () => {
			const options: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsUseGlobalInference: true,
				apiModelId: "anthropic.claude-3-7-sonnet-20250219-v1:0", // 3.7 does not support a global inference profile
				awsRegion: "us-west-2",
			}
			const usHandler = new AwsBedrockHandler(options)

			const modelId = await usHandler.getModelId()
			modelId.should.equal("us.anthropic.claude-3-7-sonnet-20250219-v1:0")
		})

		it("should apply APAC cross-region prefix", async () => {
			const apacOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsUseCrossRegionInference: true,
				awsRegion: "ap-northeast-1",
			}
			const apacHandler = new AwsBedrockHandler(apacOptions)

			const modelId = await apacHandler.getModelId()
			modelId.should.equal("apac.anthropic.claude-3-7-sonnet-20250219-v1:0")
		})

		it("should not apply cross-region prefix for custom models even when enabled", async () => {
			const customCrossRegionOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsBedrockCustomSelected: true,
				apiModelId: "arn:aws:bedrock:us-west-2:123456789012:custom-model/my-model",
				awsUseCrossRegionInference: true,
			}
			const customCrossRegionHandler = new AwsBedrockHandler(customCrossRegionOptions)

			const modelId = await customCrossRegionHandler.getModelId()
			modelId.should.equal("arn:aws:bedrock:us-west-2:123456789012:custom-model/my-model")
		})

		it("should handle UltraThink model ARN correctly", async () => {
			const ultraThinkOptions: AwsBedrockHandlerOptions = {
				...mockOptions,
				awsBedrockCustomSelected: true,
				apiModelId:
					"arn:aws:bedrock:us-west-2:123456789012:custom-model/anthropic.claude-3-5-sonnet-20241022-v2:0/Qk8MMyLmRd",
			}
			const ultraThinkHandler = new AwsBedrockHandler(ultraThinkOptions)

			const modelId = await ultraThinkHandler.getModelId()
			// Should return the raw ARN without any encoding
			modelId.should.equal(
				"arn:aws:bedrock:us-west-2:123456789012:custom-model/anthropic.claude-3-5-sonnet-20241022-v2:0/Qk8MMyLmRd",
			)
			modelId.should.not.match(/%2F/)
			modelId.should.not.match(/%3A/)
		})
	})

	describe("native tool calling integration", () => {
		it("should be recognized as a next-gen provider eligible for native tool calling", () => {
			// This is the integration gap: if Bedrock is removed from isNextGenModelProvider(),
			// native tool calling silently stops working and falls back to XML tools.
			// Note: requires a Claude 4+ model — Claude 3.x is NOT in the next-gen model family.
			const { isNativeToolCallingConfig } = require("@utils/model-utils")

			const claude4Options: AwsBedrockHandlerOptions = {
				...mockOptions,
				apiModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
			}
			const handler = new AwsBedrockHandler(claude4Options)
			const model = handler.getModel()
			const providerInfo = {
				providerId: "bedrock",
				model: { id: model.id, info: model.info },
			}

			const result = isNativeToolCallingConfig(providerInfo, true)
			result.should.be.true("Bedrock + Claude 4 should qualify for native tool calling")
		})

		it("should not use native tool calling for pre-4.0 Claude models", () => {
			// Claude 3.x models are NOT in the next-gen family and should use XML tools
			const { isNativeToolCallingConfig } = require("@utils/model-utils")

			const handler = new AwsBedrockHandler(mockOptions) // uses Claude 3.7
			const model = handler.getModel()
			const providerInfo = {
				providerId: "bedrock",
				model: { id: model.id, info: model.info },
			}

			const result = isNativeToolCallingConfig(providerInfo, true)
			result.should.be.false("Bedrock + Claude 3.x should NOT use native tool calling")
		})

		it("should not use native tool calling when the setting is disabled", () => {
			const { isNativeToolCallingConfig } = require("@utils/model-utils")

			const claude4Options: AwsBedrockHandlerOptions = {
				...mockOptions,
				apiModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
			}
			const handler = new AwsBedrockHandler(claude4Options)
			const model = handler.getModel()
			const providerInfo = {
				providerId: "bedrock",
				model: { id: model.id, info: model.info },
			}

			const result = isNativeToolCallingConfig(providerInfo, false)
			result.should.be.false("Native tool calling should be disabled when setting is off")
		})

		it("should pass toolConfig to ConverseStreamCommand when tools are provided", async () => {
			const handler = new AwsBedrockHandler(mockOptions)

			// Capture the command passed to executeConverseStream
			let capturedCommand: any = null
			const originalExecuteConverseStream = handler["executeConverseStream"].bind(handler)
			handler["executeConverseStream"] = async function* (command: any, modelInfo: any) {
				capturedCommand = command
				// Yield nothing — we just want to capture the command
			}

			const tools = [
				{
					name: "read_file",
					description: "Read a file",
					input_schema: {
						type: "object" as const,
						properties: { path: { type: "string" } },
						required: ["path"],
					},
				},
			]

			// Consume the generator to trigger createAnthropicMessage
			const gen = handler["createAnthropicMessage"]("system prompt", [], "test-model", handler.getModel(), false, tools)
			for await (const _ of gen) {
				// drain
			}

			// Verify the command includes toolConfig
			should.exist(capturedCommand, "ConverseStreamCommand should have been created")
			const input = capturedCommand.input
			should.exist(input.toolConfig, "toolConfig should be present in the command")
			input.toolConfig.tools.should.have.length(1)
			input.toolConfig.tools[0].toolSpec.name.should.equal("read_file")
		})

		it("should format a complete tool call round-trip correctly", () => {
			// Simulates the full cycle: model returns tool_use → Cline executes → sends tool_result back
			const handler = new AwsBedrockHandler(mockOptions)

			// Turn 1: assistant calls a tool
			// Turn 2: user sends tool result
			// Turn 3: assistant calls another tool (proves multi-turn works)
			// Turn 4: user sends second tool result
			const conversation: ClineStorageMessage[] = [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "I'll read the file." },
						{ type: "tool_use", id: "call-1", name: "read_file", input: { path: "a.ts" } },
					],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "call-1", content: "export const a = 1" }],
				},
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "call-2", name: "read_file", input: { path: "b.ts" } }],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "call-2", content: "export const b = 2", is_error: false }],
				},
			]

			const formatted = handler["formatMessagesForConverseAPI"](conversation)

			// Turn 1: text + toolUse
			formatted[0].content?.should.have.length(2)
			formatted[0].content?.[0]?.text?.should.equal("I'll read the file.")
			formatted[0].content?.[1]?.toolUse?.toolUseId?.should.equal("call-1")
			formatted[0].content?.[1]?.toolUse?.name?.should.equal("read_file")

			// Turn 2: toolResult
			formatted[1].content?.[0]?.toolResult?.toolUseId?.should.equal("call-1")
			formatted[1].content?.[0]?.toolResult?.status?.should.equal("success")

			// Turn 3: toolUse
			formatted[2].content?.[0]?.toolUse?.toolUseId?.should.equal("call-2")

			// Turn 4: toolResult
			formatted[3].content?.[0]?.toolResult?.toolUseId?.should.equal("call-2")
		})

		it("should silently skip thinking blocks without warnings", () => {
			const h = new AwsBedrockHandler(mockOptions)
			const conversation: any[] = [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Let me reason about this...", signature: "sig123" },
						{ type: "text", text: "Here is my response." },
					],
				},
				{
					role: "user",
					content: [{ type: "text", text: "Thanks!" }],
				},
			]

			const formatted = h["formatMessagesForConverseAPI"](conversation)

			// Thinking block should be filtered out, only text remains
			formatted[0].content?.should.have.length(1)
			formatted[0].content?.[0]?.text?.should.equal("Here is my response.")
			formatted[1].content?.[0]?.text?.should.equal("Thanks!")
		})

		it("should silently skip redacted_thinking blocks without warnings", () => {
			const h = new AwsBedrockHandler(mockOptions)
			const conversation: any[] = [
				{
					role: "assistant",
					content: [
						{ type: "redacted_thinking", data: "encrypted_data_here" },
						{ type: "text", text: "Response after redacted thinking." },
					],
				},
			]

			const formatted = h["formatMessagesForConverseAPI"](conversation)

			// Redacted thinking block should be filtered out
			formatted[0].content?.should.have.length(1)
			formatted[0].content?.[0]?.text?.should.equal("Response after redacted thinking.")
		})

		it("should handle messages with only thinking blocks by producing empty content", () => {
			const h = new AwsBedrockHandler(mockOptions)
			const conversation: any[] = [
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "Internal reasoning only", signature: "sig456" }],
				},
			]

			const formatted = h["formatMessagesForConverseAPI"](conversation)

			// All content filtered out
			formatted[0].content?.should.have.length(0)
		})
	})
})
