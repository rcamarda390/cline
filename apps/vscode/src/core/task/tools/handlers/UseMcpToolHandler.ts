import type { ToolUse } from "@core/assistant-message"
import { discoverAvailableSkills } from "@core/context/instructions/user-instructions/skills"
import { formatResponse } from "@core/prompts/responses"
import { ClineAsk, ClineAskUseMcpServer } from "@shared/ExtensionMessage"
import type { McpToolCallResponse } from "@shared/mcp"
import { isToolInEffectiveSet, resolveEffectiveMcpTools, resolveMcpToolAvailability } from "@shared/mcpToolPolicy"
import { getSkillMcpToolDeclarations } from "@shared/skills"
import { getAggregateSkillMcpPolicy } from "../../skillMcpPolicy"
import { telemetryService } from "@/services/telemetry"
import { truncateContent } from "@/shared/content-limits"
import { ClineDefaultTool } from "@/shared/tools"
import type { ToolResponse } from "../../index"
import { showNotificationForApproval } from "../../utils"
import type { IFullyManagedTool } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import type { StronglyTypedUIHelpers } from "../types/UIHelpers"
import { ToolResultUtils } from "../utils/ToolResultUtils"

/**
 * Text the model sees for an MCP tool result (images are passed separately). Text and embedded
 * resources keep their existing format. Other content (resource_link, audio, newer types) and a
 * structuredContent-only result are kept as JSON instead of being dropped, with base64 payloads
 * omitted; the caller's truncateContent still bounds the total size.
 */
export function formatMcpToolResultText(toolResult: McpToolCallResponse | undefined): string {
	const parts: string[] = (toolResult?.content ?? []).map((item: any) => {
		if (item.type === "text") {
			return item.text
		}
		if (item.type === "image") {
			return ""
		}
		if (item.type === "resource") {
			const { blob: _blob, ...rest } = item.resource
			return JSON.stringify(rest, null, 2)
		}
		return stringifyJson(omitBlockBinary(item))
	})
	let text = parts.filter(Boolean).join("\n\n")
	// Servers should mirror structuredContent in a text block; use it only when nothing else describes the result.
	if (!text && toolResult?.structuredContent !== undefined) {
		// Structured output is arbitrary JSON: keep it as-is (fields named data/blob are real results here).
		text = stringifyJson(toolResult.structuredContent)
	}
	return (toolResult?.isError ? "Error:\n" : "") + text || "(No response)"
}

/** Replaces the base64 payload fields MCP content blocks carry (`data` on image/audio-style blocks, `resource.blob`). */
function omitBlockBinary(item: any): unknown {
	if (!item || typeof item !== "object") {
		return item
	}
	const omit = (field: string) => `[omitted ${field.length} characters of base64 data]`
	const copy = { ...item }
	if (typeof copy.data === "string") {
		copy.data = omit(copy.data)
	}
	if (copy.resource && typeof copy.resource === "object" && typeof copy.resource.blob === "string") {
		copy.resource = { ...copy.resource, blob: omit(copy.resource.blob) }
	}
	return copy
}

function stringifyJson(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? ""
	} catch {
		return "[MCP content could not be serialized]"
	}
}

export class UseMcpToolHandler implements IFullyManagedTool {
	readonly name = ClineDefaultTool.MCP_USE

	getDescription(block: ToolUse): string {
		return `[${block.name} for '${block.params.server_name}']`
	}

	async handlePartialBlock(block: ToolUse, uiHelpers: StronglyTypedUIHelpers): Promise<void> {
		const server_name = block.params.server_name
		const tool_name = block.params.tool_name
		const mcp_arguments = block.params.arguments

		const partialMessage = JSON.stringify({
			type: "use_mcp_tool",
			serverName: uiHelpers.removeClosingTag(block, "server_name", server_name),
			toolName: uiHelpers.removeClosingTag(block, "tool_name", tool_name),
			arguments: uiHelpers.removeClosingTag(block, "arguments", mcp_arguments),
		} satisfies ClineAskUseMcpServer)

		// Check if tool should be auto-approved using MCP-specific logic
		const config = uiHelpers.getConfig()
		const shouldAutoApprove = config.callbacks.shouldAutoApproveTool(block.name)

		if (shouldAutoApprove) {
			await uiHelpers.removeLastPartialMessageIfExistsWithType("ask", "use_mcp_server")
			await uiHelpers.say("use_mcp_server" as any, partialMessage, undefined, undefined, block.partial)
		} else {
			await uiHelpers.removeLastPartialMessageIfExistsWithType("say", "use_mcp_server")
			await uiHelpers.ask("use_mcp_server" as ClineAsk, partialMessage, block.partial).catch(() => {})
		}
	}

