import { getCredential } from "../../secrets";
import { configuredWhen, reportedWebQueries } from "../config";
import type { ModelConfig, Provider, ProviderOptions, ScrapeResult } from "../types";
import { pollTask, type TaskState } from "./poll-task";
import type { Attempt } from "./scrape-shared";
import { failureDetails, isTransientStatus, responseError, retryTransient } from "./scrape-shared";

/**
 * Local Falcon answers a prompt from every point of a square geo-grid around a
 * business, so one run returns many answers rather than one. The run stores the
 * whole report — every point's answer, ranking and sources — and extraction
 * folds it into the single answer text the rest of Elmo reads.
 */
const LOCALFALCON_MODELS: Record<string, string> = {
	chatgpt: "chatgpt",
	gemini: "gemini",
	"google-ai-mode": "aimode",
	"google-ai-overview": "gaio",
	grok: "grok",
};

/** LF bills per point answered, so grid size is the cost multiplier. Odd sizes only, as LF centres the grid. */
const DEFAULT_GRID_SIZE = 5;
const DEFAULT_RADIUS_KM = 1.6;
const LF_MIN_GRID_SIZE = 3;
/** LF's own ceiling. A 21-wide grid bills 441 points, so it is allowed but never a default. */
const LF_MAX_GRID_SIZE = 21;

/**
 * The places we scan are cached for the life of the process. Looking one up
 * costs an account write (`/v2/locations/add`), so a prompt cycle that runs
 * every few hours must not repeat it for every prompt.
 */
const PLACE_CACHE_LIMIT = 500;
const placeCache = new Map<string, { placeId: string; lat: number; lng: number }>();

/**
 * A scan is queued, then rendered from the grid: minutes, not seconds. Queued
 * time is excluded because the scan is billed once LF starts it.
 */
const LF_TOTAL_TIMEOUT_MS = 60 * 60 * 1000;
const LF_SCAN_TIMEOUT_MS = 10 * 60 * 1000;

type LocalfalconReport = Record<string, any>;

function baseUrl(): string {
	return (process.env.LOCAL_FALCON_URL || "https://api.localfalcon.com").replace(/\/+$/, "");
}

/** Read from env rather than SCRAPE_TARGETS: these shape the scan, not which models run. */
function gridSize(): number {
	const raw = process.env.LOCAL_FALCON_GRID_SIZE;
	if (!raw) return DEFAULT_GRID_SIZE;
	const parsed = Number(raw);
	const valid =
		Number.isInteger(parsed) && parsed >= LF_MIN_GRID_SIZE && parsed <= LF_MAX_GRID_SIZE && parsed % 2 === 1;
	if (valid) return parsed;
	// Falling back silently would bill a different grid than the one configured, so say so.
	console.warn(
		`LOCAL_FALCON_GRID_SIZE=${raw} is not an odd grid width between ${LF_MIN_GRID_SIZE} and ${LF_MAX_GRID_SIZE}; using ${DEFAULT_GRID_SIZE}.`,
	);
	return DEFAULT_GRID_SIZE;
}

function radiusKm(): number {
	const parsed = Number(process.env.LOCAL_FALCON_RADIUS_KM);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RADIUS_KM;
}

class TransientFetchError extends Error {}

