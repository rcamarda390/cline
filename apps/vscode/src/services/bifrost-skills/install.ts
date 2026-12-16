import { once } from "node:events"
import { createWriteStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { openPromise } from "yauzl"
import { parseYamlFrontmatter } from "@/core/context/instructions/user-instructions/frontmatter"
import { downloadBifrostResponse, isBifrostSkillId, isPortablePathSegment } from "./catalog"

const provenanceFile = ".cline-bifrost.json"
// Bifrost allows an individual attachment up to 50 MiB.
const maxDownload = 64 * 1024 * 1024
const maxExtracted = 128 * 1024 * 1024
const maxEntries = 1024

type SkillAction = "install" | "update"

export interface BifrostSkillLocation {
	root: string
	scanDirectories: string[]
	enterpriseNames: string[]
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT"
}

async function lstatIfPresent(file: string) {
	return fs.lstat(file).catch((error) => {
		if (!isMissing(error)) {
			throw error
		}
		return undefined
	})
}

async function matchesProvenance(target: string, base: URL, id: string): Promise<boolean> {
	const marker = path.join(target, provenanceFile)
	const stat = await lstatIfPresent(marker)
	if (!stat?.isFile() || stat.size > 4096) {
		return false
	}
	try {
		const saved = JSON.parse(await fs.readFile(marker, "utf8"))
		return saved?.base === base.href && saved?.id === id
	} catch {
		return false
	}
}

export async function getBifrostSkillStatus(
	base: URL,
	id: string,
	{ root, scanDirectories, enterpriseNames }: BifrostSkillLocation,
): Promise<{ managed: boolean; blockedReason?: string }> {
	if (enterpriseNames.some((name) => name.toLowerCase() === id)) {
		return { managed: false, blockedReason: "An enterprise skill already uses this name." }
	}
	const target = path.join(root, id)
	const stat = await lstatIfPresent(target)
	const managed = !!stat?.isDirectory() && (await matchesProvenance(target, base, id))
	if (stat && !managed) {
		return { managed: false, blockedReason: "A global skill or directory already uses this name." }
	}
	for (const directory of scanDirectories) {
		if (path.resolve(directory) !== path.resolve(root) && (await lstatIfPresent(path.join(directory, id)))) {
			return { managed, blockedReason: "Another local skill or directory already uses this name." }
		}
	}
	return { managed }
}

async function extractSkill(archive: string, staging: string, id: string): Promise<void> {
	const zip = await openPromise(archive, { strictFileNames: true, validateEntrySizes: true, autoClose: false })
	const names = new Set<string>()
	const directoryNames = new Map<string, string>()
	let extracted = 0
	try {
		if (zip.entryCount > maxEntries) {
			throw new Error("The skill archive contains too many entries.")
		}
		for await (const entry of zip.eachEntry()) {
			const directory = entry.fileName.endsWith("/")
			const name = directory ? entry.fileName.slice(0, -1) : entry.fileName
			const segments = name.split("/")
			const unixMode = entry.externalFileAttributes >>> 16
			const unixType = unixMode & 0o170000
			if (
				segments[0] !== id ||
				segments.length > 32 ||
				segments.some((part) => !isPortablePathSegment(part) || Buffer.byteLength(part) > 255) ||
				(!directory && segments.length === 1) ||
				(unixType !== 0 && unixType !== (directory ? 0o040000 : 0o100000)) ||
				(entry.externalFileAttributes & 0x408) !== 0 ||
				entry.isEncrypted() ||
				(segments.length === 2 && segments[1].toLowerCase() === provenanceFile)
			) {
				throw new Error("The skill archive contains an unsafe entry.")
			}
			const key = name.normalize("NFC").toLowerCase()
			if (names.has(key)) {
				throw new Error("The skill archive contains duplicate paths.")
			}
			names.add(key)
			for (let i = 1; i <= segments.length - (directory ? 0 : 1); i++) {
				const prefix = segments.slice(0, i).join("/")
				const prefixKey = prefix.normalize("NFC").toLowerCase()
				const prior = directoryNames.get(prefixKey)
				if (prior !== undefined && prior !== prefix) {
					throw new Error("The skill archive contains conflicting directory paths.")
				}
				directoryNames.set(prefixKey, prefix)
			}

			extracted += entry.uncompressedSize
			if (extracted > maxExtracted || (name === `${id}/SKILL.md` && entry.uncompressedSize > 1024 * 1024)) {
				throw new Error("The skill archive exceeds the extracted size limit.")
			}
			const destination = path.join(staging, ...segments)
			if (directory) {
				await fs.mkdir(destination, { recursive: true })
				continue
			}
			await fs.mkdir(path.dirname(destination), { recursive: true })
			const contents = await zip.openReadStreamPromise(entry)
			// Preserve only owner-execute from a regular ZIP entry. Attachments may be scripts,
			// while group/other permissions and special bits must never be imported.
			const mode = 0o600 | (unixMode & 0o100 ? 0o100 : 0)
			await pipeline(contents, createWriteStream(destination, { flags: "wx", mode }))
		}
	} finally {
		if (zip.isOpen) {
			const closed = once(zip, "close")
			zip.close()
			await closed
		}
	}

	const manifest = path.join(staging, id, "SKILL.md")
	if (!(await lstatIfPresent(manifest))?.isFile()) {
		throw new Error("The skill archive is missing SKILL.md.")
	}
	const { data, parseError } = parseYamlFrontmatter(await fs.readFile(manifest, "utf8"))
	if (parseError || data.name !== id || typeof data.description !== "string" || !data.description.trim()) {
		throw new Error("The archive's SKILL.md must have a matching name and a description.")
	}
}

export async function installBifrostSkill(
	base: URL,
	id: string,
	action: SkillAction,
	getLocation: () => Promise<BifrostSkillLocation>,
): Promise<void> {
	if (!isBifrostSkillId(id) || (action !== "install" && action !== "update")) {
		throw new Error("Invalid Bifrost skill selection.")
	}
	const location = await getLocation()
	const { root } = location
	async function checkDestination(currentLocation: BifrostSkillLocation) {
		if (currentLocation.root !== root) {
			throw new Error("The global skills directory changed. Retry the operation.")
		}
		const { managed, blockedReason } = await getBifrostSkillStatus(base, id, currentLocation)
		if (blockedReason) throw new Error(blockedReason)
		if (managed && action === "install") throw new Error("This skill is already installed. Choose Update.")
		if (!managed && action === "update") throw new Error("Only a skill installed from this Bifrost base URL can be updated.")
	}
	await checkDestination(location)
	await fs.mkdir(root, { recursive: true })
	// An exclusive directory serializes this skill's writes across VS Code windows.
	const staging = path.join(root, `.bifrost-${id}.staging`)
	const target = path.join(root, id)
	const unpacked = path.join(staging, "incoming")
	const replacement = path.join(unpacked, id)
	const backup = path.join(staging, "previous")
	let preserveStaging = false
	try {
		await fs.mkdir(staging, { mode: 0o700 })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error(`A Bifrost operation is in progress or left recovery files at ${staging}.`)
		}
		throw error
	}
	try {
		const archive = path.join(staging, "package.zip")
		await downloadBifrostResponse(
			base,
			`api/skills/serve/${id}/download.zip`,
			() => createWriteStream(archive, { flags: "wx", mode: 0o600 }),
			maxDownload,
		)
		await extractSkill(archive, unpacked, id)
		await fs.writeFile(path.join(replacement, provenanceFile), JSON.stringify({ base: base.href, id }), { flag: "wx" })
		await checkDestination(await getLocation())
		if (action === "update") {
			await fs.rename(target, backup)
		}
		try {
			await fs.rename(replacement, target)
		} catch (error) {
			if (action === "update") {
				try {
					await fs.rename(backup, target)
				} catch {
					preserveStaging = true
					throw new Error(`The update could not be rolled back. The previous skill is preserved at ${backup}.`)
				}
			}
			throw error
		}
	} finally {
		if (!preserveStaging) {
			await fs.rm(staging, { recursive: true, force: true })
		}
	}
}
