import "should"
import type { McpToolCallResponse } from "@shared/mcp"
import { formatMcpToolResultText } from "../UseMcpToolHandler"

const result = (content: any[], extra: Partial<McpToolCallResponse> = {}): McpToolCallResponse =>
	({ content, ...extra }) as McpToolCallResponse

describe("formatMcpToolResultText", () => {
	it("keeps text and embedded resources in their existing format", () => {
		const text = formatMcpToolResultText(
			result([
				{ type: "text", text: "MCP_RESULT_SENTINEL_003" },
				{ type: "resource", resource: { uri: "file:///r.txt", text: "RESOURCE_TEXT", blob: "QkxPQg==" } },
			]),
		)
		text.should.equal(
			`MCP_RESULT_SENTINEL_003\n\n${JSON.stringify({ uri: "file:///r.txt", text: "RESOURCE_TEXT" }, null, 2)}`,
		)
	})

	it("keeps resource_link and unknown structured blocks instead of dropping them", () => {
		const text = formatMcpToolResultText(
			result([
				{ type: "resource_link", uri: "bifrost://skills/remediate-xray", name: "MCP_LINK_SENTINEL_005" },
				{ type: "future_block", payload: { nested: [{ id: "MCP_UNKNOWN_SENTINEL_006" }] } },
			]),
		)
		text.should.containEql('"uri": "bifrost://skills/remediate-xray"')
		text.should.containEql("MCP_LINK_SENTINEL_005")
		text.should.containEql("MCP_UNKNOWN_SENTINEL_006")
		text.should.not.containEql("[object Object]")
		text.should.not.equal("(No response)")
	})

	it("omits base64 payloads from audio and nested binary fields", () => {
		const audio = "QUFBQQ==".repeat(1000)
		const text = formatMcpToolResultText(
			result([
				{ type: "audio", mimeType: "audio/wav", data: audio },
				{ type: "future_block", resource: { uri: "x://a", blob: audio, name: "AUDIO_NAME_SENTINEL" } },
			]),
		)
		text.should.not.containEql(audio)
		text.should.containEql('"mimeType": "audio/wav"')
		text.should.containEql(`[omitted ${audio.length} characters of base64 data]`)
		text.should.containEql("AUDIO_NAME_SENTINEL")
	})

	it("does not put image data in the text (images are passed separately)", () => {
		formatMcpToolResultText(result([{ type: "image", mimeType: "image/png", data: "SU1BR0U=" }])).should.equal(
			"(No response)",
		)
	})

	it("keeps structuredContent fields named data or blob (they are results, not binary)", () => {
		const structured = { data: "actual query result", nested: { blob: "STRUCTURED_BLOB_SENTINEL" } }
		const text = formatMcpToolResultText(result([], { structuredContent: structured }))
		text.should.containEql("actual query result")
		text.should.containEql("STRUCTURED_BLOB_SENTINEL")
		text.should.not.containEql("omitted")
	})

	it("uses structuredContent only when no content describes the result", () => {
		const structured = { rows: [{ id: "STRUCTURED_SENTINEL_007" }], total: 1 }
		formatMcpToolResultText(result([], { structuredContent: structured })).should.equal(JSON.stringify(structured, null, 2))
		// A text mirror is already present: no duplicate copy of the same output.
		formatMcpToolResultText(
			result([{ type: "text", text: JSON.stringify(structured) }], { structuredContent: structured }),
		).should.equal(JSON.stringify(structured))
	})

	it("keeps errors visible and handles empty or missing results", () => {
		formatMcpToolResultText(result([{ type: "text", text: "COMMAND_ERROR_SENTINEL_004" }], { isError: true })).should.equal(
			"Error:\nCOMMAND_ERROR_SENTINEL_004",
		)
		formatMcpToolResultText(result([], { isError: true, structuredContent: { code: 42 } })).should.equal(
			`Error:\n${JSON.stringify({ code: 42 }, null, 2)}`,
		)
		formatMcpToolResultText(result([])).should.equal("(No response)")
		formatMcpToolResultText(undefined).should.equal("(No response)")
	})

	it("survives circular structures", () => {
		const cyclic: any = { type: "future_block" }
		cyclic.self = cyclic
		formatMcpToolResultText(result([cyclic])).should.equal("[MCP content could not be serialized]")
	})
})
