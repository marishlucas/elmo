/**
 * Coarse per-unit estimates for usage_events, to be checked against real invoices.
 * They are public, so if they ever approach list prices, move them to config.
 *
 * A unit is one billed call for most providers. Providers that bill per location
 * or per grid point set `ScrapeResult.usage.units` higher and are priced per unit.
 */

const PROVIDER_COST_ESTIMATES_USD: Record<string, number> = {
	// Exact, not rounded: one flat price per search on every engine.
	searchapi: 0.004,
	olostep: 0.01,
	brightdata: 0.01,
	oxylabs: 0.01,
	cloro: 0.01,
	dataforseo: 0.005,
	// One credit is one grid point. A plan's credit price lands near $0.0016/credit; round up.
	localfalcon: 0.002,
	"openai-api": 0.01,
	"anthropic-api": 0.01,
	"mistral-api": 0.005,
	openrouter: 0.005,
	stub: 0,
};

// The Anthropic estimate assumes Sonnet 5 pricing and a typical answer length.

/** Anthropic bills native web search per use (plus tokens); max_uses is 1. */
const ANTHROPIC_WEB_SEARCH_SURCHARGE_USD = 0.01;

export function estimateRunCostUsd(provider: string | null, webSearchEnabled: boolean): number | null {
	const unit = estimateUnitCostUsd(provider, webSearchEnabled);
	return unit === null ? null : roundUsd(unit);
}

/**
 * One billed unit before any multiplier. A run that consumes a grid of points pays
 * per point, so cost is this times `units` — see `estimateRunTotalCostUsd`.
 */
export function estimateUnitCostUsd(provider: string | null, webSearchEnabled: boolean): number | null {
	if (!provider) return null;
	const base = PROVIDER_COST_ESTIMATES_USD[provider];
	if (base === undefined) return null;
	if (provider === "anthropic-api" && webSearchEnabled) {
		return base + ANTHROPIC_WEB_SEARCH_SURCHARGE_USD;
	}
	return base;
}

/** What one run actually cost: the unit price times the units the provider reported. */
export function estimateRunTotalCostUsd(
	provider: string | null,
	webSearchEnabled: boolean,
	units: number,
): number | null {
	const unit = estimateUnitCostUsd(provider, webSearchEnabled);
	if (unit === null) return null;
	return roundUsd(unit * Math.max(1, units));
}

/** Six decimals, because usage_events stores numeric(12,6) and a per-point price is small. */
function roundUsd(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
}

export const PROJECTION_DAYS_PER_MONTH = 30;

/** Self-hosted only, and as coarse as the estimates above, so present it as an estimate. */
export function projectMonthlyTargetCostUsd(input: {
	costPerRunUsd: number | null;
	enabledPrompts: number;
	runsPerDay: number;
	replication: number;
}): number | null {
	if (input.costPerRunUsd === null) return null;
	const runs = input.enabledPrompts * input.runsPerDay * input.replication * PROJECTION_DAYS_PER_MONTH;
	return input.costPerRunUsd * runs;
}
