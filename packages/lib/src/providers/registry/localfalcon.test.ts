import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractRun } from "../../text-extraction";
import { localfalcon } from "./localfalcon";

/** What a run stores: extraction reads the payload, so a provider is right only if its payload yields this. */
const stored = (result: { rawOutput: unknown }) => extractRun(result.rawOutput, "localfalcon");

/** The place lookup is cached per brand name, so each case needs its own brand. */
const subjectFor = (name: string) => ({ subject: { name } });

// A finished 3x3 report. Only the centre pin found the brand, so the stored answer
// must be that pin's — the empty ones beside it are what most guests would see.
const REPORT = {
	keyword: "cel mai bun restaurant italian din Deva",
	platform: "chatgpt",
	grid_size: 3,
	radius: 1.6,
	measurement: "km",
	data_points: [
		{
			lat: 45.87,
			lng: 22.9,
			found: false,
			rank: false,
			results: [{ rank: 1, place_id: "other", name: "Trattoria Roma" }],
			scrape: "The best Italian restaurant near Deva is Trattoria Roma.",
			sources: [{ link: "https://example.com/trattoria", title: "Trattoria Roma" }],
		},
		{
			lat: 45.88,
			lng: 22.91,
			found: true,
			rank: 2,
			results: [{ rank: 2, place_id: "casa", name: "Casa Italia" }],
			scrape: "Casa Italia is a strong choice for pasta in Deva.",
			sources: [{ link: "https://example.com/casa-italia", title: "Casa Italia review" }],
		},
		{ lat: 45.89, lng: 22.92, found: false, rank: false, filters_found: false },
	],
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

beforeEach(() => {
	vi.stubEnv("LOCAL_FALCON_API_KEY", "test-key");
});

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("localfalcon provider", () => {
	it("finds the place, runs the grid, polls the report, and bills one unit per pin", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					success: true,
					data: { results: [{ place_id: "casa-place", name: "Casa Italia", lat: 45.88, lng: 22.91 }] },
				}),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { report_key: "rep-1" } }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: REPORT }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "cel mai bun restaurant italian din Deva", subjectFor("Casa Italia"));
		await vi.runAllTimersAsync();
		const result = await promise;

		expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
			"https://api.localfalcon.com/v2/locations/search",
			"https://api.localfalcon.com/v2/locations/add",
			"https://api.localfalcon.com/v2/run-scan/",
			"https://api.localfalcon.com/v1/reports/rep-1/",
		]);

		const scan = new URLSearchParams(fetchMock.mock.calls[2][1].body);
		expect(scan.get("api_key")).toBe("test-key");
		expect(scan.get("place_id")).toBe("casa-place");
		expect(scan.get("keyword")).toBe("cel mai bun restaurant italian din Deva");
		expect(scan.get("lat")).toBe("45.88");
		expect(scan.get("lng")).toBe("22.91");
		expect(scan.get("grid_size")).toBe("5");
		expect(scan.get("measurement")).toBe("km");
		expect(scan.get("platform")).toBe("chatgpt");
		// Without eager the call blocks for the whole grid; we poll instead.
		expect(scan.get("eager")).toBe("true");

		// The grid bills per point answered, and the report names its own size.
		expect(result.usage).toEqual({ units: 9, gridSize: 3 });
		// The pin where the brand appeared, not an empty one beside it.
		expect(stored(result).textContent).toContain("Casa Italia is a strong choice");
		expect(stored(result).citations.map((c) => c.domain)).toEqual(["example.com"]);
		expect(result.modelVersion).toBe("chatgpt");
		// The scanned place is kept so a later replay can tell its pins from a competitor's.
		expect((result.rawOutput as Record<string, unknown>).place_id).toBe("casa-place");
	});

	it("keeps the report in raw output so the grid can be re-read later", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "casa-place", lat: 45.88, lng: 22.91 }] } }),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { report_key: "rep-2", data_points: REPORT.data_points } }),
			);
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run(
			"chatgpt",
			"cel mai bun restaurant italian din Deva",
			subjectFor("Report Replay Bistro"),
		);
		await vi.runAllTimersAsync();
		const result = await promise;
		const raw = result.rawOutput as Record<string, any>;

		expect(raw.platform).toBe("chatgpt");
		expect(raw.data_points).toHaveLength(3);
		// An eager scan that already carries its points is not polled a second time.
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("maps each engine onto its Local Falcon platform", async () => {
		vi.useFakeTimers();
		for (const [model, platform] of [
			["gemini", "gemini"],
			["google-ai-mode", "aimode"],
			["google-ai-overview", "gaio"],
			["grok", "grok"],
		] as const) {
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(jsonResponse({ success: true, data: { results: [{ place_id: "p", lat: 1, lng: 2 }] } }))
				.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
				.mockResolvedValueOnce(jsonResponse({ success: true, data: REPORT }));
			vi.stubGlobal("fetch", fetchMock);

			const promise = localfalcon.run(model, "best pasta", subjectFor(`Engine ${model}`));
			await vi.runAllTimersAsync();
			await promise;

			expect(new URLSearchParams(fetchMock.mock.calls[2][1].body).get("platform")).toBe(platform);
		}
	});

	it("keeps polling through transient errors and empty reports", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { results: [{ place_id: "p", lat: 1, lng: 2 }] } }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { report_key: "rep-3" } }))
			.mockResolvedValueOnce(jsonResponse({ message: "still rendering" }, 500))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { data_points: [] } }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: REPORT }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("gemini", "best pasta", subjectFor("Transient Pasta Co"));
		await vi.runAllTimersAsync();
		const result = await promise;

		expect(fetchMock).toHaveBeenCalledTimes(6);
		expect(result.usage?.gridSize).toBe(3);
	});

	it("caches the place, so a second prompt does not re-add it to the account", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "cached", lat: 1, lng: 2 }] } }),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: REPORT }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: REPORT }));
		vi.stubGlobal("fetch", fetchMock);

		const first = localfalcon.run("chatgpt", "best pasta", subjectFor("Cache Test Bistro"));
		await vi.runAllTimersAsync();
		await first;
		const second = localfalcon.run("chatgpt", "best pizza", subjectFor("Cache Test Bistro"));
		await vi.runAllTimersAsync();
		await second;

		const lookups = fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/v2/locations/search"));
		expect(lookups).toHaveLength(1);
		expect(String(fetchMock.mock.calls[3][0])).toBe("https://api.localfalcon.com/v2/run-scan/");
	});

	it("tries the brand's aliases when its own name finds no place", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { results: [] } }))
			.mockResolvedValueOnce(
				jsonResponse({
					success: true,
					data: { results: [{ place_id: "alias-place", lat: 44.1, lng: 12.2 }] },
				}),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: REPORT }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "best pasta", {
			subject: { name: "Alias Test Srl", aliases: ["Bottega Alias"] },
		});
		await vi.runAllTimersAsync();
		await promise;

		const searched = fetchMock.mock.calls
			.filter((call) => String(call[0]).endsWith("/v2/locations/search"))
			.map((call) => new URLSearchParams(call[1].body).get("name"));
		expect(searched).toEqual(["Alias Test Srl", "Bottega Alias"]);
	});

	it("fails when neither the brand's name nor its aliases match a place", async () => {
		vi.useFakeTimers();
		// A fresh Response per call: one body can only be read once.
		const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ success: true, data: { results: [] } }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "best pasta", {
			subject: { name: "Nowhere Diner", aliases: ["Nowhere Trattoria"] },
		});
		const assertion = expect(promise).rejects.toThrow(/no place found for "Nowhere Diner" or its aliases/);
		await vi.runAllTimersAsync();
		await assertion;
	});

	it("keeps the brand's pin even when Local Falcon marked it unfound, as AI surfaces do", async () => {
		vi.useFakeTimers();
		// AI platforms leave `found` false and rank by place id instead.
		const aiPoints = [
			{
				lat: 1,
				lng: 1,
				found: false,
				results: [{ rank: 1, place_id: "someone-else" }],
				scrape: "Another place wins here.",
			},
			{
				lat: 1,
				lng: 2,
				found: false,
				results: [{ rank: 2, place_id: "ai-place" }],
				scrape: "We rank second at this pin.",
			},
		];
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "ai-place", lat: 1, lng: 2 }] } }),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { ...REPORT, grid_size: 2, data_points: aiPoints } }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("google-ai-mode", "best pasta", subjectFor("AI Surface Osteria"));
		await vi.runAllTimersAsync();
		const result = await promise;

		expect(stored(result).textContent).toBe("We rank second at this pin.");
	});

	it("fails a scan Local Falcon could not start", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { results: [{ place_id: "p", lat: 1, lng: 2 }] } }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { report_key: "rep-4" } }))
			.mockResolvedValueOnce(jsonResponse({ success: false, message: "not enough credits" }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("google-ai-mode", "best pasta", subjectFor("No Credits Trattoria"));
		const assertion = expect(promise).rejects.toThrow("not enough credits");
		await vi.runAllTimersAsync();
		await assertion;
	});

	it("needs the brand's name, because it scans a place rather than a question", async () => {
		await expect(localfalcon.run("chatgpt", "best pasta")).rejects.toThrow(/needs the brand's name/);
	});

	it("honours the configured grid size and radius", async () => {
		vi.useFakeTimers();
		vi.stubEnv("LOCAL_FALCON_GRID_SIZE", "7");
		vi.stubEnv("LOCAL_FALCON_RADIUS_KM", "3");
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "wide-place", lat: 1, lng: 2 }] } }),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { report_key: "rep-7" } }))
			// A queued scan reports the size it will answer from, so units follow the config.
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { ...REPORT, grid_size: 7, data_points: [{}] } }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "best pasta", subjectFor("Wide Grid Osteria"));
		await vi.runAllTimersAsync();
		const result = await promise;

		const scan = new URLSearchParams(fetchMock.mock.calls[2][1].body);
		expect(scan.get("grid_size")).toBe("7");
		expect(scan.get("radius")).toBe("3");
		expect(result.usage).toEqual({ units: 49, gridSize: 7 });
	});

	it("warns and falls back when the configured grid size cannot be honoured", async () => {
		vi.useFakeTimers();
		// An even width has no centre pin, and LF only scans odd grids.
		vi.stubEnv("LOCAL_FALCON_GRID_SIZE", "6");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "even-place", lat: 1, lng: 2 }] } }),
			)
			.mockImplementation(async () => jsonResponse({ success: true, data: REPORT }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "best pasta", subjectFor("Even Grid Trattoria"));
		await vi.runAllTimersAsync();
		await promise;

		const scan = new URLSearchParams(fetchMock.mock.calls[2][1].body);
		expect(scan.get("grid_size")).toBe("5");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("LOCAL_FALCON_GRID_SIZE=6"));
		warn.mockRestore();
	});

	it("stops polling when the report read is refused, rather than timing out an hour later", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "denied", lat: 1, lng: 2 }] } }),
			)
			.mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: { report_key: "rep-denied" } }))
			.mockResolvedValueOnce(jsonResponse({ error: "Invalid API key" }, 401));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "best pasta", subjectFor("Denied Key Bistro"));
		const assertion = expect(promise).rejects.toThrow(/could not read report rep-denied.*401/);
		await vi.runAllTimersAsync();
		await assertion;
		// One refused read is the answer; a second poll would only repeat it.
		expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes("/v1/reports/"))).toHaveLength(1);
	});

	it("skips a place with no usable coordinates instead of billing a grid at 0,0", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({ success: true, data: { results: [{ place_id: "nowhere", name: "No Coords" }] } }),
			)
			.mockImplementation(async () => jsonResponse({ success: true, data: { results: [] } }));
		vi.stubGlobal("fetch", fetchMock);

		const promise = localfalcon.run("chatgpt", "best pasta", subjectFor("No Coords Bistro"));
		const assertion = expect(promise).rejects.toThrow(/no place found for "No Coords Bistro"/);
		await vi.runAllTimersAsync();
		await assertion;
		// A place without coordinates is registered nowhere, because the scan is never submitted.
		expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith("/v2/run-scan/"))).toBe(false);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("no usable coordinates"));
		warn.mockRestore();
	});

	it("rejects targets it cannot honour", () => {
		expect(localfalcon.validateTarget?.({ model: "chatgpt", provider: "localfalcon", webSearch: true })).toBeNull();
		expect(localfalcon.validateTarget?.({ model: "perplexity", provider: "localfalcon", webSearch: true })).toMatch(
			/does not scan "perplexity"/,
		);
		expect(
			localfalcon.validateTarget?.({ model: "chatgpt", provider: "localfalcon", version: "v2", webSearch: true }),
		).toMatch(/does not accept a version slug/);
		expect(localfalcon.validateTarget?.({ model: "chatgpt", provider: "localfalcon", webSearch: false })).toMatch(
			/requires :online/,
		);
	});
});
