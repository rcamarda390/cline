import type { ApiHandler } from "@core/api"
import { type CacheKeepAliveUsage, isCacheKeepAliveHandler } from "@core/api/cache-keepalive"
import type { ClineStorageMessage } from "@/shared/messages/content"
import type { ClineTool } from "@/shared/tools"

/** Most keep-warm pings in a row after one real request; after that the cache is left to expire. */
export const CACHE_KEEP_ALIVE_MAX_PINGS = 6
/** Ping when this fraction of the TTL has passed since the cache was last refreshed. */
export const CACHE_KEEP_ALIVE_TTL_FRACTION = 0.9

/** The exact request to resend, captured when it was made. */
export interface CacheKeepAliveSnapshot {
	/** Handler that served the request. A different handler (settings or model changed) stops keep-warm. */
	api: ApiHandler
	systemPrompt: string
	messages: ClineStorageMessage[]
	tools?: ClineTool[]
	/** `api_req_started` timestamp of the request; pings are recorded on that message. */
	requestTs: number
}

export interface CacheKeepAlivePing {
	requestTs: number
	pingTs: number
	pings: number
	cap: number
	usage: CacheKeepAliveUsage
}

export interface CacheKeepAliveDeps {
	/** The task's current API handler. */
	getApi(): ApiHandler
	/** Persists a completed ping (its cost is charged even when it missed the cache). */
	recordPing(ping: CacheKeepAlivePing): Promise<void>
	now?(): number
	log?(message: string): void
}

/**
 * "Keep cache warm while idle": after a request finishes, resends the same request with max_tokens 1
 * shortly before the prompt cache TTL runs out, so the next real request still hits the cache.
 *
 * Stops on: a new real request or task abort (stop()), the cap, any error (429 included), a cache miss,
 * or a changed API handler (setting turned off, model/provider/mode switched, thinking turned on).
 * Never overlaps a real request: stop() aborts an in-flight ping.
 */
export class CacheKeepAlive {
	private snapshot: CacheKeepAliveSnapshot | undefined
	private timer: ReturnType<typeof setTimeout> | undefined
	private abortController: AbortController | undefined
	private pings = 0
	private lastRefreshTs = 0
	private generation = 0

	constructor(
		private readonly deps: CacheKeepAliveDeps,
		private readonly maxPings = CACHE_KEEP_ALIVE_MAX_PINGS,
	) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now()
	}

	/** Arms keep-warm for a request that just finished. Does nothing when the handler or settings don't allow it. */
	start(snapshot: CacheKeepAliveSnapshot): void {
		this.stop()
		if (!isCacheKeepAliveHandler(snapshot.api)) {
			return
		}
		const ttlSeconds = snapshot.api.getCacheKeepAliveTtlSeconds()
		if (!ttlSeconds) {
			return
		}
		this.snapshot = { ...snapshot, messages: [...snapshot.messages] }
		this.pings = 0
		this.lastRefreshTs = snapshot.requestTs
		this.schedule(ttlSeconds)
	}

	/** Cancels the pending ping and aborts one in flight. */
	stop(): void {
		this.generation++
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
		this.abortController?.abort()
		this.abortController = undefined
		this.snapshot = undefined
	}

	get isActive(): boolean {
		return this.snapshot !== undefined
	}

	private schedule(ttlSeconds: number): void {
		const dueAt = this.lastRefreshTs + ttlSeconds * 1000 * CACHE_KEEP_ALIVE_TTL_FRACTION
		const generation = this.generation
		this.timer = setTimeout(
			() => {
				this.timer = undefined
				if (generation === this.generation) {
					void this.ping()
				}
			},
			Math.max(0, dueAt - this.now()),
		)
	}

	private async ping(): Promise<void> {
		const snapshot = this.snapshot
		if (!snapshot) {
			return
		}
		const api = this.deps.getApi()
		const ttlSeconds = api === snapshot.api && isCacheKeepAliveHandler(api) ? api.getCacheKeepAliveTtlSeconds() : undefined
		if (!ttlSeconds || !isCacheKeepAliveHandler(api) || this.pings >= this.maxPings) {
			this.stop()
			return
		}

		const generation = this.generation
		const abortController = new AbortController()
		this.abortController = abortController
		const pingTs = this.now()
		let usage: CacheKeepAliveUsage
		try {
			usage = await api.keepCacheWarm(snapshot.systemPrompt, snapshot.messages, snapshot.tools, abortController.signal)
		} catch (error) {
			if (generation === this.generation) {
				this.deps.log?.(`Cache keep-warm stopped after error: ${error instanceof Error ? error.message : String(error)}`)
				this.stop()
			}
			return
		}
		if (generation !== this.generation) {
			// A real request (or abort) took over while this ping was in flight.
			return
		}
		this.abortController = undefined
		this.pings++

		try {
			await this.deps.recordPing({ requestTs: snapshot.requestTs, pingTs, pings: this.pings, cap: this.maxPings, usage })
		} catch (error) {
			this.deps.log?.(`Cache keep-warm could not record ping: ${error instanceof Error ? error.message : String(error)}`)
		}
		if (generation !== this.generation) {
			return
		}

		if (usage.cacheReadTokens <= 0) {
			this.deps.log?.("Cache keep-warm stopped: ping missed the cache")
			this.stop()
			return
		}
		if (this.pings >= this.maxPings) {
			this.stop()
			return
		}
		this.lastRefreshTs = pingTs
		this.schedule(ttlSeconds)
	}
}
