/**
 * Durable step-result artifacts: every settled step is persisted as
 * <resultsDir>/<sessionId>/<stepId>-<attempt>.md with the full report plus
 * the activity log (JSONL lines). The tool result keeps its 8k preview but
 * always names the artifact path; the substeps_result tool reads stored
 * reports back with bounded, byte-offset-paginated pages (subagents-ex
 * pattern). Write/read/prune are best-effort and never throw on writes;
 * reads throw plain errors the tool layer turns into error results.
 */

import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepActivity } from "./engine.ts";
import { formatUsage, type UsageTotals } from "./usage.ts";

/** Cap of activity-log lines embedded per artifact (most recent kept). */
export const RESULT_ACTIVITY_LIMIT = 2000;

/** Default page size of readResultPage (UTF-8 bytes), like subagents-ex. */
export const RESULT_PAGE_DEFAULT_BYTES = 4096;

/** Maximum page size of readResultPage (UTF-8 bytes). */
export const RESULT_PAGE_MAX_BYTES = 16 * 1024;

/** Default age for result artifacts before they get pruned: 7 days. */
export const RESULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** File name pattern of step-result artifacts: s1-2.md (stepId 1, attempt 2). */
const RESULT_FILE_RE = /^s\d+-\d+\.md$/;

/** File name of a reviewer-gate artifact (substeps_run review:"agent"): s1-review.md. */
const RESULT_REVIEW_FILE_RE = /^s\d+-review\.md$/;

/** File name of a reviewer-gate artifact for one step. */
function reviewFileName(stepId: string): string {
	return `${stepId}-review.md`;
}

/** Session-id dir segment: keep filesystem-safe characters only. */
export function sanitizeSessionId(sessionId: string): string {
	const cleaned = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 128);
	return cleaned.length > 0 ? cleaned : "current";
}

/** Directory of a session's result artifacts. */
export function resultDir(resultsDir: string, sessionId: string): string {
	return join(resultsDir, sanitizeSessionId(sessionId));
}

/** Artifact path of one step attempt. */
export function resultFilePath(resultsDir: string, sessionId: string, stepId: string, attempt: number): string {
	return join(resultDir(resultsDir, sessionId), `${stepId}-${attempt}.md`);
}

export interface ResultArtifactInput {
	resultsDir: string;
	sessionId: string;
	stepId: string;
	stepTitle: string;
	task: string;
	attempt: number;
	status: string;
	startedAt: number;
	endedAt?: number;
	childPid?: number;
	text: string;
	error?: string;
	activities: StepActivity[];
	/**
	 * Reviewer-gate artifact (substeps_run review:"agent"): stored as
	 * <stepId>-review.md instead of <stepId>-<attempt>.md (attempt ignored).
	 */
	review?: boolean;
	/** Accumulated child LLM usage of this run (PLAN.md 3.5); written as a meta line when present. */
	usage?: UsageTotals;
}

/**
 * Persist one settled step as a Markdown artifact (report + JSONL activity
 * log). Best-effort: returns the path on success, undefined when the write
 * fails (read-only fs, race, ...). Never throws.
 */
export function writeResultArtifact(input: ResultArtifactInput): string | undefined {
	const filePath = input.review
		? join(resultDir(input.resultsDir, input.sessionId), reviewFileName(input.stepId))
		: resultFilePath(input.resultsDir, input.sessionId, input.stepId, input.attempt);
	const durationMs = input.endedAt != null ? input.endedAt - input.startedAt : undefined;
	const activities = input.activities.slice(-RESULT_ACTIVITY_LIMIT);
	const lines: string[] = [
		`# Substeps ${input.review ? "review" : "step"} result: ${input.stepId} — ${input.stepTitle}`,
		"",
		`- step: ${input.stepId}`,
		...(input.review ? ["- review: true"] : [`- attempt: ${input.attempt}`]),
		`- status: ${input.status}`,
		`- startedAt: ${new Date(input.startedAt).toISOString()}`,
		...(input.endedAt != null ? [`- endedAt: ${new Date(input.endedAt).toISOString()}`] : []),
		...(durationMs != null ? [`- durationMs: ${durationMs}`] : []),
		...(input.childPid != null ? [`- childPid: ${input.childPid}`] : []),
		...(() => {
			const usage = formatUsage(input.usage);
			return usage ? [`- usage: ${usage}`] : [];
		})(),
		"",
		"## Task",
		"",
		input.task,
		"",
		"## Report",
		"",
		input.text.trim() || "(no final report from subagent)",
	];
	if (input.error) lines.push("", "## Error", "", input.error);
	lines.push("", "## Activity log", "", "```jsonl");
	for (const activity of activities) lines.push(JSON.stringify(activity));
	lines.push("```", "");
	try {
		mkdirSync(join(input.resultsDir, sanitizeSessionId(input.sessionId)), { recursive: true });
		writeFileSync(filePath, lines.join("\n"), "utf8");
		return filePath;
	} catch {
		/* artifacts are best-effort */
		return undefined;
	}
}

