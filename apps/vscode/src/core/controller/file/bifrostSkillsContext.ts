import path from "node:path"
import { parseRemoteSkillEntries } from "@/core/context/instructions/user-instructions/skills"
import { getClineHomePath, getSkillsDirectoriesForScan } from "@/core/storage/disk"
import { HostProvider } from "@/hosts/host-provider"
import { resolveBifrostSkillsBase } from "@/services/bifrost-skills/catalog"
import type { BifrostSkillLocation } from "@/services/bifrost-skills/install"
import type { Controller } from ".."

export function getBifrostSkillsBase(controller: Controller): URL {
	const config = HostProvider.get().getBifrostSkillsConfiguration?.()
	return resolveBifrostSkillsBase(
		config?.baseUrl,
		!!controller.stateManager.getGlobalStateKey("offlineModeEnabled"),
		config?.allowOffline,
	)
}

export async function getBifrostSkillLocation(controller: Controller): Promise<BifrostSkillLocation> {
	const { paths } = await HostProvider.workspace.getWorkspacePaths({})
	const { remoteGlobalSkills } = controller.stateManager.getRemoteConfigSettings()
	const roots = paths.length ? paths : [""]
	const scanDirectories = new Set(
		roots.flatMap((root) =>
			getSkillsDirectoriesForScan(root)
				.filter((dir) => root || dir.source === "global")
				.map((dir) => dir.path),
		),
	)
	return {
		root: path.join(getClineHomePath(), "skills"),
		scanDirectories: [...scanDirectories],
		enterpriseNames: parseRemoteSkillEntries(remoteGlobalSkills ?? []).map((skill) => skill.name),
	}
}
