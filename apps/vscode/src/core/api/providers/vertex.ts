import { Tool as AnthropicTool } from "@anthropic-ai/sdk/resources/index"
import { AnthropicVertex } from "@anthropic-ai/vertex-sdk"
import { FunctionDeclaration as GoogleTool } from "@google/genai"
import { CLAUDE_SONNET_1M_SUFFIX, getVertexCustomModelInfo, ModelInfo, vertexDefaultModelId, vertexModels } from "@shared/api"
import { supportsPromptCache1h, withPromptCache1hPricing } from "@shared/cache-ttl"
import { isClaudeOpusAdaptiveThinkingModel, resolveClaudeOpusAdaptiveThinking } from "@shared/utils/reasoning-support"
import { buildExternalBasicHeaders } from "@/services/EnvUtils"
import { ClineStorageMessage } from "@/shared/messages/content"
import { ClineTool } from "@/shared/tools"
import { ApiHandler, CommonApiHandlerOptions } from "../"
import {
	type CacheKeepAliveHandler,
	type CacheKeepAliveUsage,
	collectKeepAliveUsage,
	isClaudeThinkingEnabled,
	KEEP_ALIVE_MAX_TOKENS,
	type KeepAliveRequestOverrides,
} from "../cache-keepalive"
import { withRetry } from "../retry"
import { ephemeralCacheControl, sanitizeAnthropicMessages } from "../transform/anthropic-format"
import { ApiStream } from "../transform/stream"
import { GeminiHandler } from "./gemini"

interface VertexHandlerOptions extends CommonApiHandlerOptions {
	vertexProjectId?: string
	vertexRegion?: string
	apiModelId?: string
	vertexCustomModelInfo?: ModelInfo
	thinkingBudgetTokens?: number
	geminiApiKey?: string
	geminiBaseUrl?: string
	ulid?: string
	reasoningEffort?: string
	usePromptCache?: boolean
	usePromptCache1h?: boolean
	promptCacheKeepWarm?: boolean
}

export class VertexHandler implements ApiHandler, CacheKeepAliveHandler {
	private geminiHandler: GeminiHandler | undefined
	private clientAnthropic: AnthropicVertex | undefined
	private options: VertexHandlerOptions

	constructor(options: VertexHandlerOptions) {
		this.options = options
	}

	private ensureGeminiHandler(): GeminiHandler {
		if (!this.geminiHandler) {
			try {
				// Create a GeminiHandler with isVertex flag for Gemini models
				this.geminiHandler = new GeminiHandler({
					...this.options,
					isVertex: true,
				})
			} catch (error: any) {
				throw new Error(`Error creating Vertex AI Gemini handler: ${error.message}`)
			}
		}
		return this.geminiHandler
	}

	private ensureAnthropicClient(): AnthropicVertex {
		if (!this.clientAnthropic) {
			if (!this.options.vertexProjectId) {
				throw new Error("Vertex AI project ID is required")
			}
			if (!this.options.vertexRegion) {
				throw new Error("Vertex AI region is required")
			}
			try {
				const externalHeaders = buildExternalBasicHeaders()
				// Initialize Anthropic client for Claude models.
				// The AnthropicVertex SDK constructs the base URL as `${region}-aiplatform.googleapis.com`,
				// but the global endpoint uses `aiplatform.googleapis.com` (no region prefix).
				// See: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-partner-models#global
				this.clientAnthropic = new AnthropicVertex({
					projectId: this.options.vertexProjectId,
					// https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-claude#regions
					region: this.options.vertexRegion,
					...(this.options.vertexRegion === "global" ? { baseURL: "https://aiplatform.googleapis.com/v1" } : {}),
					defaultHeaders: externalHeaders,
				})
			} catch (error: any) {
				throw new Error(`Error creating Vertex AI Anthropic client: ${error.message}`)
			}
		}
		return this.clientAnthropic
	}

	@withRetry()
	async *createMessage(systemPrompt: string, messages: ClineStorageMessage[], tools?: ClineTool[]): ApiStream {
		yield* this.streamMessage(systemPrompt, messages, tools)
	}

	getCacheKeepAliveTtlSeconds(): number | undefined {
		const model = this.getBaseModel()
		const modelId = model.id.endsWith(CLAUDE_SONNET_1M_SUFFIX) ? model.id.slice(0, -CLAUDE_SONNET_1M_SUFFIX.length) : model.id
		if (
			!this.options.promptCacheKeepWarm ||
			!this.options.usePromptCache ||
			!model.info.supportsPromptCache ||
			// Gemini models go through GeminiHandler, which has its own caching.
			!model.id.includes("claude") ||
			isClaudeThinkingEnabled(modelId, model.info, this.options.thinkingBudgetTokens, this.options.reasoningEffort)
		) {
			return undefined
		}
		return this.isPromptCache1hActive() ? 3600 : 300
	}

