import type { ModelConfig } from "@workspace/config/scrape-targets";
import type { z } from "zod";

export type { ModelConfig };

/** Text and citations are re-derived from `rawOutput` on every replay, so it must keep whatever extraction reads. */
export interface ScrapeResult {
	rawOutput: unknown;
	webQueries: string[];
	modelVersion?: string;
	/**
	 * What the run consumed, when it isn't simply one call. A geo-grid scan bills
	 * one unit per point it answered from, so `units` is that count and `gridSize`
	 * says how many points one scan covered.
	 */
	usage?: ScrapeUsage;
}

export interface ScrapeUsage {
	/** Units billed for this run: 1 for a single call, one per point for a grid. */
	units: number;
	/** Width of the square grid a scan covered (3, 5, 7, 9, 11), when the provider scans one. */
	gridSize?: number;
}

export interface ProviderOptions {
	webSearch?: boolean;
	version?: string;
	/** ISO 3166-1 alpha-2 country to ask from. Providers that can't localize ignore it. */
	country?: string | null;
	/** Google canonical location name, for providers and engines that target a city. */
	location?: string | null;
	/**
	 * The brand's own name and aliases. A provider that must locate the business
	 * rather than ask a question about it (a geo-grid scan pins the business) reads
	 * these to find the right place; the rest ignore them.
	 */
	subject?: { name: string; aliases?: string[] } | null;
}

export interface StructuredResearchOptions<T> {
	prompt: string;
	schema: z.ZodType<T>;
	/** Defaults to true. False for a single completion over context supplied in the prompt. */
	webSearch?: boolean;
}

export interface StructuredResearchResult<T> {
	object: T;
	/** After any `:online` suffixing. */
	modelVersion?: string;
}

/**
 * "scraped" reads back the consumer product, surface and all (ads, shopping,
 * the citations a user sees); "api" is the model's own answer, grounded only
 * when its search tool is on.
 */
export type ProviderAccess = "scraped" | "api";

export interface Provider {
	id: string;
	name: string;
	access: ProviderAccess;
	/** For a provider offering both paths, like DataForSEO, which uses its API when a target pins a version. */
	accessFor?(config: ModelConfig): ProviderAccess;
	/** Anchor in the provider setup guide; omitted by the test stub. */
	docsAnchor?: string;
	isConfigured(): boolean;
	run(model: string, prompt: string, options?: ProviderOptions): Promise<ScrapeResult>;
	/** An error message for a target this provider can't serve. Omitted by providers that accept any model. */
	validateTarget?(config: ModelConfig): string | null;

	/** Direct API providers only; a deployment needs at least one. */
	runStructuredResearch?<T>(options: StructuredResearchOptions<T>): Promise<StructuredResearchResult<T>>;
}

export interface TestResult {
	success: boolean;
	latencyMs: number;
	error?: string;
	sampleOutput?: string;
}