	async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
		const server_name: string | undefined = block.params.server_name
		const tool_name: string | undefined = block.params.tool_name
		const mcp_arguments: string | undefined = block.params.arguments

		// Extract provider information for telemetry
		const apiConfig = config.services.stateManager.getApiConfiguration()
		const currentMode = config.services.stateManager.getGlobalSettingsKey("mode")
		const provider = (currentMode === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider) as string

		// Validate required parameters
		if (!server_name) {
			config.taskState.consecutiveMistakeCount++
			return await config.callbacks.sayAndCreateMissingParamError(block.name, "server_name")
		}

		if (!tool_name) {
			config.taskState.consecutiveMistakeCount++
			return await config.callbacks.sayAndCreateMissingParamError(block.name, "tool_name")
		}

		// Parse and validate arguments if provided
		let parsedArguments: Record<string, unknown> | undefined
		if (mcp_arguments) {
			try {
				parsedArguments = JSON.parse(mcp_arguments)
			} catch (_error) {
				config.taskState.consecutiveMistakeCount++
				await config.callbacks.say("error", `Cline tried to use ${tool_name} with an invalid JSON argument. Retrying...`)
				return formatResponse.toolError(formatResponse.invalidMcpToolArgumentError(server_name, tool_name))
			}
		}

		config.taskState.consecutiveMistakeCount = 0

		// Reject unavailable tools locally, before approval or the MCP call itself. This covers
		// both native and legacy/XML call shapes — both converge here with server_name/tool_name
		// already resolved (see ToolExecutorCoordinator / StreamResponseHandler) — as well as
		// retries and resumed tasks, since it's re-evaluated on every call rather than cached.
		const unavailableError = await this.checkToolAvailability(config, server_name, tool_name)
		if (unavailableError) {
			return unavailableError
		}

		// Handle approval flow
		const completeMessage = JSON.stringify({
			type: "use_mcp_tool",
			serverName: server_name,
			toolName: tool_name,
			arguments: mcp_arguments,
		} satisfies ClineAskUseMcpServer)

		const isToolAutoApproved = config.services.mcpHub.connections
			?.find((conn: any) => conn.server.name === server_name)
			?.server.tools?.find((tool: any) => tool.name === tool_name)?.autoApprove

		if (config.callbacks.shouldAutoApproveTool(block.name) || isToolAutoApproved) {
			// Auto-approval flow
			await config.callbacks.removeLastPartialMessageIfExistsWithType("ask", "use_mcp_server")
			await config.callbacks.say("use_mcp_server", completeMessage, undefined, undefined, false)

			// Capture telemetry
			telemetryService.captureToolUsage(
				config.ulid,
				block.name,
				config.api.getModel().id,
				provider,
				true,
				true,
				undefined,
				block.isNativeToolCall,
			)
		} else {
			// Manual approval flow
			const notificationMessage = `Cline wants to use ${tool_name || "unknown tool"} on ${server_name || "unknown server"}`

			// Show notification
			showNotificationForApproval(notificationMessage, config.autoApprovalSettings.enableNotifications)

			await config.callbacks.removeLastPartialMessageIfExistsWithType("say", "use_mcp_server")

			const didApprove = await ToolResultUtils.askApprovalAndPushFeedback("use_mcp_server", completeMessage, config)
			if (!didApprove) {
				telemetryService.captureToolUsage(
					config.ulid,
					block.name,
					config.api.getModel().id,
					provider,
					false,
					false,
					undefined,
					block.isNativeToolCall,
				)
				return formatResponse.toolDenied()
			} else {
				telemetryService.captureToolUsage(
					config.ulid,
					block.name,
					config.api.getModel().id,
					provider,
					false,
					true,
					undefined,
					block.isNativeToolCall,
				)
			}
		}

		// Run PreToolUse hook after approval but before execution
		try {
			const { ToolHookUtils } = await import("../utils/ToolHookUtils")
			await ToolHookUtils.runPreToolUseIfEnabled(config, block)
		} catch (error) {
			const { PreToolUseHookCancellationError } = await import("@core/hooks/PreToolUseHookCancellationError")
			if (error instanceof PreToolUseHookCancellationError) {
				return formatResponse.toolDenied()
			}
			throw error
		}

