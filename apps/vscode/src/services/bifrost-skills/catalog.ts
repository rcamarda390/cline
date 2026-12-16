import { isIP } from "node:net"
import { Readable, Transform, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream } from "node:stream/web"
import { fetch } from "@/shared/net"

export interface BifrostSkill {
	id: string
	description: string
	servedVersion: string
}

const prefix = "bifrost-"
const reservedSkillIds = new Set(["all-skills", "all", "claude-code", "codex"])
const catalogPath = "api/skills/serve/claude-code/.claude-plugin/marketplace.json"
const unsafeUrlPath = /%(?:2f|5c|25|2e)/i
const windowsDeviceName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

export function isPortablePathSegment(segment: string): boolean {
	return (
		segment.length > 0 &&
		!/[ .]$/.test(segment) &&
		!/[<>:"/\\|?*]/.test(segment) &&
		!Array.from(segment).some((character) => character.charCodeAt(0) < 32) &&
		!windowsDeviceName.test(segment)
	)
}

export function isBifrostSkillId(id: string): boolean {
	return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && id.length <= 64 && !reservedSkillIds.has(id) && isPortablePathSegment(id)
}

export function resolveBifrostSkillsBase(raw: unknown, offline: boolean, allowOffline: unknown): URL {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new Error("Set Cline: Bifrost Skills Base URL in your VS Code user settings.")
	}
	if (offline && allowOffline !== true) {
		throw new Error(
			"Cline is offline. Enable Cline: Bifrost Skills Allow Offline Requests in user settings to browse Bifrost.",
		)
	}
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		throw new Error("The Bifrost Skills base URL is invalid.")
	}
	const loopback =
		url.hostname === "localhost" || url.hostname === "[::1]" || (isIP(url.hostname) === 4 && url.hostname.startsWith("127."))
	if (
		(url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
		url.username ||
		url.password ||
		!/^https?:\/\/[^/@?#\\]+(?:[/?#]|$)/i.test(raw.trim()) ||
		/[?#\\]/.test(raw) ||
		unsafeUrlPath.test(url.pathname)
	) {
		throw new Error("Use an HTTPS or loopback HTTP base URL without credentials, a query, or a fragment.")
	}
	url.pathname = url.pathname.replace(/\/*$/, "/")
	return url
}

export function parseBifrostCatalog(value: unknown): BifrostSkill[] {
	if (!value || typeof value !== "object" || !("plugins" in value) || !Array.isArray(value.plugins)) {
		throw new Error("Bifrost returned an invalid skills catalog.")
	}

	const skills = new Map<string, BifrostSkill>()
	for (const plugin of value.plugins) {
		if (
			!plugin ||
			typeof plugin.name !== "string" ||
			!plugin.name.startsWith(prefix) ||
			typeof plugin.description !== "string" ||
			typeof plugin.version !== "string"
		) {
			continue
		}
		const id = plugin.name.slice(prefix.length)
		if (isBifrostSkillId(id) && !skills.has(id)) {
			skills.set(id, { id, description: plugin.description, servedVersion: plugin.version })
		}
	}
	return [...skills.values()].sort((left, right) => left.id.localeCompare(right.id))
}

async function fetchWithinBase(base: URL, route: string, signal: AbortSignal): Promise<Response> {
	let url = new URL(route, base)
	for (let redirects = 0; redirects <= 3; redirects++) {
		if (
			url.origin !== base.origin ||
			url.username ||
			url.password ||
			url.hash ||
			unsafeUrlPath.test(url.pathname) ||
			!url.pathname.startsWith(base.pathname)
		) {
			throw new Error("Bifrost redirected outside the configured skills base URL.")
		}
		const response = await fetch(url, { signal, redirect: "manual", credentials: "omit" })
		if (response.ok) {
			return response
		}
		await response.body?.cancel()
		const location = response.headers.get("location")
		if ([301, 302, 303, 307, 308].includes(response.status) && location) {
			url = new URL(location, url)
			continue
		}
		throw new Error(`Bifrost returned HTTP ${response.status}.`)
	}
	throw new Error("Bifrost returned too many redirects.")
}

export async function downloadBifrostResponse(
	base: URL,
	route: string,
	createDestination: () => Writable,
	limit: number,
	timeoutMs = 30_000,
): Promise<void> {
	const signal = AbortSignal.timeout(timeoutMs)
	let received = 0
	const limitBytes = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			received += chunk.length
			if (received > limit) {
				callback(new Error("Bifrost response exceeds the download size limit."))
			} else {
				callback(null, chunk)
			}
		},
	})

	try {
		const response = await fetchWithinBase(base, route, signal)
		if (!response.body) {
			throw new Error("Bifrost returned an empty response body.")
		}
		await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), limitBytes, createDestination(), { signal })
	} catch (error) {
		if (signal.aborted) {
			throw new Error("The Bifrost request timed out.")
		}
		throw error
	}
}

export async function listBifrostCatalog(base: URL): Promise<BifrostSkill[]> {
	const chunks: Buffer[] = []
	const createDestination = () =>
		new Writable({
			write(chunk: Buffer, _encoding, callback) {
				chunks.push(chunk)
				callback()
			},
		})
	await downloadBifrostResponse(base, catalogPath, createDestination, 1024 * 1024)
	let catalog: unknown
	try {
		catalog = JSON.parse(Buffer.concat(chunks).toString("utf8"))
	} catch {
		throw new Error("Bifrost returned an invalid skills catalog.")
	}
	return parseBifrostCatalog(catalog)
}
