import { describe, expect, it } from "vitest";
import { estimateRunCostUsd, estimateRunTotalCostUsd, estimateUnitCostUsd, projectMonthlyTargetCostUsd } from "./cost";

describe("estimateRunCostUsd", () => {
	it("prices a run by provider", () => {
		expect(estimateRunCostUsd("brightdata", false)).toBe(0.01);
		expect(estimateRunCostUsd("dataforseo", false)).toBe(0.005);
	});

	it("adds Anthropic's per-use web search charge only when grounded", () => {
		const base = estimateRunCostUsd("anthropic-api", false);
		const grounded = estimateRunCostUsd("anthropic-api", true);
		expect(base).not.toBeNull();
		expect(grounded).toBeGreaterThan(base as number);
	});

	it("reports nothing for an unpriced or missing provider", () => {
		expect(estimateRunCostUsd("some-new-provider", false)).toBeNull();
		expect(estimateRunCostUsd(null, false)).toBeNull();
	});
});

describe("estimateRunTotalCostUsd", () => {
	it("multiplies the unit price by the units a provider reported", () => {
		// Local Falcon bills one credit per grid point: 25 points on a 5x5 grid.
		expect(estimateRunTotalCostUsd("localfalcon", true, 25)).toBeCloseTo(0.05, 6);
		expect(estimateRunTotalCostUsd("localfalcon", true, 9)).toBeCloseTo(0.018, 6);
	});

	it("charges a single-call provider at its unit price", () => {
		expect(estimateRunTotalCostUsd("brightdata", true, 1)).toBe(0.01);
	});

	it("keeps Anthropic's search surcharge inside the multiplied unit", () => {
		const unit = estimateUnitCostUsd("anthropic-api", true) as number;
		expect(estimateRunTotalCostUsd("anthropic-api", true, 3)).toBeCloseTo(unit * 3, 6);
	});

	it("never bills zero units, even when a provider reports a nonsense count", () => {
		expect(estimateRunTotalCostUsd("brightdata", true, 0)).toBe(0.01);
		expect(estimateRunTotalCostUsd("brightdata", true, -4)).toBe(0.01);
	});

	it("stays unknown rather than free for an unpriced provider", () => {
		expect(estimateRunTotalCostUsd("some-new-provider", false, 25)).toBeNull();
		expect(estimateRunTotalCostUsd(null, false, 25)).toBeNull();
	});
});

describe("projectMonthlyTargetCostUsd", () => {
	it("multiplies per-run cost by prompts, cadence, replication and 30 days", () => {
		// 10 prompts x 4/day x 5 calls x 30 days = 6000 runs at a cent each.
		expect(
			projectMonthlyTargetCostUsd({ costPerRunUsd: 0.01, enabledPrompts: 10, runsPerDay: 4, replication: 5 }),
		).toBeCloseTo(60, 6);
	});

	it("costs nothing when a brand has no enabled prompts", () => {
		expect(projectMonthlyTargetCostUsd({ costPerRunUsd: 0.01, enabledPrompts: 0, runsPerDay: 4, replication: 5 })).toBe(
			0,
		);
	});

	it("stays unknown when the per-run cost is unknown, rather than guessing zero", () => {
		expect(
			projectMonthlyTargetCostUsd({ costPerRunUsd: null, enabledPrompts: 10, runsPerDay: 4, replication: 5 }),
		).toBeNull();
	});
});
