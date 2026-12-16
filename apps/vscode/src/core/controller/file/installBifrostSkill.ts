import { BifrostSkillAction, type BifrostSkillRequest, type RefreshedSkills } from "@shared/proto/cline/file"
import { installBifrostSkill as installSkill } from "@/services/bifrost-skills/install"
import type { Controller } from ".."
import { getBifrostSkillLocation, getBifrostSkillsBase } from "./bifrostSkillsContext"
import { refreshSkills } from "./refreshSkills"

export async function installBifrostSkill(controller: Controller, request: BifrostSkillRequest): Promise<RefreshedSkills> {
	if (
		request.action !== BifrostSkillAction.BIFROST_SKILL_ACTION_INSTALL &&
		request.action !== BifrostSkillAction.BIFROST_SKILL_ACTION_UPDATE
	) {
		throw new Error("Choose Install or Update for the selected Bifrost skill.")
	}
	const action = request.action === BifrostSkillAction.BIFROST_SKILL_ACTION_INSTALL ? "install" : "update"
	await installSkill(getBifrostSkillsBase(controller), request.id, action, () => getBifrostSkillLocation(controller))
	return refreshSkills(controller)
}
