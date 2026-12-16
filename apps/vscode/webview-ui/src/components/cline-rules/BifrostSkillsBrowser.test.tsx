import { BifrostSkillAction, type BifrostSkillEntry } from "@shared/proto/cline/file"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FileServiceClient } from "@/services/grpc-client"
import ClineRulesToggleModal from "./ClineRulesToggleModal"

vi.mock("@/services/grpc-client", () => ({
	FileServiceClient: {
		refreshRules: vi.fn(),
		refreshSkills: vi.fn(),
		listBifrostSkills: vi.fn(),
		installBifrostSkill: vi.fn(),
	},
}))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({}),
}))
vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: ({ children }: { children: React.ReactNode }) => children,
	TooltipContent: () => null,
	TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeButton: ({ appearance: _appearance, ...props }: React.ComponentProps<"button"> & { appearance?: string }) => (
		<button type="button" {...props} />
	),
	VSCodeLink: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("./NewRuleRow", () => ({ default: () => null }))
vi.mock("./RulesToggleList", () => ({ default: () => null }))
vi.mock("./HookRow", () => ({ default: () => null }))
vi.mock("./RuleRow", () => ({
	default: ({ rulePath, enabled }: { rulePath: string; enabled: boolean }) => (
		<div>{`${rulePath} (${enabled ? "enabled" : "disabled"})`}</div>
	),
}))

const skill: BifrostSkillEntry = { id: "example", description: "Example description", servedVersion: "1.2.3", managed: false }
const installed = {
	name: skill.id,
	description: skill.description,
	path: "/home/test/.cline/skills/example/SKILL.md",
	enabled: false,
	alwaysEnabled: false,
}

function openSkills() {
	render(<ClineRulesToggleModal />)
	fireEvent.click(screen.getByRole("button", { name: "Show Cline Rules & Workflows" }))
	fireEvent.click(screen.getByRole("button", { name: "Skills" }))
}

beforeEach(() => {
	vi.resetAllMocks()
	vi.mocked(FileServiceClient.refreshRules).mockResolvedValue({})
	vi.mocked(FileServiceClient.refreshSkills).mockResolvedValue({ globalSkills: [], localSkills: [] })
})

afterEach(() => vi.useRealTimers())

describe("Bifrost in the Skills tab", () => {
	it("polls only local skills until Browse, and Refresh fetches the catalog again", async () => {
		vi.useFakeTimers()
		openSkills()
		await act(() => vi.advanceTimersByTimeAsync(2000))
		expect(FileServiceClient.refreshSkills).toHaveBeenCalledTimes(3)
		expect(FileServiceClient.listBifrostSkills).not.toHaveBeenCalled()

		vi.mocked(FileServiceClient.listBifrostSkills).mockResolvedValue({ skills: [] })
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Browse Bifrost" })))
		expect(screen.getByText("Bifrost has no published skills.")).toBeInTheDocument()
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh Bifrost" })))
		expect(FileServiceClient.listBifrostSkills).toHaveBeenCalledTimes(2)
	})

	it("installs into the normal Skills list and performs an explicit update", async () => {
		vi.mocked(FileServiceClient.listBifrostSkills).mockResolvedValue({ skills: [skill] })
		vi.mocked(FileServiceClient.installBifrostSkill).mockResolvedValue({ globalSkills: [installed], localSkills: [] })

		openSkills()
		fireEvent.click(screen.getByRole("button", { name: "Browse Bifrost" }))
		expect(await screen.findByText("Served version 1.2.3")).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Install example" }))
		expect(await screen.findByText("Installed example.")).toBeInTheDocument()
		expect(screen.getByText(`${installed.path} (disabled)`)).toBeInTheDocument()
		expect(FileServiceClient.installBifrostSkill).toHaveBeenNthCalledWith(1, {
			id: "example",
			action: BifrostSkillAction.BIFROST_SKILL_ACTION_INSTALL,
		})

		fireEvent.click(screen.getByRole("button", { name: "Update example" }))
		expect(await screen.findByText("Updated example.")).toBeInTheDocument()
		expect(screen.getByText(`${installed.path} (disabled)`)).toBeInTheDocument()
		expect(FileServiceClient.installBifrostSkill).toHaveBeenNthCalledWith(2, {
			id: "example",
			action: BifrostSkillAction.BIFROST_SKILL_ACTION_UPDATE,
		})
	})

	it("shows failures while keeping installed skills visible", async () => {
		vi.mocked(FileServiceClient.refreshSkills).mockResolvedValue({ globalSkills: [installed], localSkills: [] })
		vi.mocked(FileServiceClient.listBifrostSkills)
			.mockRejectedValueOnce(new Error("Cline is offline."))
			.mockResolvedValueOnce({ skills: [{ ...skill, managed: true }] })
		vi.mocked(FileServiceClient.installBifrostSkill).mockRejectedValue(new Error("Bifrost returned HTTP 503."))

		openSkills()
		fireEvent.click(screen.getByRole("button", { name: "Browse Bifrost" }))
		expect(await screen.findByRole("alert")).toHaveTextContent("Cline is offline.")
		expect(screen.getByText(`${installed.path} (disabled)`)).toBeInTheDocument()
		fireEvent.click(screen.getByRole("button", { name: "Refresh Bifrost" }))
		fireEvent.click(await screen.findByRole("button", { name: "Update example" }))
		expect(await screen.findByRole("alert")).toHaveTextContent("Bifrost returned HTTP 503.")
		expect(screen.getByText(`${installed.path} (disabled)`)).toBeInTheDocument()
	})
})
