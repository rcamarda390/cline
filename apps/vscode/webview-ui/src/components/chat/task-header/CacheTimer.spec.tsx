import type { ClineMessage } from "@shared/ExtensionMessage"
import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import CacheTimer from "./CacheTimer"

const START = new Date("2026-12-09T12:00:00Z").getTime()

const req = (ts: number, data: Record<string, unknown>): ClineMessage => ({
	ts,
	type: "say",
	say: "api_req_started",
	text: JSON.stringify(data),
})

describe("CacheTimer", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(START)
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	it("counts down, turns to warning, then cold with rebuild estimate", () => {
		const messages = [req(START, { cacheReads: 90_000, cacheWrites: 10_000, cost: 0.05 })]
		render(
			<CacheTimer
				cacheReadsPrice={0.3}
				cacheWritesPrice={3.75}
				messages={messages}
				modelId="claude-sonnet-5-5"
				provider="anthropic"
			/>,
		)
		const chip = screen.getByTestId("cache-timer")
		expect(chip.textContent).toContain("5:00")
		expect(chip.getAttribute("aria-label")).toBe("Prompt cache warm")
		expect(chip.getAttribute("data-color")).toBe("green")

		act(() => {
			vi.advanceTimersByTime(201_000)
		})
		expect(chip.textContent).toContain("1:39")
		expect(chip.getAttribute("aria-label")).toBe("Prompt cache warm")
		expect(chip.getAttribute("data-color")).toBe("yellow")

		act(() => {
			vi.advanceTimersByTime(30_000)
		})
		expect(chip.getAttribute("aria-label")).toBe("Prompt cache expiring")
		expect(chip.getAttribute("data-color")).toBe("red")
		expect(chip.className).not.toContain("animate-pulse")

		act(() => {
			vi.advanceTimersByTime(56_000)
		})
		expect(chip.textContent).toContain("0:13")
		expect(chip.getAttribute("data-color")).toBe("flash")
		expect(chip.className).toContain("animate-pulse")

		act(() => {
			vi.advanceTimersByTime(14_000)
		})
		expect(screen.getByTestId("cache-timer").textContent).toContain("cold ~$0.34")
	})

	it("uses a 60-minute countdown and 2x input rebuild price with the 1-hour cache", () => {
		const messages = [req(START, { cacheReads: 90_000, cacheWrites: 10_000, cost: 0.05 })]
		render(
			<CacheTimer
				cacheReadsPrice={0.3}
				cacheWritesPrice={3.75}
				inputPrice={3}
				messages={messages}
				modelId="claude-sonnet-5-5"
				provider="anthropic"
				usePromptCache1h
			/>,
		)
		expect(screen.getByTestId("cache-timer").textContent).toContain("1:00:00")
		act(() => {
			vi.advanceTimersByTime(3_601_000)
		})
		expect(screen.getByTestId("cache-timer").textContent).toContain("cold ~$0.57")
	})

	it("shows keep-warm pings and counts down from the latest ping", () => {
		const keepAlive = { pings: 2, cap: 6, lastTs: START, tokensIn: 0, tokensOut: 0, cacheReads: 0, cacheWrites: 0, cost: 0 }
		const messages = [req(START - 540_000, { cacheReads: 90_000, cacheWrites: 10_000, cost: 0.05, keepAlive })]
		render(<CacheTimer messages={messages} modelId="claude-sonnet-5-5" provider="anthropic" />)
		expect(screen.getByTestId("cache-timer").textContent).toContain("5:00")
		expect(screen.getByTestId("cache-timer-keepalive").textContent).toBe("♨ 2/6")
	})

	it("shows the in-flight marker without a countdown", () => {
		const messages = [req(START - 10_000, { cacheReads: 500, cacheWrites: 0, cost: 0.01 }), req(START, {})]
		render(<CacheTimer messages={messages} modelId="claude-sonnet-5-5" provider="anthropic" />)
		expect(screen.getByTestId("cache-timer").textContent).toBe("●cache")
	})

	it("hides after a model switch until a request with the new model lands", () => {
		const messages = [req(START, { cacheReads: 500, cacheWrites: 0, cost: 0.01 })]
		const { rerender } = render(<CacheTimer messages={messages} modelId="claude-sonnet-5-5" provider="anthropic" />)
		expect(screen.getByTestId("cache-timer")).toBeTruthy()

		rerender(<CacheTimer messages={messages} modelId="gpt-5.6-sol" provider="openai-native" />)
		expect(screen.queryByTestId("cache-timer")).toBeNull()

		const next = [...messages, req(START + 5000, { cacheReads: 700, cacheWrites: 0, cost: 0.01 })]
		rerender(<CacheTimer messages={next} modelId="gpt-5.6-sol" provider="openai-native" />)
		expect(screen.getByTestId("cache-timer").textContent).toContain("30:05")
	})

	it("shows a countdown for non-Claude models on Cline's inference provider", () => {
		const messages = [req(START, { cacheReads: 500, cacheWrites: 0, cost: 0.01 })]
		render(<CacheTimer messages={messages} modelId="google/gemini-3-pro" provider="cline" />)
		expect(screen.getByTestId("cache-timer").textContent).toContain("5:00")
	})

	it("renders nothing for providers without a documented TTL", () => {
		const messages = [req(START, { cacheReads: 500, cacheWrites: 0, cost: 0.01 })]
		const { container } = render(<CacheTimer messages={messages} modelId="gemini-3-pro" provider="gemini" />)
		expect(container.innerHTML).toBe("")
	})
})
