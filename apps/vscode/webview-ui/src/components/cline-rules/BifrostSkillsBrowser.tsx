import { EmptyRequest } from "@shared/proto/cline/common"
import { BifrostSkillAction, type BifrostSkillEntry, BifrostSkillRequest, type RefreshedSkills } from "@shared/proto/cline/file"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { FileServiceClient } from "@/services/grpc-client"

interface Props {
	onSkillsChanged: (skills: RefreshedSkills) => void
}

export default function BifrostSkillsBrowser({ onSkillsChanged }: Props) {
	const [opened, setOpened] = useState(false)
	const [catalog, setCatalog] = useState<BifrostSkillEntry[]>()
	const [pending, setPending] = useState<string>()
	const [message, setMessage] = useState<{ text: string; error?: boolean }>()

	async function browse() {
		setOpened(true)
		setPending("Loading Bifrost skills…")
		setMessage(undefined)
		setCatalog(undefined)
		try {
			const response = await FileServiceClient.listBifrostSkills(EmptyRequest.create())
			setCatalog(response.skills)
		} catch (error) {
			setMessage({ text: error instanceof Error ? error.message : "Could not load Bifrost skills.", error: true })
		} finally {
			setPending(undefined)
		}
	}

	async function installOrUpdate(skill: BifrostSkillEntry) {
		const action = skill.managed
			? BifrostSkillAction.BIFROST_SKILL_ACTION_UPDATE
			: BifrostSkillAction.BIFROST_SKILL_ACTION_INSTALL
		setPending(`${skill.managed ? "Updating" : "Installing"} ${skill.id}…`)
		setMessage(undefined)
		try {
			const response = await FileServiceClient.installBifrostSkill(BifrostSkillRequest.create({ id: skill.id, action }))
			onSkillsChanged(response)
			setCatalog((previous) => previous?.map((entry) => (entry.id === skill.id ? { ...entry, managed: true } : entry)))
			setMessage({ text: `${skill.managed ? "Updated" : "Installed"} ${skill.id}.` })
		} catch (error) {
			setMessage({
				text: error instanceof Error ? error.message : "Could not install or update the Bifrost skill.",
				error: true,
			})
		} finally {
			setPending(undefined)
		}
	}

	return (
		<section aria-label="Bifrost Skills marketplace" className="mb-3 flex flex-col items-start gap-2">
			<VSCodeButton appearance="secondary" disabled={!!pending} onClick={browse}>
				{opened ? "Refresh Bifrost" : "Browse Bifrost"}
			</VSCodeButton>
			{pending && <span role="status">{pending}</span>}
			{message && (
				<span
					className={message.error ? "text-[var(--vscode-errorForeground)]" : undefined}
					role={message.error ? "alert" : "status"}>
					{message.text}
				</span>
			)}
			{catalog?.length === 0 && <span role="status">Bifrost has no published skills.</span>}
			{catalog?.map((skill) => (
				<div className="w-full border-b border-[var(--vscode-panel-border)] pb-2" key={skill.id}>
					<div className="flex items-center gap-2">
						<strong className="min-w-0 flex-1 break-words">{skill.id}</strong>
						<VSCodeButton
							appearance="secondary"
							aria-label={`${skill.managed ? "Update" : "Install"} ${skill.id}`}
							disabled={!!pending || !!skill.blockedReason}
							onClick={() => installOrUpdate(skill)}>
							{skill.managed ? "Update" : "Install"}
						</VSCodeButton>
					</div>
					{skill.servedVersion && (
						<div className="break-words text-xs opacity-80">Served version {skill.servedVersion}</div>
					)}
					{skill.description && <div className="break-words">{skill.description}</div>}
					{skill.blockedReason && <div className="text-xs opacity-80">{skill.blockedReason}</div>}
				</div>
			))}
		</section>
	)
}
