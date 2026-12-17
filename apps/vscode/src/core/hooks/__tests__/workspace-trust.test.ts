import { strict as assert } from "node:assert"
import fs from "node:fs"
import path from "node:path"
import { describe, it } from "mocha"

/**
 * Workspace hooks, skills, rules and MCP settings are workspace-supplied content that Cline can act on.
 * Cline relies on native VS Code Workspace Trust: with untrustedWorkspaces.supported = false, VS Code
 * does not activate the extension in Restricted Mode, so none of that content is read or executed until
 * the user trusts the workspace (local, Remote SSH and Dev Containers alike). Changing this to true or
 * "limited" requires explicit trust gating in code first.
 */
describe("Workspace trust", () => {
	const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../package.json"), "utf8"))

	it("keeps Cline disabled in untrusted (Restricted Mode) workspaces", () => {
		assert.equal(manifest.capabilities?.untrustedWorkspaces?.supported, false)
		assert.match(manifest.capabilities.untrustedWorkspaces.description, /hooks/)
	})

	it("does not raise the VS Code engine requirement", () => {
		assert.equal(manifest.engines.vscode, "^1.84.0")
	})
})
