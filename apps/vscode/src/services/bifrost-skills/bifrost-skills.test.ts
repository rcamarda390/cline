import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough, Writable } from "node:stream"
import { setTimeout } from "node:timers/promises"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import { discoverSkills, getAvailableSkills, getSkillContent } from "@/core/context/instructions/user-instructions/skills"
import * as disk from "@/core/storage/disk"
import { formatSkillRootNote } from "@/core/task/tools/handlers/UseSkillToolHandler"
import { mockFetchForTesting } from "@/shared/net"
import { Logger } from "@/shared/services/Logger"
import { downloadBifrostResponse, listBifrostCatalog, resolveBifrostSkillsBase } from "./catalog"
import { type BifrostSkillLocation, getBifrostSkillStatus, installBifrostSkill } from "./install"

const archiver = require("archiver")
const base = new URL("https://gateway.example/worklab/")
const id = "example"
const manifest = "---\nname: example\ndescription: Example instructions\n---\nRead references/guide.md.\n"
const manifestFile = [`${id}/SKILL.md`, manifest] as const
const referenceFile = `${id}/references/guide.md`

async function zipResponse(files: Array<readonly [string, string]>, symlink?: string, executable?: string): Promise<Response> {
	const archive = archiver("zip")
	const output = new PassThrough()
	const chunks: Buffer[] = []
	archive.on("error", (error: Error) => output.destroy(error))
	archive.pipe(output)
	for (const [name, content] of files) archive.append(content, { name, ...(name === executable ? { mode: 0o755 } : {}) })
	if (symlink) archive.symlink(symlink, "../outside")
	const finished = archive.finalize()
	for await (const chunk of output) chunks.push(chunk)
	await finished
	return new Response(new Uint8Array(Buffer.concat(chunks)))
}

describe("Bifrost skills catalog", () => {
	it("uses the configured path, ignores catalog sources, and maps individual skills", async () => {
		const plugins = [
			{ name: "bifrost-example", description: "Example", version: "1.2.3", source: "https://ignored.example/" },
			{ name: "bifrost-bifrost-tool", description: "Tool", version: "2.1.0" },
			{ name: "bifrost-all-skills", description: "Aggregate", version: "0.0.0" },
			{ name: "bifrost-all", description: "Reserved route", version: "1.0.0" },
			{ name: "bifrost-example", description: "Duplicated", version: "9.0.0" },
			{ name: "bifrost-../bad", description: "Bad", version: "1.0.0" },
			{ name: "missing-prefix", description: "Bad", version: "1.0.0" },
		]
		await mockFetchForTesting(
			async (input, init) => {
				assert.equal(
					String(input),
					"https://gateway.example/worklab/api/skills/serve/claude-code/.claude-plugin/marketplace.json",
				)
				assert.equal(init?.redirect, "manual")
				assert.equal(init?.credentials, "omit")
				assert.equal(init?.headers, undefined)
				return Response.json({ plugins })
			},
			async () => {
				assert.deepEqual(await listBifrostCatalog(base), [
					{ id: "bifrost-tool", description: "Tool", servedVersion: "2.1.0" },
					{ id, description: "Example", servedVersion: "1.2.3" },
				])
			},
		)
	})

	it("requires a valid user endpoint and explicit offline opt-in", () => {
		assert.throws(() => resolveBifrostSkillsBase("", false, false), /user settings/)
		assert.throws(() => resolveBifrostSkillsBase(base.href, true, undefined), /offline/)
		assert.equal(resolveBifrostSkillsBase(base.href, true, true).href, base.href)
		assert.equal(resolveBifrostSkillsBase("http://127.0.0.1:8088", false, false).href, "http://127.0.0.1:8088/")
		for (const invalid of [
			"http://127.evil.example",
			"http://gateway.example",
			"https://user:pass@gateway.example",
			"https://@gateway.example",
			"https://gateway.example/path?",
			"https://gateway.example/path#fragment",
			"https://gateway.example/path%2Finside",
		]) {
			assert.throws(() => resolveBifrostSkillsBase(invalid, false, false), /base URL/)
		}
	})

	it("handles empty and malformed catalogs", async () => {
		await mockFetchForTesting(
			async () => Response.json({ plugins: [] }),
			async () => {
				assert.deepEqual(await listBifrostCatalog(base), [])
			},
		)
		for (const body of ["invalid JSON", '{"entries":[]}']) {
			await mockFetchForTesting(
				async () => new Response(body),
				async () => {
					await assert.rejects(() => listBifrostCatalog(base), /invalid skills catalog/)
				},
			)
		}
	})

	it("reports authentication and network failures without sending credentials", async () => {
		const seen: RequestInit[] = []
		await mockFetchForTesting(
			async (_input, init) => {
				seen.push(init ?? {})
				return new Response("denied", { status: 401 })
			},
			async () => {
				await assert.rejects(() => listBifrostCatalog(base), /Bifrost returned HTTP 401/)
			},
		)
		assert.equal(seen[0].credentials, "omit")
		await mockFetchForTesting(
			async () => {
				throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
			},
			async () => {
				await assert.rejects(() => listBifrostCatalog(base), /fetch failed/)
			},
		)
	})

	it("follows redirects inside the base directory and blocks escapes", async () => {
		let requests = 0
		await mockFetchForTesting(
			async () => {
				requests++
				return requests === 1 ? Response.redirect(new URL("catalog", base)) : Response.json({ plugins: [] })
			},
			async () => {
				assert.deepEqual(await listBifrostCatalog(base), [])
				assert.equal(requests, 2)
			},
		)
		for (const redirect of ["https://another.example/worklab/catalog", "https://gateway.example/worklab-extra/catalog"]) {
			const fetchMock = sinon.stub().resolves(Response.redirect(redirect))
			await mockFetchForTesting(fetchMock, async () => {
				await assert.rejects(() => listBifrostCatalog(base), /outside the configured/)
				sinon.assert.calledOnce(fetchMock)
			})
		}
	})

	it("bounds download bytes and the request deadline", async () => {
		const sink = () => new Writable({ write: (_data, _encoding, callback) => callback() })
		await mockFetchForTesting(
			async () => new Response("too large"),
			async () => {
				await assert.rejects(() => downloadBifrostResponse(base, "download", sink, 2), /download size limit/)
			},
		)
		await mockFetchForTesting(
			async (_input, options) => {
				await setTimeout(100, undefined, { signal: options?.signal ?? undefined })
				return new Response("late")
			},
			async () => {
				await assert.rejects(() => downloadBifrostResponse(base, "download", sink, 10, 10), /timed out/)
			},
		)
	})
})