export interface ResultFileInfo {
	stepId: string;
	/** Attempt number; 0 for reviewer-gate artifacts (see `review`). */
	attempt: number;
	/** True for reviewer-gate artifacts (<stepId>-review.md). */
	review?: boolean;
	path: string;
	mtimeMs: number;
}

/**
 * List stored result artifacts for one session: newest attempt per step
 * first. Returns [] when the dir is missing/unreadable.
 */
export function listResultFiles(resultsDir: string, sessionId: string): ResultFileInfo[] {
	const dir = resultDir(resultsDir, sessionId);
	const out: ResultFileInfo[] = [];
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of names) {
		const isReview = RESULT_REVIEW_FILE_RE.test(name);
		const match = isReview ? null : name.match(/^s(\d+)-(\d+)\.md$/);
		if (!isReview && !match) continue;
		const filePath = join(dir, name);
		let mtimeMs = 0;
		try {
			mtimeMs = statSync(filePath).mtimeMs;
		} catch {
			continue; // vanished mid-scan
		}
		if (isReview) {
			const reviewStepId = name.slice(0, -"-review.md".length);
			out.push({ stepId: reviewStepId, attempt: 0, review: true, path: filePath, mtimeMs });
			continue;
		}
		out.push({ stepId: `s${match![1]}`, attempt: Number(match![2]), path: filePath, mtimeMs });
	}
	out.sort((a, b) => b.attempt - a.attempt || a.stepId.localeCompare(b.stepId, "en", { numeric: true }));
	return out;
}

/**
 * Resolve the artifact file for a step: explicit attempt, else the highest
 * stored one. `review: true` resolves the reviewer-gate artifact instead.
 * Throws when the step has no stored artifact (yet).
 */
export function resolveResultFile(
	resultsDir: string,
	sessionId: string,
	stepId: string,
	attempt?: number,
	review?: boolean,
): ResultFileInfo {
	const all = listResultFiles(resultsDir, sessionId).filter((file) => file.stepId === stepId);
	const files = review ? all.filter((file) => file.review) : all.filter((file) => !file.review);
	if (review) {
		if (!files[0]) throw new Error(`No stored review result for ${stepId} yet. Run the sequence with review "agent" first.`);
		return files[0];
	}
	if (attempt != null) {
		const exact = files.find((file) => file.attempt === attempt);
		if (!exact) throw new Error(`No stored result for ${stepId} attempt ${attempt}. Use substeps_status to see steps.`);
		return exact;
	}
	const latest = files[0];
	if (!latest) throw new Error(`No stored result for ${stepId} yet. Run the step with substeps_step first.`);
	return latest;
}

export interface ResultPageOptions {
	/** Explicit attempt; default: the latest stored one. */
	attempt?: number;
	/** Read the reviewer-gate artifact (<stepId>-review.md) instead. */
	review?: boolean;
	/** UTF-8 byte offset; default 0. */
	offset?: number;
	/** Page size in UTF-8 bytes; default 4096, max 16384. */
	limit?: number;
}

export interface ResultPage {
	stepId: string;
	attempt: number;
	/** True when the page came from a reviewer-gate artifact. */
	review?: boolean;
	path: string;
	offset: number;
	totalBytes: number;
	text: string;
	/** Byte offset of the next page; absent when the file is fully read. */
	nextOffset?: number;
}

/**
 * Read one bounded page of a stored step result (UTF-8 byte offsets, like
 * subagents-ex' subagent_run_output). Follow `nextOffset` until absent.
 */