/** A rejected request: repeating it changes nothing, so it is never polled through. */
class RejectedFetchError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function form(path: string, params: Record<string, string>): Promise<LocalfalconReport> {
	const res = await fetch(`${baseUrl()}${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: new URLSearchParams({ api_key: getCredential("LOCAL_FALCON_API_KEY") ?? "", ...params }),
	});

	// A 5xx or an edge error page clears on a second try; a 4xx is our mistake and doesn't.
	if (isTransientStatus(res.status)) throw new TransientFetchError(`Local Falcon ${path} answered ${res.status}`);
	if (!res.ok) throw new RejectedFetchError(res.status, `Local Falcon ${path} answered ${await responseError(res)}`);

	const body = (await res.json().catch(() => null)) as LocalfalconReport | null;
	if (!body || typeof body !== "object") throw new TransientFetchError(`Local Falcon ${path} returned no JSON`);
	return body;
}

/** `data` is the documented envelope; a few endpoints answer at the top level. */
function payloadOf(body: LocalfalconReport): LocalfalconReport {
	const data = body.data;
	return data && typeof data === "object" ? (data as LocalfalconReport) : body;
}

async function findPlace(subject: { name: string; aliases?: string[] }): Promise<{
	placeId: string;
	lat: number;
	lng: number;
} | null> {
	// A brand is often listed under a trading name, so try its own name first and then
	// its aliases, stopping at the first place Local Falcon recognises.
	const names = [subject.name, ...(subject.aliases ?? [])]
		.map((name) => name.trim())
		.filter(Boolean)
		.slice(0, 4);

	for (const name of names) {
		const key = name.toLowerCase();
		const cached = placeCache.get(key);
		if (cached) return cached;
		const place = await searchPlace(name);
		if (place) {
			remember(key, place);
			return place;
		}
	}
	return null;
}

async function searchPlace(name: string): Promise<{ placeId: string; lat: number; lng: number } | null> {
	const body = await form("/v2/locations/search", { name, platform: "google" });
	const data = payloadOf(body);
	const results = Array.isArray(data.results) ? data.results : Array.isArray(body.results) ? body.results : [];
	const first = results.find(
		(entry: unknown): entry is LocalfalconReport =>
			!!entry && typeof entry === "object" && typeof (entry as LocalfalconReport).place_id === "string",
	);
	if (!first) return null;

	const lat = Number(first.lat);
	const lng = Number(first.lng);
	// A scan needs real coordinates: silently using 0,0 would bill a grid in the Gulf of Guinea
	// and answer a question about a place nobody asked about.
	if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
		console.warn(`Local Falcon returned no usable coordinates for place ${first.place_id}; skipping it.`);
		return null;
	}

	const place = { placeId: String(first.place_id), lat, lng };

	// LF only scans a place its account tracks, so register it once per process.
	await form("/v2/locations/add", { place_id: place.placeId, platform: "google" }).catch((error) => {
		console.warn(`Local Falcon could not add place ${place.placeId} to the account:`, error);
	});
	return place;
}

function remember(key: string, place: { placeId: string; lat: number; lng: number }): void {
	if (placeCache.size >= PLACE_CACHE_LIMIT) {
		const oldest = placeCache.keys().next().value;
		if (oldest !== undefined) placeCache.delete(oldest);
	}
	placeCache.set(key, place);
}

function reportState(report: LocalfalconReport): TaskState {
	if (report.success === false) return "failed";
	const points = Array.isArray(report.data_points) ? report.data_points : [];
	return points.length > 0 ? "ready" : "running";
}

async function readReport(reportKey: string): Promise<LocalfalconReport | null> {
	try {
		return payloadOf(await form(`/v1/reports/${encodeURIComponent(reportKey)}/`, {}));
	} catch (error) {
		// An unauthorised or forbidden read never recovers, and polling it for an hour only hides
		// the bad key behind a timeout.
		if (error instanceof RejectedFetchError && (error.status === 401 || error.status === 403)) throw error;
		// A scan LF has not finished indexing yet answers empty or errors rather than failing the run;
		// a real failure surfaces once the poll gives up.
		return null;
	}
}

/** A submit that retries only what is safe to repeat: an edge/5xx error, not a rejected scan. */
async function submitScan(params: Record<string, string>): Promise<Attempt<LocalfalconReport>> {
	try {
		return { result: await form("/v2/run-scan/", params) };
	} catch (error) {
		if (error instanceof TransientFetchError) return { error: error.message };
		throw error;
	}
}

async function startScan(
	place: { placeId: string; lat: number; lng: number },
	prompt: string,
	platform: string,
): Promise<LocalfalconReport> {
	// LF charges when a scan starts, so a lost submit that reached it would bill a second grid.
	// Retrying only the read-back keeps that risk to a call that costs nothing to repeat.
	return payloadOf(
		await retryTransient(
			() =>
				submitScan({
					place_id: place.placeId,
					keyword: prompt,
					lat: String(place.lat),
					lng: String(place.lng),
					grid_size: String(gridSize()),
					radius: String(radiusKm()),
					measurement: "km",
					platform,
					// Without this the call waits for the whole grid but still comes back unrendered for AI
					// platforms, so we ask it to answer within 20s and poll the report ourselves.
					eager: "true",
				}),
			(lastError) => `Local Falcon could not start a ${platform} scan for "${prompt}": ${lastError}`,
		),
	);
}

/** An eager scan may already come back rendered; otherwise it is queued behind a report. */
async function renderedReport(
	submitted: LocalfalconReport,
	reportKey: string,
	platform: string,
): Promise<LocalfalconReport> {
	if (Array.isArray(submitted.data_points) && submitted.data_points.length > 0) return submitted;

	return pollTask<LocalfalconReport>({
		describe: `Local Falcon ${platform} scan ${reportKey || "(no key)"}`,
		initial: submitted,
		poll: async () => {
			if (!reportKey) return null;
			try {
				return await readReport(reportKey);
			} catch (error) {
				// A refused read (bad key, wrong account) is not a scan still rendering, so stop
				// polling instead of spending an hour discovering the same answer.
				throw new Error(
					`Local Falcon could not read report ${reportKey}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
		classify: reportState,
		describeFailure: (latest) => failureDetails(latest.message ?? latest.error),
		totalTimeoutMs: LF_TOTAL_TIMEOUT_MS,
		runningTimeoutMs: LF_SCAN_TIMEOUT_MS,
	});
}

