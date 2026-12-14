import { strict as assert } from "node:assert"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import { HostProvider } from "@/hosts/host-provider"
import { ClineClient } from "@/shared/cline"
import type { ToolUse } from "../../../../assistant-message"
import type { TaskConfig } from "../../types/TaskConfig"
import { AskFollowupQuestionMultiSelectToolHandler } from "../AskFollowupQuestionMultiSelectToolHandler"

describe("AskFollowupQuestionMultiSelectToolHandler", () => {
	afterEach(() => sinon.restore())

	function setup(host = ClineClient.VSCode, yoloModeToggled = false) {
		sinon.stub(HostProvider, "env").get(() => ({ getHostVersion: async () => ({ clineType: host }) }))
		const ask = sinon.stub().resolves({ text: JSON.stringify({ selected: ["Option 0"] }) })
		const config = {
			yoloModeToggled,
			taskState: { consecutiveMistakeCount: 0 },
			autoApprovalSettings: { enableNotifications: false },
			callbacks: { ask },
			messageState: { getClineMessages: () => [] },
		} as unknown as TaskConfig
		const run = (options: string) =>
			new AskFollowupQuestionMultiSelectToolHandler().execute(config, {
				name: "ask_followup_question_multi_select",
				params: { question: "Choose", options },
			} as ToolUse)
		return { config, ask, run }
	}

	it("accepts 2 to 10 options and rejects other counts", async () => {
		const { config, ask, run } = setup()
		for (const count of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 20]) {
			ask.resetHistory()
			const result = await run(JSON.stringify(Array.from({ length: count }, (_, i) => ` Option ${i} `)))
			if (count >= 2 && count <= 10) {
				assert.equal(ask.callCount, 1)
				assert.deepEqual(
					JSON.parse(ask.firstCall.args[1]).options,
					Array.from({ length: count }, (_, i) => `Option ${i}`),
				)
				assert.equal(config.taskState.consecutiveMistakeCount, 0)
			} else {
				assert.equal(ask.callCount, 0)
				assert.match(String(result), /Provide 2 to 10 distinct, nonblank/)
				assert.ok(config.taskState.consecutiveMistakeCount > 0)
			}
		}
	})

	it("rejects malformed, non-array, invalid and duplicate labels", async () => {
		const { ask, run } = setup()
		for (const input of [
			"{",
			"{}",
			"null",
			'["a",null]',
			'["a",3]',
			'["a",true]',
			'["a",""]',
			'["a","   "]',
			'["a","a"]',
			'["a"," a "]',
		]) {
			assert.match(String(await run(input)), /Provide 2 to 10/)
		}
		assert.equal(ask.callCount, 0)
	})

	it("rejects YOLO mode", async () => {
		const { ask, run } = setup(ClineClient.VSCode, true)
		assert.match(String(await run('["a","b"]')), /interactive VS Code session/)
		assert.equal(ask.callCount, 0)
	})

	it("rejects unsupported hosts", async () => {
		const { ask, run } = setup("unsupported" as ClineClient)
		assert.match(String(await run('["a","b"]')), /interactive VS Code session/)
		assert.equal(ask.callCount, 0)
	})
})
