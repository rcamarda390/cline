import type { ApiHandler } from "@core/api"
import type { CacheKeepAliveUsage } from "@core/api/cache-keepalive"
import { afterEach, beforeEach, describe, it } from "mocha"
import "should"
import sinon from "sinon"
import { CACHE_KEEP_ALIVE_MAX_PINGS, CacheKeepAlive, type CacheKeepAlivePing } from "../CacheKeepAlive"

const HIT: CacheKeepAliveUsage = {
	inputTokens: 5,
	outputTokens: 1,
	cacheWriteTokens: 0,
	cacheReadTokens: 50_000,
	totalCost: 0.015,
}

function makeHandler(ttlSeconds: number | undefined) {
	const keepCacheWarm = sinon.stub().resolves(HIT)
	const handler = {
		createMessage: sinon.stub(),
		getModel: () => ({ id: "claude-sonnet-5-5", info: {} }),
		getCacheKeepAliveTtlSeconds: sinon.stub().returns(ttlSeconds),
		keepCacheWarm,
	}
	return { handler: handler as unknown as ApiHandler, keepCacheWarm, raw: handler }
}

describe("CacheKeepAlive", () => {
	let clock: sinon.SinonFakeTimers
	let recorded: CacheKeepAlivePing[]

	beforeEach(() => {
		clock = sinon.useFakeTimers({ now: 1_000_000 })
		recorded = []
	})
	afterEach(() => {
		clock.restore()
	})

	const create = (getApi: () => ApiHandler) =>
		new CacheKeepAlive({
			getApi,
			recordPing: async (ping) => {
				recorded.push(ping)
			},
		})

	const snapshot = (api: ApiHandler) => ({
		api,
		systemPrompt: "system",
		messages: [{ role: "user" as const, content: "hi" }],
		tools: undefined,
		requestTs: Date.now(),
	})

	it("pings at 0.9x TTL with the same request, then every 0.9x TTL, and stops at the cap", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))

		await clock.tickAsync(269_999)
		keepCacheWarm.callCount.should.equal(0)
		await clock.tickAsync(1)
		keepCacheWarm.callCount.should.equal(1)
		const [systemPrompt, messages, , signal] = keepCacheWarm.firstCall.args
		systemPrompt.should.equal("system")
		messages.should.deepEqual([{ role: "user", content: "hi" }])
		signal.should.be.instanceOf(AbortSignal)
		recorded[0].should.containDeep({ pings: 1, cap: CACHE_KEEP_ALIVE_MAX_PINGS, pingTs: 1_270_000, usage: HIT })

		await clock.tickAsync(270_000 * 10)
		keepCacheWarm.callCount.should.equal(CACHE_KEEP_ALIVE_MAX_PINGS)
		recorded.map((r) => r.pings).should.deepEqual([1, 2, 3, 4, 5, 6])
		recorded[1].pingTs.should.equal(1_540_000)
		keepAlive.isActive.should.be.false()
	})

	it("uses the 1-hour TTL when the handler reports it", async () => {
		const { handler, keepCacheWarm } = makeHandler(3600)
		create(() => handler).start(snapshot(handler))
		await clock.tickAsync(3_239_999)
		keepCacheWarm.callCount.should.equal(0)
		await clock.tickAsync(1)
		keepCacheWarm.callCount.should.equal(1)
	})

	it("does not arm when the handler cannot keep the cache warm", async () => {
		const { handler, keepCacheWarm } = makeHandler(undefined)
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))
		keepAlive.isActive.should.be.false()
		await clock.tickAsync(3_600_000)
		keepCacheWarm.callCount.should.equal(0)
	})

	it("never pings after stop() (a real request started)", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))
		await clock.tickAsync(200_000)
		keepAlive.stop()
		await clock.tickAsync(3_600_000)
		keepCacheWarm.callCount.should.equal(0)
	})

	it("aborts an in-flight ping on stop() and does not record it", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		let signal: AbortSignal | undefined
		keepCacheWarm.callsFake(
			(_s: string, _m: unknown, _t: unknown, abortSignal: AbortSignal) =>
				new Promise((_resolve, reject) => {
					signal = abortSignal
					abortSignal.addEventListener("abort", () => reject(new Error("aborted")))
				}),
		)
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))
		await clock.tickAsync(270_000)
		keepCacheWarm.callCount.should.equal(1)
		keepAlive.stop()
		await clock.tickAsync(0)
		signal!.aborted.should.be.true()
		recorded.length.should.equal(0)
	})

	it("stops after an error (e.g. 429) without recording", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		keepCacheWarm.rejects(Object.assign(new Error("rate limited"), { status: 429 }))
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))
		await clock.tickAsync(270_000 * 5)
		keepCacheWarm.callCount.should.equal(1)
		recorded.length.should.equal(0)
		keepAlive.isActive.should.be.false()
	})

	it("records a ping that missed the cache, then stops", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		keepCacheWarm.resolves({ ...HIT, cacheReadTokens: 0, cacheWriteTokens: 50_000 })
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))
		await clock.tickAsync(270_000 * 5)
		keepCacheWarm.callCount.should.equal(1)
		recorded.length.should.equal(1)
		keepAlive.isActive.should.be.false()
	})

	it("stops without pinging when the API handler changed (settings, model or mode)", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		const other = makeHandler(300)
		let current = handler
		const keepAlive = create(() => current)
		keepAlive.start(snapshot(handler))
		current = other.handler
		await clock.tickAsync(270_000 * 3)
		keepCacheWarm.callCount.should.equal(0)
		other.keepCacheWarm.callCount.should.equal(0)
		keepAlive.isActive.should.be.false()
	})

	it("stops when the same handler no longer allows it at ping time", async () => {
		const { handler, keepCacheWarm, raw } = makeHandler(300)
		const keepAlive = create(() => handler)
		keepAlive.start(snapshot(handler))
		raw.getCacheKeepAliveTtlSeconds.returns(undefined)
		await clock.tickAsync(270_000)
		keepCacheWarm.callCount.should.equal(0)
		keepAlive.isActive.should.be.false()
	})

	it("keeps its own copy of the request messages", async () => {
		const { handler, keepCacheWarm } = makeHandler(300)
		const snap = snapshot(handler)
		create(() => handler).start(snap)
		snap.messages.push({ role: "user", content: "later" })
		await clock.tickAsync(270_000)
		keepCacheWarm.firstCall.args[1].should.have.length(1)
	})
})