		// Show MCP request started message
		await config.callbacks.say("mcp_server_request_started")

		try {
			// Check for any pending notifications before the tool call
			const notificationsBefore = config.services.mcpHub.getPendingNotifications()
			for (const notification of notificationsBefore) {
				await config.callbacks.say("mcp_notification", `[${notification.serverName}] ${notification.message}`)
			}

			// Execute the MCP tool
			const toolResult = await config.services.mcpHub.callTool(server_name, tool_name, parsedArguments, config.ulid)

			// Check for any pending notifications after the tool call
			const notificationsAfter = config.services.mcpHub.getPendingNotifications()
			for (const notification of notificationsAfter) {
				await config.callbacks.say("mcp_notification", `[${notification.serverName}] ${notification.message}`)
			}

			// Process tool result
			const toolResultImages =
				toolResult?.content
					.filter((item: any) => item.type === "image")
					.map((item: any) => `data:${item.mimeType};base64,${item.data}`) || []

			let toolResultText = formatMcpToolResultText(toolResult)

			// webview extracts images from the text response to display in the UI
			const toolResultToDisplay = toolResultText + toolResultImages?.map((image: any) => `\n\n${image}`).join("")
			await config.callbacks.say("mcp_server_response", toolResultToDisplay)

			// Handle model image support
			const supportsImages = config.api.getModel().info.supportsImages ?? false
			if (toolResultImages.length > 0 && !supportsImages) {
				toolResultText += `\n\n[${toolResultImages.length} images were provided in the response, and while they are displayed to the user, you do not have the ability to view them.]`
			}

			// Truncate response if it exceeds 400KB to prevent context overflow
			toolResultText = truncateContent(toolResultText)

			// Return formatted result (only pass images if model supports them)
			return formatResponse.toolResult(toolResultText, supportsImages ? toolResultImages : undefined)
		} catch (error) {
			return `Error executing MCP tool: ${(error as Error)?.message}`
		}
	}

	/**
	 * Returns an error ToolResponse if the requested tool is outside the effective MCP tool set
	 * for the current mode/skill state, or undefined if the call may proceed. Fast-paths the
	 * default configuration (Always On, no loaded skill denying anything) to avoid a skill
	 * discovery scan on every MCP call when this feature isn't in use.
	 */
	private async checkToolAvailability(
		config: TaskConfig,
		serverName: string,
		toolName: string,
	): Promise<ToolResponse | undefined> {
		const stateManager = config.services.stateManager
		const activeSkill = getAggregateSkillMcpPolicy(config.taskState)
		const availability = resolveMcpToolAvailability(
			stateManager.getGlobalSettingsKey("planActSeparateModelsSetting"),
			stateManager.getGlobalSettingsKey("mcpToolAvailability"),
			stateManager.getGlobalSettingsKey("mode"),
			stateManager.getGlobalSettingsKey("planModeMcpToolAvailability"),
			stateManager.getGlobalSettingsKey("actModeMcpToolAvailability"),
		)
		if (availability === "always_on" && !activeSkill?.disallowed.length) {
			// aggregate denies from ALL loaded skills
			return undefined
		}

		const remoteSkillEntries = stateManager.getRemoteConfigSettings().remoteGlobalSkills || []
		const availableSkills = await discoverAvailableSkills(config.cwd, {
			remoteSkillEntries,
			globalSkillsToggles: stateManager.getGlobalSettingsKey("globalSkillsToggles") ?? {},
			localSkillsToggles: stateManager.getWorkspaceStateKey("localSkillsToggles") ?? {},
			remoteSkillsToggles: stateManager.getGlobalStateKey("remoteSkillsToggles") ?? {},
		})
		const allDeclaredPatterns = availableSkills.flatMap((skill) => {
			const declarations = getSkillMcpToolDeclarations(skill)
			return [...declarations.allowed, ...declarations.disallowed]
		})

		const servers = (config.services.mcpHub.getServers() || []).map((server) => ({
			serverName: server.name,
			toolNames: (server.tools ?? []).map((tool) => tool.name),
		}))
		const effective = resolveEffectiveMcpTools(servers, availability, allDeclaredPatterns, activeSkill)

		if (!isToolInEffectiveSet(effective, serverName, toolName)) {
			config.taskState.consecutiveMistakeCount++
			return `Error: Tool "${toolName}" is not currently available. It may require a skill to be activated first.`
		}
		return undefined
	}
}
