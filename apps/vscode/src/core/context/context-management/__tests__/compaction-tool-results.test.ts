import { summarizeTask } from "@core/prompts/contextManagement"
import { formatResponse } from "@core/prompts/responses"
import { formatMcpToolResultText } from "@core/task/tools/handlers/UseMcpToolHandler"
import "should"
import { truncateContent } from "@/shared/content-limits"
import type { ClineStorageMessage } from "@/shared/messages/content"
import { captureBedrockWire } from "@/test/provider-wire"
import { ContextManager } from "../ContextManager"

/**
 * Cline's auto-compaction does not flatten tool results for a separate summarizer: Task appends
 * summarizeTask() to the next user message and the active model summarizes the (truncated) history
 * it is sent. These tests follow tool results through that real path, ContextManager truncation then
 * the Bedrock Converse serializer, and check what the summarizing model actually receives.
 */

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const SUMMARIZE = summarizeTask(undefined, "/workspace/repo", false)

const toolTurn = (id: string, name: string, input: Record<string, unknown>): ClineStorageMessage => ({
	role: "assistant",
	content: [{ type: "tool_use", id, name, input }],
})

const resultTurn = (...blocks: any[]): ClineStorageMessage => ({ role: "user", content: blocks })

function historyWithToolResults(): ClineStorageMessage[] {
	const oversized = `OVERSIZED_HEAD_SENTINEL_008${"z".repeat(500_000)}OVERSIZED_TAIL_SENTINEL_009`
	return [
		{ role: "user", content: [{ type: "text", text: "<task>Fix the failing build</task>" }] },
		toolTurn("t1", "execute_command", { command: "npm test" }),
		resultTurn({
			type: "tool_result",
			tool_use_id: "t1",
			content: formatResponse.toolResult("Command executed.\nOutput:\nCOMMAND_RESULT_SENTINEL_001\n12 passing"),
		}),
		toolTurn("t2", "execute_command", { command: "npm run build" }),
		resultTurn({
			type: "tool_result",
			tool_use_id: "t2",
			is_error: true,
			content: formatResponse.toolError("Command failed with exit code 2.\nstderr:\nCOMMAND_ERROR_SENTINEL_004"),
		}),
		toolTurn("t3", "read_file", { path: "src/index.ts" }),
		resultTurn({ type: "tool_result", tool_use_id: "t3", content: "1 | export const FILE_CONTENT_SENTINEL_002 = true" }),
		// Multiple tool calls in one assistant turn (multi-file read).
		{
			role: "assistant",
			content: [
				{ type: "tool_use", id: "t4a", name: "read_file", input: { path: "a.ts" } },
				{ type: "tool_use", id: "t4b", name: "read_file", input: { path: "b.ts" } },
			],
		},
		resultTurn(
			{ type: "tool_result", tool_use_id: "t4a", content: [{ type: "text", text: "MULTI_FILE_SENTINEL_A" }] },
			{ type: "tool_result", tool_use_id: "t4b", content: [{ type: "text", text: "MULTI_FILE_SENTINEL_B" }] },
		),
		toolTurn("t5", "execute_command", { command: "cat report.json" }),
		resultTurn({ type: "tool_result", tool_use_id: "t5", content: JSON.stringify({ report: "JSON_RESULT_SENTINEL_010" }) }),
		toolTurn("t6", "use_mcp_tool", { server_name: "bifrost", tool_name: "search" }),
		resultTurn({
			type: "tool_result",
			tool_use_id: "t6",
			content: formatMcpToolResultText({
				content: [
					{ type: "text", text: "MCP_RESULT_SENTINEL_003" },
					{ type: "resource_link", uri: "bifrost://doc/1", name: "MCP_LINK_SENTINEL_005" },
				],
				structuredContent: { ignored: "because text exists" },
			}),
		}),
		toolTurn("t7", "use_mcp_tool", { server_name: "bifrost", tool_name: "query" }),
		resultTurn({
			type: "tool_result",
			tool_use_id: "t7",
			content: formatMcpToolResultText({ content: [], structuredContent: { rows: ["STRUCTURED_SENTINEL_007"] } }),
		}),
		toolTurn("t8", "execute_command", { command: "true" }),
		resultTurn({ type: "tool_result", tool_use_id: "t8", content: "" }),
		toolTurn("t9", "execute_command", { command: "cat huge.log" }),
		resultTurn({ type: "tool_result", tool_use_id: "t9", content: truncateContent(oversized) }),
		toolTurn("t10", "browser_action", { action: "screenshot" }),
		resultTurn({
			type: "tool_result",
			tool_use_id: "t10",
			content: [
				{ type: "text", text: "IMAGE_CAPTION_SENTINEL_011" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BASE64 } },
			],
		}),
		// The tool result immediately preceding compaction shares the message that carries the summarize prompt.
		toolTurn("t11", "execute_command", { command: "git status" }),
		resultTurn(
			{ type: "tool_result", tool_use_id: "t11", content: "LAST_RESULT_SENTINEL_012" },
			{ type: "text", text: SUMMARIZE },
		),
	]
}

