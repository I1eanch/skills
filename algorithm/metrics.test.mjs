import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { measure, summarize } from "./metrics.ts";

const script = fileURLToPath(new URL("./metrics.ts", import.meta.url));
const date = day => `2026-12-${String(day).padStart(2, "0")}T12:00:00Z`;
const jsonl = (...rows) => rows.map(row => JSON.stringify(row)).join("\n");
const run = (prd_id, day, fields = {}) => ({ prd_id, timestamp: date(day), algorithm: "4.2-omp", phase: "complete", ...fields });
const fix = (prd_id, fix_id, day) => ({ prd_id, fix_id, timestamp: date(day), event: "post_completion_fix" });

const usage = total => ({ cost: { total } });
const ctx = (...entries) => ({ sessionManager: { getEntries: () => entries } });

// Берём давно завершившееся окно, чтобы тест не зависел от текущего дня.
const past = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

test("агрегирует последний снимок PRD, не принимает критерии истории за дефекты", () => {
  const report = summarize(jsonl(
    run("A", 3, { duration_ms: 600, cost_usd: 0.5, review_defects: 2 }),
    run("A", 2, { duration_ms: 900, cost_usd: 5, review_defects: 5, phase: "partial" }),
    run("B", 3, { duration_ms: 0, cost_usd: 0, review_defects: 0, phase: "blocked" }),
    { prd_id: "old", timestamp: date(1), criteria_count: 5, criteria_passed: 4, criteria_failed: 1 },
  ));

  expect(report.runs).toBe(3);
  expect(report.phases).toMatchObject({ complete: 1, blocked: 1, unknown: 1 });
  expect(report.journal.duplicate_reflections).toBe(1);
  expect(report.duration_ms).toEqual({ known: 2, unknown: 1, total: 600, mean: 300 });
  expect(report.cost_usd).toEqual({ known: 2, unknown: 1, total: 0.5, mean: 0.25 });
  expect(report.review_defects).toEqual({ known: 2, unknown: 1, total: 2, mean: 1 });
});

test("связывает уникальные исправления только с предшествующим завершением", () => {
  const report = summarize(jsonl(
    fix("A", "early", 1),
    fix("A", "first", 6),
    run("A", 2, { post_completion_fixes: 1 }),
    fix("A", "first", 7),
    fix("A", "second", 7),
    run("B", 3, { post_completion_fixes: 0 }),
    fix("B", "first", 8),
    run("C", 4, { post_completion_fixes: 0 }),
    run("D", 4),
    run("E", 4, { phase: "abandoned" }),
    fix("E", "invalid", 8),
    fix("not-found", "invalid", 8),
  ));

  expect(report.post_completion_fixes).toEqual({ known: 3, unknown: 1, total: 3, mean: 1 });
  expect(report.journal).toMatchObject({ duplicate_fixes: 1, unlinked_fixes: 3 });
});

test("делает срез истории до дедупликации и не подменяет отсутствие данных нулём", () => {
  const report = summarize(jsonl(
    run("A", 2),
    run("A", 5, { duration_ms: 99 }),
    fix("A", "later", 6),
    run("B", 2, { duration_ms: 55, algorithm: "4.1-omp" }),
  ), { since: Date.parse(date(2)), until: Date.parse(date(5)), algorithm: "4.2-omp" });

  expect(report.runs).toBe(1);
  for (const metric of [report.duration_ms, report.cost_usd, report.review_defects, report.post_completion_fixes]) {
    expect(metric).toEqual({ known: 0, unknown: 1, total: null, mean: null });
  }
});

test("переживает повреждённые строки и различает временные зоны", () => {
  const lines = jsonl(
    run("A", 3, { timestamp: "2026-12-03T18:00:00+05:00", cost_usd: 1 }),
    run("A", 3, { timestamp: "2026-12-03T14:00:00Z", cost_usd: 0.25, duration_ms: -1, review_defects: 2.5 }),
    run("B", 3, { timestamp: "invalid" }),
    { source: "engineering-loop", event: "stalled", timestamp: date(3) },
    null,
  );
  const report = summarize(`${lines}\n{truncated\n`);

  expect(report.journal).toMatchObject({ malformed_lines: 3, ignored_lines: 1 });
  expect(report.cost_usd.total).toBe(0.25);
  expect(report.duration_ms.total).toBeNull();
  expect(report.review_defects.total).toBeNull();
});

test("measure берёт USD с начала прогона, включая служебные вызовы и сводку task", () => {
  const started = past(5);
  const within = past(3);
  const before = {
    type: "message", timestamp: past(10), message: { role: "assistant", usage: usage(8) },
  };
  const first = { type: "message", timestamp: started, message: { role: "assistant", usage: usage(0.25) } };
  const auxiliary = { type: "model_usage", timestamp: within, usage: usage(0.125) };
  const task = {
    type: "message", timestamp: within,
    message: { role: "toolResult", toolName: "task", details: { usage: usage(0.125) } },
  };
  const irrelevant = { ...task, message: { ...task.message, toolName: "other" } };
  const lower = Date.now() - Date.parse(started);
  const launch = { ...task, message: { ...task.message, toolCallId: "t", details: { async: { type: "task" }, results: [], usage: null } } };
  const done = { type: "custom", customType: "job_result", timestamp: within,
    data: { toolName: "task", toolCallId: "t", result: { details: { progress: [{ cost: 1 }, { cost: 2 }] } } } };
  expect(measure(ctx(first, launch), started).cost_usd).toBeNull();
  expect(measure(ctx(first, launch, done, done), started).cost_usd).toBe(3.25);
  const observed = measure(ctx(before, first, auxiliary, task, irrelevant), started);
  expect(observed.cost_usd).toBe(0.5);
  expect(observed.duration_ms).toBeGreaterThanOrEqual(lower);
  expect(observed.duration_ms).toBeLessThanOrEqual(Date.now() - Date.parse(started));
});

test("measure различает измеренный ноль, неполный и отсутствующий учёт", () => {
  const started = past(5);
  const pointer = { type: "message", timestamp: past(4), message: { role: "assistant", usage: usage(0) } };
  const unpriced = { ...pointer, message: { ...pointer.message, usage: { ...usage(0), tokensMissing: true } } };
  const missing = { ...pointer, message: { role: "assistant" } };
  expect(measure(ctx(), started).cost_usd).toBeNull();
  expect(measure(ctx(pointer), started).cost_usd).toBe(0);
  expect(measure(ctx(pointer, unpriced), started).cost_usd).toBeNull();
  expect(measure(ctx(pointer, missing), started).cost_usd).toBeNull();
  expect(() => measure(ctx(), "no date")).toThrow(RangeError);
});

test("CLI читает указанный журнал и сообщает об ошибке вместо пустого отчёта", async () => {
  const root = await mkdtemp(join(tmpdir(), "algorithm-metrics-"));
  try {
    const log = join(root, "reflections.jsonl");
    await Bun.write(log, jsonl(run("A", 2, { cost_usd: 0.25 }), run("B", 1, { cost_usd: 5 })));
    const result = Bun.spawnSync([process.execPath, script, "--log", log, "--since", "2026-12-02", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ runs: 1, cost_usd: { total: 0.25 } });
    const missing = Bun.spawnSync([process.execPath, script, "--log", join(root, "absent"), "--json"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("absent");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