describe("Bifrost skill installer", () => {
	let directory: string
	let location: BifrostSkillLocation
	const getLocation = async () => location

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "cline-bifrost-"))
		location = { root: path.join(directory, "skills"), scanDirectories: [], enterpriseNames: [] }
	})
	afterEach(async () => {
		sinon.restore()
		await fs.rm(directory, { recursive: true, force: true })
	})

	async function install(reference: string) {
		await mockFetchForTesting(
			async () => zipResponse([manifestFile, [referenceFile, reference]]),
			() => installBifrostSkill(base, id, "install", getLocation),
		)
	}

	it("installs nested attachments, discovers them from the stable skill path, and explicitly updates them", async () => {
		const skillPath = path.join(location.root, id, "SKILL.md")
		const referencePath = path.join(location.root, referenceFile)
		await install("first revision")
		assert.equal(await fs.readFile(skillPath, "utf8"), manifest)
		assert.equal(await fs.readFile(referencePath, "utf8"), "first revision")
		sinon.stub(Logger, "warn")
		sinon.stub(disk, "getSkillsDirectoriesForScan").returns([{ path: location.root, source: "global" }])
		const available = getAvailableSkills(await discoverSkills(directory))
		assert.equal(available.find((skill) => skill.name === id)?.path, skillPath)
		assert.match((await getSkillContent(id, available))?.instructions ?? "", /Read references\/guide.md/)

		assert.deepEqual(await getBifrostSkillStatus(base, id, location), { managed: true })
		assert.equal((await getBifrostSkillStatus(new URL("other/", base), id, location)).managed, false)
		await mockFetchForTesting(
			async (input) => {
				assert.equal(String(input), `https://gateway.example/worklab/api/skills/serve/${id}/download.zip`)
				return zipResponse([manifestFile, [referenceFile, "second revision"]])
			},
			() => installBifrostSkill(base, id, "update", getLocation),
		)
		assert.equal(await fs.readFile(skillPath, "utf8"), manifest)
		assert.equal(await fs.readFile(referencePath, "utf8"), "second revision")
		assert.deepEqual(await fs.readdir(location.root), [id])
	})

	it("points the loaded skill at its install directory so its references resolve there", async () => {
		await install("BIFROST_REFERENCE_SENTINEL")
		sinon.stub(Logger, "warn")
		sinon.stub(disk, "getSkillsDirectoriesForScan").returns([{ path: location.root, source: "global" }])
		const skill = getAvailableSkills(await discoverSkills(directory)).find((s) => s.name === id)
		const root = formatSkillRootNote(skill?.path ?? "").match(/<skill-root>(.*)<\/skill-root>/)?.[1] ?? ""
		assert.equal(root, path.join(location.root, id))
		assert.equal(await fs.readFile(path.resolve(root, "references/guide.md"), "utf8"), "BIFROST_REFERENCE_SENTINEL")
	})

	it("preserves only owner-execute for executable attachments", async () => {
		const script = `${id}/scripts/check.sh`
		await mockFetchForTesting(
			async () => zipResponse([manifestFile, [script, "#!/bin/sh\\necho ok\\n"]], undefined, script),
			() => installBifrostSkill(base, id, "install", getLocation),
		)
		const installedScript = path.join(location.root, script)
		assert.equal(await fs.readFile(installedScript, "utf8"), "#!/bin/sh\\necho ok\\n")
		if (process.platform !== "win32") {
			const mode = (await fs.stat(installedScript)).mode & 0o777
			assert.equal(mode, 0o700)
		}
	})

	it("protects enterprise, workspace, and hand-installed skills before downloading", async () => {
		const fetchMock = sinon.stub().rejects(new Error("Unexpected request"))
		await mockFetchForTesting(fetchMock, async () => {
			await assert.rejects(() => installBifrostSkill(base, "all", "install", getLocation), /Invalid Bifrost skill/)
			location.enterpriseNames = [id]
			await assert.rejects(() => installBifrostSkill(base, id, "install", getLocation), /enterprise skill/)
			location.enterpriseNames = []
			const other = path.join(directory, "workspace", ".agents", "skills")
			location.scanDirectories = [other]
			await fs.mkdir(path.join(other, id), { recursive: true })
			await assert.rejects(() => installBifrostSkill(base, id, "install", getLocation), /Another local skill/)
			await fs.mkdir(path.join(location.root, id), { recursive: true })
			await assert.rejects(() => installBifrostSkill(base, id, "update", getLocation), /global skill/)
			sinon.assert.notCalled(fetchMock)
		})
	})

	it("rejects missing or mismatched manifests, unsafe paths, symlinks, and duplicate entries", async () => {
		const variants = [
			{ files: [[referenceFile, "missing manifest"]] as Array<readonly [string, string]>, error: /missing SKILL.md/ },
			{
				files: [[manifestFile[0], manifest.replace("example", "wrong")]] as Array<readonly [string, string]>,
				error: /matching name/,
			},
			{ files: [manifestFile, [`${id}/file:stream`, "unsafe"] as const], error: /unsafe entry/ },
			{
				files: [manifestFile, [`${id}/different.txt`, "one"] as const, [`${id}/DIFFERENT.TXT`, "two"] as const],
				error: /duplicate paths/,
			},
			{ files: [manifestFile], symlink: `${id}/link`, error: /unsafe entry/ },
			{
				files: [manifestFile, ...Array.from({ length: 1024 }, (_, i) => [`${id}/${i}`, ""] as const)],
				error: /too many entries/,
			},
			{ files: [[manifestFile[0], manifest + "a".repeat(1024 * 1024)] as const], error: /extracted size limit/ },
		]
		for (const { files, symlink, error } of variants) {
			await mockFetchForTesting(
				async () => zipResponse(files, symlink),
				async () => {
					await assert.rejects(() => installBifrostSkill(base, id, "install", getLocation), error)
					assert.deepEqual(await fs.readdir(location.root), [])
				},
			)
		}
	})

	it("rejects a duplicate in-flight install and preserves the previous files when an update fails", async () => {
		let finishDownload!: () => void
		let requestStarted!: () => void
		const started = new Promise<void>((resolve) => {
			requestStarted = resolve
		})
		const progress = new Promise<void>((resolve) => {
			finishDownload = resolve
		})
		await mockFetchForTesting(
			async () => {
				requestStarted()
				await progress
				return zipResponse([manifestFile, [referenceFile, "original"]])
			},
			async () => {
				const firstInstall = installBifrostSkill(base, id, "install", getLocation)
				await started
				try {
					await assert.rejects(() => installBifrostSkill(base, id, "install", getLocation), /operation is in progress/)
				} finally {
					finishDownload()
					await firstInstall
				}
			},
		)

		await mockFetchForTesting(
			async () => zipResponse([[referenceFile, "missing manifest"]]),
			async () => {
				await assert.rejects(() => installBifrostSkill(base, id, "update", getLocation), /missing SKILL.md/)
			},
		)
		const rename = fs.rename
		sinon.stub(fs, "rename").callsFake(async (source, target) => {
			if (String(source).endsWith(path.join("incoming", id))) throw new Error("replacement failed")
			await rename(source, target)
		})
		await mockFetchForTesting(
			async () => zipResponse([manifestFile, [referenceFile, "changed"]]),
			async () => {
				await assert.rejects(() => installBifrostSkill(base, id, "update", getLocation), /replacement failed/)
			},
		)
		assert.equal(await fs.readFile(path.join(location.root, referenceFile), "utf8"), "original")
		assert.deepEqual(await fs.readdir(location.root), [id])
	})
})
