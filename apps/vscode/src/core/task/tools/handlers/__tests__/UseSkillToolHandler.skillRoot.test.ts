import { strict as assert } from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import { discoverSkills, filterEnabledSkills, getAvailableSkills } from "@/core/context/instructions/user-instructions/skills"
import { getSkillsSection } from "@/core/prompts/system-prompt/components/skills"
import * as disk from "@/core/storage/disk"
import { Logger } from "@/shared/services/Logger"
import { TaskState } from "../../../TaskState"
import * as policyModule from "../../../skillMcpPolicy"
import type { TaskConfig } from "../../types/TaskConfig"
import { formatSkillRootNote, UseSkillToolHandler } from "../UseSkillToolHandler"

let tmpDir: string
let globalSkills: string
let workspace: string

async function writeSkill(root: string, name: string, description: string, body = `Do ${name}.`) {
	const dir = path.join(root, name)
	await fs.mkdir(dir, { recursive: true })
	await fs.writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`)
	return dir
}

function createConfig(): TaskConfig {
	const settings: Record<string, unknown> = { mcpToolAvailability: "dynamic_declared_only", mode: "act" }
	return {
		cwd: workspace,
		taskId: "t1",
		ulid: "u1",
		isSubagentExecution: true,
		taskState: new TaskState(),
		api: { getModel: () => ({ id: "m" }) },
		callbacks: { say: sinon.stub().resolves() },
		services: {
			stateManager: {
				getRemoteConfigSettings: () => ({}),
				getGlobalSettingsKey: (k: string) => settings[k],
				getWorkspaceStateKey: () => ({}),
				getGlobalStateKey: () => ({}),
				getApiConfiguration: () => ({}),
			},
		},
	} as unknown as TaskConfig
}

const use = (name: string) =>
	new UseSkillToolHandler().execute(createConfig(), {
		name: "use_skill",
		params: { skill_name: name },
	} as any) as Promise<string>

const skillRootOf = (result: string) => {
	const match = result.match(/<skill-root>([^<]*)<\/skill-root>/)
	assert.ok(match, result)
	return match[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
}

describe("Skills: descriptions and skill-relative resources", () => {
	beforeEach(async () => {
		tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skill-root-")))
		globalSkills = path.join(tmpDir, "home", ".cline", "skills")
		// A Git worktree with its own references/ directory that must not be picked up.
		workspace = path.join(tmpDir, "repo worktrees", "feature-ü")
		await fs.mkdir(path.join(workspace, "references"), { recursive: true })
		await fs.writeFile(path.join(workspace, "references", "remediation-policy.md"), "WORKTREE_DECOY")
		sinon.stub(disk, "getSkillsDirectoriesForScan").returns([
			{ path: path.join(workspace, ".cline", "skills"), source: "project" },
			{ path: globalSkills, source: "global" },
		])
		sinon.stub(policyModule, "persistSkillMcpPolicyState").resolves(true)
		sinon.stub(Logger, "warn")
	})
	afterEach(async () => {
		sinon.restore()
		await fs.rm(tmpDir, { recursive: true, force: true })
	})

	it("resolves ./references, scripts and templates against the installed skill, not the worktree", async () => {
		const dir = await writeSkill(
			globalSkills,
			"remediate-xray",
			"Remediate Xray findings",
			"Read ./references/remediation-policy.md, run scripts/validate.sh, fill templates/pull-request.md.",
		)
		await fs.mkdir(path.join(dir, "references"))
		await fs.mkdir(path.join(dir, "scripts"))
		await fs.mkdir(path.join(dir, "templates", "nested"), { recursive: true })
		await fs.writeFile(path.join(dir, "references", "remediation-policy.md"), "SKILL_POLICY_SENTINEL")
		await fs.writeFile(path.join(dir, "scripts", "validate.sh"), "#!/bin/sh\n")
		await fs.writeFile(path.join(dir, "templates", "nested", "pull-request.md"), "TEMPLATE")

		const result = await use("remediate-xray")
		assert.match(result, /Resolve relative paths referenced by this skill against <skill-root>, not the workspace\./)
		const root = skillRootOf(result)
		assert.equal(root, dir)
		assert.equal(await fs.readFile(path.resolve(root, "./references/remediation-policy.md"), "utf8"), "SKILL_POLICY_SENTINEL")
		await fs.access(path.resolve(root, "scripts/validate.sh"))
		await fs.access(path.resolve(root, "templates/nested/pull-request.md"))
		// A missing resource stays missing: nothing falls back to the workspace copy.
		await assert.rejects(fs.access(path.resolve(root, "references/absent.md")))
		// Loading a skill only returns text: it never runs the skill's scripts.
		assert.ok(!result.includes("#!/bin/sh"))
	})

	it("handles spaces, Unicode and XML-special characters in the skill path", async () => {
		// `<` and `>` are illegal in Windows file names, so the real directory uses `&` only;
		// the `<`/`>` escaping is covered with a plain path in the next test.
		const odd = path.join(tmpDir, "shared skills ✓ a&b")
		;(disk.getSkillsDirectoriesForScan as sinon.SinonStub).returns([{ path: odd, source: "global" }])
		const dir = await writeSkill(odd, "ünïcode-skill", "Ünïcödé description")
		const result = await use("ünïcode-skill")
		assert.ok(result.includes("a&amp;b"), result)
		assert.equal(skillRootOf(result), dir)
	})

	it("reports the symlinked skill directory the skill was discovered through", async () => {
		const real = await writeSkill(path.join(tmpDir, "store"), "linked", "Linked skill")
		await fs.mkdir(globalSkills, { recursive: true })
		await fs.symlink(real, path.join(globalSkills, "linked"), process.platform === "win32" ? "junction" : "dir")
		await fs.writeFile(path.join(real, "notes.md"), "LINKED_NOTES")
		const root = skillRootOf(await use("linked"))
		assert.equal(root, path.join(globalSkills, "linked"))
		assert.equal(await fs.readFile(path.resolve(root, "notes.md"), "utf8"), "LINKED_NOTES")
	})

	it("derives the root from the SKILL.md path", () => {
		assert.equal(
			formatSkillRootNote("/a/b/SKILL.md").split("\n")[0],
			`<skill-root>${path.dirname("/a/b/SKILL.md")}</skill-root>`,
		)
		const escaped = formatSkillRootNote(path.join("/skills", "<a&b>", "SKILL.md")).split("\n")[0]
		assert.ok(escaped.includes("&lt;a&amp;b&gt;"), escaped)
		assert.ok(!escaped.slice("<skill-root>".length, -"</skill-root>".length).includes("<"), escaped)
	})

	it("lists multi-line and Unicode descriptions as single prompt lines without loading skill bodies", async () => {
		await fs.mkdir(path.join(globalSkills, "multi"), { recursive: true })
		await fs.writeFile(
			path.join(globalSkills, "multi", "SKILL.md"),
			"---\nname: multi\ndescription: |\n  Line one of the description.\n  Line two, with détails.\n---\nSKILL_BODY_NOT_IN_PROMPT\n",
		)
		await writeSkill(globalSkills, "unicode", "Prüfe Ünïcode ✓ 日本語", "BODY_TWO")
		const skills = getAvailableSkills(await discoverSkills(workspace))
		const section = (await getSkillsSection({} as any, { skills } as any)) as string
		assert.ok(section.includes('  - "multi": Line one of the description. Line two, with détails.'), section)
		assert.ok(section.includes('  - "unicode": Prüfe Ünïcode ✓ 日本語'), section)
		assert.ok(!section.includes("SKILL_BODY_NOT_IN_PROMPT") && !section.includes("BODY_TWO"))
	})

	it("omits disabled skills and skills without a description, and global wins on duplicate names", async () => {
		await writeSkill(globalSkills, "enabled", "Enabled skill")
		const disabledDir = await writeSkill(globalSkills, "disabled", "Disabled skill")
		await fs.mkdir(path.join(globalSkills, "nodesc"), { recursive: true })
		await fs.writeFile(path.join(globalSkills, "nodesc", "SKILL.md"), "---\nname: nodesc\n---\nbody\n")
		await fs.mkdir(path.join(globalSkills, "broken"), { recursive: true })
		await fs.writeFile(path.join(globalSkills, "broken", "SKILL.md"), "---\nname: [unclosed\n---\nbody\n")
		await writeSkill(path.join(workspace, ".cline", "skills"), "enabled", "Workspace copy")
		const skills = filterEnabledSkills(getAvailableSkills(await discoverSkills(workspace)), {
			globalSkillsToggles: { [path.join(disabledDir, "SKILL.md")]: false },
		})
		assert.deepEqual(
			skills.map((s) => [s.name, s.description, s.source]),
			[["enabled", "Enabled skill", "global"]],
		)
		const section = (await getSkillsSection({} as any, { skills } as any)) as string
		assert.ok(!section.includes("disabled") && !section.includes("nodesc") && !section.includes("broken"))
	})
})
