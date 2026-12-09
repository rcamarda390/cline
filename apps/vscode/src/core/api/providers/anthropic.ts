import { Anthropic } from "@anthropic-ai/sdk"
import type {
	MessageCreateParamsStreaming as BetaMessageCreateParamsStreaming,
	BetaRawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/beta/messages/messages"
import { Tool as AnthropicTool } from "@anthropic-ai/sdk/resources/index"
import type { MessageCreateParamsStreaming as AnthropicMessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/messages/messages"
import { Stream as AnthropicStream } from "@anthropic-ai/sdk/streaming"
import {
	ANTHROPIC_FAST_MODE_SUFFIX,
	AnthropicModelId,
	anthropicDefaultModelId,
	anthropicModels,
	CLAUDE_SONNET_1M_SUFFIX,
	ModelInfo,
} from "@shared/api"
import { supportsPromptCache1h, withPromptCache1hPricing } from "@shared/cache-ttl"
import { isClaudeOpusAdaptiveThinkingModel, resolveClaudeOpusAdaptiveThinking } from "@shared/utils/reasoning-support"
import { buildExternalBasicHeaders } from "@/services/EnvUtils"
import { ClineStorageMessage } from "@/shared/messages/content"
import { fetch } from "@/shared/net"
import { ClineTool } from "@/shared/tools"
import {
	type CacheKeepAliveHandler,
	type CacheKeepAliveUsage,
	collectKeepAliveUsage,
	isClaudeThinkingEnabled,
	KEEP_ALIVE_MAX_TOKENS,
	type KeepAliveRequestOverrides,
} from "../cache-keepalive"
import { ApiHandler, CommonApiHandlerOptions } from "../index"
import { withRetry } from "../retry"
import { ephemeralCacheControl, sanitizeAnthropicMessages } from "../transform/anthropic-format"
import { ApiStream } from "../transform/stream"

export const ANTHROPIC_FAST_MODE_BETA = "fast-mode-2026-02-01"

interface AnthropicHandlerOptions extends CommonApiHandlerOptions {
	apiKey?: string
	anthropicBaseUrl?: string
	apiModelId?: string
	reasoningEffort?: string
	thinkingBudgetTokens?: number
	usePromptCache?: boolean
	usePromptCache1h?: boolean
	promptCacheKeepWarm?: boolean
}

export class AnthropicHandler implements ApiHandler, CacheKeepAliveHandler {
	private options: AnthropicHandlerOptions
	private client: Anthropic | undefined

	constructor(options: AnthropicHandlerOptions) {
		this.options = options
	}

	private ensureClient(): Anthropic {
		if (!this.client) {
			if (!this.options.apiKey) {
				throw new Error("Anthropic API key is required")
			}
			try {
				this.client = new Anthropic({
					apiKey: this.options.apiKey,
					baseURL: this.options.anthropicBaseUrl || undefined,
					defaultHeaders: buildExternalBasicHeaders(),
					fetch, // Use configured fetch with proxy support
				})
			} catch (error) {
				throw new Error(`Error creating Anthropic client: ${error.message}`)
			}
		}
		return this.client
	}

	@withRetry()
	async *createMessage(systemPrompt: string, messages: ClineStorageMessage[], tools?: AnthropicTool[]): ApiStream {
		yield* this.streamMessage(systemPrompt, messages, tools)
	}

	getCacheKeepAliveTtlSeconds(): number | undefined {
		const model = this.getBaseModel()
		const useFastMode = model.id.endsWith(ANTHROPIC_FAST_MODE_SUFFIX)
		const baseModelId = useFastMode ? model.id.slice(0, -ANTHROPIC_FAST_MODE_SUFFIX.length) : model.id
		const modelId = baseModelId.endsWith(CLAUDE_SONNET_1M_SUFFIX)
			? baseModelId.slice(0, -CLAUDE_SONNET_1M_SUFFIX.length)
			: baseModelId
		if (
			!this.options.promptCacheKeepWarm ||
			!this.options.usePromptCache ||
			!model.info.supportsPromptCache ||
			// Fast mode requests go through the beta client with their own pricing; not kept warm.
			useFastMode ||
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
			this.streamMessage(systemPrompt, messages, tools as AnthropicTool[] | undefined, {
				maxTokens: KEEP_ALIVE_MAX_TOKENS,
				abortSignal,
			}),
			this.getModel().info,
		)
	}

	private async *streamMessage(
		systemPrompt: string,
		messages: ClineStorageMessage[],
		tools?: AnthropicTool[],
		keepAlive?: KeepAliveRequestOverrides,
	): ApiStream {
		const client = this.ensureClient()

		const model = this.getModel()
		let stream: AnthropicStream<Anthropic.RawMessageStreamEvent> | AsyncIterable<BetaRawMessageStreamEvent>

		const useFastMode = model.id.endsWith(ANTHROPIC_FAST_MODE_SUFFIX)
		const baseModelId = useFastMode ? model.id.slice(0, -ANTHROPIC_FAST_MODE_SUFFIX.length) : model.id
		const modelId = baseModelId.endsWith(CLAUDE_SONNET_1M_SUFFIX)
			? baseModelId.slice(0, -CLAUDE_SONNET_1M_SUFFIX.length)
			: baseModelId
		const enable1mContextWindow = baseModelId.endsWith(CLAUDE_SONNET_1M_SUFFIX)
		// Context selection is independent of prompt caching.
		const contextOptions = enable1mContextWindow ? { headers: { "anthropic-beta": "context-1m-2025-08-07" } } : undefined
		// Keep-warm pings must not retry: one failure stops keep-warm (SDK default is 2 retries on 429/5xx).
		const requestOptions = keepAlive ? { ...contextOptions, signal: keepAlive.abortSignal, maxRetries: 0 } : contextOptions
		const maxTokens = keepAlive?.maxTokens ?? (model.info.maxTokens || 8192)
		const fastModeBetas = enable1mContextWindow
			? [ANTHROPIC_FAST_MODE_BETA, "context-1m-2025-08-07"]
			: [ANTHROPIC_FAST_MODE_BETA]
		const createFastModeMessage = (
			body: AnthropicMessageCreateParamsStreaming,
		): Promise<AsyncIterable<BetaRawMessageStreamEvent>> => {
			return (
				client.beta.messages.create as unknown as (
					params: BetaMessageCreateParamsStreaming & { speed: "fast" },
				) => Promise<AsyncIterable<BetaRawMessageStreamEvent>>
			)({
				...body,
				betas: fastModeBetas,
				speed: "fast",
			})
		}

		const budget_tokens = this.options.thinkingBudgetTokens || 0

		// Tools are available only when native tools are enabled.
		const nativeToolsOn = tools?.length && tools?.length > 0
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

		if (this.options.usePromptCache && model.info.supportsPromptCache) {
			// One TTL for every breakpoint: 1h entries must precede 5m ones, so mixing is avoided entirely.
			const cacheTtl = this.isPromptCache1hActive() ? "1h" : undefined
			const anthropicMessages = sanitizeAnthropicMessages(messages, true, cacheTtl)
			const requestBody: AnthropicMessageCreateParamsStreaming & Record<string, unknown> = {
				model: modelId,
				thinking: thinkingConfig,
				max_tokens: maxTokens,
				// "Thinking isn't compatible with temperature, top_p, or top_k modifications as well as forced tool use."
				// (https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking#important-considerations-when-using-extended-thinking)
				// Adaptive Claude Opus models do not support temperature.
				temperature: isAdaptiveThinkingModel ? undefined : reasoningOn ? undefined : 0,
				system: [
					{
						text: systemPrompt,
						type: "text",
						cache_control: ephemeralCacheControl(cacheTtl),
					},
				], // setting cache breakpoint for system prompt so new tasks can reuse it
				messages: anthropicMessages,
				// tools, // cache breakpoints go from tools > system > messages, and since tools dont change, we can just set the breakpoint at the end of system (this avoids having to set a breakpoint at the end of tools which by itself does not meet min requirements for haiku caching)
				stream: true,
				tools: nativeToolsOn ? tools : undefined,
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

			stream = useFastMode
				? await createFastModeMessage(requestBody)
				: await client.messages.create(requestBody, requestOptions)
		} else {
			const requestBody: AnthropicMessageCreateParamsStreaming & Record<string, unknown> = {
				model: modelId,
				max_tokens: maxTokens,
				temperature: isAdaptiveThinkingModel ? undefined : reasoningOn ? undefined : 0,
				system: [{ text: systemPrompt, type: "text" }],
				messages: sanitizeAnthropicMessages(messages, false),
				tools: nativeToolsOn ? tools : undefined,
				tool_choice: thinkingEnabled ? undefined : { type: "auto" },
				stream: true,
				thinking: thinkingConfig,
			}
			if (outputConfig) {
				requestBody.output_config = outputConfig
			}

			stream = useFastMode
				? await createFastModeMessage(requestBody)
				: await client.messages.create(requestBody, requestOptions)
		}

		const lastStartedToolCall = { id: "", name: "", arguments: "" }

		for await (const chunk of stream) {
			switch (chunk?.type) {
				case "message_start":
					{
						// tells us cache reads/writes/input/output
						const usage = chunk.message.usage
						yield {
							type: "usage",
							inputTokens: usage.input_tokens || 0,
							outputTokens: usage.output_tokens || 0,
							cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
							cacheReadTokens: usage.cache_read_input_tokens || undefined,
						}
					}
					break
				case "message_delta":
					// tells us stop_reason, stop_sequence, and output tokens along the way and at the end of the message

					yield {
						type: "usage",
						inputTokens: 0,
						outputTokens: chunk.usage.output_tokens || 0,
					}
					break
				case "message_stop":
					// no usage data, just an indicator that the message is done
					break
				case "content_block_start":
					switch (chunk.content_block.type) {
						case "thinking":
							yield {
								type: "reasoning",
								reasoning: chunk.content_block.thinking || "",
								signature: chunk.content_block.signature,
							}
							break
						case "redacted_thinking":
							// Content is encrypted, and we don't to pass placeholder text back to the API
							yield {
								type: "reasoning",
								reasoning: "[Redacted thinking block]",
								redacted_data: chunk.content_block.data,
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
							// we may receive multiple text blocks, in which case just insert a line break between them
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
						case "thinking_delta":
							// 'reasoning' type just displays in the UI, but ant_thinking will be used to send the thinking traces back to the API
							yield {
								type: "reasoning",
								reasoning: chunk.delta.thinking,
							}
							break
						case "signature_delta":
							// It's used when sending the thinking block back to the API
							// API expects this in completed form, not as array of deltas
							if (chunk.delta.signature) {
								yield {
									type: "reasoning",
									reasoning: "", // reasoning text is already sent via thinking_delta
									signature: chunk.delta.signature,
								}
							}
							break
						case "text_delta":
							yield {
								type: "text",
								text: chunk.delta.text,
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
											...lastStartedToolCall,
											id: lastStartedToolCall.id,
											name: lastStartedToolCall.name,
											arguments: chunk.delta.partial_json,
										},
									},
								}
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

	/** True when 1-hour cache breakpoints are sent (setting on, prompt caching on, model supports it). */
	private isPromptCache1hActive(): boolean {
		const model = this.getBaseModel()
		return Boolean(
			this.options.usePromptCache &&
				this.options.usePromptCache1h &&
				model.info.supportsPromptCache &&
				supportsPromptCache1h("anthropic", model.id),
		)
	}

	getModel(): { id: AnthropicModelId; info: ModelInfo } {
		const model = this.getBaseModel()
		// 1h cache writes cost 2x input instead of 1.25x; reflect that in the cost calculation.
		return this.isPromptCache1hActive() ? { id: model.id, info: withPromptCache1hPricing(model.info) } : model
	}

	private getBaseModel(): { id: AnthropicModelId; info: ModelInfo } {
		const modelId = this.options.apiModelId
		if (modelId && modelId in anthropicModels) {
			const id = modelId as AnthropicModelId
			return { id, info: anthropicModels[id] }
		}
		return {
			id: anthropicDefaultModelId,
			info: anthropicModels[anthropicDefaultModelId],
		}
	}
}
