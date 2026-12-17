import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const REFLECTION_LOG = join(process.env.HOME || homedir(), ".claude", "MEMORY", "LEARNING", "REFLECTIONS", "algorithm-reflections.jsonl");
const TERMINAL_PHASES = { complete: true, partial: true, blocked: true, abandoned: true } as const;
type Phase = keyof typeof TERMINAL_PHASES | "unknown";
const ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

type RecordData = Record<string, unknown>;
type Metric = { known: number; unknown: number; total: number | null; mean: number | null };
type Reflection = {
  at: number;
  algorithm: string;
  phase: Phase;
  duration: number | null;
  cost: number | null;
  defects: number | null;
  fixes: number | null;
};
type Fix = { prdId: string; id: string; at: number };
type Filters = { since?: number; until?: number; algorithm?: string };

function object(value: unknown): RecordData | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordData : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function date(value: unknown): number {
  return typeof value === "string" && ISO.test(value) ? Date.parse(value) : NaN;
}

function nonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Elapsed wall time and USD usage recorded by OMP in this session since the start. */
export function measure(ctx: ExtensionContext, startedISO: string): { duration_ms: number; cost_usd: number | null } {
  const end = Date.now();
  const start = date(startedISO);
  if (!Number.isFinite(start) || start > end) throw new RangeError("Некорректное время начала прогона");
  const duration_ms = end - start;
  let total = 0;
  let known = false;
  const pending = new Set<string>();
  // Весь журнал, а не текущая ветка: OMP учитывает списания и за отброшенные ответы.
  for (const entry of ctx.sessionManager.getEntries()) {
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at) || at < start || at > end) continue;

    if (entry.type === "custom" && entry.customType === "job_result") {
      const data = object(entry.data);
      const id = text(data?.toolCallId);
      if (!id || data?.toolName !== "task" || !pending.has(id)) continue;
      const progress = object(object(data.result)?.details)?.progress;
      if (!Array.isArray(progress) || !progress.length) continue;
      for (const item of progress) {
        const cost = nonnegative(object(item)?.cost);
        if (cost === null) return { duration_ms, cost_usd: null };
        total += cost;
      }
      known = true;
      pending.delete(id);
      continue;
    }
    let usage;
    if (entry.type === "model_usage") {
      usage = entry.usage;
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      usage = entry.message.usage;
    } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "task") {
      // Результат task уже содержит сводную стоимость дочерних вызовов.
      const details = object(entry.message.details);
      usage = object(details?.usage);
      if (!usage && object(details?.async)?.type === "task") {
        pending.add(entry.message.toolCallId);
        continue;
      }
      if (!usage && !Array.isArray(details?.results)) continue;
    } else {
      continue;
    }

    const cost = nonnegative(object(usage?.cost)?.total);
    if (cost === null || usage?.tokensMissing === true) return { duration_ms, cost_usd: null };
    total += cost;
    known = true;
  }
  return { duration_ms, cost_usd: known && !pending.size ? total : null };
}

function metric(): Metric {
  return { known: 0, unknown: 0, total: null, mean: null };
}

function add(summary: Metric, value: number | null) {
  if (value === null) {
    summary.unknown++;
  } else {
    summary.known++;
    summary.total = (summary.total ?? 0) + value;
    summary.mean = summary.total / summary.known;
  }
}

