import { expect, type APIRequestContext, type Page } from "@playwright/test";
import type { GapRecord } from "../../src/lib/iegp/gap-record";
import { relationshipVersion } from "../../src/lib/iegp/relationship-version";
import { gapEditSnapshot } from "../../src/lib/iegp/gap-edit";

/**
 * Shared harness for the feature specs. Setup goes through the module API so each
 * feature can seed exactly the state it needs and fail on its own.
 */

export const ACTOR = { actor_name: "Feature E2E", actor_function: "medical_affairs" } as const;

/** Two demo sources are enough for every feature and keep the specs quick. */
export const DEMO_SOURCES = ["heor-interview", "medical-kol"];

export type EvalScore = { name: string; value: number; target?: number; detail?: string };

export type StageResult<O = unknown> = {
  run_id: string;
  stage: string;
  module_id: string;
  module_version: string;
  mode: "llm" | "deterministic";
  summary: string;
  output: O;
  evals: EvalScore[];
};

export type RunStep = { name: string; detail: string | null; data: unknown; duration_ms: number | null };

export type AgenticRoundRow = {
  round: number;
  proposer: "llm" | "local";
  in: number;
  critiqued: number;
  kept: number;
  to_revise: number;
  dropped: number;
  out: number;
  avg_score: number;
};

export type RunRecord = {
  id: string;
  stage: string;
  module_id: string;
  status: "running" | "ok" | "error";
  summary: string | null;
  error: string | null;
  steps: RunStep[];
  evals: EvalScore[];
  route: {
    provider_id: string;
    provider_label: string;
    model: string;
    auth: "api_key" | "none";
    connected: boolean;
    degraded: boolean;
    reason: string | null;
  } | null;
};