async function summarizerInput(history: ClineStorageMessage[], deletedRange?: [number, number]) {
	const truncated = new ContextManager().getTruncatedMessages(history as any, deletedRange) as ClineStorageMessage[]
	const wire = await captureBedrockWire(
		{ apiModelId: "anthropic.claude-sonnet-5-5", awsBedrockUsePromptCache: true },
		truncated,
	)
	return { wire, text: JSON.stringify(wire) }
}

describe("Compaction: tool results reaching the summarizing model", () => {
	it("delivers command, error, file, multi-file, JSON, MCP and structured results", async () => {
		const { text } = await summarizerInput(historyWithToolResults())
		for (const sentinel of [
			"COMMAND_RESULT_SENTINEL_001",
			"FILE_CONTENT_SENTINEL_002",
			"MCP_RESULT_SENTINEL_003",
			"COMMAND_ERROR_SENTINEL_004",
			"MCP_LINK_SENTINEL_005",
			"STRUCTURED_SENTINEL_007",
			"MULTI_FILE_SENTINEL_A",
			"MULTI_FILE_SENTINEL_B",
			"JSON_RESULT_SENTINEL_010",
			"IMAGE_CAPTION_SENTINEL_011",
			"LAST_RESULT_SENTINEL_012",
		]) {
			text.should.containEql(sentinel)
		}
		text.should.not.containEql("[object Object]")
		text.should.not.containEql("because text exists") // no duplicate copy of mirrored structured output
	})

	it("keeps the error status and an empty result as a valid tool result", async () => {
		const { wire } = await summarizerInput(historyWithToolResults())
		const results = wire.messages.flatMap((m: any) =>
			m.content.filter((b: any) => b.toolResult).map((b: any) => b.toolResult),
		)
		results.find((r: any) => r.toolUseId === "t2").status.should.equal("error")
		results.find((r: any) => r.toolUseId === "t8").should.containDeep({ status: "success", content: [{ text: "" }] })
	})

	it("keeps the existing truncation bound on oversized results", async () => {
		const { text } = await summarizerInput(historyWithToolResults())
		text.should.containEql("OVERSIZED_HEAD_SENTINEL_008")
		text.should.containEql("[FILE TRUNCATED")
		text.should.not.containEql("OVERSIZED_TAIL_SENTINEL_009")
	})

	it("sends an image once, as image bytes, never as text", async () => {
		const { wire, text } = await summarizerInput(historyWithToolResults())
		text.split(PNG_BASE64).length.should.equal(2)
		const images = wire.messages.flatMap((m: any) =>
			m.content.flatMap((b: any) => (b.toolResult?.content ?? []).filter((p: any) => p.image)),
		)
		images.should.have.length(1)
		images[0].image.source.bytes.should.equal(PNG_BASE64)
	})

	it("ends with the summarize prompt right after the last tool result", async () => {
		const { wire } = await summarizerInput(historyWithToolResults())
		const last = wire.messages.at(-1)
		last.role.should.equal("user")
		last.content[0].toolResult.content.should.deepEqual([{ text: "LAST_RESULT_SENTINEL_012" }])
		last.content[1].text.should.equal(SUMMARIZE)
	})

	it("keeps the earlier summary and recent results on repeated compaction and after resume", async () => {
		const history: ClineStorageMessage[] = [
			{ role: "user", content: [{ type: "text", text: "<task>Fix the failing build</task>" }] },
			{ role: "assistant", content: "PREVIOUS_SUMMARY_SENTINEL_013" },
			...historyWithToolResults().slice(1, 7), // older turns, deleted by the range below
			{ role: "user", content: [{ type: "text", text: "[TASK RESUMPTION] RESUMED_SENTINEL_014" }] },
			...historyWithToolResults().slice(7),
		]
		// Truncation keeps the first two messages and removes the deleted range, as after a prior compaction.
		const { text } = await summarizerInput(history, [2, 7])
		text.should.containEql("PREVIOUS_SUMMARY_SENTINEL_013")
		text.should.containEql("RESUMED_SENTINEL_014")
		text.should.containEql("LAST_RESULT_SENTINEL_012")
		text.should.not.containEql("COMMAND_RESULT_SENTINEL_001")
	})
})
