import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type RecordValue = Record<string, unknown>;
type ReviewContext = Pick<ExtensionContext, "sessionManager">;

function record(value: unknown): RecordValue | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function list(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

function text(content: unknown): string {
	return list(content).flatMap((value) => {
		const part = record(value);
		return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
	}).join("\n");
}

function taskMatches(item: unknown, marker: string): boolean {
	const args = record(item);
	return args?.agent === "reviewer" && !Object.hasOwn(args, "outputSchema") && typeof args.task === "string"
		&& args.task.split(/\r?\n/, 1)[0] === marker;
}

function approved(schema: unknown): boolean {
	const result = record(schema);
	return result?.source === "agent" && result.status === "valid" && !result.error
		&& record(result.data)?.overall_correctness === "correct";
}

function hasVerdict(output: unknown, verdict: string): boolean {
	if (typeof output !== "string") return false;
	const last = output.trimEnd();
	return last.slice(last.lastIndexOf("\n") + 1) === verdict;
}

/** Plain output in a wait snapshot is scoped to one job by OMP; reject incomplete previews. */
function approvedWaitOutput(output: unknown, id: string, verdict: string): boolean {
	if (typeof output !== "string" || !output.startsWith(`<task-result id="${id}" agent="reviewer" status="completed"`)) return false;
	const block = /^<task-result [^\n]*>\r?\n<output>\r?\n([\s\S]*)\r?\n<\/output>\r?\n<\/task-result>(?:\r?\n|$)/.exec(output);
	return hasVerdict(block?.[1], verdict);
}

/** The automatic delivery can batch jobs and omit plain output; do not parse it as evidence. */
function approvedChildTranscript(
	ctx: ReviewContext,
	id: string,
	marker: string,
	verdict: string,
): boolean {
	const parent = ctx.sessionManager.getSessionFile?.();
	if (!parent?.endsWith(".jsonl")) return false;
	try {
		const rows = readFileSync(join(parent.slice(0, -6), `${id}.jsonl`), "utf8").trimEnd().split("\n");
		const offset = JSON.parse(rows[0]).type === "title" ? 1 : 0;
		const header = JSON.parse(rows[offset]);
		if (header.type !== "session" || header.parentSession !== parent || header.forkTrigger !== "task") return false;
		let assigned = false;
		let lastAssistant: RecordValue | undefined;
		for (let index = offset + 1; index < rows.length; index++) {
			const entry = JSON.parse(rows[index]);
			if (entry.type !== "message") continue;
			const message = record(entry.message);
			if (message?.role === "user") {
				assigned = text(message.content).split(/\r?\n/).includes(marker);
				lastAssistant = undefined;
			} else if (message?.role === "assistant") {
				lastAssistant = message;
			}
		}
		return assigned && lastAssistant?.stopReason === "stop" && hasVerdict(text(lastAssistant.content), verdict);
	} catch {
		return false;
	}
}

/** Verify the active OMP branch, not prose from the parent, PRD, or another tool. */
export function reviewError(ctx: ReviewContext, slug: string, id: string): string | null {
	if (!slug || /[\r\n]/.test(slug) || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) return "Некорректный slug или ID reviewer.";
	const branch = ctx?.sessionManager?.getBranch?.();
	if (!branch) return "Активная ветка сессии OMP недоступна для аттестации reviewer.";
	const marker = `Algorithm-PRD: ${slug}`;
	const verdict = `Algorithm-Review: ${slug} APPROVED`;
	const calls = new Map<string, number[]>();
	let launched = false;
	const jobIds = new Set<unknown>();

	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			for (const part of entry.message.content) {
				if (part.type !== "toolCall" || part.name !== "task") continue;
				const args = record(part.arguments);
				if (!args) continue;
				const items = Array.isArray(args.tasks) ? args.tasks : [args];
				const indices = items.flatMap((item, index) => taskMatches(item, marker) ? [index] : []);
				if (indices.length) calls.set(part.id, indices);
			}
			continue;
		}
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError === false) {
			const message = entry.message;
			const details = record(message.details);
			if (message.toolName === "task") {
				const indices = calls.get(message.toolCallId);
				if (!indices) continue;
				const matches = (item: RecordValue | undefined): item is RecordValue => item?.id === id && item.agent === "reviewer"
					&& typeof item.index === "number" && indices.includes(item.index);
				const settled = list(details?.results).map(record).find(matches);
				const spawned = list(details?.progress).map(record).find(matches);
				launched ||= !!(settled || spawned);
				if (settled?.exitCode === 0 && !settled.aborted && !settled.error && (settled.structuredOutput !== undefined
					? approved(settled.structuredOutput) : hasVerdict(settled.output, verdict))) return null;
				const async = record(details?.async);
				if (spawned && async?.type === "task") {
					for (const jobId of [async.jobId, ...list(async.jobIds)]) if (typeof jobId === "string") jobIds.add(jobId);
				}
			} else if (message.toolName === "wait" && details?.op === "wait") {
				for (const raw of list(details.jobs)) {
					const job = record(raw);
					if (job?.type !== "task" || job.status !== "completed" || !jobIds.has(job.id) || (job.agentUrlId ?? job.id) !== id) continue;
					if (job.structured !== undefined ? approved(job.structured)
						: approvedWaitOutput(job.resultText, id, verdict) || approvedChildTranscript(ctx, id, marker, verdict)) return null;
				}
			}
		} else if (entry.type === "custom_message" && entry.customType === "async-result" && entry.attribution === "agent") {
			for (const raw of list(record(entry.details)?.jobs)) {
				const job = record(raw);
				if (job?.type !== "task" || job.status !== "completed" || !jobIds.has(job.jobId) || job.agentId !== id) continue;
				if (job.schema !== undefined ? approved(job.schema) : approvedChildTranscript(ctx, id, marker, verdict)) return null;
			}
		}
	}
	return launched
		? `OMP не подтвердил положительный вердикт reviewer:${id} для ${slug}.`
		: `В активной ветке OMP нет запуска task reviewer:${id} для ${slug} с первой строкой «${marker}».`;
}