async function postJson(request: APIRequestContext, url: string, body: Record<string, unknown>) {
  const response = await request.post(url, {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({ ...ACTOR, ...body }),
  });
  const text = await response.text();
  if (!response.ok()) throw new Error(`${url} ${JSON.stringify(body)} → ${response.status()} ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * Starts a spec from the Velmara demo's asset and objectives, with no sources,
 * gaps or tactics (load_demo, scope "setup"). A plain "reset" is truly blank.
 */
export async function resetWorkspace(request: APIRequestContext) {
  await iegpAction(request, { action: "load_demo", scope: "setup" });
}

export async function runStage<O = unknown>(
  request: APIRequestContext,
  stage: string,
  input: Record<string, unknown> = {},
): Promise<StageResult<O>> {
  return (await postJson(request, "/api/modules", { stage, input })) as unknown as StageResult<O>;
}

/** Same call, but returns the error body instead of throwing. Used for guard tests. */
export async function runStageExpectingError(
  request: APIRequestContext,
  stage: string,
  input: Record<string, unknown> = {},
): Promise<{ status: number; error: string }> {
  const response = await request.post("/api/modules", {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({ ...ACTOR, stage, input }),
  });
  const body = (await response.json()) as { error?: string };
  return { status: response.status(), error: body.error ?? "" };
}

export async function planAction(request: APIRequestContext, body: Record<string, unknown>) {
  if (["edit_proposal", "decide_proposal", "restore_proposal"].includes(String(body.action)) && body.expected_version === undefined) {
    const current = (await planState(request)).proposals.find(row => row.id === body.id);
    body = { expected_version: current?.version ?? "", ...body };
  }
  if (["validate_band", "set_placement", "move_placement"].includes(String(body.action))) {
    const snapshot = await planState(request);
    const current = snapshot.placements.find((row) => row.gap_id === body.gap_id);
    body = { expected_version: current?.version ?? null, expected_context_version: snapshot.priority_context_versions[String(body.gap_id)] ?? null, reason: body.rationale, ...body };
  }
  return postJson(request, "/api/plan", body);
}

export async function planActionExpectingError(
  request: APIRequestContext,
  body: Record<string, unknown>,
): Promise<{ status: number; error: string }> {
  if (["validate_band", "set_placement", "move_placement"].includes(String(body.action))) {
    const snapshot = await planState(request);
    const current = snapshot.placements.find((row) => row.gap_id === body.gap_id);
    body = { expected_version: current?.version ?? null, expected_context_version: snapshot.priority_context_versions[String(body.gap_id)] ?? null, reason: body.rationale, ...body };
  }
  const response = await request.post("/api/plan", {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({ ...ACTOR, ...body }),
  });
  const payload = (await response.json()) as { error?: string };
  return { status: response.status(), error: payload.error ?? "" };
}

/** Read opening tokens explicitly for a valid current-coverage fixture review. */
export async function coverageOpeningTokens(request: APIRequestContext, tacticId: string, coverageId: string) {
  const response = await request.get(`/api/tactics/${encodeURIComponent(tacticId)}`);
  if (!response.ok()) throw new Error(`Opening tactic record failed: ${response.status()} ${await response.text()}`);
  const record = await response.json() as {
    coverages: { id: string; review_version: string; relationship_version: string }[];
  };
  const coverage = record.coverages.find(row => row.id === coverageId);
  if (!coverage?.review_version || !coverage.relationship_version) {
    throw new Error(`Opening coverage ${coverageId} is missing its review tokens`);
  }
  return { expected_version: coverage.review_version, expected_relationship: coverage.relationship_version };
}

/** Resolves the authenticated selection before opening a replacement fixture action. */
export async function selectedWorkspaceId(request: APIRequestContext): Promise<string> {
  const response = await request.get("/api/workspaces");
  if (!response.ok()) throw new Error(`Opening workspace selection failed: ${response.status()} ${await response.text()}`);
  const { current_id } = await response.json() as { current_id?: unknown };
  if (typeof current_id !== "string" || !current_id) throw new Error("A selected workspace is required for replacement fixtures.");
  return current_id;
}

export async function iegpAction(request: APIRequestContext, body: Record<string, unknown>) {
  if (["reset", "load_demo"].includes(String(body.action)) && body.expected_workspace_id === undefined) {
    body = { ...body, expected_workspace_id: await selectedWorkspaceId(request) };
  }
  // Fixtures open the same record as a person; explicitly supplied stale tokens stay intact.
  if (["assign_tactic", "unassign_tactic", "accept_mapping", "reject_mapping"].includes(String(body.action)) && body.expected_relationship === undefined) {
    const response = await request.get(`/api/gaps/${encodeURIComponent(String(body.gap_id))}`);
    if (!response.ok()) throw new Error(`Opening gap record failed: ${response.status()}`);
    const record = await response.json() as GapRecord;
    const coverages = record.coverages.filter(row => row.tactic_id === body.tactic_id)
      .map(coverage => {
        const row = { ...coverage };
        for (const field of ["fit", "requirement_review", "tactic", "expansion"]) Reflect.deleteProperty(row, field);
        return row;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    body = { expected_relationship: relationshipVersion({ coverages, decision: record.mapping_rejections.find(row => row.tactic_id === body.tactic_id) ?? null }), ...body };
  }
  if (["modify_tactic", "lock_tactic_review"].includes(String(body.action)) && body.expected_tactic === undefined) {
    const response = await request.get(`/api/tactics/${encodeURIComponent(String(body.tactic_id))}`);
    if (!response.ok()) throw new Error(`Opening tactic record failed: ${response.status()}`);
    body = { expected_tactic: (await response.json()).version, ...body };
  }
  if (body.action === "modify_gap" && body.expected_gap === undefined) {
    const response = await request.get(`/api/gaps/${encodeURIComponent(String(body.gap_id))}`);
    if (!response.ok()) throw new Error(`Opening gap record failed: ${response.status()}`);
    body = { expected_gap: gapEditSnapshot((await response.json() as GapRecord).gap), ...body };
  }
  return postJson(request, "/api/iegp", body);
}

export async function controlAction(request: APIRequestContext, body: Record<string, unknown>) {
  return postJson(request, "/api/control", body);
}

export async function controlActionExpectingError(
  request: APIRequestContext,
  body: Record<string, unknown>,
): Promise<{ status: number; error: string }> {
  const response = await request.post("/api/control", {
    headers: { "content-type": "application/json" },
    data: JSON.stringify({ ...ACTOR, ...body }),
  });
  const payload = (await response.json()) as { error?: string };
  return { status: response.status(), error: payload.error ?? "" };
}

export async function planState(request: APIRequestContext) {
  const response = await request.get("/api/plan");
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    priority_context_versions: Record<string, string | null>;
    placements: {
      gap_id: string;
      version: string;
      axis_scores: Record<string, number>;
      suggested_band: string;
      suggested_rationale: string;
      band: string | null;
      validated: boolean;
      rationale: string | null;
    }[];
    axes: {
      axes: { id: string; label: string; weight: number; low_label: string; high_label: string; description: string }[];
      x_axis: string;
      y_axis: string;
      bands: { high: number; medium: number };
      updated_by: string;
    };
    proposals: {
      version: string;
      id: string;
      gap_id: string;
      name: string;
      status: string;
      tactic_id: string | null;
      decision_rationale: string | null;
    }[];
    timeline: {
      activities: {
        id: string;
        tactic_id: string;
        tactic_name: string;
        lane: string;
        start_date: string;
        end_date: string;
        readout_date: string | null;
        depends_on: string[];
        gap_ids: string[];
      }[];
      window: { start: string; end: string; months: number };
      lanes: { id: string; label: string; count: number }[];
      unscheduled: { gap_id: string }[];
    };
    plan: { version: number; status: string; saved_by: string; note: string | null } | null;
  };
}

export async function modulesState(request: APIRequestContext) {
  const response = await request.get("/api/modules");
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    wiring: { stage: string; active: { id: string; version: string; agentic: boolean } | null; has_evals: boolean }[];
    runs: RunRecord[];
    routes: { stage: string; provider_id: string; model: string; fallbacks: string[] }[];
  };
}

export async function controlState(request: APIRequestContext) {
  const response = await request.get("/api/control");
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    routes: { stage: string; provider_id: string; model: string; fallbacks: string[] }[];
    provider_keys: {
      provider_id: string;
      label: string;
      tier: string | null;
      auth: string;
      status: "configured" | "missing";
      key_env: string | null;
      models: string[];
      default_model: string;
    }[];
    providers: { id: string; label: string; tier: string | null; auth: string; models: string[] }[];
    defaults: { primary: string; alternate: string };
    axes: { x_axis: string; y_axis: string };
  };
}

export async function runRecord(request: APIRequestContext, runId: string): Promise<RunRecord> {
  const response = await request.get(`/api/runs/${runId}`);
  expect(response.ok(), `run ${runId} should be readable`).toBeTruthy();
  const body = (await response.json()) as { run: RunRecord };
  return body.run;
}

export async function stageSignals(request: APIRequestContext, runId: string) {
  const response = await request.get(`/api/runs/${runId}?with=signals`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    run: RunRecord;
    edits: { rationale: string; field: string; action: string; entity_id: string; stage: string }[];
    signals: { rationale: string; kind: string; subject: string; stage: string }[];
    evals: { run_id: string | null; stage: string; metrics: EvalScore[]; passed: boolean | null }[];
  };
}

/**
 * A UI button click returns before the page repaints, and stage cards already show
 * older summaries, so specs wait on the run ledger rather than on page text.
 */
export async function runsForStage(request: APIRequestContext, stage: string) {
  const state = await modulesState(request);
  return state.runs.filter((run) => run.stage === stage && run.status === "ok");
}

/**
 * Waits for a newer successful run than the one identified by `previousId`. The
 * run ledger is a window over recent runs, so counting rows is unreliable; the
 * newest id is not.
 */
export async function waitForNewRun(
  request: APIRequestContext,
  stage: string,
  previousId: string | null,
): Promise<RunRecord> {
  await expect
    .poll(
      async () => {
        const runs = await runsForStage(request, stage);
        return runs[0]?.id ?? "none";
      },
      { timeout: 60_000, message: `expected a newer successful ${stage} run` },
    )
    .not.toBe(previousId ?? "none");
  return (await runsForStage(request, stage))[0]!;
}

export async function newestRunId(request: APIRequestContext, stage: string): Promise<string | null> {
  return (await runsForStage(request, stage))[0]?.id ?? null;
}

/**
 * Clicks a stage's Run button on the pipeline page and waits for the run ledger to
 * show it. Waits for hydration first: a click that lands before React attaches is
 * swallowed silently.
 */
export async function clickRunStage(
  page: Page,
  request: APIRequestContext,
  stage: string,
): Promise<RunRecord> {
  const before = await newestRunId(request, stage);
  await page.goto("/pipeline");
  const button = page.getByRole("button", { name: new RegExp(`^run ${stage}$`, "i") });
  await expect(button).toBeEnabled();
  await button.click();
  return waitForNewRun(request, stage, before);
}

export function evalValue(result: { evals: EvalScore[] } | RunRecord, name: string): number | undefined {
  return result.evals.find((score) => score.name === name)?.value;
}

export function exchangesOf(run: RunRecord): AgenticRoundRow[] {
  const step = run.steps.find((candidate) => candidate.name === "exchanges");
  return (step?.data as AgenticRoundRow[] | undefined) ?? [];
}

/** Verify the trace records each actual exchange and judges after review. */
export async function expectAgenticExchanges(request: APIRequestContext, runId: string) {
  const run = await runRecord(request, runId);
  const rounds = exchangesOf(run);
  expect(rounds.length, `${run.stage} must record at least one exchange`).toBeGreaterThan(0);
  expect(rounds.length, `${run.stage} may open at most three exchanges`).toBeLessThanOrEqual(3);
  expect(rounds.map((round) => round.round)).toEqual(rounds.map((_, index) => index + 1));

  const names = run.steps.map((step) => step.name);
  const dialogue = names.filter((name) =>
    /^round\d+:(proposer|critic|proposer-revise)$/.test(name) || name === "judge",
  );
  const expectedDialogue = ["round1:proposer"];
  for (const round of rounds) {
    expectedDialogue.push(`round${round.round}:critic`);
    if (round.to_revise + round.dropped > 0) {
      expectedDialogue.push(`round${round.round}:proposer-revise`);
    } else {
      expect(round.round, "An all-keep critique must end the debate").toBe(rounds.length);
      expect(round.out).toBe(round.in);
    }
  }
  expectedDialogue.push("judge");
  expect(dialogue).toEqual(expectedDialogue);
  if (names.includes("round3:critic-final")) {
    expect(names.indexOf("round3:critic-final")).toBeGreaterThan(names.indexOf("round3:proposer-revise"));
    expect(names.indexOf("round3:critic-final")).toBeLessThan(names.indexOf("judge"));
  }
  expect(evalValue(run, "exchanges")).toBe(rounds.length);
  expect(run.evals.some((score) => score.name === "dialogue_retention")).toBeTruthy();
  expect(run.evals.some((score) => score.name === "critic_score_gain")).toBeTruthy();
  return { run, rounds };
}

/** Agentic runs must use a live LLM route; mechanical runs may note degradation. */
export function expectRouteIsHonest(run: RunRecord) {
  expect(run.route, `${run.stage} should record its route`).toBeTruthy();
  const agentic = ["S2", "S3", "S4", "S6", "S8", "S9"].includes(run.stage);
  if (agentic) {
    expect(run.route!.auth).toBe("api_key");
    expect(run.route!.connected).toBeTruthy();
  }
}

export async function seedParsed(request: APIRequestContext, demo_ids = DEMO_SOURCES) {
  await resetWorkspace(request);
  const upload = await runStage(request, "S0", { demo_ids });
  const parse = await runStage(request, "S1");
  return { upload, parse };
}

export async function seedMapped(request: APIRequestContext, demo_ids = DEMO_SOURCES) {
  const seeded = await seedParsed(request, demo_ids);
  const gaps = await runStage(request, "S2");
  const tactics = await runStage(request, "S3");
  const mapping = await runStage(request, "S4");
  return { ...seeded, gaps, tactics, mapping };
}

/** Confirms the mapped fixture's assessments and parks gaps that still need adjudication. */
export async function preparePrioritizationInventory(request: APIRequestContext) {
  for (const { gap_id, issue } of await planGapBlockers(request)) {
    if (issue === "unconfirmed") {
      await iegpAction(request, { action: "validate_gap", gap_id, note: "Confirmed for the prioritization fixture" });
    } else if (issue === "partial" || issue === "candidate") {
      await iegpAction(request, { action: "park_gap", gap_id, reason: "Set aside for the prioritization fixture" });
    }
  }
  expect((await consolidate(request)).ready_for_prioritization).toBe(true);
}

/** Seeds evidence and completes the inventory review needed by downstream specs. */
export async function seedPrioritizable(request: APIRequestContext) {
  await seedMapped(request);
  await preparePrioritizationInventory(request);
}

export type ConsolidationOutput = {
  open: { gap_id: string; name: string; tactic_ids: string[] }[];
  addressed: { gap_id: string; name: string }[];
  unresolved_partials: { gap_id: string; name: string }[];
  flags: { code: string; gap_id: string | null; detail: string }[];
  ready_for_prioritization: boolean;
};

export async function consolidate(request: APIRequestContext) {
  return (await runStage<ConsolidationOutput>(request, "S7")).output;
}

export async function firstOpenGap(request: APIRequestContext) {
  const lists = await consolidate(request);
  expect(lists.open.length, "expected at least one open gap").toBeGreaterThan(0);
  return lists.open[0]!;
}

/** Links a study to a live gap so S10 can propose dates for it. */
export async function seedTimelineStudy(request: APIRequestContext, gap_id: string) {
  await iegpAction(request, {
    action: "record_missed_tactic",
    gap_id,
    name: "Planned real-world outcomes study",
    type: "rwe_study",
    status: "planned",
    evidence_question: "What outcomes are observed in routine care for this population?",
    rationale: "Include planned evidence work in the timeline fixture",
  });
  await iegpAction(request, { action: "validate_gap", gap_id, note: "Confirmed the Open assessment after linking the study" });
}

export async function firstPartialGap(request: APIRequestContext) {
  const lists = await consolidate(request);
  return lists.unresolved_partials[0] ?? null;
}

export async function validateBandHigh(request: APIRequestContext, gap_id: string, rationale: string) {
  return planAction(request, { action: "validate_band", gap_id, band: "high", rationale });
}

async function planGapBlockers(request: APIRequestContext) {
  const plan = await request.get("/api/plan");
  expect(plan.ok()).toBeTruthy();
  const { final_blockers } = (await plan.json()) as {
    final_blockers: { issue: string; gap_id: string | null; message: string }[];
  };
  return final_blockers.filter((row) => row.gap_id && row.issue !== "foreign_reference");
}

/**
 * Resolves what a complete final waits on in the gap inventory (KAN-86), as a
 * person would: each gap the plan names is kept and confirmed, rewritten if
 * Partially Addressed (as Addressed with its mapped tactics, else Open), and
 * banded if Open. Roadmap checks (KAN-85) stay with the spec.
 */
export async function resolveFinalPlanGaps(request: APIRequestContext) {
  const readGap = async (id: string): Promise<GapRecord> => {
    const response = await request.get(`/api/gaps/${id}`);
    expect(response.ok(), await response.text()).toBe(true);
    return response.json() as Promise<GapRecord>;
  };
  for (let round = 0; round < 4; round += 1) {
    const gaps = await planGapBlockers(request);
    if (gaps.length === 0) return;
    const inventory = gaps.filter(row => row.issue !== "no_band");
    // Review the whole inventory before saving any band. Rewrites can produce new gaps.
    for (const { gap_id, issue } of inventory.length ? inventory : gaps) {
      if (issue === "partial") {
        const record = await readGap(gap_id!);
        // Only completed, ongoing or planned work closes the addressed slice (a proposed scope does not).
        const counting = new Set(["completed", "ongoing", "planned"]);
        const tacticIds = [
          ...new Set(
            record.coverages
              .filter((c) => counting.has((c.expansion_id ? c.expansion?.status : c.tactic?.status) ?? ""))
              .map((c) => c.expansion_id ?? c.tactic_id),
          ),
        ];
        // If the server still refuses, the gap is rewritten as Open instead.
        const addressed =
          tacticIds.length > 0
            ? await request.post("/api/iegp", {
                headers: { "content-type": "application/json" },
                data: JSON.stringify({
                  ...ACTOR,
                  action: "rewrite_partial_gap",
                  expected_resolution: record.resolution_version,
                  gap_id,
                  name: record.gap.name,
                  status: "validated_addressed",
                  tactic_ids: tacticIds.join(","),
                  note: "Resolved before the final plan",
                }),
              })
            : null;
        if (addressed?.ok()) {
          // KAN-141: an Addressed rewrite proposes Full; the positive fixture
          // must explicitly review its new requirements and then confirm fit.
          const parent = await readGap(gap_id!);
          const children = parent.children.filter(child => !record.children.some(old => old.id === child.id));
          expect(children).toHaveLength(1);
          const rewrittenId = children[0]!.id;
          let rewritten = await readGap(rewrittenId);
          const coverageId = rewritten.coverages[0]!.id;
          const dimensions = rewritten.requirement_review.basis.dimensions;
          await iegpAction(request, {
            action: "review_requirement_basis", gap_id: rewrittenId,
            expected_version: rewritten.requirement_review.version,
            requirements: JSON.stringify(Object.fromEntries(Object.entries(dimensions).map(([dimension, requirement]) => [dimension, {
              applicability: requirement.requirement.trim() ? "required" : "not_applicable",
              requirement: requirement.requirement,
              rationale: "Synthetic final-plan fixture: sourced requirements are required; unspecified dimensions are outside this fixture's decision",
              resolution: requirement.conflicts.length ? "Fixture reviewer requires the combined sourced requirements" : "",
            }]))),
            rationale: "Explicit requirement review for the positive final-plan fixture",
          });
          rewritten = await readGap(rewrittenId);
          for (const [dimension, requirement] of Object.entries(rewritten.requirement_review.basis.dimensions)) {
            if (requirement.applicability !== "required") continue;
            const current = (await readGap(rewrittenId)).coverages.find(coverage => coverage.id === coverageId)!;
            await iegpAction(request, {
              action: "lock_dimension", coverage_id: coverageId,
              ...await coverageOpeningTokens(request, current.tactic_id, current.id), dimension, value: "yes",
              rationale: "Synthetic positive fixture: planned design satisfies this sourced requirement",
            });
          }
          rewritten = await readGap(rewrittenId);
          const current = rewritten.coverages.find(coverage => coverage.id === coverageId)!;
          await iegpAction(request, {
            action: "lock_overall", coverage_id: coverageId, overall: "full",
            ...await coverageOpeningTokens(request, current.tactic_id, current.id),
            expected_basis_version: rewritten.requirement_review.version,
            rationale: "Explicit Full review after all required positive-fixture dimensions are satisfied",
          });
        } else {
          await iegpAction(request, {
            action: "rewrite_partial_gap",
            expected_resolution: record.resolution_version,
            gap_id,
            name: record.gap.name,
            status: "validated_open",
            note: "Resolved before the final plan",
          });
        }
      } else if (issue === "candidate") {
        await iegpAction(request, { action: "lock_gap", gap_id, status: "validated_open", note: "Kept as Open for the final plan" });
        await iegpAction(request, { action: "validate_gap", gap_id, note: "Confirmed for the final plan" });
      } else if (issue === "unconfirmed") {
        await iegpAction(request, { action: "validate_gap", gap_id, note: "Confirmed for the final plan" });
      } else if (issue === "no_band") {
        await planAction(request, { action: "validate_band", gap_id, band: "low", rationale: "Banded for the final plan" });
      }
    }
  }
  throw new Error("Gaps still block the final plan after four rounds.");
}

/**
 * The gap id issued just before `id` (GAP-007 → GAP-006). Ids are never
 * reissued after a reset (KAN-15), so specs derive them instead of assuming GAP-001.
 */
export function previousGapId(id: string): string {
  const match = /^GAP-(\d+)$/.exec(id);
  if (!match) throw new Error(`Not a numbered gap id: ${id}`);
  return `GAP-${String(Number(match[1]) - 1).padStart(3, "0")}`;
}
