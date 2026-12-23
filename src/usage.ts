/**
 * Usage accounting (PLAN.md 3.5): sum the child's LLM usage (tokens/cost)
 * per step and roll it into the step result, the sequence result, and the
 * status surfaces ("plan cost so far").
 *
 * Data source: pi's agent events. Every settled assistant message arrives
 * as a `message_end` event whose `message.usage` carries the pi-ai `Usage`
 * shape ({ input, output, cacheRead, cacheWrite, totalTokens, cost.total }).
 * Both child factories stream these verbatim (the SDK session and the RPC
 * NDJSON protocol mirror pi's AgentEvents), so the engine just extracts and
 * accumulates.
 *
 * Known limits (documented on purpose):
 * - Only `message_end` is counted. `turn_end` carries the SAME assistant
 *   message; counting it too would double every turn. `agent_end.messages`
 *   replays the whole history — same problem, bigger.
 * - A child backend that does not emit `message_end` (an ancient RPC child,
 *   a bare fake in tests) simply reports no usage; the totals stay absent
 *   rather than wrong.
 * - Cost comes from pi's catalog-derived `usage.cost.total`; a provider that
 *   reports no pricing yields 0 cost (tokens are still counted).
 */

import type { ChildEvent } from "./child/types.ts";

/** Accumulated token/cost totals of one run (or of a whole step across attempts). */
export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** Catalog-derived cost in USD (usage.cost.total summed). */
	cost: number;
	/** Number of assistant messages (message_end events) behind the totals. */
	messages: number;
}

/** Per-step + plan-wide usage report (substeps_status "plan cost so far"). */
export interface UsageReport {
	steps: Record<string, UsageTotals>;
	plan: UsageTotals;
}

/** Empty totals; addUsage/sumUsage grow from here. */
export function emptyUsage(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, messages: 0 };
}

/** Finite non-negative number, else 0. */
function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Extract one assistant message's usage from a child event. Only
 * `message_end` events with an assistant message count (see the module
 * docstring for why turn_end/agent_end are deliberately ignored).
 */
export function extractUsage(event: ChildEvent): UsageTotals | undefined {
	if (event.type !== "message_end") return undefined;
	const message = event.message as { role?: unknown; usage?: unknown } | undefined;
	if (!message || typeof message !== "object") return undefined;
	if (message.role !== "assistant") return undefined;
	const usage = message.usage;
	if (!usage || typeof usage !== "object") return undefined;
	const u = usage as {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
		totalTokens?: unknown;
		cost?: { total?: unknown };
	};
	const totals: UsageTotals = {
		input: num(u.input),
		output: num(u.output),
		cacheRead: num(u.cacheRead),
		cacheWrite: num(u.cacheWrite),
		totalTokens: num(u.totalTokens),
		cost: num(u.cost?.total),
		messages: 1,
	};
	// Nothing reportable at all: treat as no usage (keeps result surfaces clean).
	if (totals.totalTokens === 0 && totals.cost === 0 && totals.input === 0 && totals.output === 0) return undefined;
	return totals;
}

/** Merge two totals into one (field-wise sum; messages adds up too). */
export function addUsage(a: UsageTotals, b: UsageTotals | undefined): UsageTotals {
	if (!b) return a;
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: a.cost + b.cost,
		messages: a.messages + b.messages,
	};
}

/** Sum a list of totals (undefined entries skipped). */
export function sumUsage(list: Array<UsageTotals | undefined>): UsageTotals {
	return list.reduce<UsageTotals>((acc, item) => addUsage(acc, item), emptyUsage());
}

/** 1234 → "1.2k", 2_500_000 → "2.5M". */
export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

/** USD formatting: sub-cent precision stays visible ($0.0042), else 2 decimals. */
export function formatCost(cost: number): string {
	if (cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

/**
 * One-line usage summary ("1.5k tok · 1.2k in / 300 out · $0.0412");
 * undefined when there is nothing to show (no messages / no usage data).
 */
export function formatUsage(totals: UsageTotals | undefined): string | undefined {
	if (!totals || totals.messages === 0) return undefined;
	const parts = [`${formatTokens(totals.totalTokens)} tok`, `${formatTokens(totals.input)} in / ${formatTokens(totals.output)} out`];
	if (totals.cost > 0) parts.push(formatCost(totals.cost));
	return parts.join(" · ");
}

/** Tokens-only variant for dense lines (sequence outcomes, widget). */
export function formatUsageTokens(totals: UsageTotals | undefined): string | undefined {
	if (!totals || totals.messages === 0) return undefined;
	return `${formatTokens(totals.totalTokens)} tok`;
}

/** Build a UsageReport from a per-step map (status tool / command). */
export function buildUsageReport(steps: Map<string, UsageTotals>): UsageReport {
	const out: Record<string, UsageTotals> = {};
	for (const [stepId, totals] of steps) {
		if (totals.messages > 0) out[stepId] = totals;
	}
	return { steps: out, plan: sumUsage([...steps.values()]) };
}