	async keepCacheWarm(
		systemPrompt: string,
		messages: ClineStorageMessage[],
		tools: ClineTool[] | undefined,
		abortSignal: AbortSignal,
	): Promise<CacheKeepAliveUsage> {
		return collectKeepAliveUsage(
			this.streamMessage(systemPrompt, messages, tools, { maxTokens: KEEP_ALIVE_MAX_TOKENS, abortSignal }),
			this.getModel().info,
		)
	}

	private async *streamMessage(
		systemPrompt: string,
		messages: ClineStorageMessage[],
		tools?: ClineTool[],
		keepAlive?: KeepAliveRequestOverrides,
	): ApiStream {
		const model = this.getModel()
		const rawModelId = model.id
		const modelId = rawModelId.endsWith(CLAUDE_SONNET_1M_SUFFIX)
			? rawModelId.slice(0, -CLAUDE_SONNET_1M_SUFFIX.length)
			: rawModelId
		const enable1mContextWindow = rawModelId.endsWith(CLAUDE_SONNET_1M_SUFFIX)

		// For Gemini models, use the GeminiHandler
		if (!rawModelId.includes("claude")) {
			const geminiHandler = this.ensureGeminiHandler()
			yield* geminiHandler.createMessage(systemPrompt, messages, tools as GoogleTool[])
			return
		}

		const clientAnthropic = this.ensureAnthropicClient()

		// Claude implementation
		const budget_tokens = this.options.thinkingBudgetTokens || 0
		// Use model metadata to determine if reasoning should be enabled
		const reasoningOn = (model.info.supportsReasoning ?? false) && budget_tokens !== 0

		// Claude Opus 4.5+ uses adaptive thinking instead of budgeted extended thinking.
		const isAdaptiveThinkingModel = isClaudeOpusAdaptiveThinkingModel(modelId)
		const adaptiveThinking = isAdaptiveThinkingModel
			? resolveClaudeOpusAdaptiveThinking(this.options.reasoningEffort, budget_tokens)
			: undefined
		const adaptiveThinkingEnabled = adaptiveThinking?.enabled === true
		const adaptiveThinkingEffort = adaptiveThinking?.effort
		const thinkingEnabled = isAdaptiveThinkingModel ? adaptiveThinkingEnabled : reasoningOn
		const thinkingConfig = thinkingEnabled
			? isAdaptiveThinkingModel
				? ({ type: "adaptive" } as any)
				: { type: "enabled", budget_tokens: budget_tokens }
			: undefined
		const outputConfig = isAdaptiveThinkingModel && adaptiveThinkingEffort ? { effort: adaptiveThinkingEffort } : undefined

		// Tools are available only when native tools are enabled.
		const nativeToolsOn = tools?.length ? tools?.length > 0 : false

		const promptCacheOn = Boolean(this.options.usePromptCache && model.info.supportsPromptCache)
		// One TTL for every breakpoint: 1h entries must precede 5m ones, so mixing is avoided entirely.
		const cacheTtl = this.isPromptCache1hActive() ? "1h" : undefined
		const anthropicMessages = sanitizeAnthropicMessages(messages, promptCacheOn, cacheTtl)

		const requestBody: Record<string, unknown> = {
			model: modelId,
			max_tokens: keepAlive?.maxTokens ?? (model.info.maxTokens || 8192),
			thinking: thinkingConfig,
			temperature: isAdaptiveThinkingModel ? undefined : reasoningOn ? undefined : 0,
			system: [
				{
					text: systemPrompt,
					type: "text",
					cache_control: promptCacheOn ? ephemeralCacheControl(cacheTtl) : undefined,
				},
			],
			messages: anthropicMessages,
			stream: true,
			tools: nativeToolsOn ? (tools as AnthropicTool[]) : undefined,
			// tool_choice options:
			// - none: disables tool use, even if tools are provided. Claude will not call any tools.
			// - auto: allows Claude to decide whether to call any provided tools or not. This is the default value when tools are provided.
			// - any: tells Claude that it must use one of the provided tools, but doesn’t force a particular tool.
			// NOTE: Forcing tool use when tools are provided will result in error when thinking is also enabled.
			tool_choice: nativeToolsOn && !thinkingEnabled ? { type: "any" } : undefined,
		}
		if (outputConfig) {
			requestBody.output_config = outputConfig
		}

		const stream = (await clientAnthropic.beta.messages.create(requestBody as any, {
			...(enable1mContextWindow ? { headers: { "anthropic-beta": "context-1m-2025-08-07" } } : {}),
			// Keep-warm pings must not retry: one failure stops keep-warm (SDK default is 2 retries on 429/5xx).
			...(keepAlive ? { signal: keepAlive.abortSignal, maxRetries: 0 } : {}),
		})) as unknown as AsyncIterable<any>

		const lastStartedToolCall = { id: "", name: "", arguments: "" }

		for await (const chunk of stream) {
			switch (chunk?.type) {
				case "message_start": {
					const usage = chunk.message.usage
					yield {
						type: "usage",
						inputTokens: usage.input_tokens || 0,
						outputTokens: usage.output_tokens || 0,
						cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
						cacheReadTokens: usage.cache_read_input_tokens || undefined,
					}
					break
				}
				case "message_delta":
					yield {
						type: "usage",
						inputTokens: 0,
						outputTokens: chunk.usage?.output_tokens || 0,
					}
					break
				case "message_stop":
					break
				case "content_block_start":
					switch (chunk.content_block.type) {
						case "thinking":
							yield {
								type: "reasoning",
								reasoning: chunk.content_block.thinking || "",
							}
							break
						case "redacted_thinking":
							// Handle redacted thinking blocks - we still mark it as reasoning
							// but note that the content is encrypted
							yield {
								type: "reasoning",
								reasoning: "[Redacted thinking block]",
							}
							break
						case "tool_use":
							if (chunk.content_block.id && chunk.content_block.name) {
								// Convert Anthropic tool_use to OpenAI-compatible format
								lastStartedToolCall.id = chunk.content_block.id
								lastStartedToolCall.name = chunk.content_block.name
								lastStartedToolCall.arguments = ""
							}
							break
						case "text":
							if (chunk.index > 0) {
								yield {
									type: "text",
									text: "\n",
								}
							}
							yield {
								type: "text",
								text: chunk.content_block.text,
							}
							break
					}
					break
				case "content_block_delta":
					switch (chunk.delta.type) {
						case "signature_delta":
							yield {
								type: "reasoning",
								reasoning: "",
								signature: chunk.delta.signature,
							}
							break
						case "thinking_delta":
							yield {
								type: "reasoning",
								reasoning: chunk.delta.thinking,
							}
							break
						case "input_json_delta":
							if (lastStartedToolCall.id && lastStartedToolCall.name && chunk.delta.partial_json) {
								// 	// Convert Anthropic tool_use to OpenAI-compatible format
								yield {
									type: "tool_calls",
									tool_call: {
										...lastStartedToolCall,
										function: {
											id: lastStartedToolCall.id,
											name: lastStartedToolCall.name,
											arguments: chunk.delta.partial_json,
										},
									},
								}
							}
							break
						case "text_delta":
							yield {
								type: "text",
								text: chunk.delta.text,
							}
							break
					}
					break
				case "content_block_stop":
					lastStartedToolCall.id = ""
					lastStartedToolCall.name = ""
					lastStartedToolCall.arguments = ""
					break
			}
		}
	}

	/** True when 1-hour cache breakpoints are sent (setting on, prompt caching on, Claude model). */
	private isPromptCache1hActive(): boolean {
		const model = this.getBaseModel()
		return Boolean(
			this.options.usePromptCache &&
				this.options.usePromptCache1h &&
				model.info.supportsPromptCache &&
				supportsPromptCache1h("vertex", model.id),
		)
	}

	getModel(): { id: string; info: ModelInfo } {
		const model = this.getBaseModel()
		// 1h cache writes cost 2x input instead of 1.25x; reflect that in the cost calculation.
		return this.isPromptCache1hActive() ? { id: model.id, info: withPromptCache1hPricing(model.info) } : model
	}

	private getBaseModel(): { id: string; info: ModelInfo } {
		const modelId = this.options.apiModelId
		if (modelId && modelId in vertexModels) {
			const id = modelId as keyof typeof vertexModels
			return { id, info: vertexModels[id] }
		}
		if (modelId) {
			return { id: modelId, info: getVertexCustomModelInfo(this.options.vertexCustomModelInfo) }
		}
		return {
			id: vertexDefaultModelId,
			info: vertexModels[vertexDefaultModelId],
		}
	}
}