/** One run per PRD, using its latest reflection before `until`. Bounds are [since, until). */
export function summarize(jsonl: string, { since = -Infinity, until = Infinity, algorithm }: Filters = {}) {
  const runs = new Map<string, Reflection>();
  const completed = new Map<string, number>();
  const fixes: Fix[] = [];
  let malformed_lines = 0;
  let ignored_lines = 0;
  let duplicate_reflections = 0;
  let duplicate_fixes = 0;

  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let row: RecordData | undefined;
    try {
      row = object(JSON.parse(line));
    } catch {
      malformed_lines++;
      continue;
    }
    if (!row) {
      malformed_lines++;
      continue;
    }

    const prdId = text(row.prd_id);
    const isFix = row.event === "post_completion_fix";
    if (!isFix && (!prdId || row.event !== undefined || row.source === "engineering-loop")) {
      ignored_lines++;
      continue;
    }
    const at = date(row.timestamp ?? row.ts);
    const id = isFix ? text(row.fix_id) : undefined;
    if (!prdId || !Number.isFinite(at) || (isFix && !id)) {
      malformed_lines++;
      continue;
    }
    if (at >= until) continue;
    if (id) {
      fixes.push({ prdId, id, at });
      continue;
    }

    const rawPhase = text(row.phase) ?? "unknown";
    if (rawPhase !== "unknown" && !Object.hasOwn(TERMINAL_PHASES, rawPhase)) {
      ignored_lines++;
      continue;
    }
    const phase = rawPhase as Phase;
    if (phase === "complete" && at < (completed.get(prdId) ?? Infinity)) completed.set(prdId, at);
    const previous = runs.get(prdId);
    if (previous) {
      duplicate_reflections++;
      if (previous.at > at) continue;
    }
    runs.set(prdId, {
      at,
      algorithm: text(row.algorithm) ?? "legacy",
      phase,
      duration: count(row.duration_ms),
      cost: nonnegative(row.cost_usd),
      defects: count(row.review_defects),
      fixes: count(row.post_completion_fixes),
    });
  }

  const fixIds = new Map<string, Set<string>>();
  let unlinked_fixes = 0;
  for (const { prdId, id, at } of fixes) {
    const completedAt = completed.get(prdId);
    if (completedAt === undefined || at <= completedAt) {
      unlinked_fixes++;
      continue;
    }
    let ids = fixIds.get(prdId);
    if (!ids) fixIds.set(prdId, ids = new Set());
    if (ids.has(id)) duplicate_fixes++;
    ids.add(id);
  }

  const duration_ms = metric();
  const cost_usd = metric();
  const review_defects = metric();
  const post_completion_fixes = metric();
  const phases: Record<Phase, number> = { complete: 0, partial: 0, blocked: 0, abandoned: 0, unknown: 0 };
  let selected = 0;
  for (const [prdId, run] of runs) {
    if (run.at < since || (algorithm !== undefined && run.algorithm !== algorithm)) continue;
    selected++;
    phases[run.phase]++;
    add(duration_ms, run.duration);
    add(cost_usd, run.cost);
    add(review_defects, run.defects);
    if (completed.has(prdId)) {
      const events = fixIds.get(prdId)?.size;
      // Сводка и события могут описывать одни и те же исправления, поэтому не складываем.
      add(post_completion_fixes, events === undefined ? run.fixes : Math.max(events, run.fixes ?? 0));
    }
  }

  return { runs: selected, phases, duration_ms, cost_usd, review_defects, post_completion_fixes,
    journal: { malformed_lines, ignored_lines, duplicate_reflections, duplicate_fixes, unlinked_fixes } };
}

const HELP = `Использование: bun metrics.ts [--log PATH] [--since ISO] [--until ISO] [--algorithm VERSION] [--json]

  --log PATH           Путь к JSONL (по умолчанию журнал algorithm-reflections.jsonl).
  --since ISO          Начало периода включительно, для последней записи по PRD.
  --until ISO          Конец периода не включительно, для всех записей (дата без времени — UTC).
  --algorithm VERSION  Оставить указанную версию или legacy для истории без версии.
  --json               Вывести структурированный отчёт.

total и mean рассчитаны только по известным значениям; null — данных нет.
Повторные исправления считаются только для PRD, у которых была фаза complete.
`;

function optionDate(arg: string | undefined, name: string): number | undefined {
  if (arg === undefined) return undefined;
  const at = date(arg);
  if (!Number.isFinite(at)) throw new Error(`${name}: ожидается дата или время ISO 8601 с часовым поясом`);
  return at;
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { log: { type: "string" }, since: { type: "string" }, until: { type: "string" },
      algorithm: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const since = optionDate(values.since, "--since");
  const until = optionDate(values.until, "--until");
  if (since !== undefined && until !== undefined && since >= until) throw new Error("--since должно предшествовать --until");
  const report = summarize(await Bun.file(values.log ?? REFLECTION_LOG).text(), { since, until, algorithm: values.algorithm });
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const { runs, phases, journal, ...metrics } = report;
  console.log(`Прогоны: ${runs} (${Object.entries(phases).map(([phase, count]) => `${phase}: ${count}`).join(", ")})`);
  for (const [name, { known, unknown, total, mean }] of Object.entries(metrics)) {
    console.log(`${name}: сумма ${total ?? "н/д"}, среднее ${mean ?? "н/д"}, известно ${known}, неизвестно ${unknown}`);
  }
  console.log(`Журнал: ${Object.entries(journal).map(([name, count]) => `${name}: ${count}`).join(", ")}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`metrics: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