export function readResultPage(resultsDir: string, sessionId: string, stepId: string, options: ResultPageOptions = {}): ResultPage {
	const offset = options.offset ?? 0;
	const limit = options.limit ?? RESULT_PAGE_DEFAULT_BYTES;
	if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Result offset must be a nonnegative safe integer");
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > RESULT_PAGE_MAX_BYTES) {
		throw new Error(`Result limit must be an integer from 1 to ${RESULT_PAGE_MAX_BYTES}`);
	}
	const file = resolveResultFile(resultsDir, sessionId, stepId, options.attempt, options.review);
	let buffer: Buffer;
	try {
		buffer = readFileSync(file.path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new Error(`Result file for ${stepId} attempt ${file.attempt} vanished: ${file.path}`);
		throw error;
	}
	const totalBytes = buffer.byteLength;
	if (offset > totalBytes) throw new Error(`Result offset ${offset} exceeds file size ${totalBytes}`);
	const end = Math.min(totalBytes, offset + limit);
	const text = buffer.subarray(offset, end).toString("utf8");
	return {
		stepId: file.stepId,
		attempt: file.attempt,
		...(file.review ? { review: true } : {}),
		path: file.path,
		offset,
		totalBytes,
		text,
		...(end < totalBytes ? { nextOffset: end } : {}),
	};
}

export interface ResultReport {
	stepId: string;
	attempt: number;
	path: string;
	/** The report text between "## Report" and the next section (trimmed). */
	report: string;
}

/**
 * Extract the report body from an artifact's Markdown: everything between the
 * "## Report" heading and the next "## …" section, trimmed. "" when the
 * artifact has no report section.
 */
export function extractReportSection(artifact: string): string {
	const marker = "\n## Report\n\n";
	const start = artifact.indexOf(marker);
	if (start === -1) return "";
	let body = artifact.slice(start + marker.length);
	for (const next of ["\n## Error\n", "\n## Activity log\n"]) {
		const cut = body.indexOf(next);
		if (cut !== -1) body = body.slice(0, cut);
	}
	return body.trim();
}

/**
 * Read one stored step report back (full file, report section only). Used by
 * the automatic context handoff; throws when the step has no stored artifact.
 */
export function readResultReport(resultsDir: string, sessionId: string, stepId: string, attempt?: number): ResultReport {
	const file = resolveResultFile(resultsDir, sessionId, stepId, attempt);
	const artifact = readFileSync(file.path, "utf8");
	return { stepId: file.stepId, attempt: file.attempt, path: file.path, report: extractReportSection(artifact) };
}

/** Manifest fields parsed from an artifact header (PLAN.md 3.1 run history). */
export interface ResultManifest {
	title?: string;
	stepId?: string;
	status?: string;
	startedAt?: number;
	endedAt?: number;
	durationMs?: number;
	/** Raw `- usage:` line text (e.g. "1.5k tok · 1.2k in / 300 out · $0.04"). */
	usage?: string;
}

/** Bytes of an artifact read for manifest parsing (the head is all we need). */
const MANIFEST_READ_BYTES = 8192;

/**
 * Parse the meta header of a result artifact: the title line plus the
 * `- key: value` lines before the "## Task" section. Missing/garbage fields
 * stay undefined; never throws on odd input.
 */
