import type { BifrostSkillsCatalog } from "@shared/proto/cline/file"
import { listBifrostCatalog } from "@/services/bifrost-skills/catalog"
import { getBifrostSkillStatus } from "@/services/bifrost-skills/install"
import type { Controller } from ".."
import { getBifrostSkillLocation, getBifrostSkillsBase } from "./bifrostSkillsContext"

export async function listBifrostSkills(controller: Controller): Promise<BifrostSkillsCatalog> {
	const base = getBifrostSkillsBase(controller)
	const catalog = await listBifrostCatalog(base)
	const location = await getBifrostSkillLocation(controller)
	const skills: BifrostSkillsCatalog["skills"] = []
	for (const entry of catalog) {
		skills.push({ ...entry, ...(await getBifrostSkillStatus(base, entry.id, location)) })
	}
	return { skills }
}
