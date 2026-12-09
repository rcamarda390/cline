import {
	type CacheTimerState,
	findLastApiRequests,
	formatCacheCountdown,
	getCacheTimerState,
	getCacheTtl,
	getExpiringThresholdSeconds,
} from "@shared/cache-ttl"
import type { ClineMessage } from "@shared/ExtensionMessage"
import React, { useEffect, useRef, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

interface CacheTimerProps {
	messages: ClineMessage[]
	provider?: string
	modelId?: string
	inputPrice?: number
	cacheWritesPrice?: number
	cacheReadsPrice?: number
	/** "Use 1-hour prompt cache" setting for the current mode. */
	usePromptCache1h?: boolean
}

const KIND_STYLE: Record<CacheTimerState["kind"], { icon: string; color: string }> = {
	inflight: { icon: "●", color: "var(--vscode-descriptionForeground)" },
	warm: { icon: "◉", color: "var(--vscode-descriptionForeground)" },
	expiring: { icon: "◎", color: "var(--vscode-editorWarning-foreground)" },
	cold: { icon: "○", color: "var(--vscode-errorForeground)" },
}

const formatCost = (cost: number) => (cost >= 0.01 ? cost.toFixed(2) : cost.toFixed(4))

/**
 * Prompt-cache countdown chip shown next to the task cost badge.
 * Owns its own 1s ticker so only this chip re-renders while counting down.
 */
const CacheTimer: React.FC<CacheTimerProps> = ({
	messages,
	provider,
	modelId,
	cacheWritesPrice,
	cacheReadsPrice,
	inputPrice,
	usePromptCache1h = false,
}) => {
	const [now, setNow] = useState(() => Date.now())

	// Cache usage belongs to the model that served the request. Remember which provider/model was selected
	// when the newest request first appeared; if the selection changes afterwards (model switch, plan/act
	// with different models), hide the chip until a request with the new model lands.
	const configKey = `${provider ?? ""}|${modelId ?? ""}|${usePromptCache1h}`
	const lastReqTs = findLastApiRequests(messages).last?.ts
	const requestOwnerRef = useRef<{ ts?: number; configKey: string }>({ ts: lastReqTs, configKey })
	if (requestOwnerRef.current.ts !== lastReqTs) {
		requestOwnerRef.current = { ts: lastReqTs, configKey }
	}
	const configMatchesRequest = requestOwnerRef.current.configKey === configKey

	const ttl = configMatchesRequest ? getCacheTtl(provider, modelId, usePromptCache1h) : undefined
	// 1h cache writes are billed at 2x input (5m writes at 1.25x).
	const effectiveCacheWritesPrice = ttl?.seconds === 3600 && inputPrice !== undefined ? inputPrice * 2 : cacheWritesPrice
	const state = getCacheTimerState({
		messages,
		ttl,
		now,
		cacheWritesPrice: effectiveCacheWritesPrice,
		cacheReadsPrice,
	})
	const isCounting = state?.kind === "warm" || state?.kind === "expiring"

	useEffect(() => {
		if (!isCounting) {
			return
		}
		const interval = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(interval)
	}, [isCounting])

	// Re-sync the clock when a new request lands, so the first render after it is accurate.
	// biome-ignore lint/correctness/useExhaustiveDependencies: messages identity change is the trigger
	useEffect(() => {
		setNow(Date.now())
	}, [messages])

	if (!state || !ttl) {
		return null
	}

	const { icon, color } = KIND_STYLE[state.kind]
	let label: string
	if (state.kind === "inflight") {
		label = "cache"
	} else if (state.kind === "cold") {
		label = state.rebuildCost !== undefined ? `cold ~$${formatCost(state.rebuildCost)}` : "cold"
	} else {
		label = formatCacheCountdown(state.remainingSeconds ?? 0)
	}
	const keepAliveLabel = state.keepAlive ? `♨ ${state.keepAlive.pings}/${state.keepAlive.cap}` : undefined

	return (
		<Tooltip>
			<TooltipContent className="text-xs" side="bottom">
				<div className="flex flex-col gap-0.5">
					<span>Prompt cache</span>
					<span>Provider: {provider}</span>
					<span>Model: {modelId}</span>
					<span>
						TTL: {ttl.approx ? "≈" : ""}
						{formatCacheCountdown(ttl.seconds)} (refreshed on each cache hit)
					</span>
					<span>Cached tokens: {state.cachedTokens.toLocaleString()}</span>
					{state.rebuildCost !== undefined && <span>Rebuild if cold: ~${formatCost(state.rebuildCost)}</span>}
					<span>Expiring warning below {formatCacheCountdown(getExpiringThresholdSeconds(ttl.seconds))}</span>
					{state.keepAlive && (
						<span>
							Kept warm while idle: {state.keepAlive.pings} of {state.keepAlive.cap} pings
						</span>
					)}
					<span className="opacity-80">Timer counts from request start (conservative).</span>
				</div>
			</TooltipContent>
			<TooltipTrigger asChild>
				<span
					aria-label={`Prompt cache ${state.kind}`}
					className="mx-1 px-1 py-0.25 inline-flex shrink-0 items-center gap-0.5 text-xs sm:text-sm tabular-nums"
					data-testid="cache-timer"
					style={{ color }}>
					<span aria-hidden="true">{icon}</span>
					<span>{label}</span>
					{keepAliveLabel && <span data-testid="cache-timer-keepalive">{keepAliveLabel}</span>}
				</span>
			</TooltipTrigger>
		</Tooltip>
	)
}

export default CacheTimer