export function parseResultManifest(text: string): ResultManifest {
	const head = text.split("\n## Task\n")[0] ?? text;
	const out: ResultManifest = {};
	for (const line of head.split("\n")) {
		const title = line.match(/^# Substeps (?:step|review) result: (\S+)\s*—\s*(.*)$/);
		if (title) {
			out.stepId = title[1];
			if (title[2].trim()) out.title = title[2].trim();
			continue;
		}
		const meta = line.match(/^- ([A-Za-z]+): (.*)$/);
		if (!meta) continue;
		const key = meta[1];
		const value = meta[2];
		switch (key) {
			case "step":
				out.stepId = value.trim();
				break;
			case "status":
				out.status = value.trim();
				break;
			case "startedAt":
			case "endedAt": {
				const ts = Date.parse(value);
				if (Number.isFinite(ts)) {
					if (key === "startedAt") out.startedAt = ts;
					else out.endedAt = ts;
				}
				break;
			}
			case "durationMs": {
				const ms = Number(value);
				if (Number.isFinite(ms) && ms >= 0) out.durationMs = ms;
				break;
			}
			case "usage":
				if (value.trim()) out.usage = value.trim();
				break;
		}
	}
	return out;
}

/** One settled run (step or review gate) as listed by listResultHistory. */
export interface ResultRunEntry {
	/** Session dir segment under resultsDir. */
	session: string;
	stepId: string;
	/** Attempt number; 0 for reviewer-gate artifacts. */
	attempt: number;
	/** True for reviewer-gate artifacts (<stepId>-review.md). */
	review?: boolean;
	title?: string;
	status?: string;
	startedAt?: number;
	endedAt?: number;
	durationMs?: number;
	usage?: string;
	path: string;
	mtimeMs: number;
}

export interface ListResultHistoryOptions {
	/** Only runs of this session (dir segment; sanitized like sanitizeSessionId). */
	session?: string;
	/** Max entries after newest-first sort; default 20. */
	limit?: number;
}

/**
 * List settled runs across all sessions (or one) from the stored result
 * artifacts: scans the results dir, parses each artifact's manifest header
 * (step/title/status/timestamps/duration/usage), falls back to filename-derived
 * data for unreadable files. Newest first (startedAt, else mtime). PLAN.md 3.1.
 */
export function listResultHistory(resultsDir: string, opts: ListResultHistoryOptions = {}): ResultRunEntry[] {
	const out: ResultRunEntry[] = [];
	let sessions: string[];
	try {
		sessions = readdirSync(resultsDir);
	} catch {
		return out; // no results dir (yet)
	}
	const wanted = opts.session != null ? sanitizeSessionId(opts.session) : undefined;
	for (const session of sessions) {
		if (wanted != null && session !== wanted) continue;
		const dir = join(resultsDir, session);
		let names: string[];
		try {
			if (!statSync(dir).isDirectory()) continue;
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			const isReview = RESULT_REVIEW_FILE_RE.test(name);
			const match = isReview ? null : name.match(/^s(\d+)-(\d+)\.md$/);
			if (!isReview && !match) continue;
			const filePath = join(dir, name);
			let mtimeMs = 0;
			let manifest: ResultManifest = {};
			try {
				const fd = openSync(filePath, "r");
				try {
					const buffer = Buffer.alloc(MANIFEST_READ_BYTES);
					const read = readSync(fd, buffer, 0, MANIFEST_READ_BYTES, 0);
					manifest = parseResultManifest(buffer.subarray(0, read).toString("utf8"));
				} finally {
					closeSync(fd);
				}
				mtimeMs = statSync(filePath).mtimeMs;
			} catch {
				continue; // vanished mid-scan
			}
			out.push({
				session,
				stepId: manifest.stepId ?? (isReview ? name.slice(0, -"-review.md".length) : `s${match![1]}`),
				attempt: isReview ? 0 : Number(match![2]),
				...(isReview ? { review: true } : {}),
				...(manifest.title != null ? { title: manifest.title } : {}),
				...(manifest.status != null ? { status: manifest.status } : {}),
				...(manifest.startedAt != null ? { startedAt: manifest.startedAt } : {}),
				...(manifest.endedAt != null ? { endedAt: manifest.endedAt } : {}),
				...(manifest.durationMs != null ? { durationMs: manifest.durationMs } : {}),
				...(manifest.usage != null ? { usage: manifest.usage } : {}),
				path: filePath,
				mtimeMs,
			});
		}
	}
	out.sort((a, b) => (b.startedAt ?? b.mtimeMs) - (a.startedAt ?? a.mtimeMs) || a.stepId.localeCompare(b.stepId, "en", { numeric: true }));
	const limit = opts.limit ?? 20;
	return limit > 0 ? out.slice(0, limit) : out;
}

/**
 * Prune aged result artifacts: delete <resultsDir>/<sessionId>/*.md files
 * older than maxAgeMs (default 7 days) and any session dirs left empty.
 * Best-effort, never throws. Returns the deleted paths.
 */
export function pruneResults(resultsDir: string, opts: { now?: number; maxAgeMs?: number } = {}): string[] {
	const removed: string[] = [];
	const now = opts.now ?? Date.now();
	const maxAgeMs = opts.maxAgeMs ?? RESULT_MAX_AGE_MS;
	let sessions: string[];
	try {
		sessions = readdirSync(resultsDir);
	} catch {
		return removed; // no results dir (yet): nothing to prune
	}
	for (const session of sessions) {
		const dir = join(resultsDir, session);
		let names: string[];
		try {
			if (!statSync(dir).isDirectory()) continue;
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!RESULT_FILE_RE.test(name) && !RESULT_REVIEW_FILE_RE.test(name)) continue;
			const filePath = join(dir, name);
			try {
				const stat = statSync(filePath);
				if (now - stat.mtimeMs > maxAgeMs) {
					rmSync(filePath, { force: true });
					removed.push(join(session, name));
				}
			} catch {
				/* vanished mid-sweep or stat failed: fine */
			}
		}
		// Drop the session dir when pruning emptied it.
		try {
			if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
		} catch {
			/* best-effort */
		}
	}
	return removed;
}