export const localfalcon: Provider = {
	id: "localfalcon",
	name: "Local Falcon",
	access: "scraped",
	docsAnchor: "local-falcon",

	isConfigured: configuredWhen("LOCAL_FALCON_API_KEY"),

	validateTarget(config: ModelConfig) {
		if (!LOCALFALCON_MODELS[config.model]) {
			return `Local Falcon does not scan "${config.model}". Supported: ${Object.keys(LOCALFALCON_MODELS).join(", ")}`;
		}
		if (config.version) {
			return `${config.model}:localfalcon does not accept a version slug — the grid is what varies, not the model`;
		}
		// LF cannot switch the search off: the answer is the point of the scan.
		if (!config.webSearch) {
			return `${config.model}:localfalcon requires :online — Local Falcon always answers with search on`;
		}
		return null;
	},

	async run(model: string, prompt: string, options?: ProviderOptions): Promise<ScrapeResult> {
		const platform = LOCALFALCON_MODELS[model];
		if (!platform) {
			throw new Error(
				`Local Falcon: no platform for model "${model}". Supported: ${Object.keys(LOCALFALCON_MODELS).join(", ")}`,
			);
		}
		if (!options?.subject?.name) {
			throw new Error(
				"Local Falcon: this provider needs the brand's name to locate it — it scans a place, not a question",
			);
		}

		const place = await findPlace({ name: options.subject.name, aliases: options.subject.aliases });
		if (!place) {
			throw new Error(
				`Local Falcon: no place found for "${options.subject.name}"${options.subject.aliases?.length ? " or its aliases" : ""}`,
			);
		}

		const submitted = await startScan(place, prompt, platform);

		const reportKey = typeof submitted.report_key === "string" ? submitted.report_key : "";
		const report = await renderedReport(submitted, reportKey, platform);

		if (reportState(report) !== "ready") {
			throw new Error(`Local Falcon ${platform} scan for "${prompt}" returned no points`);
		}

		const points = gridSizeOf(report) ** 2;
		return {
			// `place_id` is ours, not LF's: extraction reads it to tell the brand's own pins from a
			// competitor's when the report only ranks the business by place id.
			rawOutput: { ...report, platform, place_id: place.placeId, report_key: reportKey || report.report_key },
			// The grid hides which searches the model ran, so a cited answer is the only proof it searched.
			webQueries: reportedWebQueries([], { searchProven: true }),
			modelVersion: typeof report.model === "string" ? report.model : platform,
			usage: { units: points, gridSize: gridSizeOf(report) },
		};
	},
};

/**
 * The report names its own grid; otherwise bill the grid we asked for. Counting the points that
 * came back would undercount a partly rendered report, and LF bills the scan, not the answers.
 */
function gridSizeOf(report: LocalfalconReport): number {
	const fromReport = Number(report.grid_size);
	if (Number.isInteger(fromReport) && fromReport >= LF_MIN_GRID_SIZE) return fromReport;
	return gridSize();
}
