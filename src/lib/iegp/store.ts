import { lockSourceCitationOwner, requireRetainedSourceQuote, resolveRetainedSourceQuote } from "./source-citations";
import type { SourceContext } from "@/lib/ingest/source-citation";
import { squashText } from "@/lib/ingest/manual-blocks";
import { inEvaluationIsolation } from "@/modules/kernel/evaluation-isolation";
import { sourceFindingKey } from "@/lib/ingest/source-findings";
import { TrustedApplicationError } from "@/modules/kernel/stage-errors";
import { assessmentBasis, coverageReviewVersion, fullConfirmationIssues, getRequirementBasisReview, reviewedRequirementDimensions, type RequirementReviewInput } from "./requirement-basis";
import type { RequirementBasis } from "./types";
import { requireGapResolutionSnapshot, relationshipReason, withRelationshipChange } from "./relationship-change";
import type { suppliedJudgementRecords, JudgementReference } from "./judgement-references";
import { tacticEditVersion } from "./tactic-edit-version";
import { and, eq, sql } from "drizzle-orm";
import { currentSchemaName, db, ensureSchema, inWorkspaceTransaction, wipeIegp, withWorkspaceTransaction } from "./db";
import * as t from "./schema";
import { requireGapEditSnapshot } from "./gap-edit";
import { buildBlankWorkspace, buildClientDemoWorkspace, buildDemoSetupWorkspace } from "./blank";
import { buildSeed } from "./seed";
import { WORKSPACE_RESET_ACTION } from "./gap-history";
import { recordEdit, requireRationale } from "@/modules/kernel/edit-records";
import { attributedActor, currentAttribution, recordAuditVia } from "@/modules/kernel/audit";
import type { PlanningContext, SetupObjective } from "./planning-context";
import { normalizeLifecycle, parsePlanningContext, setupContextFromState, setupIssues } from "./planning-context";
import { newId, nowIso } from "@/modules/kernel/ids";
import type {
  GapConfirmer,
  GapMetadata,
  GapStatusOverride,
  GapVersionSnapshot,
  GapSuggestion,
  GapSuggestionSource,
  NeedProvenance,
  GapSuggestionStatus,
  IegpState,
  Lock,
} from "./types";
import { normalizeCustomType, readCustomType, type CustomTacticType } from "./custom-tactic-type";
import { tacticDateError, tacticDateOrderError, type TacticDateField } from "./tactic-dates";
import type { ExtractedGap, ExtractedTactic } from "./engine";
import type {
  ActorFunction,
  CatchUpReason,
  CatchUpTacticStatus,
  CoverageDimension,
  DimensionValue,
  EvidenceDomain,
  GapStatus,
  MappedGapStatus,
  OverallCoverage,
} from "./enums";
import {
  ASSESSED_COVERAGE,
  CATCH_UP_REASON_LABELS,
  CATCH_UP_REASONS,
  CATCH_UP_TACTIC_STATUSES,
  CREATE_TACTIC_STATUSES,
  type CreateTacticStatus,
  COVERAGE_DIMENSIONS,
  DIMENSION_VALUES,
  EVIDENCE_DOMAINS,
  OVERALL_COVERAGE,
  TACTIC_TYPES,
  TACTIC_STATUSES,
  ACTOR_FUNCTIONS,
} from "./enums";
import {
  computeGapStatus,
  displayedGapStatus,
  emptyDimensions,
  gapEligibleForMapping,
  gapNameFromStatement,
  gapsReadyForPrioritize,
  isLiveGap,
  persistedResidualGaps,
  reconcileHistoricalCitation,
  requireOverrideReason,
  splitSourceIntoBlocks,
  tacticEligibleForMapping,
  unlocked,
  countingCoverages,
  splitLeftoverScopeIds,
  tacticCountsTowardAddressing,
} from "./engine";

function asStatusOverride(value: unknown): GapStatusOverride | null {
  if (!value || typeof value !== "object") return null;
  const v = value as GapStatusOverride;
  if (!v.status || !v.reason || !v.actor_name || !v.from || !v.to) return null;
  return {
    status: v.status,
    from: v.from,
    to: v.to,
    reason: v.reason,
    actor_name: v.actor_name,
    actor_function: v.actor_function,
    at: v.at,
    stale: Boolean(v.stale),
  };
}

function asConfirmer(value: unknown): GapConfirmer | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== "string") return null;
  return {
    principal: typeof v.principal === "string" ? v.principal : "anonymous",
    name: v.name,
    function: (typeof v.function === "string" ? v.function : "evidence_lead") as ActorFunction,
    role: typeof v.role === "string" ? v.role : null,
  };
}

/**
 * The confirmation fields a confirming action writes (KAN-97): who (as the session
 * knows them, falling back to the name typed), when, and why.
 */
export async function confirmationBy(actor_name: string, actor_function: ActorFunction, rationale?: string | null) {
  const who = await currentAttribution();
  const validated_by: GapConfirmer = {
    principal: who.principal,
    name: actor_name?.trim() || who.name,
    function: actor_function,
    role: who.role,
  };
  return { validated_by, validated_at: now(), validation_rationale: rationale?.trim() || null };
}

/** Clears a confirmation that no longer holds (the wording or status it confirmed changed). */
export const NOT_CONFIRMED = { validated_by: null, validated_at: null, validation_rationale: null } as const;

function asLock(value: unknown): Lock {
  const v = value as Lock;
  return {
    locked: Boolean(v?.locked),
    actor_name: v?.actor_name ?? null,
    actor_function: v?.actor_function ?? null,
    locked_at: v?.locked_at ?? null,
    note: v?.note ?? null,
  };
}

/**
 * Settings are free tags, so the same setting typed twice ("1L", " 1l ") must
 * collapse to one. The first spelling wins; order is kept.
 */
export function normalizeSettings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().replace(/\s+/g, " ").slice(0, 60);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out;
}

const METADATA_TEXT_MAX = 2000;

/** A gap's metadata as stored, cleaned: tags like settings, texts trimmed and capped. */
export function normalizeGapMetadata(value: unknown): GapMetadata {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (key: string, max = METADATA_TEXT_MAX) =>
    typeof raw[key] === "string" ? (raw[key] as string).trim().slice(0, max) : "";
  return {
    stakeholders: normalizeSettings(raw.stakeholders),
    geography: text("geography", 200),
    regional_nuances: text("regional_nuances"),
    notes: text("notes"),
  };
}

/**
 * Load the current workspace snapshot.
 *
 * To backfill legacy gap numbers inside a transaction, call this before taking
 * any gap row locks or writing to gaps. Final plan saves use this option so
 * their numbering and frozen snapshot commit together.
 */
export async function loadState({ backfillGapNumbers = false } = {}): Promise<IegpState> {
  await ensureSchema();
  let state = await readSnapshot();
  // Diagnostics read the current facts without initializing or repairing a customer's plan.
  if (inEvaluationIsolation()) return state.asset ? state : buildBlankWorkspace();
  // A schema with no asset row yet (a brand-new database) starts blank.
  if (!state.asset) {
    await persistState(buildBlankWorkspace());
    state = await readSnapshot();
  }
  const standalone = !inWorkspaceTransaction();
  if ((standalone || backfillGapNumbers) && state.gaps.some((gap) => !gap.number)) {
    await numberGaps();
    state = await readSnapshot();
  }
  // Ordinary mutation reads may already hold gap row locks.
  if (standalone && await repairNeedlessGapsOnce(state)) state = await readSnapshot();
  if (standalone && await repairRejectedTacticCoverage(state)) state = await readSnapshot();
  return state;
}

/** Lock a gap before reading its eligibility and history for a decision. */
export async function lockGapForDecision(gapId: string): Promise<void> {
  if (!inWorkspaceTransaction()) throw new Error("Gap decision locks require a workspace transaction.");
  await db().execute(sql`select id from gaps where id = ${gapId} for update`);
}

/** Read model inputs without initializing a workspace or repairing legacy rows. */
export async function readStageState(): Promise<IegpState> {
  const state = await readSnapshot();
  return state.asset ? state : buildBlankWorkspace();
}

const repairedSchemas = new Set<string>();

/**
 * Data written before writes repaired their own gaps may hold a live gap with no
 * need. Checked once per schema per process (from the state just read, so it
 * costs no query), repaired only when one is found.
 */
async function repairNeedlessGapsOnce(state: IegpState): Promise<boolean> {
  const schema = await currentSchemaName();
  if (repairedSchemas.has(schema)) return false;
  repairedSchemas.add(schema);
  const linked = new Set(state.need_gap_links.map((link) => link.gap_id));
  if (!state.gaps.some((gap) => isLiveGap(gap) && !linked.has(gap.id))) return false;
  try {
    await ensureAllLiveGapsHaveNeeds();
    return true;
  } catch (error) {
    repairedSchemas.delete(schema);
    throw error;
  }
}

/**
 * Every table read in one transaction (KAN-14/15): one connection and one search
 * path for all of them, and a consistent picture even while someone else writes.
 * Inside a caller's transaction the reads simply join it.
 */
function readSnapshot(): Promise<IegpState> {
  if (inWorkspaceTransaction()) return readState();
  return withWorkspaceTransaction(() => readState());
}

/**
 * Gives every legacy gap without one a number (KAN-56).
 * Numbers are never reused within a plan; a reset starts them at 001 again. Ids
 * are never reissued (KAN-15), so a gap's number does not follow its id's digits:
 * after a reset GAP-051 is plan gap 001 (KAN-149).
 */
async function numberGaps(): Promise<void> {
  await withWorkspaceTransaction(async () => {
    // Creation and reset both lock gaps before touching the counter. Wait for
    // gap writers and other backfills here while allowing ordinary reads.
    await db().execute(sql`LOCK TABLE gaps IN EXCLUSIVE MODE`);
    const gaps = await db().select({ id: t.gaps.id, number: t.gaps.number }).from(t.gaps);
    const floor = Math.max(0, ...gaps.map((gap) => gap.number ?? 0)) + 1;
    for (const gap of gaps) {
      if (gap.number) continue;
      const number = await allocateNumber("gap_number", floor);
      await db().update(t.gaps).set({ number }).where(eq(t.gaps.id, gap.id));
    }
  });
}

export { gapNumberLabel } from "./gap-number";

/** Reads a workspace using the supplied transaction when composing atomic mutations. */
export async function readState(d: Pick<ReturnType<typeof db>, "select"> = db()): Promise<IegpState> {
  const [
    assetRows,
    objectives,
    sources,
    blocks,
    needs,
    gaps,
    need_gap_links,
    tactics,
    coverages,
    mapping_suggestions,
    residual_gap_suggestions,
    residuals,
    audit,
    gold_needs,
    gold_coverages,
    gap_versions,
    breakout_groups,
    breakout_group_gaps,
    gap_suggestions,
    expansions,
    source_comparisons,
    source_reviews,
  ] = await Promise.all([
    d.select().from(t.assets),
    d.select().from(t.objectives),
    d.select().from(t.sources),
    d.select().from(t.sourceBlocks),
    d.select().from(t.needs),
    d.select().from(t.gaps),
    d.select().from(t.needGapLinks),
    d.select().from(t.tactics),
    d.select().from(t.coverages),
    d.select().from(t.mappingSuggestions),
    d.select().from(t.residualGapSuggestions),
    d.select().from(t.residuals),
    d.select().from(t.audit),
    d.select().from(t.goldNeeds),
    d.select().from(t.goldCoverages),
    d.select().from(t.gapVersions),
    d.select().from(t.breakoutGroups),
    d.select().from(t.breakoutGroupGaps),
    d.select().from(t.gapSuggestions),
    d.select().from(t.tacticExpansions),
    d.select().from(t.sourceComparisons),
    d.select().from(t.sourceReviews),
  ]);
  const asset = assetRows[0];
  // loadState fills an empty schema; callers holding a transaction always have an asset.
  if (!asset) return { asset: undefined } as unknown as IegpState;
  return {
    asset: {
      ...asset,
      wizard_complete: Boolean(asset.wizard_complete),
      tactics_unlocked: Boolean(asset.tactics_unlocked),
      setup_complete: Boolean(asset.setup_complete),
      planning_context: asset.planning_context ?? {},
    },
    source_comparisons: source_comparisons.map(row => row.record),
    source_reviews: source_reviews.map(row => row.record),
    objectives,
    sources: sources.map((s) => ({
      ...s,
      source_type: s.source_type as IegpState["sources"][0]["source_type"],
      stakeholder_function: s.stakeholder_function as ActorFunction,
    })),
    blocks,
    needs: needs.map((n) => ({
      ...n,
      domain: n.domain as IegpState["needs"][0]["domain"],
      stakeholder: n.stakeholder as ActorFunction,
      status: n.status as IegpState["needs"][0]["status"],
      status_lock: asLock(n.lock),
      run_id: n.run_id ?? null,
      candidate_row_id: n.candidate_row_id ?? null,
      block_id: n.block_id ?? null,
      source_basis_text: n.source_basis_text ?? null,
    })),
    gaps: gaps.map((g) => ({
      ...g,
      domain: g.domain as IegpState["gaps"][0]["domain"],
      status: g.status as IegpState["gaps"][0]["status"],
      exclusion_reason: g.exclusion_reason as IegpState["gaps"][0]["exclusion_reason"],
      status_lock: asLock(g.lock),
      parent_gap_id: g.parent_gap_id ?? null,
      computed_status: (g.computed_status as IegpState["gaps"][0]["computed_status"]) ?? null,
      status_override: asStatusOverride(g.status_override),
      retired: Boolean(g.retired),
      human_validated: Boolean(g.human_validated),
      parked_at: g.parked_at ?? null,
      parked_reason: g.parked_reason ?? null,
      settings: normalizeSettings(g.settings),
      metadata: normalizeGapMetadata(g.metadata),
      number: g.number ?? 0,
      new_source_at: g.new_source_at ?? null,
      new_source_need_id: g.new_source_need_id ?? null,
      related_gap_ids: Array.isArray(g.related_gap_ids) ? g.related_gap_ids.map(String) : [],
      validated_by: asConfirmer(g.validated_by),
      validated_at: g.validated_at ?? null,
      validation_rationale: g.validation_rationale ?? null,
      origin_gap_id: g.origin_gap_id ?? null,
    })),
    need_gap_links: need_gap_links.map((l) => ({
      ...l,
      role: l.role as "primary" | "supporting",
    })),
    expansions: expansions as IegpState["expansions"],
    tactics: tactics.map((x) => ({
      ...x,
      type: x.type as IegpState["tactics"][0]["type"],
      status: x.status as IegpState["tactics"][0]["status"],
      review_status: (x.review_status as IegpState["tactics"][0]["review_status"]) || "accepted",
      function: x.function as ActorFunction,
      lock: asLock(x.lock),
      custom_type: readCustomType(x.custom_type),
    })),
    coverages: coverages.map((c) => ({
      ...c,
      dimensions: c.dimensions as IegpState["coverages"][0]["dimensions"],
      overall: c.overall as IegpState["coverages"][0]["overall"],
      overall_lock: asLock(c.overall_lock),
      stale: Boolean(c.stale),
      needs_review: Boolean(c.needs_review),
    })),
    mapping_suggestions: mapping_suggestions.map((m) => ({
      gap_id: m.gap_id,
      tactic_id: m.tactic_id,
      status: m.status as IegpState["mapping_suggestions"][0]["status"],
      lock: asLock(m.lock),
    })),
    residual_gap_suggestions: residual_gap_suggestions.map((m) => ({
      parent_gap_id: m.parent_gap_id,
      statement: m.statement,
      reasons: m.reasons as string[],
      status: m.status as IegpState["residual_gap_suggestions"][0]["status"],
      lock: asLock(m.lock),
    })),
    residuals: residuals.map((r) => ({
      ...r,
      domain: r.domain as IegpState["residuals"][0]["domain"],
      review_status: (r.review_status as IegpState["residuals"][0]["review_status"]) || "candidate",
      created_gap_id: r.created_gap_id ?? null,
      lock: asLock(r.lock),
    })),
    audit: audit.map((a) => ({
      ...a,
      actor_function: a.actor_function as ActorFunction,
    })),
    gold_needs: gold_needs,
    gold_coverages: gold_coverages.map((g) => ({
      ...g,
      overall: g.overall as IegpState["gold_coverages"][0]["overall"],
    })),
    gap_versions: gap_versions.map((row) => ({
      ...row,
      status: row.status as IegpState["gaps"][0]["status"],
      domain: row.domain as IegpState["gaps"][0]["domain"],
      event: row.event as IegpState["gap_versions"][0]["event"],
      actor_function: row.actor_function as ActorFunction,
      snapshot: (row.snapshot as GapVersionSnapshot | null) ?? null,
    })),
    breakout_groups: breakout_groups.map((row) => ({
      ...row,
      actor_function: row.actor_function as ActorFunction,
    })),
    breakout_group_gaps: breakout_group_gaps,
    gap_suggestions: gap_suggestions.map((row) => ({
      ...row,
      domain: row.domain as IegpState["gaps"][0]["domain"],
      status: row.status as IegpState["gap_suggestions"][0]["status"],
      extra_sources: Array.isArray(row.extra_sources)
        ? (row.extra_sources as IegpState["gap_suggestions"][0]["extra_sources"])
        : [],
    })),
  };
}

/**
 * Replaces every IEGP row in the current workspace with `state`, in one
 * transaction (KAN-15): a failure part-way leaves the old contents in place.
 */
export async function persistState(state: IegpState) {
  await ensureSchema();
  await withWorkspaceTransaction(async () => {
    await wipeIegp();
    // A new plan numbers its gaps from 001 again; ids (GAP-NNN, NEED-NNN, …) are never reissued.
    await db().execute(sql`DELETE FROM id_counters WHERE key = 'gap_number'`);
    const d = db();
    await d.insert(t.assets).values(state.asset);
    if (state.objectives.length) await d.insert(t.objectives).values(state.objectives);
    if (state.source_comparisons?.length) await d.insert(t.sourceComparisons).values(state.source_comparisons.map(record => ({ source_id: record.source_id, version: record.version, record })));
    if (state.source_reviews?.length) await d.insert(t.sourceReviews).values(state.source_reviews.map(record => ({ id: record.id, version: record.version, record })));
    if (state.sources.length) {
      await d.insert(t.sources).values(state.sources);
    }
    if (state.blocks.length) await d.insert(t.sourceBlocks).values(state.blocks);
    if (state.needs.length) {
      await d.insert(t.needs).values(
        state.needs.map((n) => {
          const { status_lock, ...rest } = n;
          return { ...rest, lock: status_lock };
        }),
      );
    }
    if (state.gaps.length) {
      await d.insert(t.gaps).values(
        state.gaps.map((g) => {
          const { status_lock, ...rest } = g;
          return {
            ...rest,
            lock: status_lock,
            computed_status: g.computed_status ?? null,
            status_override: g.status_override ?? null,
            retired: g.retired ?? false,
            human_validated: g.human_validated ?? false,
            parked_at: g.parked_at ?? null,
            parked_reason: g.parked_reason ?? null,
          };
        }),
      );
    }
    if (state.need_gap_links.length) await d.insert(t.needGapLinks).values(state.need_gap_links);
    if (state.tactics.length) await d.insert(t.tactics).values(state.tactics);
    if (state.expansions?.length) await d.insert(t.tacticExpansions).values(state.expansions);
    if (state.coverages.length) await d.insert(t.coverages).values(state.coverages);
    if (state.mapping_suggestions.length) {
      await d.insert(t.mappingSuggestions).values(state.mapping_suggestions);
    }
    if (state.residual_gap_suggestions.length) {
      await d.insert(t.residualGapSuggestions).values(state.residual_gap_suggestions);
    }
    if (state.residuals.length) await d.insert(t.residuals).values(state.residuals);
    // History is kept across resets (wipeIegp leaves it), so a seed row already there stays as it was.
    if (state.audit.length) await d.insert(t.audit).values(state.audit).onConflictDoNothing();
    if (state.gold_needs.length) await d.insert(t.goldNeeds).values(state.gold_needs);
    if (state.gold_coverages.length) await d.insert(t.goldCoverages).values(state.gold_coverages);
    if (state.gap_versions.length) await d.insert(t.gapVersions).values(state.gap_versions).onConflictDoNothing();
    if (state.breakout_groups.length) await d.insert(t.breakoutGroups).values(state.breakout_groups);
    if (state.breakout_group_gaps.length) {
      await d.insert(t.breakoutGroupGaps).values(state.breakout_group_gaps);
    }
    if (state.gap_suggestions?.length) await d.insert(t.gapSuggestions).values(state.gap_suggestions);
  });
}

/**
 * What a workspace's contents can be replaced with:
 * - `blank`: an empty asset and nothing else (a new workspace's default);
 * - `demo`: the full Velmara demo from seed.ts (sources, gaps, tactics, plan);
 * - `demo_setup`: the Velmara demo's asset and objectives only, setup not done
 *   (what the stage tests start from).
 */
export type WorkspaceContents = "blank" | "demo" | "demo_setup" | "client_demo";

export function buildWorkspaceContents(contents: WorkspaceContents): IegpState {
  if (contents === "demo") return buildSeed();
  if (contents === "demo_setup") return buildDemoSetupWorkspace();
  if (contents === "client_demo") return buildClientDemoWorkspace();
  return buildBlankWorkspace();
}

/** Replaces every IEGP row in the current workspace with `contents`. */
export async function replaceWorkspaceContents(
  contents: WorkspaceContents,
  actor: { name: string; function: ActorFunction } = { name: "System", function: "evidence_lead" },
) {
  const state = buildWorkspaceContents(contents);
  await persistState(state);
  // KAN-89: the reset goes in the workspace's history, which it no longer erases.
  await appendAuditOn(
    db(),
    actor.name,
    actor.function,
    "plan",
    state.asset.id,
    WORKSPACE_RESET_ACTION,
    contents === "blank"
      ? "Reset the workspace to blank."
      : contents === "demo"
        ? "Loaded the demo data."
        : contents === "client_demo"
          ? "Reset the client demo."
          : "Loaded the demo setup.",
  );
  return loadState();
}

/** Empties the workspace: no asset details, objectives, sources, gaps or tactics. */
export function resetBlank() {
  return replaceWorkspaceContents("blank");
}

/** Loads the full Velmara demo (seed.ts). */
export function resetDemo() {
  return replaceWorkspaceContents("demo");
}

/** Loads the Velmara demo's asset and objectives only (test fixture). */
export function resetDemoSetup() {
  return replaceWorkspaceContents("demo_setup");
}

function now() {
  return new Date().toISOString();
}

/** Allocate the next safe legacy numeric ID without interpreting canonical timestamp IDs. */
export function nextId(prefix: string, existing: string[]): string {
  const suffixes = existing.filter(id => id.startsWith(`${prefix}-`))
    .map(id => id.slice(prefix.length + 1))
    .filter(suffix => /^\d+$/.test(suffix))
    .map(Number).filter(n => Number.isSafeInteger(n) && n >= 0);
  const used = new Set(suffixes);
  const maximum = suffixes.reduce((max, value) => Math.max(max, value), 0);
  let next = maximum < Number.MAX_SAFE_INTEGER ? maximum + 1 : 1;
  while (used.has(next)) next += 1;
  return `${prefix}-${String(next).padStart(3, "0")}`;
}

/**
 * The next `PREFIX-NNN` id, never one this workspace handed out before (KAN-15):
 * a counter row per prefix only moves up, so an id freed by a delete or a reset
 * is not reissued, and two concurrent writers cannot get the same one (the
 * upsert locks the row). `existing` only lifts the counter past ids that were
 * written without it (seeds, imports).
 */
export async function allocateId(
  prefix: string,
  existing: string[],
  transaction?: Pick<ReturnType<typeof db>, "execute">,
): Promise<string> {
  const floor = Number(nextId(prefix, existing).slice(prefix.length + 1));
  const next = await allocateNumber(`id:${prefix}`, floor, transaction);
  return `${prefix}-${String(next).padStart(3, "0")}`;
}

/** Atomically takes the next number of the `key` counter, at least `floor`. */
export async function allocateNumber(
  key: string,
  floor: number,
  transaction?: Pick<ReturnType<typeof db>, "execute">,
): Promise<number> {
  const rows = (await (transaction ?? db()).execute(sql`
    INSERT INTO id_counters (key, last) VALUES (${key}, ${floor})
    ON CONFLICT (key) DO UPDATE SET last = GREATEST(id_counters.last + 1, EXCLUDED.last)
    RETURNING last`)) as unknown as { last: string | number }[];
  return Number(rows[0]!.last);
}

/**
 * Wraps a multi-row write so it runs in one transaction (KAN-15): every row it
 * writes lands, or none does. Inside a caller's transaction it is a savepoint.
 */
function atomic<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => withWorkspaceTransaction(() => fn(...args));
}

type StoreTransaction = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

const PLAN_ENTRY_SOURCE_ID = "SRC-PLAN-ENTRY";

async function ensurePlanEntrySource(transaction?: StoreTransaction): Promise<string> {
  const state = transaction ? await readState(transaction) : await loadState();
  if (state.sources.some((s) => s.id === PLAN_ENTRY_SOURCE_ID)) return PLAN_ENTRY_SOURCE_ID;
  await (transaction ?? db()).insert(t.sources).values({
    id: PLAN_ENTRY_SOURCE_ID,
    filename: "gaps-entry.txt",
    title: "Recorded on Gaps",
    source_type: "other_internal",
    stakeholder_function: "evidence_lead",
    ingested_at: now(),
    full_text: "Gaps created or repaired on the Gaps workbench without an ingest source.",
  });
  return PLAN_ENTRY_SOURCE_ID;
}

async function copyNeedGapLinks(fromGapId: string, toGapId: string, transaction?: StoreTransaction) {
  const state = transaction ? await readState(transaction) : await loadState();
  const links = state.need_gap_links.filter((l) => l.gap_id === fromGapId);
  for (const link of links) {
    await (transaction ?? db())
      .insert(t.needGapLinks)
      .values({ need_id: link.need_id, gap_id: toGapId, role: link.role })
      .onConflictDoNothing();
  }
}

async function linkNeedOntoGap(
  needId: string,
  gapId: string,
  role: "primary" | "supporting",
  transaction?: StoreTransaction,
) {
  await (transaction ?? db())
    .insert(t.needGapLinks)
    .values({ need_id: needId, gap_id: gapId, role })
    .onConflictDoNothing();
}

async function insertLiveOpenGap(args: {
  name: string;
  statement: string;
  domain: EvidenceDomain;
  objectiveId: string;
}): Promise<string> {
  const live = await loadState();
  const gapId = await allocateId(
    "GAP",
    live.gaps.map((g) => g.id),
  );
  await db().insert(t.gaps).values({
    id: gapId,
    name: args.name,
    statement: args.statement,
    domain: args.domain,
    objective_id: args.objectiveId,
    status: "validated_open",
    exclusion_reason: null,
    exclusion_note: null,
    lock: unlocked(),
    parent_gap_id: null,
    computed_status: "validated_open",
    status_override: null,
    retired: false,
    human_validated: false,
    parked_at: null,
    parked_reason: null,
  });
  return gapId;
}

/** Where a need came from (KAN-97): the S2 run, its candidate row and the source block. */
export type { NeedProvenance } from "./types";

async function insertNeedForGap(args: {
  gapId: string;
  sourceId: string;
  statement: string;
  sourceQuote: string;
  role: "primary" | "supporting";
  actor_function: ActorFunction;
  provenance?: NeedProvenance;
}, transaction?: StoreTransaction) {
  const state = transaction ? await readState(transaction) : await loadState();
  const gap = state.gaps.find((g) => g.id === args.gapId);
  // Linked to the first objective once setup has named one; a blank plan has none yet.
  const obj = state.objectives[0];
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const statement = args.statement.trim();
  if (!statement) return;
  const needId = await allocateId(
    "NEED",
    state.needs.map((n) => n.id),
    transaction,
  );
  await insertNeedRow({
    id: needId,
    statement,
    source_quote: args.sourceQuote,
    domain: gap.domain,
    stakeholder: args.actor_function,
    source_id: args.sourceId,
    objective: obj,
    geography: state.asset.geography,
    provenance: args.provenance,
  }, transaction);
  await linkNeedOntoGap(needId, args.gapId, args.role, transaction);
}

/**
 * A need row records a sourced statement. PICO fields and confidence stay empty
 * until a model or a human fills them: nothing is invented here.
 */
async function insertNeedRow(args: {
  id: string;
  statement: string;
  source_quote: string;
  domain: EvidenceDomain;
  stakeholder: ActorFunction;
  source_id: string;
  /** Undefined in a plan with no objectives yet: the need is stored unlinked. */
  objective: IegpState["objectives"][0] | undefined;
  geography: string;
  provenance?: NeedProvenance;
}, transaction?: StoreTransaction) {
  await (transaction ?? db()).insert(t.needs).values({
    id: args.id,
    statement: args.statement,
    domain: args.domain,
    stakeholder: args.stakeholder,
    objective_id: args.objective?.id ?? "",
    decision_supported: args.objective?.key_decision ?? "",
    geography: args.geography,
    population: "",
    intervention: "",
    comparator: "",
    outcome: "",
    timing: "",
    source_id: args.source_id,
    // The whole quote is kept (KAN-97); screens shorten it for display.
    source_quote: args.provenance?.source_context ? args.source_quote.trim() : args.source_quote.trim() || args.statement,
    confidence: null,
    status: "candidate",
    lock: unlocked(),
    run_id: args.provenance?.run_id ?? null,
    candidate_row_id: args.provenance?.candidate_row_id ?? null,
    block_id: args.provenance?.block_id ?? null,
    source_context: args.provenance?.source_context ?? null,
  });
}

/** Repair a gap’s constituent need, reusing the supplied transaction when composing a split. */
export async function ensureGapHasConstituentNeed(gapId: string, transaction?: StoreTransaction) {
  let state = transaction ? await readState(transaction) : await loadState();
  const gap = state.gaps.find((g) => g.id === gapId);
  if (!gap) return;
  if (state.need_gap_links.some((l) => l.gap_id === gapId)) return;
  if (gap.parent_gap_id) {
    await ensureGapHasConstituentNeed(gap.parent_gap_id, transaction);
    await copyNeedGapLinks(gap.parent_gap_id, gapId, transaction);
    state = transaction ? await readState(transaction) : await loadState();
    if (state.need_gap_links.some((l) => l.gap_id === gapId)) return;
  }
  // No similarity lookup: an existing need joins a gap only through an explicit
  // link (lockNeed with gap_id). Otherwise the gap's own statement is its need.
  const sourceId = await ensurePlanEntrySource(transaction);
  const actor = (gap.status_lock.actor_function as ActorFunction | null) || "evidence_lead";
  await insertNeedForGap({
    gapId,
    sourceId,
    statement: gap.statement,
    sourceQuote: gap.statement,
    role: "primary",
    actor_function: actor,
  }, transaction);
}

/**
 * Gives every live gap without a need its constituent need. Writes never leave a
 * gap needless (a gap's last need cannot be unlinked or moved, new gaps get one);
 * this repairs older data once per schema per process, never on every page
 * render (KAN-14).
 */
export async function ensureAllLiveGapsHaveNeeds() {
  const state = await loadState();
  // A gap that already has a need is skipped here, not after a fresh loadState of its own.
  const linked = new Set(state.need_gap_links.map((link) => link.gap_id));
  for (const gap of state.gaps.filter(isLiveGap)) {
    if (linked.has(gap.id)) continue;
    await ensureGapHasConstituentNeed(gap.id);
  }
}

/** Persist an audit event and return its identity for decision capture deduplication. */
export async function appendAudit(
  actor_name: string, actor_function: ActorFunction, entity_type: string,
  entity_id: string, action: string, detail: string, transaction?: StoreTransaction,
) {
  return appendAuditOn(transaction ?? db(), actor_name, actor_function, entity_type, entity_id, action, detail);
}

/**
 * Plan actions whose platform-log copy is written elsewhere, with its own
 * category (a reset or demo load is a workspace event, KAN-89).
 */
const NOT_MIRRORED = new Set([WORKSPACE_RESET_ACTION]);

/**
 * One row in the workspace's audit trail, attributed to the signed-in principal,
 * their role and the request (KAN-90), and mirrored to the platform audit log
 * (category plan) on the same connection or transaction, so the two commit together.
 */
async function appendAuditOn(
  d: Pick<ReturnType<typeof db>, "insert" | "execute">,
  actor_name: string,
  actor_function: ActorFunction,
  entity_type: string,
  entity_id: string,
  action: string,
  detail: string,
) {
  const id = `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const who = await currentAttribution();
  await d.insert(t.audit).values({
    id,
    at: now(),
    actor_name,
    actor_function,
    entity_type,
    entity_id,
    action,
    detail,
    actor_principal: who.principal,
    actor_role: who.role,
    request_id: who.request_id,
  });
  if (!NOT_MIRRORED.has(action)) {
    await recordAuditVia(d, {
      category: "plan",
      action: `${entity_type}.${action}`,
      entity_type,
      entity_id,
      rationale: detail,
      actor: attributedActor(who, actor_name),
      workspace_id: who.workspace_id,
      meta: { source: "plan_audit", plan_audit_id: id, actor_function },
    });
  }
  return id;
}

export function makeLock(
  name: string,
  fn: ActorFunction,
  note?: string,
): Lock {
  return {
    locked: true,
    actor_name: name,
    actor_function: fn,
    locked_at: now(),
    note: note ?? null,
  };
}

export const lockNeed = atomic(async function lockNeed(args: {
  need_id: string;
  status: "accepted" | "rejected";
  gap_id?: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const assessmentGapIds = await lockAssessmentOwners({ need_ids: [args.need_id], gap_ids: args.gap_id ? [args.gap_id] : [] });
  const state = await loadState();
  const need = state.needs.find((n) => n.id === args.need_id);
  if (!need) throw new TrustedApplicationError("Need not found", "not_found", 404);
  const lk = makeLock(args.actor_name, args.actor_function, args.note);
  await db()
    .update(t.needs)
    .set({ status: args.status, lock: lk })
    .where(eq(t.needs.id, args.need_id));
  if (args.status === "accepted" && args.gap_id) {
    await db()
      .insert(t.needGapLinks)
      .values({ need_id: args.need_id, gap_id: args.gap_id, role: "supporting" })
      .onConflictDoNothing();
  }
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "need",
    args.need_id,
    "lock_status",
    `${need.status} → ${args.status}`,
  );
  const rationale = args.note?.trim() ?? "";
  if (rationale.length >= 3) {
    await recordEdit({
      stage: "S2",
      entity_type: "need",
      entity_id: args.need_id,
      field: "status",
      action: args.status === "accepted" ? "accept" : "reject",
      before: need.status,
      after: args.gap_id ? `${args.status} → ${args.gap_id}` : args.status,
      rationale,
      actor: { name: args.actor_name, function: args.actor_function },
    });
  }
  await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: `Supporting need acceptance or membership changed.`, actor_name: args.actor_name, actor_function: args.actor_function });
});

type FieldChange = { field: string; before: string | null; after: string | null };

/** Files one edit record per changed field, each with its before and after value. */
async function recordFieldEdits(args: {
  stage: "S2" | "S3" | "S6";
  entity_type: string;
  entity_id: string;
  changes: FieldChange[];
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  for (const change of args.changes) {
    await recordEdit({
      stage: args.stage,
      entity_type: args.entity_type,
      entity_id: args.entity_id,
      field: change.field,
      action: "edit",
      before: change.before,
      after: change.after,
      rationale: args.rationale,
      actor: { name: args.actor_name, function: args.actor_function },
    });
  }
}

/** Compares a draft with the stored row; only fields the draft names and changes are returned. */
function diffFields(
  row: object,
  draft: Record<string, string | null | undefined>,
): FieldChange[] {
  const stored = row as Record<string, unknown>;
  const out: FieldChange[] = [];
  for (const [field, value] of Object.entries(draft)) {
    if (value === undefined) continue;
    const before = (stored[field] ?? null) as string | null;
    if (before === value) continue;
    out.push({ field, before, after: value });
  }
  return out;
}

/**
 * Human edit of a need's wording or its source quote. The need is locked to the
 * editor; no stage rewrites an existing need, so the edit survives every re-run.
 */
export const editNeed = atomic(async function editNeed(args: {
  need_id: string;
  statement?: string;
  source_quote?: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const rationale = requireRationale(args.rationale);
  const [citationOwner] = await db().select({ source_id: t.needs.source_id }).from(t.needs).where(eq(t.needs.id, args.need_id));
  if (!citationOwner) throw new TrustedApplicationError("Need not found", "not_found", 404);
  await lockSourceCitationOwner(citationOwner.source_id);
  const assessmentGapIds = await lockAssessmentOwners({ need_ids: [args.need_id] });
  const state = await loadState();
  const need = state.needs.find((n) => n.id === args.need_id);
  if (!need) throw new TrustedApplicationError("Need not found", "not_found", 404);
  const statement = args.statement === undefined ? undefined : args.statement.trim();
  if (statement !== undefined && !statement) throw new TrustedApplicationError("Need statement is required.");
  const quote = args.source_quote === undefined ? undefined : args.source_quote.trim();
  const changes = diffFields(need, { statement, source_quote: quote });
  const citationChanged = quote !== undefined && quote !== need.source_quote;
  const citedBlock = citationChanged && quote ? state.blocks.find(block =>
    block.source_id === need.source_id && block.text.replace(/\s+/g, " ").includes(quote.replace(/\s+/g, " "))) : undefined;
  const groundedCitation = citationChanged && (need.run_id || need.source_context)
    ? await resolveRetainedSourceQuote(need.source_id, need.block_id ?? null, quote)
    : null;
  if (changes.length === 0) throw new TrustedApplicationError("Nothing changed.");
  await db()
    .update(t.needs)
    .set({
      ...(statement !== undefined ? { statement } : {}),
      ...(quote !== undefined ? { source_quote: quote } : {}),
      ...(citationChanged ? { source_basis_text: null, observed_block_ids: null, block_id: citedBlock?.id ?? null } : {}),
      ...(groundedCitation ?? {}),
      lock: makeLock(args.actor_name, args.actor_function, rationale),
    })
    .where(eq(t.needs.id, args.need_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "need",
    args.need_id,
    "edit",
    `${changes.map((c) => c.field).join(", ")}: ${rationale}`,
  );
  await recordFieldEdits({
    stage: "S2",
    entity_type: "need",
    entity_id: args.need_id,
    changes,
    rationale,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
  });
  await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: `Supporting need changed: ${changes.map(c => c.field).join(", ")}.`, actor_name: args.actor_name, actor_function: args.actor_function });
});

/**
 * A need a person records by hand onto a gap (e.g. from a meeting no source file
 * covers). It is accepted and locked to them, with the plan-entry source unless
 * they name an ingested one.
 */
export const createNeed = atomic(async function createNeed(args: {
  gap_id: string;
  statement: string;
  source_quote?: string;
  source_id?: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<string> {
  const rationale = requireRationale(args.rationale);
  const statement = args.statement.trim();
  if (!statement) throw new TrustedApplicationError("Need statement is required.");
  const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [args.gap_id] });
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap || gap.retired) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const sourceId =
    args.source_id && state.sources.some((s) => s.id === args.source_id)
      ? args.source_id
      : await ensurePlanEntrySource();
  const hasPrimary = state.need_gap_links.some((l) => l.gap_id === gap.id && l.role === "primary");
  const before = new Set(state.needs.map((n) => n.id));
  await insertNeedForGap({
    gapId: gap.id,
    sourceId,
    statement,
    sourceQuote: args.source_quote?.trim() || statement,
    role: hasPrimary ? "supporting" : "primary",
    actor_function: args.actor_function,
  });
  const created = (await loadState()).needs.find((n) => !before.has(n.id));
  if (!created) throw new TrustedApplicationError("The need was not saved.");
  await db()
    .update(t.needs)
    .set({ status: "accepted", lock: makeLock(args.actor_name, args.actor_function, rationale) })
    .where(eq(t.needs.id, created.id));
  await appendAudit(args.actor_name, args.actor_function, "need", created.id, "create", `${gap.id}: ${rationale}`);
  await recordEdit({
    stage: "S2",
    entity_type: "need",
    entity_id: created.id,
    field: "created",
    action: "add",
    before: null,
    after: `${gap.id}: ${statement}`,
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
  });
  await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: `Supporting need added to this gap.`, actor_name: args.actor_name, actor_function: args.actor_function });
  return created.id;
});

/** Removes one need → gap link; the old gap's primary passes to its next need. */
async function dropNeedLink(state: IegpState, need_id: string, gap_id: string) {
  const link = state.need_gap_links.find((l) => l.need_id === need_id && l.gap_id === gap_id);
  if (!link) throw new Error(`${need_id} is not linked to ${gap_id}.`);
  const gap = state.gaps.find((g) => g.id === gap_id);
  const others = state.need_gap_links.filter((l) => l.gap_id === gap_id && l.need_id !== need_id);
  if (gap && isLiveGap(gap) && others.length === 0) {
    throw new Error(
      "This is the gap's only need. Link or move another need onto it first, or park or exclude the gap.",
    );
  }
  await db()
    .delete(t.needGapLinks)
    .where(and(eq(t.needGapLinks.need_id, need_id), eq(t.needGapLinks.gap_id, gap_id)));
  if (link.role === "primary" && others.length > 0 && !others.some((l) => l.role === "primary")) {
    await db()
      .update(t.needGapLinks)
      .set({ role: "primary" })
      .where(and(eq(t.needGapLinks.need_id, others[0]!.need_id), eq(t.needGapLinks.gap_id, gap_id)));
  }
}

export const unlinkNeedFromGap = atomic(async function unlinkNeedFromGap(args: {
  need_id: string;
  gap_id: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const rationale = requireRationale(args.rationale);
  const assessmentGapIds = await lockAssessmentOwners({ need_ids: [args.need_id], gap_ids: [args.gap_id] });
  const state = await loadState();
  const need = state.needs.find((n) => n.id === args.need_id);
  if (!need) throw new TrustedApplicationError("Need not found", "not_found", 404);
  await dropNeedLink(state, args.need_id, args.gap_id);
  await db()
    .update(t.needs)
    .set({ lock: makeLock(args.actor_name, args.actor_function, rationale) })
    .where(eq(t.needs.id, args.need_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "need",
    args.need_id,
    "unlink",
    `${args.need_id} ✕ ${args.gap_id}: ${rationale}`,
  );
  await recordEdit({
    stage: "S2",
    entity_type: "need",
    entity_id: args.need_id,
    field: "gap_link",
    action: "edit",
    before: args.gap_id,
    after: null,
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
  });
  await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: `Supporting need unlinked from this gap.`, actor_name: args.actor_name, actor_function: args.actor_function });
});

/**
 * Moves a need from one gap onto another, or onto a new gap made from the need.
 * This is how a person corrects an S2 merge: the judge joined a need onto the
 * wrong gap, or merged two different questions. Later S2 runs only add needs;
 * they never re-link an existing one, so the move survives every re-run.
 */
export const moveNeedToGap = atomic(async function moveNeedToGap(args: {
  need_id: string;
  from_gap_id: string;
  /** Leave empty and set `new_gap` to split the need out as its own gap. */
  to_gap_id?: string;
  new_gap?: boolean;
  new_gap_name?: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<string> {
  const rationale = requireRationale(args.rationale);
  const assessmentGapIds = await lockAssessmentOwners({ need_ids: [args.need_id], gap_ids: [args.from_gap_id, ...(args.to_gap_id ? [args.to_gap_id] : [])] });
  const state = await loadState();
  const need = state.needs.find((n) => n.id === args.need_id);
  if (!need) throw new TrustedApplicationError("Need not found", "not_found", 404);
  const toId = args.to_gap_id?.trim() || "";
  if (!toId && !args.new_gap) throw new TrustedApplicationError("Choose the gap to move this need onto.");
  if (toId === args.from_gap_id) throw new TrustedApplicationError("The need is already on that gap.");
  if (toId) {
    const target = state.gaps.find((g) => g.id === toId);
    if (!target || target.retired) throw new TrustedApplicationError("Target gap not found", "not_found", 404);
  }
  await dropNeedLink(state, args.need_id, args.from_gap_id);
  let targetId = toId;
  if (!targetId) {
    targetId = await createGap({
      name: args.new_gap_name?.trim() || undefined,
      statement: need.statement,
      domain: need.domain,
      need_id: need.id,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: rationale,
    });
  } else {
    const hasPrimary = state.need_gap_links.some((l) => l.gap_id === targetId && l.role === "primary");
    await linkNeedOntoGap(args.need_id, targetId, hasPrimary ? "supporting" : "primary");
  }
  await db()
    .update(t.needs)
    .set({ lock: makeLock(args.actor_name, args.actor_function, rationale) })
    .where(eq(t.needs.id, args.need_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "need",
    args.need_id,
    "move",
    `${args.from_gap_id} → ${targetId}: ${rationale}`,
  );
  await recordEdit({
    stage: "S2",
    entity_type: "need",
    entity_id: args.need_id,
    field: "gap_link",
    action: "edit",
    before: args.from_gap_id,
    after: targetId,
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
  });
  await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: `Supporting need moved; requirement ownership changed.`, actor_name: args.actor_name, actor_function: args.actor_function });
  return targetId;
});

function childParents(state: IegpState): Set<string> {
  return new Set(
    state.gaps.map((g) => g.parent_gap_id).filter((id): id is string => Boolean(id)),
  );
}

/** Identify stored computations still explained by the earlier treatment of rejected evidence. */
function gapsCountingRejectedEvidence(state: IegpState): string[] {
  const rejected = new Set(state.tactics.filter(tactic => tactic.review_status === "rejected").map(tactic => tactic.id));
  if (rejected.size === 0) return [];
  const affected = new Set(state.coverages.filter(row => rejected.has(row.tactic_id)).map(row => row.gap_id));
  if (affected.size === 0) return [];

  const coveragesByGap = Map.groupBy(state.coverages.filter(row => affected.has(row.gap_id)), row => row.gap_id);
  const previousTactics = state.tactics.map(tactic => rejected.has(tactic.id)
    ? { ...tactic, review_status: "accepted" as const }
    : tactic);
  const children = childParents(state);
  return state.gaps.filter(gap => {
    if (!affected.has(gap.id) || gap.retired || gap.status === "candidate" || gap.status === "excluded") return false;
    const coverages = coveragesByGap.get(gap.id) ?? [];
    const scope = { hasAcceptedChild: children.has(gap.id), expansions: state.expansions };
    const stored = gap.computed_status ?? gap.status;
    return stored !== computeGapStatus(coverages, state.tactics, scope)
      && stored === computeGapStatus(coverages, previousTactics, scope);
  }).map(gap => gap.id);
}

/** Reconcile old tactic rejections using the same locks and status updates as new reviews. */
async function repairRejectedTacticCoverage(state: IegpState): Promise<boolean> {
  const gapIds = new Set(gapsCountingRejectedEvidence(state));
  if (gapIds.size === 0) return false;
  const rejected = new Set(state.tactics.filter(tactic => tactic.review_status === "rejected").map(tactic => tactic.id));
  const tacticIds = state.coverages.filter(row => gapIds.has(row.gap_id) && rejected.has(row.tactic_id)).map(row => row.tactic_id);
  await withWorkspaceTransaction(async () => {
    const locked = new Set(await lockAssessmentOwners({ tactic_ids: tacticIds }));
    const pending = gapsCountingRejectedEvidence(await readState()).filter(id => gapIds.has(id) && locked.has(id));
    if (pending.length > 0) await syncComputedGapStatuses(pending);
  });
  return true;
}

/**
 * An Addressed gap has no leftover, so a pending leftover row is closed. A
 * Partial gap gets no drafted leftover here: leftovers come from S6 (the model,
 * on demand) or a human.
 */
async function applyMappedStatusSideEffects(args: {
  gap_id: string;
  status: MappedGapStatus;
  actor_name: string;
  actor_function: ActorFunction;
}, transaction?: Pick<ReturnType<typeof db>, "select" | "update" | "insert">) {
  if (args.status === "validated_addressed") {
    const after = transaction ? await readState(transaction) : await loadState();
    const existing = after.residual_gap_suggestions.find((row) => row.parent_gap_id === args.gap_id);
    if (existing?.status === "candidate") {
      await upsertResidualGapSuggestion({
        parent_gap_id: args.gap_id,
        statement: existing.statement,
        reasons: existing.reasons,
        status: "rejected",
        actor_name: args.actor_name,
        actor_function: args.actor_function,
        note: "Addressed. No residual.",
      }, transaction);
    }
  }
}

/**
 * A gap a person validated and whose lock still stands. The engine may not take
 * its status or its validation away; a disagreeing computation is flagged stale
 * for that person to review.
 */
function humanHeldStatus(gap: IegpState["gaps"][0]): MappedGapStatus | null {
  if (!gap.human_validated || !gap.status_lock.locked) return null;
  return gap.status === "validated_open" || gap.status === "validated_addressed" ? gap.status : null;
}

/**
 * Recomputes Open / Partial / Addressed from coverage. `human` marks a change a
 * person just made (their coverage or mapping edit): the new computation then
 * applies. Otherwise (a model run, an ingest) a human override or a
 * human-validated status is kept and only flagged stale when it disagrees.
 */
export async function syncComputedGapStatuses(gapIds?: string | readonly string[], opts?: { human?: boolean }, transaction?: Pick<ReturnType<typeof db>, "select" | "update" | "insert" | "execute">) {
  const d = transaction ?? db();
  const state = transaction ? await readState(transaction) : await loadState();
  const children = childParents(state);
  const selected = typeof gapIds === "string" ? new Set([gapIds]) : new Set(gapIds);
  const gaps = gapIds === undefined ? state.gaps : state.gaps.filter((g) => selected.has(g.id));
  for (const gap of gaps) {
    if (gap.status === "candidate" || gap.status === "excluded" || gap.retired) {
      if (gap.computed_status !== null) {
        await d.update(t.gaps).set({ computed_status: null }).where(eq(t.gaps.id, gap.id));
      }
      continue;
    }
    const coverages = state.coverages.filter((c) => c.gap_id === gap.id);
    const computed = computeGapStatus(coverages, state.tactics, {
      hasAcceptedChild: children.has(gap.id),
      expansions: state.expansions,
    });
    const override = gap.status_override;
    if (override) {
      const stale = override.status !== computed;
      await d
        .update(t.gaps)
        .set({
          computed_status: computed,
          status: override.status,
          status_override: { ...override, stale },
        })
        .where(eq(t.gaps.id, gap.id));
      if (stale && !override.stale) {
        await appendAuditOn(d,
          "Engine",
          "evidence_lead",
          "gap",
          gap.id,
          "status_override_stale",
          `Override ${override.status} disagrees with computed ${computed}${relationshipReason() ? `: ${relationshipReason()}` : ""}`,
        );
      }
      continue;
    }
    const held = opts?.human ? null : humanHeldStatus(gap);
    if (held && held !== computed) {
      const lock = gap.status_lock;
      const kept: GapStatusOverride = {
        status: held,
        from: held,
        to: held,
        reason: lock.note?.trim() || `Validated ${held} by a person; kept after a coverage change.`,
        actor_name: lock.actor_name ?? "Human",
        actor_function: lock.actor_function ?? "evidence_lead",
        at: lock.locked_at ?? now(),
        stale: true,
      };
      await d
        .update(t.gaps)
        .set({ computed_status: computed, status_override: kept })
        .where(eq(t.gaps.id, gap.id));
      await appendAuditOn(d,
        "Engine",
        "evidence_lead",
        "gap",
        gap.id,
        "status_override_stale",
        `Human-validated ${held} kept; engine now computes ${computed}${relationshipReason() ? `: ${relationshipReason()}` : ""}`,
      );
      continue;
    }
    if (gap.status === computed && gap.computed_status !== computed) {
      // Same status, newly recorded computation: nothing a person decided changes.
      await d.update(t.gaps).set({ computed_status: computed }).where(eq(t.gaps.id, gap.id));
      continue;
    }
    if (gap.status !== computed) {
      await d
        .update(t.gaps)
        .set({
          status: computed,
          computed_status: computed,
          lock: unlocked(),
          status_override: null,
          human_validated: false,
          // The status a person confirmed no longer holds (KAN-97).
          ...NOT_CONFIRMED,
        })
        .where(eq(t.gaps.id, gap.id));
      await appendAuditOn(d,
        "Engine",
        "evidence_lead",
        "gap",
        gap.id,
        "compute_status",
        `${gap.status} → ${computed}${relationshipReason() ? `: ${relationshipReason()}` : ""}`,
      );
      await applyMappedStatusSideEffects({
        gap_id: gap.id,
        status: computed,
        actor_name: "Engine",
        actor_function: "evidence_lead",
      }, transaction);
    }
  }
}

export async function lockGapStatus(args: {
  gap_id: string;
  status: IegpState["gaps"][0]["status"];
  exclusion_reason?: IegpState["gaps"][0]["exclusion_reason"];
  exclusion_note?: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (args.status === "validated_partial") {
    throw new TrustedApplicationError("Partially Addressed cannot stay. Split or rewrite the gap instead.");
  }
  if (displayedGapStatus(gap) === "validated_partial" && args.status !== "excluded") {
    throw new TrustedApplicationError("Partially Addressed cannot stay. Split or rewrite the gap instead.");
  }
  if (args.status === "validated_addressed") {
    const cov = state.coverages.filter((c) => c.gap_id === args.gap_id);
    const computed = computeGapStatus(cov, state.tactics, {
      hasAcceptedChild: childParents(state).has(gap.id),
      expansions: state.expansions,
    });
    if (computed !== "validated_addressed" && !args.note) {
      throw new Error(
        "A reason is required to override computed gap status. Cannot lock Addressed unless coverage is Full.",
      );
    }
  }
  const lk = makeLock(args.actor_name, args.actor_function, args.note);
  // Partial was already rejected above, so only Open and Addressed remain mapped.
  const mapped = args.status === "validated_open" || args.status === "validated_addressed";
  const wasMapped =
    gap.status === "validated_open" ||
    gap.status === "validated_partial" ||
    gap.status === "validated_addressed";
  const asOverride = Boolean(wasMapped && mapped && args.note?.trim());
  const override = asOverride
    ? {
        status: args.status as MappedGapStatus,
        from: gap.status,
        to: args.status as MappedGapStatus,
        reason: args.note!.trim(),
        actor_name: args.actor_name,
        actor_function: args.actor_function,
        at: now(),
        stale: false,
      }
    : mapped
      ? gap.status_override
      : null;
  await db()
    .update(t.gaps)
    .set({
      status: args.status,
      exclusion_reason: args.exclusion_reason ?? null,
      exclusion_note: args.exclusion_note ?? null,
      lock: lk,
      computed_status: mapped ? (gap.computed_status ?? args.status) : null,
      status_override: override,
      ...(args.status === "excluded" ? { parked_at: null, parked_reason: null } : {}),
    })
    .where(eq(t.gaps.id, args.gap_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "gap",
    args.gap_id,
    "lock_status",
    `${gap.status} → ${args.status}`,
  );
  if (mapped) {
    await syncComputedGapStatuses(args.gap_id);
  }
}

/** Apply a human override and return the gap status displayed immediately before it. */
export async function overrideGapStatus(args: {
  gap_id: string;
  status: MappedGapStatus;
  reason?: string;
  note?: string;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<GapStatus> {
  if (!inWorkspaceTransaction()) {
    await loadState();
    return withWorkspaceTransaction(() => overrideGapStatus(args));
  }
  await db().execute(sql`select id from gaps where id = ${args.gap_id ?? null} for update`);
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const previousDisplayedStatus = displayedGapStatus(gap);
  if (args.status === "validated_partial" || previousDisplayedStatus === "validated_partial") {
    throw new TrustedApplicationError("Partially Addressed cannot stay. Split or rewrite the gap instead.");
  }
  if (gap.status === "candidate" || gap.status === "excluded" || gap.retired) {
    throw new TrustedApplicationError("Only live Open or Addressed gaps can be overridden.");
  }
  const reason = requireOverrideReason(args.reason ?? args.note);
  const coverages = state.coverages.filter((c) => c.gap_id === args.gap_id);
  const computed =
    gap.computed_status ??
    computeGapStatus(coverages, state.tactics, {
      hasAcceptedChild: childParents(state).has(gap.id),
      expansions: state.expansions,
    });
  const from = gap.status;
  const override: GapStatusOverride = {
    status: args.status,
    from,
    to: args.status,
    reason,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    at: now(),
    stale: args.status !== computed,
  };
  await db()
    .update(t.gaps)
    .set({
      status: args.status,
      computed_status: computed,
      status_override: override,
      lock: makeLock(args.actor_name, args.actor_function, reason),
    })
    .where(eq(t.gaps.id, args.gap_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "gap",
    args.gap_id,
    "override_status",
    `${from} → ${args.status}: ${reason}`,
  );
  await applyMappedStatusSideEffects({
    gap_id: args.gap_id,
    status: args.status,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
  });
  return previousDisplayedStatus;
}

export async function clearGapStatusOverride(args: {
  gap_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  await db()
    .update(t.gaps)
    .set({ status_override: null, lock: unlocked() })
    .where(eq(t.gaps.id, args.gap_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "gap",
    args.gap_id,
    "clear_status_override",
    args.note || `Cleared override; engine computed ${gap.computed_status ?? "status"} applies.`,
  );
  await syncComputedGapStatuses(args.gap_id);
}

export async function parkGap(args: {
  gap_id: string;
  reason?: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (gap.retired) throw new TrustedApplicationError("A retired gap cannot be parked.");
  if (gap.status === "excluded") throw new TrustedApplicationError("An excluded gap cannot be parked.");
  if (gap.parked_at) throw new TrustedApplicationError("This gap is already parked.");
  const reason = (args.reason ?? "").trim();
  if (!reason) throw new TrustedApplicationError("A reason is required to park a gap.");
  await db()
    .update(t.gaps)
    .set({ parked_at: now(), parked_reason: reason })
    .where(eq(t.gaps.id, args.gap_id));
  await appendAudit(args.actor_name, args.actor_function, "gap", args.gap_id, "park", reason);
}

export const setGapSettings = atomic(async function setGapSettings(args: {
  gap_id: string;
  settings: string[];
  expected_settings?: unknown;
  actor_name: string;
  actor_function: ActorFunction;
  /** Reason for a changed setting; one priority still applies across settings. */
  rationale?: string | null;
}): Promise<string[]> {
  await ensureSchema();
  return withWorkspaceTransaction(async () => {
    // Join Setup's gap membership lock before taking a row lock.
    await db().execute(sql`LOCK TABLE gaps IN ROW EXCLUSIVE MODE`);
    const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [args.gap_id] });
    const state = await readState();
    const gap = state.gaps.find((g) => g.id === args.gap_id);
    if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
    if (gap.retired) throw new TrustedApplicationError("A retired gap cannot be re-tagged.");
    const settings = normalizeSettings(args.settings);
    if (!Array.isArray(args.expected_settings) || JSON.stringify(args.expected_settings) !== JSON.stringify(gap.settings)) {
      throw new TrustedApplicationError("Gap settings changed or their snapshot is missing. Your settings and reason have not been saved. Reload the latest settings and retry.");
    }
    if (JSON.stringify(settings) === JSON.stringify(gap.settings)) return settings;
    const reason = requireRationale(args.rationale);
    await db().update(t.gaps).set({ settings }).where(eq(t.gaps.id, args.gap_id));
    await recordEdit({
      stage: "S2",
      entity_type: "gap",
      entity_id: gap.id,
      field: "settings",
      action: "edit",
      before: gap.settings.join(", ") || null,
      after: settings.join(", ") || null,
      rationale: reason,
      actor: { name: args.actor_name, function: args.actor_function },
    });
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "gap",
      args.gap_id,
      "set_settings",
      settings.length ? settings.join(", ") : "No setting",
    );
    await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: "Gap settings changed.", actor_name: args.actor_name, actor_function: args.actor_function });
    return settings;
  });
});

/** The design's gap metadata (KAN-49), edited by a person and kept on the audit trail. */
export const setGapMetadata = atomic(async function setGapMetadata(args: {
  gap_id: string;
  metadata: unknown;
  expected_metadata?: unknown;
  actor_name: string;
  actor_function: ActorFunction;
  /** Reason for each changed detail; references are optional for manual edits. */
  rationale?: string | null;
}): Promise<GapMetadata> {
  await ensureSchema();
  return withWorkspaceTransaction(async () => {
    // Join Setup's gap membership lock before taking a row lock.
    await db().execute(sql`LOCK TABLE gaps IN ROW EXCLUSIVE MODE`);
    const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [args.gap_id] });
    const state = await readState();
    const gap = state.gaps.find((g) => g.id === args.gap_id);
    if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
    if (gap.retired) throw new TrustedApplicationError("A retired gap cannot be edited.");
    const metadata = normalizeGapMetadata(args.metadata);
    if (!args.expected_metadata || JSON.stringify(normalizeGapMetadata(args.expected_metadata)) !== JSON.stringify(gap.metadata)) {
      throw new TrustedApplicationError("Gap details changed or their snapshot is missing. Your values and reason have not been saved. Reload the latest details and retry.");
    }
    if (JSON.stringify(metadata) === JSON.stringify(gap.metadata)) return metadata;
    const reason = requireRationale(args.rationale);
    await db().update(t.gaps).set({ metadata }).where(eq(t.gaps.id, args.gap_id));
    // Each changed field is its own edit record, with the full before and after text.
    const fieldText = (m: GapMetadata, key: keyof GapMetadata) => {
      const value = m[key];
      return (Array.isArray(value) ? value.join(", ") : String(value ?? "")).trim() || null;
    };
    for (const key of ["stakeholders", "geography", "regional_nuances", "notes"] as const) {
      const before = fieldText(gap.metadata, key);
      const after = fieldText(metadata, key);
      if (JSON.stringify(gap.metadata[key]) === JSON.stringify(metadata[key])) continue;
      await recordEdit({
        stage: "S2",
        entity_type: "gap",
        entity_id: gap.id,
        field: `metadata.${key}`,
        action: "edit",
        before,
        after,
        rationale: reason,
        actor: { name: args.actor_name, function: args.actor_function },
      });
    }
    const summary = [
      metadata.stakeholders.length ? `Stakeholders: ${metadata.stakeholders.join(", ")}` : null,
      metadata.geography ? `Geography: ${metadata.geography}` : null,
      metadata.regional_nuances ? "Regional nuances set" : null,
      metadata.notes ? "Notes set" : null,
    ].filter(Boolean);
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "gap",
      args.gap_id,
      "set_metadata",
      summary.length ? summary.join(" · ") : "Metadata cleared",
    );
    await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: "Gap metadata changed.", actor_name: args.actor_name, actor_function: args.actor_function });
    return metadata;
  });
});

/**
 * Links a gap to one of the plan's objectives (KAN-97): the decision its evidence
 * serves. An edit record keeps the old and new objective and why.
 */
export const setGapObjective = atomic(async function setGapObjective(args: {
  gap_id: string;
  objective_id: string;
  /** Assignment reviewed when this edit was opened, including empty/unlinked. */
  expected_objective_id: string;
  /** Gap and linked context reviewed when the assignment editor opened. */
  expected_gap?: unknown;
  rationale?: string | null;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<string> {
  await ensureSchema();
  return withWorkspaceTransaction(async () => {
    await lockObjectiveContext();
    const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [args.gap_id] });
    const state = await readState();
    const gap = state.gaps.find((g) => g.id === args.gap_id);
    if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
    if (gap.retired) throw new TrustedApplicationError("A retired gap cannot be edited. Edit the live gap.");
    const objective = state.objectives.find((o) => o.id === args.objective_id);
    if (!objective) throw new TrustedApplicationError("Choose one of the plan's objectives.");
    if (typeof args.expected_objective_id !== "string" || args.expected_objective_id !== gap.objective_id) {
      throw new TrustedApplicationError("Objective assignment changed or its snapshot is missing. Your selected objective and reason have not been saved. Close this dialog, reload the latest assignment and retry.");
    }
    requireGapEditSnapshot(gap, args.expected_gap);
    if (gap.objective_id === objective.id) throw new TrustedApplicationError("The gap already serves that objective.");
    const reason = requireRationale(args.rationale);
    const label = (id: string) => {
      const found = state.objectives.find((o) => o.id === id);
      return found ? `${found.id} · ${found.name}` : id || null;
    };
    await db().update(t.gaps).set({ objective_id: objective.id }).where(eq(t.gaps.id, gap.id));
    const edit = await recordEdit({
      stage: "S2",
      entity_type: "gap",
      entity_id: gap.id,
      field: "objective",
      action: "edit",
      before: label(gap.objective_id),
      after: label(objective.id),
      rationale: reason,
      actor: { name: args.actor_name, function: args.actor_function },
    });
    await appendAudit(args.actor_name, args.actor_function, "gap", gap.id, "set_objective", objective.id);
    const { requirePriorityContextReview } = await import("@/modules/stages/s8-prioritization/module");
    await requirePriorityContextReview({ gap_id: gap.id, reason, actor: { name: args.actor_name, function: args.actor_function }, event_id: edit.id });
    await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: "Gap objective changed.", actor_name: args.actor_name, actor_function: args.actor_function });
    return objective.id;
  });
});

export async function unparkGap(args: {
  gap_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (!gap.parked_at) throw new TrustedApplicationError("This gap is not parked.");
  await db()
    .update(t.gaps)
    .set({ parked_at: null, parked_reason: null })
    .where(eq(t.gaps.id, args.gap_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "gap",
    args.gap_id,
    "unpark",
    args.note || "Brought back from parked.",
  );
}

export async function classifyMappedGap(args: {
  gap_id: string;
  status: MappedGapStatus;
  confirm_unfilled?: boolean;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  await overrideGapStatus({
    gap_id: args.gap_id,
    status: args.status,
    reason: args.note,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
  });
}

/**
 * Serialize canonical edits with assessment review: parent tactic, sorted gaps, then coverage rows.
 * Source owners hold their source row before calling; membership edits lock both affected gaps.
 * Return the sorted gap owners for the matching invalidation call.
 */
export async function lockAssessmentOwners(scope: { gap_ids?: string[]; tactic_ids?: string[]; need_ids?: string[]; source_ids?: string[] }): Promise<string[]> {
  if (!inWorkspaceTransaction()) throw new Error("Assessment owner locks require a workspace transaction.");
  for (const id of [...new Set(scope.tactic_ids ?? [])].sort()) await db().execute(sql`select id from tactics where id = ${id} for update`);
  const sourceNeedIds = scope.source_ids?.length
    ? (await loadState()).needs.filter(n => scope.source_ids?.includes(n.source_id)).map(n => n.id) : [];
  for (const id of [...new Set([...(scope.need_ids ?? []), ...sourceNeedIds])].sort()) await db().execute(sql`select id from needs where id = ${id} for update`);
  const state = await loadState();
  const needIds = new Set([...(scope.need_ids ?? []), ...state.needs.filter(n => scope.source_ids?.includes(n.source_id)).map(n => n.id)]);
  const gaps = new Set([...(scope.gap_ids ?? []), ...state.need_gap_links.filter(l => needIds.has(l.need_id)).map(l => l.gap_id),
    ...state.coverages.filter(c => scope.tactic_ids?.includes(c.tactic_id)).map(c => c.gap_id)]);
  const gapIds = [...gaps].sort();
  for (const id of gapIds) await db().execute(sql`select id from gaps where id = ${id} for update`);
  return gapIds;
}

/**
 * Mark only relationships whose accepted semantic basis changed. Call in the mutation's
 * transaction, after locking owners and writing canonical fields, with its pre-edit state
 * and the gap IDs returned by lockAssessmentOwners. Never scan unrelated owners.
 * Task 5 uses this same operation after applying an accepted source discrepancy.
 * Replays against the same current basis do not duplicate invalidation/audit history.
 */
export async function invalidateRelationshipAssessments(args: {
  before: IegpState; gap_ids: readonly string[]; reason: string; actor_name: string; actor_function: ActorFunction;
}): Promise<string[]> {
  if (!inWorkspaceTransaction()) throw new Error("Assessment invalidation requires the mutation's workspace transaction and owner locks.");
  const state = await loadState();
  const ownedGaps = new Set(args.gap_ids);
  const affected: string[] = [];
  const candidates = state.coverages.filter(row => ownedGaps.has(row.gap_id)).sort((a,b) => a.id.localeCompare(b.id));
  for (const candidate of candidates) {
    const previous = args.before.coverages.find(c => c.id === candidate.id);
    if (!previous) continue;
    const current = assessmentBasis(state, candidate);
    const prior = assessmentBasis(args.before, previous);
    if (JSON.stringify(current) === JSON.stringify(prior)) continue;
    // Read after obtaining the coverage lock so a waiting edit cannot overwrite
    // confirmation history written by the reviewer that previously held it.
    const [locked] = await db().select().from(t.coverages).where(eq(t.coverages.id, candidate.id)).for("update");
    if (!locked) continue;
    const row = { ...locked,
      overall: locked.overall as IegpState["coverages"][0]["overall"],
      dimensions: locked.dimensions as IegpState["coverages"][0]["dimensions"],
      overall_lock: asLock(locked.overall_lock),
    };
    const history = row.assessment_history ?? [];
    const latest = history.at(-1);
    if (latest?.action === "invalidate" && latest.basis.requirements === current.requirements && latest.basis.design === current.design) continue;
    if (!row.stale && row.overall !== "unassessed" && row.assessed_basis?.requirements === current.requirements && row.assessed_basis.design === current.design) continue;
    const stale = row.stale || row.overall !== "unassessed" || Object.values(row.dimensions).some(dimension => dimension.lock.locked);
    const reason = args.reason;
    await db().update(t.coverages).set({ stale,
      stale_reasons: stale ? [...new Set([...(row.stale_reasons ?? []), reason])] : row.stale_reasons,
      review_version: newId("coverage"),
      assessment_history: [...history, { action: "invalidate", at: now(), reason, basis: current,
        overall: row.overall, overall_lock: row.overall_lock, overall_rationale: row.overall_rationale,
        dimensions: row.dimensions, confirmed_requirement_basis: row.confirmed_requirement_basis ?? null }],
    }).where(eq(t.coverages.id, row.id));
    await appendAudit(args.actor_name, args.actor_function, "coverage", row.id, "invalidate_assessment", reason);
    affected.push(row.gap_id);
  }
  // Apply the engine result immediately, including after a previously human-validated status.
  for (const gapId of [...new Set(affected)]) await syncComputedGapStatuses(gapId, { human: true });
  return [...new Set(affected)];
}

/** Reviews the whole sourced basis once, preserving earlier decisions and original disagreements. */
export async function reviewRequirementBasis(args: {
  gap_id: string;
  expected_version: string;
  dimensions: RequirementReviewInput;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
  origin?: RequirementBasis["origin"];
  confirm?: boolean;
}): Promise<RequirementBasis> {
  if (!inWorkspaceTransaction()) return withWorkspaceTransaction(() => reviewRequirementBasis(args));
  const rationale = requireRationale(args.rationale);
  const origin = args.origin ?? "human";
  const confirm = args.confirm !== false;
  if (confirm && origin !== "human") throw new TrustedApplicationError("Only a human coverage reviewer can confirm requirements.");
  await db().execute(sql`select id from gaps where id = ${args.gap_id} for update`);
  const state = await loadState();
  const review = getRequirementBasisReview(state, args.gap_id);
  if (!args.expected_version || args.expected_version !== review.version) throw new TrustedApplicationError("Requirement basis changed; refresh before reviewing.");
  const dimensions = reviewedRequirementDimensions(state, args.gap_id, args.dimensions);
  const previous = state.gaps.find(g => g.id === args.gap_id)!.requirement_basis;
  const history = previous ? [...previous.history, (({ history: _history, ...entry }) => entry)(previous)] : [];
  const basis: RequirementBasis = {
    version: newId("requirements"), source_version: review.basis.source_version,
    origin, dimensions, rationale, history,
    confirmation: confirm ? makeLock(args.actor_name, args.actor_function, rationale) : unlocked(),
  };
  await db().update(t.gaps).set({ requirement_basis: basis }).where(eq(t.gaps.id, args.gap_id));
  await invalidateRelationshipAssessments({ before: state, gap_ids: [args.gap_id], reason: "Reviewed requirement basis changed.", actor_name: args.actor_name, actor_function: args.actor_function });
  await appendAudit(args.actor_name, args.actor_function, "gap", args.gap_id, "review_requirement_basis", `${confirm ? "Confirmed" : "Proposed"}: ${rationale}`);
  return basis;
}

/** Rejects stale forms before any field is written. Row locks serialize competing reviewers. */
async function reviewedCoverage(coverage_id: string, expected_version?: string) {
  const initial = (await loadState()).coverages.find(c => c.id === coverage_id);
  if (!initial) throw new TrustedApplicationError("Coverage not found", "not_found", 404);
  // Serialize sibling warnings with other reviews and design edits before any gap/coverage lock.
  await db().execute(sql`select id from tactics where id = ${initial.tactic_id} for update`);
  await db().execute(sql`select id from gaps where id = ${initial.gap_id} for update`);
  await db().execute(sql`select id from coverages where id = ${coverage_id} for update`);
  const state = await loadState();
  const row = state.coverages.find(c => c.id === coverage_id);
  if (!row) throw new TrustedApplicationError("Coverage not found", "not_found", 404);
  if (expected_version !== undefined && coverageReviewVersion(row) !== expected_version) throw new TrustedApplicationError("Coverage changed; refresh before reviewing.");
  return { state, row };
}

/** Full needs an explicit human basis and Yes for every required dimension. */
function requireSupportedFull(state: IegpState, gap_id: string, dimensions: IegpState["coverages"][0]["dimensions"], expected_basis_version?: string) {
  const review = getRequirementBasisReview(state, gap_id);
  if (expected_basis_version !== undefined && expected_basis_version !== review.version) throw new TrustedApplicationError("Requirement basis changed; refresh before confirming coverage.");
  const issues = fullConfirmationIssues(review.basis, { dimensions });
  if (issues.length) throw new TrustedApplicationError(issues.join(" "));
  return review.basis;
}

async function lockCoverageDimensionChange(args: {
  coverage_id: string;
  expected_version?: string;
  dimension: keyof IegpState["coverages"][0]["dimensions"];
  value: IegpState["coverages"][0]["dimensions"][typeof args.dimension]["value"];
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<void> {
  if (!inWorkspaceTransaction()) return withWorkspaceTransaction(() => lockCoverageDimension(args));
  if (!(COVERAGE_DIMENSIONS as readonly string[]).includes(args.dimension)) {
    throw new Error(`Unknown coverage dimension "${String(args.dimension)}".`);
  }
  if (!(DIMENSION_VALUES as readonly string[]).includes(args.value)) {
    throw new Error(`Choose a dimension value (${DIMENSION_VALUES.join(", ")}).`);
  }
  const rationale = requireRationale(args.rationale);
  const { row } = await reviewedCoverage(args.coverage_id, args.expected_version);
  const before = row.dimensions[args.dimension]?.value;
  if (before === args.value && row.dimensions[args.dimension].lock.locked && !row.needs_review && !row.stale) return;
  const dimensions = {
    ...row.dimensions,
    [args.dimension]: {
      value: args.value,
      rationale,
      lock: makeLock(args.actor_name, args.actor_function, rationale),
    },
  };
  await db()
    .update(t.coverages)
    .set({ dimensions, review_version: newId("coverage") })
    .where(eq(t.coverages.id, args.coverage_id));
  await flagSiblingCoveragesForReview(row.tactic_id, row.gap_id, row.expansion_id);
  await syncComputedGapStatuses(row.gap_id, { human: true });
}

async function lockCoverageOverallChange(args: {
  coverage_id: string;
  expected_version?: string;
  expected_basis_version?: string;
  overall: IegpState["coverages"][0]["overall"];
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<void> {
  if (!inWorkspaceTransaction()) return withWorkspaceTransaction(() => lockCoverageOverall(args));
  if (!(ASSESSED_COVERAGE as readonly string[]).includes(args.overall)) {
    throw new Error(`Choose a coverage verdict (${ASSESSED_COVERAGE.join(", ")}).`);
  }
  const rationale = requireRationale(args.rationale);
  const { row } = await reviewedCoverage(args.coverage_id, args.expected_version);
  const state = await loadState();
  if (args.expected_basis_version !== undefined && args.expected_basis_version !== getRequirementBasisReview(state, row.gap_id).version) throw new TrustedApplicationError("Requirement basis changed; refresh before reviewing coverage.");
  const basis = args.overall === "full" ? requireSupportedFull(state, row.gap_id, row.dimensions, args.expected_basis_version) : null;
  if (row.overall === args.overall && row.overall_lock.locked && !row.needs_review && !row.stale) return;
  await db()
    .update(t.coverages)
    .set({
      overall: args.overall,
      assessment_origin: "human",
      overall_rationale: rationale,
      overall_lock: makeLock(args.actor_name, args.actor_function, rationale),
      confirmed_requirement_basis: basis,
      assessed_basis: assessmentBasis(state, row), stale: false, stale_reasons: [],
      assessment_history: [...(row.assessment_history ?? []), { action: "reassess", at: now(),
        reason: rationale, basis: row.assessed_basis ?? assessmentBasis(state, row),
        overall: row.overall, overall_lock: row.overall_lock, overall_rationale: row.overall_rationale,
        dimensions: row.dimensions, confirmed_requirement_basis: row.confirmed_requirement_basis ?? null }],
      review_version: newId("coverage"),
    })
    .where(eq(t.coverages.id, args.coverage_id));
  await flagSiblingCoveragesForReview(row.tactic_id, row.gap_id, row.expansion_id);
  await syncComputedGapStatuses(row.gap_id, { human: true });
}

async function flagSiblingCoveragesForReview(tactic_id: string, except_gap_id: string, expansion_id?: string | null) {
  const state = await loadState();
  const liveGapIds = new Set(state.gaps.filter(isLiveGap).map((g) => g.id));
  const siblings = state.coverages.filter(
    (c) => c.tactic_id === tactic_id && (c.expansion_id ?? null) === (expansion_id ?? null) && c.gap_id !== except_gap_id && liveGapIds.has(c.gap_id),
  );
  for (const sibling of siblings) {
    if (sibling.needs_review) continue;
    await db()
      .update(t.coverages)
      .set({ needs_review: true })
      .where(eq(t.coverages.id, sibling.id));
  }
}

async function confirmCoverageReviewChange(args: {
  coverage_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  requireRationale(args.note);
  const state = await loadState();
  const row = state.coverages.find((c) => c.id === args.coverage_id);
  if (!row) throw new TrustedApplicationError("Coverage not found", "not_found", 404);
  if (!row.needs_review) return;
  await db()
    .update(t.coverages)
    .set({ needs_review: false })
    .where(eq(t.coverages.id, args.coverage_id));
  await syncComputedGapStatuses(row.gap_id);
}



export const GAPS_PROPOSED_CREATE_ERROR =
  "Gaps cannot create proposed tactics. Record a completed, ongoing, or planned study, or invent on Tactics after you prioritize.";

function requireCatchUpStatus(status: string | undefined): CatchUpTacticStatus {
  if (!status || status === "proposed" || status === "cancelled") {
    throw new Error(GAPS_PROPOSED_CREATE_ERROR);
  }
  if (!(CATCH_UP_TACTIC_STATUSES as readonly string[]).includes(status)) {
    throw new Error(GAPS_PROPOSED_CREATE_ERROR);
  }
  return status as CatchUpTacticStatus;
}

function optionalCatchUpReason(value?: string | null): CatchUpReason | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!(CATCH_UP_REASONS as readonly string[]).includes(trimmed)) {
    throw new TrustedApplicationError("Unknown catch-up reason.");
  }
  return trimmed as CatchUpReason;
}

type LibraryTacticDraft = {
  name: string;
  type: IegpState["tactics"][0]["type"];
  description: string;
  evidence_question: string;
  population?: string;
  intervention?: string;
  comparator?: string;
  outcomes?: string;
  geography?: string;
  owner?: string;
  function?: ActorFunction;
  residual_ids?: string[];
  status: IegpState["tactics"][0]["status"];
  lifecycle_stage: string;
  intended_use?: string;
  data_source?: string;
  study_design?: string;
  source_quote?: string;
  block_id?: string | null;
  source_context?: SourceContext | null;
  /** YYYY-MM or YYYY-MM-DD, or blank. They feed the timeline. */
  start_date?: string | null;
  evidence_available?: string | null;
  actor_name: string;
  actor_function: ActorFunction;
  audit_action: string;
  note?: string;
  /** An initiating decision reason for history; does not change the tactic lock. */
  audit_reason?: string;
  /** A person's own type name and colour (KAN-51); the standard type still decides mapping. */
  custom_type?: CustomTacticType | null;
};

/** A tactic date as stored: a real YYYY-MM or YYYY-MM-DD, or null when blank. */
export function optionalTacticDate(field: TacticDateField, value: string | null | undefined): string | null {
  const error = tacticDateError(field, value);
  if (error) throw new TrustedApplicationError(error);
  return (value ?? "").trim() || null;
}

/** Refuses evidence that arrives before the tactic starts (KAN-68). */
function assertTacticDateOrder(start: string | null | undefined, evidence: string | null | undefined) {
  const error = tacticDateOrderError(start, evidence);
  if (error) throw new TrustedApplicationError(error);
}

/** A blank status keeps the default, proposed. Anything else must be a known creatable status. */
export function createTacticStatus(value: string | null | undefined): CreateTacticStatus {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "proposed";
  if (!(CREATE_TACTIC_STATUSES as readonly string[]).includes(trimmed)) {
    throw new TrustedApplicationError("Status must be Proposed, Planned, Ongoing or Completed.");
  }
  return trimmed as CreateTacticStatus;
}

/**
 * One label keeps one colour across the workspace (KAN-51): saving a custom type recolours
 * every other tactic already carrying that label, so the legend never shows it twice.
 */
async function applyCustomTypeColour(custom: CustomTacticType | null, state: IegpState, exceptId?: string) {
  if (!custom) return;
  for (const tactic of state.tactics) {
    if (tactic.id === exceptId || !tactic.custom_type) continue;
    if (tactic.custom_type.label.toLowerCase() !== custom.label.toLowerCase()) continue;
    if (tactic.custom_type.color === custom.color && tactic.custom_type.label === custom.label) continue;
    await db().update(t.tactics).set({ custom_type: custom }).where(eq(t.tactics.id, tactic.id));
  }
}

/** A custom type from a form's flat fields; a blank name means none. */
export function customTypeFromFields(label: unknown, color: unknown): CustomTacticType | null {
  return normalizeCustomType({ label, color });
}

/** Canonical library insertion; source owners may compose it with their existing transaction. */
export async function insertLibraryTactic(args: LibraryTacticDraft, transaction?: StoreTransaction) {
  const creationReason = args.audit_reason === undefined ? null : requireRationale(args.audit_reason);
  const state = transaction ? await readState(transaction) : await loadState();
  const d = transaction ?? db();
  const custom_type = args.custom_type ?? null;
  if (custom_type && transaction) throw new TrustedApplicationError("Transactional source tactics cannot assign a custom type.");
  if (!args.name.trim()) throw new TrustedApplicationError("Tactic name is required.");
  if (!args.evidence_question.trim()) throw new TrustedApplicationError("Evidence question is required.");
  if (!TACTIC_TYPES.includes(args.type)) throw new TrustedApplicationError("Tactic type is required.");
  const start_date = optionalTacticDate("start_date", args.start_date);
  const evidence_available = optionalTacticDate("evidence_available", args.evidence_available);
  assertTacticDateOrder(start_date, evidence_available);
  const id = transaction ? newId("TAC") : await allocateId("TAC", state.tactics.map((x) => x.id));
  const reasonNote = args.note?.trim() || null;
  await d.insert(t.tactics).values({
    id,
    name: args.name.trim(),
    type: args.type,
    description: args.description || args.name.trim(),
    evidence_question: args.evidence_question.trim(),
    population: args.population ?? "",
    intervention: args.intervention ?? "",
    comparator: args.comparator ?? "",
    outcomes: args.outcomes ?? "",
    // A field the form sent blank stays blank; only an omitted geography takes the asset's.
    geography: args.geography === undefined ? state.asset.geography : args.geography.trim(),
    data_source: args.data_source?.trim() ?? "",
    study_design: args.study_design?.trim() ?? "",
    source_quote: args.source_quote?.trim() ?? "",
    block_id: args.block_id ?? null,
    source_context: args.source_context ?? null,
    lifecycle_stage: args.lifecycle_stage,
    status: args.status,
    review_status: "accepted",
    start_date,
    evidence_available,
    owner: args.owner || args.actor_name,
    // Blank owner and function mean the person recording it, as the form says.
    function: args.function || args.actor_function,
    budget: null,
    intended_use: args.intended_use || (args.residual_ids || []).join(", "),
    lock: reasonNote ? makeLock(args.actor_name, args.actor_function, reasonNote) : unlocked(),
    custom_type,
  });
  await applyCustomTypeColour(custom_type, state, id);
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "tactic",
    id,
    args.audit_action,
    creationReason ? `${args.name.trim()}: ${creationReason}` : args.name.trim(),
    transaction,
  );
  return id;
}

async function createProposedTacticChange(args: {
  name: string;
  type: IegpState["tactics"][0]["type"];
  description: string;
  evidence_question: string;
  population: string;
  intervention: string;
  comparator: string;
  outcomes: string;
  geography?: string;
  study_design?: string;
  data_source?: string;
  owner: string;
  function: ActorFunction;
  residual_ids: string[];
  gap_id?: string;
  /**
   * Proposed (the default) is an idea and does not count toward addressing.
   * Planned, ongoing and completed enter an existing real study as it stands.
   */
  status?: string;
  start_date?: string | null;
  evidence_available?: string | null;
  custom_type?: CustomTacticType | null;
  rationale?: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  if (args.gap_id) requireRationale(args.rationale);
  const status = createTacticStatus(args.status);
  const id = await insertLibraryTactic({
    name: args.name,
    type: args.type,
    description: args.description,
    evidence_question: args.evidence_question,
    population: args.population,
    intervention: args.intervention,
    comparator: args.comparator,
    outcomes: args.outcomes,
    geography: args.geography,
    study_design: args.study_design,
    data_source: args.data_source,
    owner: args.owner,
    function: args.function,
    residual_ids: args.residual_ids,
    status,
    lifecycle_stage: status === "proposed" ? "proposed" : "recorded",
    start_date: args.start_date,
    evidence_available: args.evidence_available,
    custom_type: args.custom_type,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    audit_action: status === "proposed" ? "create_proposed" : "create",
  });
  if (args.gap_id) {
    await assignTacticToGap({
      gap_id: args.gap_id,
      tactic_id: id,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: args.rationale,
    });
  }
  return id;
}

/** Gaps catch-up create. Rejects `proposed` — ideation is Tactics after Prioritize. */
async function recordMissedTacticChange(args: {
  source_id?: string;
  name: string;
  type: IegpState["tactics"][0]["type"];
  description?: string;
  evidence_question: string;
  population?: string;
  intervention?: string;
  comparator?: string;
  outcomes?: string;
  geography?: string;
  owner?: string;
  function?: ActorFunction;
  residual_ids?: string[];
  gap_id?: string;
  status: string;
  catch_up_reason?: string;
  study_design?: string;
  data_source?: string;
  /** The source sentence, when the tactic is promoted from a rejected S3 candidate. */
  source_quote?: string;
  block_id?: string | null;
  source_context?: SourceContext | null;
  custom_type?: CustomTacticType | null;
  rationale?: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  if (args.gap_id) requireRationale(args.rationale);
  const status = requireCatchUpStatus(args.status);
  const reason = optionalCatchUpReason(args.catch_up_reason);
  const reasonLabel = reason ? CATCH_UP_REASON_LABELS[reason] : undefined;
  const id = await insertLibraryTactic({
    name: args.name,
    type: args.type,
    description:
      args.description ||
      `Recorded as catch-up (${status}). Not ideation.`,
    evidence_question: args.evidence_question,
    population: args.population,
    intervention: args.intervention,
    comparator: args.comparator,
    outcomes: args.outcomes,
    geography: args.geography,
    owner: args.owner,
    function: args.function,
    residual_ids: args.residual_ids,
    status,
    lifecycle_stage: "recorded",
    intended_use: reasonLabel || (args.residual_ids || []).join(", "),
    // A blank data source stays blank; the catch-up reason is kept in intended_use and the lock note.
    data_source: args.data_source?.trim() ?? "",
    study_design: args.study_design,
    source_quote: args.source_quote,
    block_id: args.block_id,
    source_context: args.source_context,
    custom_type: args.custom_type,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    audit_action: "record_missed",
    note: reasonLabel,
  });
  if (args.source_id && args.source_quote?.trim()) {
    const { attachTacticSource } = await import("@/modules/stages/s3-tactic-extract/suggestions");
    await attachTacticSource({ tactic_id: id, source_id: args.source_id, source_quote: args.source_quote, block_id: args.block_id, source_context: args.source_context });
  }
  if (args.gap_id) {
    await assignTacticToGap({
      gap_id: args.gap_id,
      tactic_id: id,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: args.rationale,
    });
  }
  return id;
}

/** Gaps create-tactic path. Same as recordMissedTactic — rejects `proposed`. */
export async function createTacticFromGaps(
  args: Parameters<typeof recordMissedTactic>[0],
) {
  return recordMissedTactic(args);
}

function coverageVerdict(value: unknown): OverallCoverage | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && (OVERALL_COVERAGE as readonly string[]).includes(value)) {
    return value as OverallCoverage;
  }
  throw new Error(
    `Unknown coverage "${String(value)}". Use one of: ${OVERALL_COVERAGE.filter((v) => v !== "unassessed").join(", ")}.`,
  );
}

function coverageDimensions(
  value: Partial<Record<CoverageDimension, DimensionValue>> | null | undefined,
  rationale: string,
): IegpState["coverages"][0]["dimensions"] {
  const dimensions = emptyDimensions();
  if (!value) return dimensions;
  for (const [dim, raw] of Object.entries(value)) {
    if (!(COVERAGE_DIMENSIONS as readonly string[]).includes(dim)) {
      throw new Error(`Unknown coverage dimension "${dim}".`);
    }
    if (!(DIMENSION_VALUES as readonly string[]).includes(raw as string)) {
      throw new Error(`Unknown value "${String(raw)}" for coverage dimension ${dim}.`);
    }
    dimensions[dim as CoverageDimension] = {
      value: raw as DimensionValue,
      rationale,
      lock: unlocked(),
    };
  }
  return dimensions;
}

/**
 * A pair a person rejected or removed. A model run may never map it again;
 * only a person can (assignTacticToGap with `human`).
 */
function humanRejection(state: IegpState, gap_id: string, tactic_id: string) {
  return state.mapping_suggestions.find(
    (m) => m.gap_id === gap_id && m.tactic_id === tactic_id && m.status === "rejected" && m.lock.locked,
  );
}

/** Explicit human acceptance belongs only to this child's parent/gap/scope. */
export function humanAcceptedExpansionScope(state: IegpState, gap_id: string, tactic_id: string, expansion_id: string): boolean {
  const child = state.expansions?.find(e => e.id === expansion_id);
  return Boolean(child && child.tactic_id === tactic_id && child.gap_ids.includes(gap_id) &&
    child.history?.some(event => event.action === "accept" && event.actor?.name?.trim() && event.rationale?.trim().length >= 3));
}

/** `gap_id::tactic_id` of every pair a person rejected or removed. */
export function humanRejectedPairs(state: IegpState): Set<string> {
  return new Set(
    state.mapping_suggestions
      .filter((m) => m.status === "rejected" && m.lock.locked && !isMappingRowKey(m.tactic_id))
      .map((m) => `${m.gap_id}::${m.tactic_id}`),
  );
}

/**
 * Serialize an explicit library request and read its durable successful outcome.
 * The caller must remain in the same authorized workspace transaction through save.
 * A request ID is bound to normalized input and the authenticated principal.
 */
export async function beginLibraryLinkRequest(requestId: string, payload: string): Promise<string | null> {
  if (!inWorkspaceTransaction()) throw new Error("Library linking requires a workspace transaction.");
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)) throw new TrustedApplicationError("A valid library request ID is required.");
  // Advisory transaction locks coordinate identical requests even before a receipt exists.
  // The workspace name prevents unrelated workspaces from contending on the same request ID.
  const scope = `${await currentSchemaName()}:library-link:${requestId}`;
  await db().execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope}, 0))`);
  const [receipt] = await db().select().from(t.libraryLinkRequests).where(eq(t.libraryLinkRequests.request_id, requestId));
  if (!receipt) return null;
  if (receipt.payload !== payload) throw new TrustedApplicationError("This request ID already belongs to a different library decision. Reopen the chooser and try again.");
  return receipt.coverage_id;
}

/** Save a successful request only after its relationship and audit decisions have succeeded. */
export async function completeLibraryLinkRequest(requestId: string, payload: string, coverageId: string): Promise<void> {
  if (!inWorkspaceTransaction()) throw new Error("Library linking requires a workspace transaction.");
  await db().insert(t.libraryLinkRequests).values({ request_id: requestId, payload, coverage_id: coverageId });
}

/** A repeated assignment leaves its previously saved assessment intact. */
export class AlreadyAssignedError extends TrustedApplicationError {
  constructor() {
    super("That tactic is already assigned to this gap.");
  }
}

/**
 * Writes one gap ↔ tactic coverage row. `coverage` and `dimensions` carry the
 * verdict of whoever decided the mapping (the S4 model, or a human). Without a
 * verdict the row is "unassessed" with every dimension "unknown" — nothing is
 * invented. A model's verdict is stored unlocked; a human lock (lockCoverage*,
 * or `lock_coverage` here) is what can make a gap Addressed.
 *
 * `human` marks a person's mapping: it records the pair as human-accepted and
 * may re-map a pair that person (or another) rejected or removed. Without it
 * (a model run) a human-rejected pair is refused.
 */
async function assignTacticToGapChange(args: {
  gap_id: string;
  expected_basis_version?: string;
  expected_design_version?: string;
  /** Explicit preview-based library assessments require both displayed basis tokens. Other callers retain their existing contract. */
  require_preview_basis?: boolean;
  confirm_coverage?: boolean;
  tactic_id: string;
  expansion_id?: string | null;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
  coverage?: OverallCoverage | null;
  dimensions?: Partial<Record<CoverageDimension, DimensionValue>> | null;
  human?: boolean;
  /** Human only: confirms the overall verdict; dimension confirmations remain separate. */
  lock_coverage?: boolean;
  /** Set by the owning model/workflow, never accepted from a customer request body. */
  assessment_origin?: IegpState["coverages"][0]["assessment_origin"];
  /** Internal S4 run identity. Existing rows keep their original ownership. */
  creation_run_id?: string;
  references?: JudgementReference[];
  model?: boolean;
  supplied_records?: ReturnType<typeof suppliedJudgementRecords>;
  expected_tactic_version?: string;
}): Promise<string> {
  if (!inWorkspaceTransaction()) return withWorkspaceTransaction(() => assignTacticToGap(args));
  // Match canonical tactic edits: lock the shared design before discovering/locking its gap.
  await db().execute(sql`select id from tactics where id = ${args.tactic_id} for update`);
  await db().execute(sql`select id from gaps where id = ${args.gap_id} for update`);
  const overall = coverageVerdict(args.coverage) ?? "unassessed";
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const tactic = state.tactics.find((x) => x.id === args.tactic_id);
  if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
  if (tactic.review_status !== "accepted") {
    throw new TrustedApplicationError("Only accepted tactics can be assigned to a gap.");
  }
  if (args.expansion_id) {
    const child = state.expansions.find((e) => e.id === args.expansion_id);
    if (!child || child.tactic_id !== args.tactic_id || !child.gap_ids.includes(args.gap_id)) {
      throw new TrustedApplicationError("Expansion scope does not belong to this parent and gap in this workspace.");
    }
    if (child.status === "cancelled") throw new TrustedApplicationError("Cancelled expansion cannot be mapped.");
  }
  const rejection = humanRejection(state, args.gap_id, args.tactic_id);
  if (rejection && !args.human && !(args.expansion_id && humanAcceptedExpansionScope(state, args.gap_id, args.tactic_id, args.expansion_id))) {
    throw new Error(
      `${rejection.lock.actor_name ?? "A reviewer"} rejected or removed "${tactic.name}" for this gap; only a person can map it again.`,
    );
  }
  const existing = state.coverages.find(
    (c) => c.gap_id === args.gap_id && c.tactic_id === args.tactic_id && (c.expansion_id ?? null) === (args.expansion_id ?? null),
  );
  if (existing && !(args.expansion_id && existing.overall === "unassessed" && !existing.overall_lock.locked && Object.values(existing.dimensions).every((d) => !d.lock.locked))) {
    throw new AlreadyAssignedError();
  }
  if (args.require_preview_basis) {
    if (!args.expected_basis_version || args.expected_basis_version !== getRequirementBasisReview(state, args.gap_id).version) {
      throw new TrustedApplicationError("Requirement basis changed; refresh the preview before assessing and linking.");
    }
    if (!args.expected_design_version || args.expected_design_version !== assessmentBasis(state, args).design) {
      throw new TrustedApplicationError("Tactic design changed; refresh the preview before assessing and linking.");
    }
  }
  const givenDimensions = Object.keys(args.dimensions ?? {}) as CoverageDimension[];
  const lockVerdict =
    Boolean(args.human && args.lock_coverage && args.confirm_coverage !== false) && (overall !== "unassessed" || givenDimensions.length > 0);
  const rationale = requireRationale(args.note);
  const dimensions = coverageDimensions(args.dimensions, args.note ?? "");
  // Overall confirmation never silently confirms individual dimensions.
  const confirmedBasis = lockVerdict && overall === "full"
    ? requireSupportedFull(state, args.gap_id, dimensions, args.expected_basis_version) : null;
  const coverageId = existing?.id ?? (await allocateId("COV", state.coverages.map((c) => c.id)));
  const row = {
    id: coverageId,
    creation_run_id: existing?.creation_run_id ?? (existing ? null : args.creation_run_id ?? null),
    human_adopted: Boolean(existing?.human_adopted || args.human),
    ownership_review_reason: args.human ? null : existing?.ownership_review_reason ?? null,
    assessment_origin: overall === "unassessed" ? null : args.human ? "human" : args.assessment_origin ?? null,
    confirmed_requirement_basis: confirmedBasis,
    assessed_basis: assessmentBasis(state, { gap_id: args.gap_id, tactic_id: args.tactic_id, expansion_id: args.expansion_id }),
    review_version: newId("coverage"),
    gap_id: args.gap_id,
    tactic_id: args.tactic_id,
    expansion_id: args.expansion_id ?? null,
    dimensions,
    overall,
    overall_rationale: rationale,
    overall_lock:
      lockVerdict && overall !== "unassessed"
        ? makeLock(args.actor_name, args.actor_function, rationale)
        : unlocked(),
    stale: false,
    needs_review: false,
  };
  if (existing) {
    // Compare the observed assessment in the UPDATE itself: a human may lock it after our read.
    const written = await db().update(t.coverages).set(row).where(and(
      eq(t.coverages.id, existing.id), eq(t.coverages.overall, "unassessed"),
      eq(t.coverages.overall_lock, existing.overall_lock), eq(t.coverages.dimensions, existing.dimensions),
      sql`exists (select 1 from tactic_expansions e where e.id = ${args.expansion_id} and e.status <> 'cancelled')`,
    )).returning({id: t.coverages.id});
    if (!written.length) throw new TrustedApplicationError("Expansion assessment changed or was locked; refresh before mapping.");
  }
  else await db().insert(t.coverages).values(row);
  if (args.human) {
    await upsertMappingSuggestion({
      gap_id: args.gap_id,
      tactic_id: args.tactic_id,
      status: "accepted",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: rationale,
    });
  }
  await syncComputedGapStatuses(args.gap_id, { human: args.human });
  return coverageId;
}

/** The reuse owner checks the same relationship preconditions before a batch write and on save. */
export function requireTacticReuse(state: IegpState, gapId: string, tacticId: string) {
  const tactic = state.tactics.find(row => row.id === tacticId);
  if (!tactic || tactic.review_status !== "accepted" || tactic.status === "cancelled") throw new TrustedApplicationError("Reuse requires an eligible accepted tactic.");
  if (humanRejection(state, gapId, tacticId)) throw new TrustedApplicationError("This relationship was rejected or removed; restore it through the mapping review before reusing evidence.");
}

/** Request review of unchanged evidence, preserving S4 assessments and rejection memory. */
export async function reuseTacticForGap(args: {gap_id: string; tactic_id: string; actor_name: string; actor_function: ActorFunction; rationale: string}, transaction: import("./tactic-expansions").ExpansionTransaction): Promise<string> {
  const tx = transaction ?? db();
  await tx.select().from(t.tactics).where(eq(t.tactics.id, args.tactic_id)).for("update");
  await tx.select().from(t.gaps).where(eq(t.gaps.id, args.gap_id)).for("update");
  const state = await readState(tx);
  requireTacticReuse(state, args.gap_id, args.tactic_id);
  const existing = state.coverages.find(row => row.gap_id === args.gap_id && row.tactic_id === args.tactic_id && !row.expansion_id);
  if (existing) {
    await tx.update(t.coverages).set({needs_review: true, review_version: newId("coverage")}).where(eq(t.coverages.id, existing.id));
    return existing.id;
  }
  const id = newId("COV");
  await tx.insert(t.coverages).values({id, gap_id: args.gap_id, tactic_id: args.tactic_id, dimensions: emptyDimensions(), overall: "unassessed", overall_rationale: requireRationale(args.rationale), overall_lock: unlocked(), human_adopted: true, stale: false, needs_review: true});
  await syncComputedGapStatuses(args.gap_id, undefined, tx);
  return id;
}

/**
 * Removes a gap ↔ tactic mapping a person no longer wants. The pair is recorded
 * as rejected by that person, so no later model run maps it again.
 */
async function unassignTacticFromGapChange(args: {
  gap_id: string;
  tactic_id: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const rationale = requireRationale(args.rationale);
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const row = state.coverages.find((c) => !c.expansion_id && c.gap_id === args.gap_id && c.tactic_id === args.tactic_id);
  if (!row) throw new TrustedApplicationError("That tactic is not mapped to this gap.");
  await db().delete(t.coverages).where(eq(t.coverages.id, row.id));
  await upsertMappingSuggestion({
    gap_id: args.gap_id,
    tactic_id: args.tactic_id,
    status: "rejected",
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: rationale,
  });
  await syncComputedGapStatuses(args.gap_id, { human: true });
}

async function upsertMappingSuggestion(args: {
  gap_id: string;
  tactic_id: string;
  status: "accepted" | "rejected";
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const previous = state.mapping_suggestions.find(row => row.gap_id === args.gap_id && row.tactic_id === args.tactic_id);
  if (previous?.status === args.status) return;
  const row = {
    gap_id: args.gap_id,
    tactic_id: args.tactic_id,
    status: args.status,
    lock: makeLock(args.actor_name, args.actor_function, args.note),
  };
  const existing = state.mapping_suggestions.find(
    (m) => m.gap_id === args.gap_id && m.tactic_id === args.tactic_id,
  );
  if (existing) {
    await db()
      .update(t.mappingSuggestions)
      .set({ status: row.status, lock: row.lock })
      .where(
        and(eq(t.mappingSuggestions.gap_id, args.gap_id), eq(t.mappingSuggestions.tactic_id, args.tactic_id)),
      );
    return;
  }
  await db().insert(t.mappingSuggestions).values(row);
}

/**
 * A person accepts a gap ↔ tactic mapping (an S4 proposal, or their own pick).
 * A pair S4 already committed keeps its coverage and is marked human-accepted;
 * otherwise it is assigned, with the proposal's verdict when one is given.
 */
async function acceptMappingChange(args: {
  gap_id: string;
  tactic_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
  references?: JudgementReference[];
  model?: boolean;
  supplied_records?: ReturnType<typeof suppliedJudgementRecords>;
  expected_tactic_version?: string;
  coverage?: OverallCoverage | null;
  dimensions?: Partial<Record<CoverageDimension, DimensionValue>> | null;
}) {
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (!gapEligibleForMapping(gap.status)) {
    throw new TrustedApplicationError("Only accepted open or partial gaps can receive a mapping.");
  }
  const tactic = state.tactics.find((x) => x.id === args.tactic_id);
  if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
  if (!tacticEligibleForMapping(tactic)) {
    throw new TrustedApplicationError("Only accepted, non-cancelled tactics can be mapped.");
  }
  const note = requireRationale(args.note);
  const covered = state.coverages.some((c) => !c.expansion_id && c.gap_id === args.gap_id && c.tactic_id === args.tactic_id);
  if (covered) {
    await upsertMappingSuggestion({ ...args, status: "accepted", note });
  } else {
    await assignTacticToGap({
      gap_id: args.gap_id,
      tactic_id: args.tactic_id,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note,
      coverage: args.coverage,
      dimensions: args.dimensions,
      human: true,
    });
  }
}

export const MAPPING_ROW_STATUSES = ["open", "addressed", "partially_addressed"] as const;
export type MappingRowStatus = (typeof MAPPING_ROW_STATUSES)[number];

/**
 * A /mappings row a person saved is stored as one mapping_suggestions record
 * per gap under this reserved tactic key (`__row__:<status>`); the row's active
 * tactic set is the gap's coverages for available parent tactics.
 */
export const HUMAN_MAPPING_ROW_PREFIX = "__row__:";

export function isMappingRowKey(tactic_id: string): boolean {
  return tactic_id.startsWith(HUMAN_MAPPING_ROW_PREFIX);
}

export type HumanMappingRow = {
  gap_id: string;
  mapping_status: MappingRowStatus;
  rationale: string;
  lock: Lock;
};

/** The row a person saved for this gap on /mappings, if any. */
export function humanMappingRow(state: IegpState, gap_id: string): HumanMappingRow | null {
  const row = state.mapping_suggestions.find((m) => m.gap_id === gap_id && isMappingRowKey(m.tactic_id));
  if (!row) return null;
  const status = row.tactic_id.slice(HUMAN_MAPPING_ROW_PREFIX.length);
  if (!(MAPPING_ROW_STATUSES as readonly string[]).includes(status)) return null;
  return {
    gap_id,
    mapping_status: status as MappingRowStatus,
    rationale: row.lock.note ?? "",
    lock: row.lock,
  };
}

/** Rejects an empty or unknown mapping status instead of casting it. */
export function requireMappingRowStatus(value: unknown): MappingRowStatus {
  if (typeof value === "string" && (MAPPING_ROW_STATUSES as readonly string[]).includes(value)) {
    return value as MappingRowStatus;
  }
  throw new Error(
    value === undefined || value === null || value === ""
      ? "Choose a mapping status (open, addressed or partially addressed) before saving this row."
      : `Unknown mapping status "${String(value)}". Use open, addressed or partially_addressed.`,
  );
}

/**
 * Saves a /mappings row as the person's decision about available parent tactics.
 * Removed selections are recorded as rejected, and unavailable relationships
 * retain their coverage and pair history. The saved status wins over any S4 run.
 */
async function saveMappingTableRowChange(args: {
  gap_id: string;
  tactic_ids: string[];
  mapping_status: MappingRowStatus;
  actor_name: string;
  actor_function: ActorFunction;
  rationale: string;
}): Promise<{ decision_event_id: string; parent_tactic_ids: string[] }> {
  if (!inWorkspaceTransaction()) return withWorkspaceTransaction(() => saveMappingTableRow(args));
  const mapping_status = requireMappingRowStatus(args.mapping_status);
  const rationale = requireRationale(args.rationale);
  const uniqueIds = args.tactic_ids;
  const previous = await loadState();
  // Reserve every existing parent before any removal or assignment can lock the gap.
  await lockAssessmentOwners({
    tactic_ids: [...uniqueIds, ...previous.coverages.filter(c => !c.expansion_id && c.gap_id === args.gap_id).map(c => c.tactic_id)],
    gap_ids: [args.gap_id],
  });
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (!gapEligibleForMapping(gap.status)) {
    throw new TrustedApplicationError("Only live gaps eligible for mapping can be edited here.");
  }
  if (mapping_status !== "open" && uniqueIds.length === 0) {
    throw new TrustedApplicationError("Addressed or partially addressed rows need at least one tactic.");
  }
  const availableIds = new Set(state.tactics.filter(tacticEligibleForMapping).map(tactic => tactic.id));
  if (uniqueIds.some(id => !availableIds.has(id))) {
    throw new TrustedApplicationError("One or more selected tactics are no longer available for mapping. Reopen the row and select available tactics.");
  }
  const current = state.coverages
    .filter(c => !c.expansion_id && c.gap_id === args.gap_id && availableIds.has(c.tactic_id))
    .map(c => c.tactic_id);
  const removed = current.filter((id) => !uniqueIds.includes(id));
  const saved = humanMappingRow(state, args.gap_id);
  if (saved?.mapping_status === mapping_status && !removed.length && uniqueIds.length === current.length && uniqueIds.every(id => current.includes(id) && state.mapping_suggestions.some(row => row.gap_id === args.gap_id && row.tactic_id === id && row.status === "accepted"))) return { decision_event_id: "", parent_tactic_ids: state.tactics.map(tactic => tactic.id) };
  const actor = { actor_name: args.actor_name, actor_function: args.actor_function };
  for (const tactic_id of removed) {
    await unassignTacticFromGap({ gap_id: args.gap_id, tactic_id, rationale, ...actor });
  }
  for (const tactic_id of uniqueIds) {
    if (current.includes(tactic_id)) {
      await upsertMappingSuggestion({ gap_id: args.gap_id, tactic_id, status: "accepted", ...actor, note: rationale });
    } else {
      await assignTacticToGap({ gap_id: args.gap_id, tactic_id, ...actor, note: rationale, human: true });
    }
  }
  for (const old of state.mapping_suggestions.filter((m) => m.gap_id === args.gap_id && isMappingRowKey(m.tactic_id))) {
    await db()
      .delete(t.mappingSuggestions)
      .where(and(eq(t.mappingSuggestions.gap_id, args.gap_id), eq(t.mappingSuggestions.tactic_id, old.tactic_id)));
  }
  await db().insert(t.mappingSuggestions).values({
    gap_id: args.gap_id,
    tactic_id: `${HUMAN_MAPPING_ROW_PREFIX}${mapping_status}`,
    status: "accepted",
    lock: makeLock(args.actor_name, args.actor_function, rationale),
  });
  const decisionEventId = await appendAudit(
    args.actor_name,
    args.actor_function,
    "mapping",
    args.gap_id,
    "save_mapping_row",
    `${mapping_status} · ${uniqueIds.join(", ") || "none"}${removed.length ? ` · removed ${removed.join(", ")}` : ""}: ${rationale}`,
  );
  return { decision_event_id: decisionEventId, parent_tactic_ids: state.tactics.map(tactic => tactic.id) };
}

/**
 * A person rejects a gap ↔ tactic mapping. A pair already committed (by S4 or
 * anyone) is removed like unassignTacticFromGap, which needs a rationale. Either
 * way the pair is recorded as rejected, so no later model run maps it again.
 */
async function rejectMappingChange(args: {
  gap_id: string;
  tactic_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const tactic = state.tactics.find((x) => x.id === args.tactic_id);
  if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
  const covered = state.coverages.find(
    (c) => !c.expansion_id && c.gap_id === args.gap_id && c.tactic_id === args.tactic_id,
  );
  if (covered) {
    await unassignTacticFromGap({
      gap_id: args.gap_id,
      tactic_id: args.tactic_id,
      rationale: args.note ?? "",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
  } else {
    await upsertMappingSuggestion({
      ...args,
      status: "rejected",
      note: args.note || "Rejected mapping suggestion.",
    });
  }
}

async function upsertResidualGapSuggestion(args: {
  parent_gap_id: string;
  statement: string;
  reasons: string[];
  status: "candidate" | "accepted" | "rejected";
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}, transaction?: Pick<ReturnType<typeof db>, "select" | "update" | "insert">) {
  const d = transaction ?? db();
  const state = transaction ? await readState(transaction) : await loadState();
  const row = {
    parent_gap_id: args.parent_gap_id,
    statement: args.statement,
    reasons: args.reasons,
    status: args.status,
    lock: makeLock(args.actor_name, args.actor_function, args.note),
  };
  const existing = state.residual_gap_suggestions.find((m) => m.parent_gap_id === args.parent_gap_id);
  if (existing) {
    await d
      .update(t.residualGapSuggestions)
      .set({
        statement: row.statement,
        reasons: row.reasons,
        status: row.status,
        lock: row.lock,
      })
      .where(eq(t.residualGapSuggestions.parent_gap_id, args.parent_gap_id));
    return;
  }
  await d.insert(t.residualGapSuggestions).values(row);
}

async function consumeResidualRecord(args: {
  gap_id: string;
  statement: string;
  domain: EvidenceDomain;
  rationale: string;
  review_status: "candidate" | "accepted" | "rejected";
  created_gap_id: string | null;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const existing = state.residuals.find((row) => row.gap_id === args.gap_id);
  const lock =
    args.review_status === "candidate"
      ? existing?.lock.locked
        ? existing.lock
        : unlocked()
      : makeLock(args.actor_name, args.actor_function, args.note);
  const row = {
    statement: args.statement,
    domain: args.domain,
    draft_rationale: args.rationale || existing?.draft_rationale || "",
    review_status: args.review_status,
    created_gap_id: args.created_gap_id,
    lock,
  };
  if (existing) {
    if (
      (existing.review_status === "accepted" || existing.review_status === "rejected") &&
      args.review_status === "candidate"
    ) {
      return;
    }
    await db().update(t.residuals).set(row).where(eq(t.residuals.id, existing.id));
    return;
  }
  await db().insert(t.residuals).values({
    id: await allocateId(
      "RES",
      state.residuals.map((r) => r.id),
    ),
    gap_id: args.gap_id,
    ...row,
  });
}

/** Leftover rows a human has saved and not yet accepted or rejected. */
export async function listResidualGapDrafts() {
  return persistedResidualGaps(await loadState());
}

function savedResidualDraft(state: IegpState, parent_gap_id: string) {
  return state.residual_gap_suggestions.find(
    (row) => row.parent_gap_id === parent_gap_id && row.status === "candidate",
  );
}

export async function acceptResidualGap(args: {
  parent_gap_id: string;
  statement?: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const parent = state.gaps.find((g) => g.id === args.parent_gap_id);
  if (!parent) throw new TrustedApplicationError("Parent gap not found", "not_found", 404);
  const rejected = state.residual_gap_suggestions.find(
    (row) => row.parent_gap_id === args.parent_gap_id && row.status === "rejected",
  );
  if (rejected) {
    throw new TrustedApplicationError("That leftover was rejected. It will not be suggested again.");
  }
  if (state.gaps.some((g) => g.parent_gap_id === args.parent_gap_id)) {
    throw new TrustedApplicationError("A child gap already exists for this leftover.");
  }
  const saved = savedResidualDraft(state, args.parent_gap_id);
  if (!saved && !args.statement?.trim()) {
    throw new TrustedApplicationError("No leftover residual to accept.");
  }
  const statement = (args.statement || saved?.statement || "").trim();
  if (!statement) throw new TrustedApplicationError("Statement is required.");
  const childId = await createGap({
    statement,
    domain: parent.domain,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Accepted leftover as a new Open gap. Parent statement preserved.",
    parent_gap_id: args.parent_gap_id,
  });
  if (parent.status !== "validated_addressed" && parent.status !== "excluded") {
    await lockGapStatus({
      gap_id: args.parent_gap_id,
      status: "validated_addressed",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note:
        args.note ||
        "Human split: covered portion locked as Addressed. Residual accepted as a new Open gap. Parent statement preserved.",
    });
  }
  await upsertResidualGapSuggestion({
    parent_gap_id: args.parent_gap_id,
    statement,
    reasons: saved?.reasons ?? ["Human accepted residual as a new gap."],
    status: "accepted",
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Accepted leftover as a new gap.",
  });
  await consumeResidualRecord({
    gap_id: args.parent_gap_id,
    statement,
    domain: parent.domain,
    rationale: (saved?.reasons ?? []).join(" "),
    review_status: "accepted",
    created_gap_id: childId,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Accepted leftover as a new gap.",
  });
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "residual_gap",
    args.parent_gap_id,
    "accept_residual_gap",
    `${args.parent_gap_id} → ${childId}`,
  );
  await recordResidualEdit(args, "accept", saved?.statement ?? null, `${childId}: ${statement}`);
  return childId;
}

/** Leftover decisions carry the reviewer's note as the edit rationale when there is one. */
async function recordResidualEdit(
  args: { parent_gap_id: string; actor_name: string; actor_function: ActorFunction; note?: string },
  action: "accept" | "edit" | "reject",
  before: string | null,
  after: string | null,
) {
  // Every leftover decision leaves its record, with or without a reason (KAN-90).
  await recordEdit({
    stage: "S6",
    entity_type: "residual_gap",
    entity_id: args.parent_gap_id,
    field: "leftover",
    action,
    before,
    after,
    rationale: args.note,
    rationale_optional: true,
    actor: { name: args.actor_name, function: args.actor_function },
  });
}

export async function modifyResidualGap(args: {
  parent_gap_id: string;
  statement: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const statement = args.statement.trim();
  if (!statement) throw new TrustedApplicationError("Statement is required.");
  const state = await loadState();
  const parent = state.gaps.find((g) => g.id === args.parent_gap_id);
  if (!parent) throw new TrustedApplicationError("Parent gap not found", "not_found", 404);
  const existing = state.residual_gap_suggestions.find((row) => row.parent_gap_id === args.parent_gap_id);
  if (existing?.status === "accepted" || existing?.status === "rejected") {
    throw new TrustedApplicationError("That leftover is already locked.");
  }
  await upsertResidualGapSuggestion({
    parent_gap_id: args.parent_gap_id,
    statement,
    reasons: existing?.reasons ?? ["Human modified the leftover statement."],
    status: "candidate",
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Modified residual statement.",
  });
  await consumeResidualRecord({
    gap_id: args.parent_gap_id,
    statement,
    domain: parent.domain,
    rationale: (existing?.reasons ?? ["Human modified the leftover statement."]).join(" "),
    review_status: "candidate",
    created_gap_id: null,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Modified residual statement.",
  });
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "residual_gap",
    args.parent_gap_id,
    "modify_residual_gap",
    statement.slice(0, 180),
  );
  await recordResidualEdit(args, "edit", existing?.statement ?? null, statement);
}

export async function rejectResidualGap(args: {
  parent_gap_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const parent = state.gaps.find((g) => g.id === args.parent_gap_id);
  if (!parent) throw new TrustedApplicationError("Parent gap not found", "not_found", 404);
  if (state.gaps.some((g) => g.parent_gap_id === args.parent_gap_id)) {
    throw new TrustedApplicationError("A child gap already exists for this leftover.");
  }
  const saved = savedResidualDraft(state, args.parent_gap_id);
  await upsertResidualGapSuggestion({
    parent_gap_id: args.parent_gap_id,
    statement: saved?.statement ?? parent.statement,
    reasons: saved?.reasons ?? ["Human rejected this leftover."],
    status: "rejected",
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Rejected leftover-as-new-gap suggestion.",
  });
  await consumeResidualRecord({
    gap_id: args.parent_gap_id,
    statement: saved?.statement ?? parent.statement,
    domain: parent.domain,
    rationale: (saved?.reasons ?? ["Human rejected this leftover."]).join(" "),
    review_status: "rejected",
    created_gap_id: null,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note || "Rejected leftover-as-new-gap suggestion.",
  });
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "residual_gap",
    args.parent_gap_id,
    "reject_residual_gap",
    `${args.parent_gap_id} leftover suppressed`,
  );
  await recordResidualEdit(args, "reject", saved?.statement ?? null, null);
}

/** Create a gap with inherited metadata, constituent need and audit in the caller’s transaction. */
export async function createGap(args: {
  name?: string;
  statement?: string;
  domain?: EvidenceDomain;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
  parent_gap_id?: string | null;
  settings?: string[];
  /** Who it affects and where (KAN-49), entered with the gap (KAN-52). A split child inherits its parent's. */
  metadata?: unknown;
  /** An existing need to become this gap's primary need (a need moved out of another gap). */
  need_id?: string;
  /** Provenance for a gap promoted from a rejected S2 candidate: its source and quote. */
  source_id?: string;
  source_quote?: string;
  /** An explicit objective, e.g. inherited from the gap an S2 split took this one from. */
  objective_id?: string;
  /** The gap an accepted S2 split suggestion took this one from (KAN-97). */
  origin_gap_id?: string | null;
  /** Provenance of the need made from source_id/source_quote (KAN-97). */
  need_provenance?: NeedProvenance;
}, transaction?: StoreTransaction): Promise<string> {
  if (!inWorkspaceTransaction()) {
    await loadState();
    return withWorkspaceTransaction(() => createGap(args, transaction));
  }
  await ensureSchema();
  // Wait for any shared context save before reading the objective assignment.
  await db().execute(sql`LOCK TABLE gaps IN ROW EXCLUSIVE MODE`);
  // The description is what evidence is missing; a person may give only the title (KAN-52).
  const statement = (args.statement ?? "").trim() || (args.name ?? "").trim();
  if (!statement) throw new TrustedApplicationError("Give the gap a title or a description.");
  const domain = args.domain && EVIDENCE_DOMAINS.includes(args.domain) ? args.domain : "unmet_need";
  const state = transaction ? await readState(transaction) : await loadState();
  // Linked to the first objective once setup has named one; a blank plan has none yet.
  const obj = state.objectives[0];
  if (args.objective_id && !state.objectives.some(objective => objective.id === args.objective_id)) {
    throw new TrustedApplicationError("Choose one of the plan's objectives.");
  }
  // Split and rewrite children carry the parent's settings through.
  let settings = normalizeSettings(args.settings ?? []);
  let metadata = normalizeGapMetadata(args.metadata ?? {});
  let objectiveId = obj?.id ?? "";
  if (args.parent_gap_id) {
    const parent = state.gaps.find((g) => g.id === args.parent_gap_id);
    if (!parent) throw new TrustedApplicationError("Parent gap not found", "not_found", 404);
    // A child answers the same objective as its parent (KAN-97).
    if (parent.objective_id) objectiveId = parent.objective_id;
    if (!args.settings) settings = parent.settings;
    // …and its metadata (KAN-49): who it affects and where do not change on a split.
    if (args.metadata === undefined) metadata = parent.metadata;
  }
  const name = args.name?.trim() || gapNameFromStatement(statement);
  const id = await allocateId(
    "GAP",
    state.gaps.map((g) => g.id),
    transaction,
  );
  await (transaction ?? db()).insert(t.gaps).values({
    id,
    name,
    statement,
    domain,
    objective_id: args.objective_id ?? objectiveId,
    status: "validated_open",
    exclusion_reason: null,
    exclusion_note: null,
    lock: makeLock(args.actor_name, args.actor_function, args.note),
    parent_gap_id: args.parent_gap_id ?? null,
    computed_status: "validated_open",
    status_override: null,
    retired: false,
    human_validated: false,
    parked_at: null,
    parked_reason: null,
    settings,
    metadata,
    origin_gap_id: args.origin_gap_id ?? null,
    number: await allocateNumber("gap_number", Math.max(0, ...state.gaps.map((gap) => gap.number)) + 1, transaction),
  });
  await appendAudit(args.actor_name, args.actor_function, "gap", id, "create", name, transaction);
  if (args.need_id) {
    await linkNeedOntoGap(args.need_id, id, "primary", transaction);
  } else if (args.source_id && state.sources.some((s) => s.id === args.source_id)) {
    await insertNeedForGap({
      gapId: id,
      sourceId: args.source_id,
      statement,
      sourceQuote: args.source_quote?.trim() || statement,
      role: "primary",
      actor_function: args.actor_function,
      provenance: args.need_provenance,
    }, transaction);
  }
  await syncComputedGapStatuses(id, undefined, transaction);
  if (args.parent_gap_id) await syncComputedGapStatuses(args.parent_gap_id, undefined, transaction);
  await ensureGapHasConstituentNeed(id, transaction);
  return id;
}

/**
 * Human edit of a gap's name, statement and domain. Rationale is required; each
 * changed field is filed as an edit record with its before and after value, and
 * the gap is locked to the editor. No stage rewrites an existing gap's text: S2
 * re-runs only add needs onto a gap they judge a duplicate.
 */
export const modifyGap = atomic(async function modifyGap(args: {
  gap_id: string;
  /** Snapshot captured when the editor opened; required at the save boundary. */
  expected_gap?: unknown;
  name?: string;
  statement?: string;
  domain?: EvidenceDomain | string;
  rationale?: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const rationale = requireRationale(args.rationale ?? args.note);
  await ensureSchema();
  return withWorkspaceTransaction(async () => {
    await lockObjectiveContext();
    const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [args.gap_id] });
    const state = await readState();
    const gap = state.gaps.find((g) => g.id === args.gap_id);
    if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
    if (gap.retired) throw new TrustedApplicationError("This gap was retired by a split or rewrite. Edit the live gap.");
    const name = args.name === undefined ? undefined : args.name.trim();
    const statement = args.statement === undefined ? undefined : args.statement.trim();
    if (name !== undefined && !name) throw new TrustedApplicationError("Gap name is required.");
    if (statement !== undefined && !statement) throw new TrustedApplicationError("Statement is required.");
    const domain = args.domain === undefined || args.domain === "" ? undefined : args.domain;
    if (domain !== undefined && !EVIDENCE_DOMAINS.includes(domain as EvidenceDomain)) {
      throw new TrustedApplicationError("Unknown evidence domain.");
    }
    requireGapEditSnapshot(gap, args.expected_gap);
    const changes = diffFields(gap, { name, statement, domain });
    if (changes.length === 0) throw new TrustedApplicationError("Nothing changed.");
    const reworded = changes.some(change => change.field === "name" || change.field === "statement");
    if (reworded && gap.human_validated) {
      await recordEdit({
        stage: "S2", entity_type: "gap", entity_id: gap.id, field: "confirmation", action: "edit",
        before: JSON.stringify({ validated_by: gap.validated_by, validated_at: gap.validated_at, rationale: gap.validation_rationale }),
        after: "Needs confirming", rationale, actor: { name: args.actor_name, function: args.actor_function },
      });
    }
    await db()
      .update(t.gaps)
      .set({
        ...(name !== undefined ? { name } : {}),
        ...(statement !== undefined ? { statement } : {}),
        ...(domain !== undefined ? { domain: domain as EvidenceDomain } : {}),
        ...(reworded ? { human_validated: false, ...NOT_CONFIRMED } : {}),
        lock: makeLock(args.actor_name, args.actor_function, rationale),
      })
      .where(eq(t.gaps.id, args.gap_id));
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "gap",
      args.gap_id,
      "modify",
      `${changes.map((c) => c.field).join(", ")}: ${rationale}`,
    );
    for (const change of changes) {
      const edit = await recordEdit({
        stage: "S2", entity_type: "gap", entity_id: gap.id, ...change, action: "edit",
        rationale, actor: { name: args.actor_name, function: args.actor_function },
      });
      if (change.field === "statement") {
        const { requirePriorityContextReview } = await import("@/modules/stages/s8-prioritization/module");
        await requirePriorityContextReview({ gap_id: gap.id, reason: rationale, actor: { name: args.actor_name, function: args.actor_function }, event_id: edit.id });
      }
    }
    await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: "Gap design changed.", actor_name: args.actor_name, actor_function: args.actor_function });
    return changes;
  });
});

export async function lockTactic(args: {
  tactic_id: string;
  expected_tactic?: unknown;
  status: IegpState["tactics"][0]["status"];
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  return modifyTactic({ ...args, rationale: args.note });
}

async function applyTacticStatus(args: {
  tactic_id: string;
  status: IegpState["tactics"][0]["status"];
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  const tactic = state.tactics.find((x) => x.id === args.tactic_id);
  if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
  const prev = tactic.status;
  await db()
    .update(t.tactics)
    .set({
      status: args.status,
      lock: makeLock(args.actor_name, args.actor_function, args.note),
    })
    .where(eq(t.tactics.id, args.tactic_id));
  if (prev !== args.status) {
    // Reload after the status write so sync sees planned/ongoing/completed on this connection.
    const fresh = await loadState();
    const related = fresh.coverages.filter((c) => c.tactic_id === args.tactic_id);
    for (const c of related) {
      const residuals = fresh.residuals.filter((r) => r.gap_id === c.gap_id);
      for (const r of residuals) {
        await db()
          .update(t.residuals)
          .set({ lock: unlocked() })
          .where(eq(t.residuals.id, r.id));
      }
    }
    for (const c of related) {
      await syncComputedGapStatuses(c.gap_id);
    }
  }
}

/**
 * S1 output: the domain source document and its blocks, with no extraction. The
 * modular parse stage stops here; extraction stages commit against `source_id`.
 */
export const persistSourceAndBlocks = atomic(async function persistSourceAndBlocks(args: {
  title: string;
  source_type: IegpState["sources"][0]["source_type"];
  stakeholder_function: ActorFunction;
  text: string;
  filename?: string;
  /**
   * Blocks the parse LLM already decided. When omitted (test stub, typed
   * notes) the text is split mechanically.
   */
  sections?: { heading: string; text: string; location: string }[];
}): Promise<{ source_id: string; blocks: IegpState["blocks"] }> {
  const state = await loadState();
  const sourceId = await allocateId("SRC", state.sources.map((s) => s.id));
  await db().insert(t.sources).values({
    id: sourceId,
    filename: args.filename ?? args.title.replaceAll(" ", "_") + ".txt",
    title: args.title,
    source_type: args.source_type,
    stakeholder_function: args.stakeholder_function,
    ingested_at: now(),
    full_text: args.text,
  });
  const sections =
    args.sections ??
    splitSourceIntoBlocks(args.text, args.title).map((section) => ({
      ...section,
      location: section.heading === "Note" ? "Uploaded note" : section.heading,
    }));
  const blocks = sections.map((section, i) => ({
    id: `${sourceId}-B${String(i + 1).padStart(2, "0")}`,
    source_id: sourceId,
    heading: section.heading,
    text: section.text,
    location: section.location,
  }));
  if (blocks.length) await db().insert(t.sourceBlocks).values(blocks);
  return { source_id: sourceId, blocks };
});

export type CandidateNeedRow = {
  id: string;
  domain?: EvidenceDomain;
  statement: string;
  source_quote: string;
  /**
   * Explicit link to an existing live gap. Without it, the need belongs to the
   * gap row in the same commit that carries the same candidate `id`.
   */
  gap_id?: string | null;
  /** The S2 run, candidate row and source block this need came from (KAN-97). */
  provenance?: NeedProvenance;
};

/**
 * A candidate the S2 judge found to overlap an existing gap (KAN-74): it becomes a
 * suggestion for a person, never a gap, until someone accepts a merge or a split.
 */
export type OverlapRow = {
  /** The candidate's id in this run. */
  id: string;
  gap_id: string;
  run_id: string;
  candidate_row_id?: string | null;
  block_id?: string | null;
  requires_current_citation?: boolean;
  source_context?: SourceContext | null;
  name: string;
  statement: string;
  domain: EvidenceDomain;
  source_quote: string;
  shared_part: string;
  new_part: string;
  merged_name: string;
  merged_statement: string;
  split_name: string;
  split_statement: string;
};

/** Take the workspace stage lock inside the caller's transaction before consuming evidence or its review. */
async function lockExtractionStage(stage: "S2" | "S3"): Promise<void> {
  await db().execute(sql`select pg_advisory_xact_lock(hashtext(current_schema()), hashtext(${`extraction:${stage}`}))`);
}

/**
 * Serialize the short persistence phase of concurrent extraction runs in this workspace.
 * Model calls finish before taking this lock. The next writer sees the previous run's evidence.
 */
export function withExtractionCommit<T>(stage: "S2" | "S3", persist: () => Promise<T>): Promise<T> {
  return withWorkspaceTransaction(async () => {
    await lockExtractionStage(stage);
    return persist();
  });
}

/**
 * Commits a judged candidate set against an existing source. The S2/S3 LLM
 * stages decide what the set is and which rows repeat an existing record; this
 * function only persists those decisions:
 * - a gap with `duplicate_of` joins that live gap (its need is linked there);
 *   otherwise it is inserted as a new gap. An unknown id throws.
 * - an overlap row becomes a pending suggestion on its gap; no gap is created.
 * - a need links to the gap named by `gap_id`, or to the gap row with its
 *   candidate id. A need with neither throws: nothing is linked by similarity.
 * - a need joining a gap a person already validated (its status, or its priority
 *   in `validated_gap_ids`) flags the gap "new source added" (KAN-74).
 * - a tactic with `duplicate_of` is skipped (the id must exist); otherwise it is
 *   inserted. Only rows the S3 judge accepted are passed here, so they are
 *   stored accepted as that judge's decision unless a row says `candidate`.
 * Mapping is S4's job and leftovers are S6's: neither happens here.
 */
export const commitExtractedRecords = atomic(async function commitExtractedRecords(args: {
  source_id: string;
  title: string;
  stakeholder_function: ActorFunction;
  actor_name: string;
  actor_function: ActorFunction;
  needs: CandidateNeedRow[];
  gaps: ExtractedGap[];
  tactics: (ExtractedTactic & { finding_key?: string })[];
  overlaps?: OverlapRow[];
  /** S2 and S3 require retained block provenance on every generated record. */
  require_grounded_sources?: boolean;
  /** Gaps whose priority a person validated (S8 keeps those), so a new source on them is flagged. */
  validated_gap_ids?: string[];
  /** @deprecated Ignored. Mapping runs only as S4. */
  apply_mappings?: boolean;
}): Promise<{
  need_ids: string[];
  gap_ids: string[];
  tactic_ids: string[];
  merged_gap_ids: string[];
  skipped_tactic_ids: string[];
  /** The gap each gap row (or need with a gap_id) joined or became, by candidate id. */
  gap_id_by_row: Record<string, string>;
  /** The suggestion each overlap row became, by candidate id. */
  suggestion_id_by_row: Record<string, string>;
  /** Validated gaps a new source joined; they now show "New source added". */
  flagged_gap_ids: string[];
}> {
  await lockSourceCitationOwner(args.source_id);
  const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [...args.gaps.flatMap(g => g.duplicate_of ? [g.duplicate_of] : []), ...args.needs.flatMap(n => n.gap_id ? [n.gap_id] : [])] });
  const state = await loadState();
  const sourceId = args.source_id;
  // Linked to the first objective once setup has named one; a blank plan has none yet.
  const obj = state.objectives[0];
  if (!state.sources.some((s) => s.id === sourceId)) {
    throw new Error(`Source ${sourceId} not found. Nothing was saved.`);
  }

  const groundedContext = async (blockId: string | null | undefined, quote: string) =>
    args.require_grounded_sources ? requireRetainedSourceQuote(sourceId, blockId, quote) : null;

  // Validate every judged reference before writing anything.
  const liveGaps = new Map(state.gaps.filter(isLiveGap).map((g) => [g.id, g]));
  // A repeat of a gap a person excluded or parked joins that gap as provenance
  // and leaves it excluded or parked: a re-run never re-opens a human decision.
  const setAsideGaps = new Map(
    state.gaps
      .filter((g) => !g.retired && (g.status === "excluded" || Boolean(g.parked_at)))
      .map((g) => [g.id, g]),
  );
  const tacticIdsKnown = new Set(state.tactics.map((x) => x.id));
  const gapRows = new Map(args.gaps.map((g) => [g.id, g]));
  for (const gap of args.gaps) {
    if (gap.duplicate_of && !liveGaps.has(gap.duplicate_of) && !setAsideGaps.has(gap.duplicate_of)) {
      throw new Error(
        `Gap candidate ${gap.id} is marked a duplicate of ${gap.duplicate_of}, which is not a live gap (nor an excluded or parked one). Nothing was saved.`,
      );
    }
  }
  for (const overlap of args.overlaps ?? []) {
    if (!liveGaps.has(overlap.gap_id) && !setAsideGaps.has(overlap.gap_id)) {
      throw new Error(
        `Gap candidate ${overlap.id} is marked as overlapping ${overlap.gap_id}, which is not a gap in the plan. Nothing was saved.`,
      );
    }
  }
  for (const tac of args.tactics) {
    if (tac.duplicate_of && !tacticIdsKnown.has(tac.duplicate_of)) {
      throw new Error(
        `Tactic candidate ${tac.id} is marked a duplicate of ${tac.duplicate_of}, which is not a known tactic. Nothing was saved.`,
      );
    }
  }
  const needByGapRow = new Map<string, CandidateNeedRow>();
  const needsOnExistingGaps: CandidateNeedRow[] = [];
  for (const need of args.needs) {
    if (need.gap_id) {
      // A repeat of a gap a person set aside joins it too, and leaves it set aside.
      if (!liveGaps.has(need.gap_id) && !setAsideGaps.has(need.gap_id)) {
        throw new Error(`Need candidate ${need.id} links to ${need.gap_id}, which is not a live gap. Nothing was saved.`);
      }
      needsOnExistingGaps.push(need);
    } else if (gapRows.has(need.id)) {
      needByGapRow.set(need.id, need);
    } else {
      throw new Error(
        `Need candidate ${need.id} has no gap: give it gap_id or commit it with the gap row of the same id. Nothing was saved.`,
      );
    }
  }

  const needIds = state.needs.map((n) => n.id);
  const hasPrimary = new Set(
    state.need_gap_links.filter((l) => l.role === "primary").map((l) => l.gap_id),
  );
  const createdNeedIds: string[] = [];
  const createdGapIds: string[] = [];
  const mergedGapIds: string[] = [];
  const gapIdByRow: Record<string, string> = {};
  const suggestionIdByRow: Record<string, string> = {};
  const flaggedGapIds: string[] = [];
  // A person has already judged these: a new source on them is worth a second look.
  const validatedPriority = new Set(args.validated_gap_ids ?? []);
  const reviewed = new Set(
    state.gaps.filter((g) => g.human_validated || validatedPriority.has(g.id)).map((g) => g.id),
  );

  // The same passage can support different questions and appear in different blocks.
  const evidenceKey = (gapId: string, quote: string, domain: string, statement: string, blockId?: string | null) =>
    JSON.stringify([gapId, sourceFindingKey(sourceId, quote, domain, statement), blockId ?? null]);
  const attached = new Set<string>();
  const historical = new Map<string, IegpState["needs"]>();
  const sourceBlocks = state.blocks.filter(block => block.source_id === sourceId);
  const sourceNeeds = new Map(state.needs.filter(need => need.source_id === sourceId).map(need => [need.id, need]));
  for (const link of state.need_gap_links) {
    const need = sourceNeeds.get(link.need_id);
    if (!need) continue;
    const blockId = args.require_grounded_sources && !need.source_context ? null : need.block_id;
    attached.add(evidenceKey(link.gap_id, need.source_quote ?? need.statement, need.domain, need.statement, blockId));
    if (!need.source_context && need.source_quote?.trim()) {
      const key = JSON.stringify([link.gap_id, squashText(need.source_quote)]);
      const earlier = historical.get(key) ?? [];
      earlier.push(need);
      historical.set(key, earlier);
    }
  }

  const addNeed = async (args2: {
    gapId: string;
    statement: string;
    quote: string;
    domain: EvidenceDomain;
    provenance?: NeedProvenance;
  }) => {
    const blockId = args2.provenance?.block_id;
    const context = await groundedContext(blockId, args2.quote);
    const key = evidenceKey(args2.gapId, args2.quote || args2.statement, args2.domain, args2.statement, blockId);
    if (attached.has(key)) return;
    attached.add(key);
    if (blockId) {
      const matches = historical.get(JSON.stringify([args2.gapId, squashText(args2.quote)])) ?? [];
      const compatible = matches.filter(need => !need.candidate_row_id || evidenceKey(
        args2.gapId, need.source_quote ?? need.statement, need.domain, need.statement, blockId,
      ) === key);
      const exact = compatible.find(need => need.block_id === blockId);
      if (exact && context) {
        await db().update(t.needs).set({ source_context: context }).where(eq(t.needs.id, exact.id));
        return;
      }
      const unassigned = compatible.filter(need => !need.block_id);
      if (unassigned.length === 1) {
        const legacy = unassigned[0]!;
        if (legacy.observed_block_ids?.includes(blockId)) return;
        const update = reconcileHistoricalCitation(sourceBlocks, args2.quote, blockId, legacy.observed_block_ids);
        if (update) {
          const citation = "block_id" in update ? { ...update, source_context: context } : update;
          await db().update(t.needs).set(citation).where(eq(t.needs.id, legacy.id));
          Object.assign(legacy, citation);
          return;
        }
      }
    }
    const needId = await allocateId("NEED", needIds);
    needIds.push(needId);
    createdNeedIds.push(needId);
    await insertNeedRow({
      id: needId,
      statement: args2.statement,
      source_quote: args2.quote,
      domain: args2.domain,
      stakeholder: args.stakeholder_function,
      source_id: sourceId,
      objective: obj,
      geography: state.asset.geography,
      provenance: { ...args2.provenance, source_context: context ?? args2.provenance?.source_context },
    });
    const role = hasPrimary.has(args2.gapId) ? "supporting" : "primary";
    hasPrimary.add(args2.gapId);
    await linkNeedOntoGap(needId, args2.gapId, role);
    if (reviewed.has(args2.gapId)) {
      await db()
        .update(t.gaps)
        .set({ new_source_at: now(), new_source_need_id: needId })
        .where(eq(t.gaps.id, args2.gapId));
      if (!flaggedGapIds.includes(args2.gapId)) flaggedGapIds.push(args2.gapId);
    }
  };

  for (const gapRow of args.gaps) {
    let gapId: string;
    if (gapRow.duplicate_of) {
      gapId = gapRow.duplicate_of;
      mergedGapIds.push(gapId);
    } else {
      gapId = await insertLiveOpenGap({
        name: gapRow.name,
        statement: gapRow.statement,
        domain: gapRow.domain,
        objectiveId: obj?.id ?? "",
      });
      createdGapIds.push(gapId);
    }
    gapIdByRow[gapRow.id] = gapId;
    const need = needByGapRow.get(gapRow.id);
    await addNeed({
      gapId,
      statement: need?.statement ?? gapRow.statement,
      quote: need?.source_quote ?? gapRow.source_quote,
      domain: gapRow.domain,
      provenance: need?.provenance ?? { block_id: gapRow.block_id, source_context: gapRow.source_context },
    });
  }
  for (const need of needsOnExistingGaps) {
    const gap = (liveGaps.get(need.gap_id!) ?? setAsideGaps.get(need.gap_id!))!;
    await addNeed({
      gapId: gap.id,
      statement: need.statement,
      quote: need.source_quote,
      domain: need.domain ?? gap.domain,
      provenance: need.provenance,
    });
    gapIdByRow[need.id] = gap.id;
  }
  for (const overlap of args.overlaps ?? []) {
    const id = newId("gsug");
    await db().insert(t.gapSuggestions).values({
      id,
      gap_id: overlap.gap_id,
      run_id: overlap.run_id,
      candidate_row_id: overlap.candidate_row_id ?? null,
      block_id: overlap.block_id ?? null,
      requires_current_citation: overlap.requires_current_citation ?? false,
      source_context: await groundedContext(overlap.block_id, overlap.source_quote) ?? overlap.source_context ?? null,
      source_id: sourceId,
      name: overlap.name,
      statement: overlap.statement,
      domain: overlap.domain,
      source_quote: overlap.source_quote,
      shared_part: overlap.shared_part,
      new_part: overlap.new_part,
      merged_name: overlap.merged_name,
      merged_statement: overlap.merged_statement,
      split_name: overlap.split_name,
      split_statement: overlap.split_statement,
      extra_sources: [],
      status: "pending",
      result_gap_id: null,
      decided_by: null,
      rationale: null,
      created_at: now(),
      decided_at: null,
    });
    suggestionIdByRow[overlap.id] = id;
  }

  const tacticIds = state.tactics.map((x) => x.id);
  const createdTacticIds: string[] = [];
  const skippedTacticIds: string[] = [];
  for (const tac of args.tactics) {
    const source_context = await groundedContext(tac.block_id, tac.source_quote) ?? tac.source_context ?? null;
    if (args.require_grounded_sources && tac.source_id !== sourceId) {
      throw new TrustedApplicationError("Tactic citation does not belong to this source.", "conflict", 409);
    }
    if (tac.duplicate_of) {
      const { attachTacticSource } = await import("@/modules/stages/s3-tactic-extract/suggestions");
      if (tac.source_quote?.trim()) await attachTacticSource({tactic_id: tac.duplicate_of, source_id: sourceId, source_quote: tac.source_quote, block_id: tac.block_id, source_context, finding_key: tac.finding_key ?? sourceFindingKey(sourceId, tac.source_quote, tac.type, tac.evidence_question, tac.name)});
      skippedTacticIds.push(tac.id);
      continue;
    }
    const tacticId = await allocateId("TAC", tacticIds);
    tacticIds.push(tacticId);
    createdTacticIds.push(tacticId);
    await db().insert(t.tactics).values({
      id: tacticId,
      name: tac.name,
      type: tac.type,
      description: `Extracted from ${args.title}. Inventory from the source, not ideation.`,
      evidence_question: tac.evidence_question,
      population: "",
      intervention: "",
      comparator: "",
      outcomes: "",
      geography: state.asset.geography,
      data_source: args.title,
      study_design: "",
      lifecycle_stage: "extracted",
      status: tac.status,
      review_status: tac.review_status ?? "accepted",
      start_date: null,
      evidence_available: null,
      owner: args.actor_name,
      function: args.actor_function,
      budget: null,
      intended_use: `Extracted from ${sourceId}`,
      lock: unlocked(),
      source_quote: (tac.source_quote ?? "").trim(),
      block_id: tac.block_id ?? null,
      source_context,
    });
    const { attachTacticSource } = await import("@/modules/stages/s3-tactic-extract/suggestions");
    if (tac.source_quote?.trim()) await attachTacticSource({tactic_id: tacticId, source_id: sourceId, source_quote: tac.source_quote, block_id: tac.block_id, source_context, finding_key: tac.finding_key ?? sourceFindingKey(sourceId, tac.source_quote, tac.type, tac.evidence_question, tac.name)});
  }

  await appendAudit(
    args.actor_name,
    args.actor_function,
    "source",
    sourceId,
    "ingest",
    `Committed ${args.title}; ${createdNeedIds.length} need(s), ${createdGapIds.length} new gap(s), ${mergedGapIds.length} joined as duplicates, ${Object.keys(suggestionIdByRow).length} overlap(s) to review, ${createdTacticIds.length} tactic(s), ${skippedTacticIds.length} duplicate tactic(s) skipped.`,
  );
  await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: "Accepted extracted supporting requirements changed.", ...args });
  // Tactic extraction adds inventory without mapping it to any gap.
  if (args.gaps.length || args.needs.length || args.overlaps?.length) {
    await syncComputedGapStatuses();
  }
  return {
    need_ids: createdNeedIds,
    gap_ids: createdGapIds,
    tactic_ids: createdTacticIds,
    merged_gap_ids: mergedGapIds,
    skipped_tactic_ids: skippedTacticIds,
    gap_id_by_row: gapIdByRow,
    suggestion_id_by_row: suggestionIdByRow,
    flagged_gap_ids: flaggedGapIds,
  };
});

/**
 * More sources for a pending suggestion: repeats of its candidate from other
 * documents in the same run (KAN-74). They follow the suggestion's outcome, so
 * no source is dropped whichever way a person decides.
 */
export const addSuggestionSources = atomic(async function addSuggestionSources(
  suggestionId: string,
  sources: GapSuggestionSource[],
): Promise<void> {
  if (sources.length === 0) return;
  await lockExtractionStage("S2");
  for (const sourceId of [...new Set(sources.map(source => source.source_id))].sort()) {
    await lockSourceCitationOwner(sourceId);
  }
  const [stored] = await db().select().from(t.gapSuggestions).where(eq(t.gapSuggestions.id, suggestionId)).for("update");
  if (!stored) throw new Error(`Suggestion ${suggestionId} not found. Nothing was saved.`);
  if (stored.status !== "pending") throw new TrustedApplicationError("Suggestion already decided. Rerun extraction to use the current review.");
  const extra = Array.isArray(stored.extra_sources) ? stored.extra_sources : [];
  const keyOf = (row: Omit<GapSuggestionSource, "domain"> & { domain?: string }) => JSON.stringify([
    sourceFindingKey(row.source_id, row.source_quote, row.domain ?? stored.domain, row.statement),
    row.provenance?.block_id ?? row.block_id ?? null,
  ]);
  const keys = new Set([keyOf(stored), ...extra.map(keyOf)]);
  const additions = sources.filter(row => {
    const key = keyOf(row);
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  if (additions.length) {
    const verified = await Promise.all(additions.map(source => verifySuggestionSource(source, stored.run_id)));
    await db().update(t.gapSuggestions).set({ extra_sources: [...extra, ...verified] }).where(eq(t.gapSuggestions.id, suggestionId));
  }
});

type SuggestionDecision = {
  suggestion_id: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
};

async function pendingSuggestion(id: string) {
  const state = await loadState();
  const suggestion = state.gap_suggestions.find((row) => row.id === id);
  if (!suggestion) throw new TrustedApplicationError("Suggestion not found.", "not_found", 404);
  if (suggestion.status !== "pending") throw new TrustedApplicationError("This suggestion was already decided.");
  const gap = state.gaps.find((row) => row.id === suggestion.gap_id);
  if (!gap || gap.retired) {
    throw new TrustedApplicationError("The gap this suggestion is about was split or rewritten. Reject it, or add the source by hand.");
  }
  return { state, suggestion, gap };
}

async function closeSuggestion(
  id: string,
  status: Exclude<GapSuggestionStatus, "pending">,
  args: SuggestionDecision & { result_gap_id?: string | null },
) {
  await db()
    .update(t.gapSuggestions)
    .set({
      status,
      result_gap_id: args.result_gap_id ?? null,
      decided_by: args.actor_name,
      rationale: args.rationale,
      decided_at: now(),
    })
    .where(eq(t.gapSuggestions.id, id));
}

/** Verify the current citation while retaining the original run and candidate IDs. */
async function verifySuggestionSource(source: GapSuggestionSource, runId: string) {
  const provenance = source.provenance ?? { run_id: runId, block_id: source.block_id };
  const citation = await resolveRetainedSourceQuote(source.source_id, provenance.block_id, source.source_quote);
  return { ...source, ...citation, provenance: { ...provenance, ...citation } };
}

/** Lock the cited sources and assessment before reading the current pending suggestion. */
async function lockGapSuggestionCitations(id: string) {
  const { suggestion, gap } = await pendingSuggestion(id);
  const sourceIds = new Set([suggestion.source_id, ...suggestion.extra_sources.map(source => source.source_id)]);
  for (const sourceId of [...sourceIds].sort()) await lockSourceCitationOwner(sourceId);
  const assessmentGapIds = await lockAssessmentOwners({ gap_ids: [gap.id] });
  await db().select({ id: t.gapSuggestions.id }).from(t.gapSuggestions).where(eq(t.gapSuggestions.id, id)).for("update");
  const current = await pendingSuggestion(id);
  const row = current.suggestion;
  const sources = [
    { source_id: row.source_id, statement: row.statement, source_quote: row.source_quote, block_id: row.block_id,
      provenance: { run_id: row.run_id, candidate_row_id: row.candidate_row_id, block_id: row.block_id,
        requires_current_citation: row.requires_current_citation } },
    ...row.extra_sources,
  ];
  if (current.gap.id !== gap.id || sources.some(source => !sourceIds.has(source.source_id))) {
    throw new TrustedApplicationError("This suggestion changed while you were reviewing it. Refresh and review it again.", "conflict", 409);
  }
  return { ...current, assessmentGapIds, sources: await Promise.all(sources.map(source => verifySuggestionSource(source, row.run_id))) };
}

/**
 * Accepts an overlap as a merge (KAN-75): the gap is reworded to cover the new
 * part (a person's wording, locked like any edit), the incoming source joins it
 * as a supporting need, and its tactic mappings are flagged for review because
 * they were judged against the old wording. The caller resets the gap's
 * validated priority (S8 owns that table).
 */
const acceptGapMergeChange = atomic(async function acceptGapMerge(
  args: SuggestionDecision & { name?: string; statement?: string },
): Promise<{ gap_id: string }> {
  const rationale = requireRationale(args.rationale);
  await lockExtractionStage("S2");
  const { suggestion, gap, sources, assessmentGapIds, state: before } = await lockGapSuggestionCitations(args.suggestion_id);
  const name = (args.name ?? suggestion.merged_name).trim();
  const statement = (args.statement ?? suggestion.merged_statement).trim();
  if (!name) throw new TrustedApplicationError("Give the merged gap a name.");
  if (!statement) throw new TrustedApplicationError("Give the merged gap a statement.");
  const changes = diffFields(gap, { name, statement });
  if (changes.length > 0) {
    // The wording before the merge is kept as a version of the gap (KAN-90).
    await insertGapVersion({
      live_gap_id: gap.id,
      retired_gap_id: gap.id,
      snapshot: gap,
      event: "merge",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
    // The wording a person confirmed changed: the gap needs confirming again (KAN-97).
    await db()
      .update(t.gaps)
      .set({ name, statement, lock: makeLock(args.actor_name, args.actor_function, rationale), human_validated: false, ...NOT_CONFIRMED })
      .where(eq(t.gaps.id, gap.id));
    if (gap.human_validated) {
      await recordEdit({
        stage: "S2",
        entity_type: "gap",
        entity_id: gap.id,
        field: "confirmation",
        action: "edit",
        before: gap.validated_by ? `Confirmed by ${gap.validated_by.name}` : "Confirmed",
        after: "Needs confirming",
        rationale: "The wording changed by merging an overlapping source, so the gap needs confirming again.",
        actor: { name: args.actor_name, function: args.actor_function },
      });
    }
    await recordFieldEdits({
      stage: "S2",
      entity_type: "gap",
      entity_id: gap.id,
      changes,
      rationale,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
  }
  for (const source of sources) {
    await insertNeedForGap({
      gapId: gap.id,
      sourceId: source.source_id,
      statement: source.statement,
      sourceQuote: source.source_quote,
      role: "supporting",
      actor_function: args.actor_function,
      provenance: source.provenance,
    });
  }
  await closeSuggestion(suggestion.id, "merged", { ...args, rationale });
  await appendAudit(args.actor_name, args.actor_function, "gap", gap.id, "merge_suggestion", rationale);
  await recordEdit({
    stage: "S2",
    entity_type: "gap",
    entity_id: gap.id,
    field: "suggestion",
    action: "accept",
    before: gap.statement,
    after: `merged: ${statement}`,
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
    signal_kind: "user_accepted_proposal",
  });
  await syncComputedGapStatuses(gap.id);
  await invalidateRelationshipAssessments({ before, gap_ids: assessmentGapIds, reason: "Accepted gap merge changed supporting requirements.", ...args });
  return { gap_id: gap.id };
});

/**
 * Accepts an overlap as a split (KAN-75): a new gap holds only the new part, with
 * the incoming source as its primary need; the shared part joins the existing gap
 * as a supporting need; and the two gaps are linked as related.
 */
export const acceptGapSplit = atomic(async function acceptGapSplit(
  args: SuggestionDecision & { name?: string; statement?: string },
): Promise<{ gap_id: string; new_gap_id: string }> {
  const rationale = requireRationale(args.rationale);
  await lockExtractionStage("S2");
  const { suggestion, gap, sources, assessmentGapIds, state: before } = await lockGapSuggestionCitations(args.suggestion_id);
  const name = (args.name ?? suggestion.split_name).trim();
  const statement = (args.statement ?? suggestion.split_statement).trim();
  if (!name) throw new TrustedApplicationError("Give the new gap a name.");
  if (!statement) throw new TrustedApplicationError("Give the new gap a statement.");
  // The new gap comes from the existing one (KAN-97): same objective, settings and who
  // it affects, a link back to it, and its source's provenance. Both stay live.
  const newGapId = await createGap({
    name,
    statement,
    domain: suggestion.domain,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: rationale,
    source_id: suggestion.source_id,
    source_quote: suggestion.source_quote,
    objective_id: gap.objective_id || undefined,
    settings: gap.settings,
    metadata: gap.metadata,
    origin_gap_id: gap.id,
    need_provenance: sources[0]!.provenance,
  });
  for (const source of sources.slice(1)) {
    await insertNeedForGap({
      gapId: newGapId,
      sourceId: source.source_id,
      statement: source.statement,
      sourceQuote: source.source_quote,
      role: "supporting",
      actor_function: args.actor_function,
      provenance: source.provenance,
    });
  }
  await insertNeedForGap({
    gapId: gap.id,
    sourceId: suggestion.source_id,
    statement: suggestion.shared_part,
    sourceQuote: suggestion.source_quote,
    role: "supporting",
    actor_function: args.actor_function,
    provenance: sources[0]!.provenance,
  });
  await linkRelatedGaps(gap.id, newGapId);
  await closeSuggestion(suggestion.id, "split", { ...args, rationale, result_gap_id: newGapId });
  await appendAudit(args.actor_name, args.actor_function, "gap", gap.id, "split_suggestion", `${newGapId}: ${rationale}`);
  await recordEdit({
    stage: "S2",
    entity_type: "gap",
    entity_id: gap.id,
    field: "suggestion",
    action: "split",
    before: gap.statement,
    after: `${newGapId}: ${statement}`,
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
    signal_kind: "user_accepted_proposal",
  });
  await invalidateRelationshipAssessments({ before, gap_ids: assessmentGapIds, reason: "Accepted gap split changed supporting requirements.", ...args });
  return { gap_id: gap.id, new_gap_id: newGapId };
});

/** Each gap lists the other as related; a link is never added twice. */
async function linkRelatedGaps(a: string, b: string) {
  const state = await loadState();
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    const gap = state.gaps.find((row) => row.id === from);
    if (!gap) continue;
    const related = gap.related_gap_ids ?? [];
    if (related.includes(to)) continue;
    await db().update(t.gaps).set({ related_gap_ids: [...related, to] }).where(eq(t.gaps.id, from));
  }
}

/** Rejects an overlap: nothing changes in the plan, and the suggestion stays on record. */
export const rejectGapSuggestion = atomic(async function rejectGapSuggestion(args: SuggestionDecision): Promise<GapSuggestion> {
  const rationale = requireRationale(args.rationale);
  await lockExtractionStage("S2");
  const state = await loadState();
  const suggestion = state.gap_suggestions.find((row) => row.id === args.suggestion_id);
  if (!suggestion) throw new TrustedApplicationError("Suggestion not found.", "not_found", 404);
  if (suggestion.status !== "pending") throw new TrustedApplicationError("This suggestion was already decided.");
  await closeSuggestion(suggestion.id, "rejected", { ...args, rationale });
  await appendAudit(args.actor_name, args.actor_function, "gap", suggestion.gap_id, "reject_suggestion", `${suggestion.id}: ${rationale}`);
  await recordEdit({
    stage: "S2",
    entity_type: "gap",
    entity_id: suggestion.gap_id,
    field: "suggestion",
    action: "reject",
    before: null,
    after: suggestion.statement,
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
    signal_kind: "user_rejected_proposal",
  });
  return suggestion;
});

/** A person has looked at the source that joined a validated gap (KAN-74). */
export async function clearNewSourceFlag(args: {
  gap_id: string;
  rationale: string;
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<void> {
  const rationale = requireRationale(args.rationale);
  const state = await loadState();
  const gap = state.gaps.find((row) => row.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (!gap.new_source_at) throw new TrustedApplicationError("This gap has no new source to review.");
  await db()
    .update(t.gaps)
    .set({ new_source_at: null, new_source_need_id: null })
    .where(eq(t.gaps.id, gap.id));
  await appendAudit(args.actor_name, args.actor_function, "gap", gap.id, "clear_new_source_flag", rationale);
  await recordEdit({
    stage: "S2",
    entity_type: "gap",
    entity_id: gap.id,
    field: "new_source",
    action: "validate",
    before: gap.new_source_need_id ?? null,
    after: "reviewed",
    rationale,
    actor: { name: args.actor_name, function: args.actor_function },
  });
}

export async function lockTacticReview(args: {
  tactic_id: string;
  expected_tactic?: unknown;
  review_status: "accepted" | "rejected";
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const rationale = requireRationale(args.note);
  if (!["accepted", "rejected"].includes(args.review_status)) throw new TrustedApplicationError("Invalid tactic review status.");
  await loadState();
  return withWorkspaceTransaction(async () => {
    const gapIds = await lockAssessmentOwners({ tactic_ids: [args.tactic_id] });
    const tactic = (await readState()).tactics.find(row => row.id === args.tactic_id);
    if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
    if (args.expected_tactic !== undefined && args.expected_tactic !== tacticEditVersion(tactic)) {
      throw new TrustedApplicationError("Tactic changed since you opened it. Your decision and reason have not been saved. Reopen the latest record before retrying.");
    }
    if (tactic.review_status === args.review_status) return;
    await db().update(t.tactics).set({ review_status: args.review_status, lock: makeLock(args.actor_name, args.actor_function, rationale) }).where(eq(t.tactics.id, args.tactic_id));
    await recordEdit({ stage: "S3", entity_type: "tactic", entity_id: args.tactic_id,
      field: "review_status", action: args.review_status === "accepted" ? "accept" : "reject",
      before: tactic.review_status, after: args.review_status, rationale,
      actor: { name: args.actor_name, function: args.actor_function },
    });
    if (gapIds.length) await syncComputedGapStatuses(gapIds);
  });
}

/** Tactic fields a person can edit on /tactics/[id]. Dates are YYYY-MM or YYYY-MM-DD, or blank. */
export const TACTIC_EDIT_FIELDS = [
  "name",
  "type",
  "evidence_question",
  "population",
  "intervention",
  "comparator",
  "outcomes",
  "study_design",
  "data_source",
  "geography",
  "start_date",
  "evidence_available",
  // KAN-50: the design's side panel also edits the budget and who leads the tactic.
  "budget",
  "owner",
  "function",
] as const;
export type TacticEditField = (typeof TACTIC_EDIT_FIELDS)[number];

const TACTIC_DATE_FIELDS = new Set<TacticEditField>(["start_date", "evidence_available"]);

/**
 * Human edit of a tactic. Only the fields the caller names change; rationale is
 * required, each change is filed as an edit record with before/after, and the
 * tactic is locked to the editor. No stage rewrites an existing tactic (S3 skips
 * a repeat as `duplicate_of`), so human values, dates included, survive re-runs.
 */
export const modifyTactic = atomic(async function modifyTactic(args: {
  tactic_id: string;
  expected_tactic?: unknown;
  status?: string;
  fields?: Partial<Record<TacticEditField, string | null>>;
  /** Legacy shape: name and evidence question at the top level. */
  name?: string;
  evidence_question?: string;
  /** A custom type to set (null clears it); omitted leaves it as it is (KAN-51). */
  custom_type?: CustomTacticType | null;
  rationale?: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const rationale = requireRationale(args.rationale ?? args.note);
  await loadState();
  return withWorkspaceTransaction(async () => {
    const assessmentGapIds = await lockAssessmentOwners({ tactic_ids: [args.tactic_id] });
    const state = await readState();
    const tactic = state.tactics.find((x) => x.id === args.tactic_id);
    if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
    if (args.expected_tactic !== undefined && args.expected_tactic !== tacticEditVersion(tactic)) {
      throw new TrustedApplicationError("Tactic changed since you opened it. Your values and reason have not been saved. Keep your draft or close and reopen the latest record before retrying.");
    }
    const draft: Partial<Record<TacticEditField, string | null>> = {
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.evidence_question !== undefined ? { evidence_question: args.evidence_question } : {}),
      ...(args.fields ?? {}),
    };
    const clean: Record<string, string | null> = {};
    for (const field of TACTIC_EDIT_FIELDS) {
      const raw = draft[field];
      if (raw === undefined) continue;
      const value = (raw ?? "").trim();
      if (TACTIC_DATE_FIELDS.has(field)) {
        clean[field] = optionalTacticDate(field as TacticDateField, value);
        continue;
      }
      if ((field === "name" || field === "evidence_question") && !value) {
        throw new Error(field === "name" ? "Tactic name is required." : "Evidence question is required.");
      }
      if (field === "type" && !TACTIC_TYPES.includes(value as IegpState["tactics"][0]["type"])) {
        throw new TrustedApplicationError("Tactic type is required.");
      }
      if (field === "function" && !ACTOR_FUNCTIONS.includes(value as ActorFunction)) {
        throw new TrustedApplicationError("Lead function must be one of the listed functions.");
      }
      if (field === "owner" && !value) throw new TrustedApplicationError("Lead (owner) is required.");
      if (field === "budget") {
        if (value.length > 60) throw new TrustedApplicationError("Budget can be at most 60 characters.");
        clean[field] = value || null;
        continue;
      }
      clean[field] = value;
    }
    // The pair is checked as it will stand: an edited date against the other, saved one.
    assertTacticDateOrder(
      "start_date" in clean ? clean.start_date : tactic.start_date,
      "evidence_available" in clean ? clean.evidence_available : tactic.evidence_available,
    );
    if (args.status !== undefined) {
      if (!(TACTIC_STATUSES as readonly string[]).includes(args.status)) throw new TrustedApplicationError("Choose a valid tactic status.");
      clean.status = args.status;
    }
    const changes = diffFields(tactic, clean);
    const customLabel = (value: CustomTacticType | null | undefined) =>
      value ? `${value.label} (${value.color})` : null;
    const customChanged =
      args.custom_type !== undefined && customLabel(args.custom_type) !== customLabel(tactic.custom_type);
    if (customChanged) {
      changes.push({ field: "custom_type", before: customLabel(tactic.custom_type), after: customLabel(args.custom_type) });
    }
    if (changes.length === 0) throw new TrustedApplicationError("Nothing changed.");
    const set: Record<string, unknown> = {};
    for (const change of changes) if (change.field !== "custom_type" && change.field !== "status") set[change.field] = change.after;
    if (customChanged) set.custom_type = args.custom_type ?? null;
    await db()
      .update(t.tactics)
      .set({ ...set, lock: makeLock(args.actor_name, args.actor_function, rationale) })
      .where(eq(t.tactics.id, args.tactic_id));
    if (customChanged) await applyCustomTypeColour(args.custom_type ?? null, state, args.tactic_id);
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "tactic",
      args.tactic_id,
      "modify",
      `${changes.map((c) => c.field).join(", ")}: ${rationale}`,
    );
    await recordFieldEdits({
      stage: "S3",
      entity_type: "tactic",
      entity_id: args.tactic_id,
      changes,
      rationale,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
    if (changes.some(change => change.field === "status")) {
      // Reuse the lifecycle owner for residual unlocking and related gap recomputation.
      await applyTacticStatus({ tactic_id: tactic.id, status: args.status as IegpState["tactics"][0]["status"],
        actor_name: args.actor_name, actor_function: args.actor_function, note: rationale });
    } else if (changes.some(change => change.field === "type")) {
      const gapIds = new Set(state.coverages.filter(c => c.tactic_id === tactic.id).map(c => c.gap_id));
      for (const gapId of gapIds) await syncComputedGapStatuses(gapId);
    }
    await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: `Tactic design changed: ${changes.filter(c => !["name", "owner", "function", "budget", "custom_type"].includes(c.field)).map(c => c.field).join(", ")}.`, actor_name: args.actor_name, actor_function: args.actor_function });
    return changes;
  });
});

/**
 * Saves the setup wizard's IEGP context for the current workspace. The asset
 * row and the objectives table mirror what the stages read directly; the whole
 * context is kept in `assets.planning_context`. A draft (saved on each Continue)
 * only refuses malformed values; `mark_complete` needs every required field.
 * Once setup is complete, later edits keep it complete.
 */
export const saveProductSetup = atomic(async function saveProductSetup(args: {
  context: PlanningContext;
  actor_name: string;
  actor_function: ActorFunction;
  mark_complete?: boolean;
  reason?: string;
}) {
  // Initialise a new blank workspace before taking its asset lock.
  await loadState();
  return withWorkspaceTransaction(async () => {
    // Setup owns this asset snapshot; objective assignments lock objectives
    // before gaps too. Re-read only after these locks, never from a stale load.
    // Protect the membership predicate as well as existing rows: no gap may
    // be created, reassigned, retired or confirmed between discovery and commit.
    // Ordinary readers continue; priority saves/S8 wait on their gap row locks.
    await db().execute(sql`LOCK TABLE gaps IN EXCLUSIVE MODE`);
    await db().execute(sql`SELECT id FROM assets ORDER BY id FOR UPDATE`);
    await lockObjectiveContext();
    const state = await readState();
    const assessmentGapIds = await lockAssessmentOwners({ gap_ids: state.gaps.map(gap => gap.id) });
    const ctx = parsePlanningContext(args.context);
    const previous = parsePlanningContext(state.asset.planning_context);
    if (ctx.saved_at !== previous.saved_at) {
      throw new TrustedApplicationError("Setup context changed. Your answers and reason are still here. Reload the latest context before retrying.");
    }
    const issues = setupIssues(ctx, { required: Boolean(args.mark_complete) });
    // setupIssues owns fixed correction text and numeric objective positions.
    if (issues.length > 0) throw new TrustedApplicationError(issues[0]!.message);
    const objectives = await syncSetupObjectives(state, ctx, args);
    const content = parsePlanningContext({ ...ctx, objectives, saved_at: previous.saved_at });
    const complete = Boolean(args.mark_complete) || state.asset.setup_complete;
    if (JSON.stringify(content) === JSON.stringify(previous) && complete === state.asset.setup_complete) return content;
    const at = new Date(Math.max(Date.now(), Date.parse(previous.saved_at || "1970-01-01") + 1)).toISOString();
    const saved: PlanningContext = { ...content, saved_at: at };
    await db().update(t.assets).set({
      name: saved.asset_name || state.asset.name,
      inn: saved.inn || state.asset.inn,
      indication: saved.indication || state.asset.indication,
      geography: saved.geography || state.asset.geography,
      planning_context: saved, setup_complete: complete,
    }).where(eq(t.assets.id, state.asset.id));
    await appendAudit(args.actor_name, args.actor_function, "plan", state.asset.id,
      args.mark_complete ? "complete_setup" : "save_setup",
      args.mark_complete ? "Setup wizard complete: IEGP context saved." : "Saved IEGP context from the setup wizard.");
    await invalidateRelationshipAssessments({ before: state, gap_ids: assessmentGapIds, reason: "Planning context changed.", actor_name: args.actor_name, actor_function: args.actor_function });
    return saved;
  });
});

/** Context mutations lock objectives before gaps; priority decisions lock gaps.
 * Reassignment must use this order so Setup sees its final linked-gap set.
 * Call only within the responsible mutation's workspace transaction.
 */
export async function lockObjectiveContext() {
  // Take the membership lock before objective/gap rows, matching Setup.
  await db().execute(sql`LOCK TABLE gaps IN ROW EXCLUSIVE MODE`);
  await db().execute(sql`SELECT id FROM objectives ORDER BY id FOR UPDATE`);
}

const OBJECTIVE_FIELDS = ["name", "description", "lifecycle_stage", "indication", "geography", "strategic_importance", "key_decision", "decision_date", "evidence_needed_by", "owner"] as const;
const PRIORITY_CONTEXT_FIELDS = new Set<string>(["key_decision", "decision_date", "evidence_needed_by"]);

/** Same objective records and audit store; no per-gap copy of decision dates. */
async function syncSetupObjectives(state: IegpState, ctx: PlanningContext, args: {
  reason?: string; actor_name: string; actor_function: ActorFunction;
}): Promise<SetupObjective[]> {
  // Compare with the shared values shown in Setup, including legacy/demo
  // prefills. Unchanged shared answers must not flatten objective-specific data.
  const baseline = setupContextFromState(state);
  const lifecycleChanged = ctx.lifecycle_stage !== baseline.lifecycle_stage;
  const indicationChanged = ctx.indication !== baseline.indication;
  const geographyChanged = ctx.geography !== baseline.geography;
  const listed = ctx.objectives.filter(objective => objective.name);
  // An unfinished draft with no list must not remove an existing plan's objectives.
  if (listed.length === 0) return parsePlanningContext({ objectives: state.objectives }).objectives;
  // Only the locked, persisted objective list establishes first creation.
  // Earlier draft saves may already have a saved_at without any objectives.
  const initialCreation = state.objectives.length === 0;
  const suppliedReason = args.reason?.trim() ?? "";
  const creationReason = suppliedReason.length >= 3 ? suppliedReason : "Created initial objective during product setup.";
  const existing = new Map(state.objectives.map(objective => [objective.id, objective]));
  const seen = new Set<string>();
  for (const objective of listed) {
    if (objective.id && (!existing.has(objective.id) || seen.has(objective.id))) throw new TrustedApplicationError("Objective context changed. Reload Setup and review the latest objectives.");
    if (objective.id) seen.add(objective.id);
  }
  const actor = { name: args.actor_name, function: args.actor_function };
  const out: SetupObjective[] = [];
  for (const objective of listed) {
    const old = existing.get(objective.id);
    const row = {
      name: objective.name, description: objective.description,
      lifecycle_stage: old && !lifecycleChanged ? old.lifecycle_stage
        : ctx.lifecycle_stage && normalizeLifecycle(old?.lifecycle_stage) !== ctx.lifecycle_stage
          ? ctx.lifecycle_stage : old?.lifecycle_stage || ctx.lifecycle_stage,
      indication: old && !indicationChanged ? old.indication : ctx.indication || state.asset.indication,
      geography: old && !geographyChanged ? old.geography : ctx.geography || state.asset.geography,
      strategic_importance: objective.strategic_importance,
      key_decision: objective.key_decision, decision_date: objective.decision_date,
      evidence_needed_by: objective.evidence_needed_by || null, owner: objective.owner,
    };
    const fields = OBJECTIVE_FIELDS.filter(field => (old?.[field] ?? null) !== row[field]);
    const id = old?.id ?? newId("OBJ");
    if (fields.length) {
      const reason = initialCreation && !old ? creationReason : requireRationale(args.reason);
      if (old) await db().update(t.objectives).set(row).where(eq(t.objectives.id, id));
      else await db().insert(t.objectives).values({ id, ...row });
      let contextEvent: string | null = null;
      for (const field of fields) {
        const edit = await recordEdit({ stage: "S8", entity_type: "objective", entity_id: id,
          field, action: old ? "edit" : "add", before: old?.[field] == null ? null : String(old[field]),
          after: row[field] == null ? null : String(row[field]), rationale: reason, actor });
        if (old && PRIORITY_CONTEXT_FIELDS.has(field)) contextEvent = edit.id;
      }
      if (contextEvent) {
        const { requirePriorityContextReview } = await import("@/modules/stages/s8-prioritization/module");
        // Assignments cannot cross the objective lock. Lock gaps in a stable
        // order, then let S8 recheck Open status and the current judgement.
        const linked = await db().select({ id: t.gaps.id }).from(t.gaps)
          .where(eq(t.gaps.objective_id, id)).orderBy(t.gaps.id).for("update");
        for (const gap of linked) await requirePriorityContextReview({ gap_id: gap.id, reason, actor, event_id: contextEvent });
      }
    }
    out.push({ ...objective, id });
  }
  const kept = new Set(out.map(objective => objective.id));
  for (const objective of state.objectives) {
    if (kept.has(objective.id)) continue;
    const inUse = state.gaps.some(gap => gap.objective_id === objective.id) || state.needs.some(need => need.objective_id === objective.id);
    if (inUse) throw new TrustedApplicationError("This objective is linked to gaps or needs in this plan. Keep it in the list, or move those first.");
    const reason = requireRationale(args.reason);
    await db().delete(t.objectives).where(eq(t.objectives.id, objective.id));
    await recordEdit({ stage: "S8", entity_type: "objective", entity_id: objective.id,
      field: "objective", action: "edit", before: JSON.stringify(objective), after: null, rationale: reason, actor });
  }
  return out;
}

export async function completeWizard(args: {
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  if (state.sources.length === 0) {
    throw new TrustedApplicationError("Ingest at least one source before entering the plan.");
  }
  if (!gapsReadyForPrioritize(state)) {
    throw new TrustedApplicationError(
      "Validate every live gap first. Partially Addressed gaps must be split or rewritten — they cannot stay.",
    );
  }
  await db()
    .update(t.assets)
    .set({ wizard_complete: true })
    .where(eq(t.assets.id, state.asset.id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "plan",
    state.asset.id,
    "complete_wizard",
    args.note || "Wizard complete. Living on the plan from here.",
  );
}

export async function unlockTacticsStage(args: {
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const state = await loadState();
  if (!state.asset.wizard_complete) {
    throw new TrustedApplicationError("Finish Gaps first: on Gaps, choose Continue to prioritize, then come back to Tactics.");
  }
  // The same rule the Prioritize footer applies before it offers "Continue to
  // tactics": every live Open gap has a validated band. Loaded lazily because
  // the S8 module imports this store.
  const { prioritizationProgress } = await import("@/modules/stages/s8-prioritization/module");
  const progress = await prioritizationProgress(state);
  if (progress.open === 0) {
    throw new TrustedApplicationError("There are no Open gaps to prioritize yet, so Tactics can't open. Validate at least one gap as Open on Gaps.");
  }
  if (progress.validated < progress.open) {
    throw new TrustedApplicationError(`${progress.validated} of ${progress.open} validated, ${progress.open - progress.validated} to go. Validate every Open gap's band on Prioritize first, then return to Tactics.`);
  }
  await db()
    .update(t.assets)
    .set({ tactics_unlocked: true })
    .where(eq(t.assets.id, state.asset.id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "plan",
    state.asset.id,
    "unlock_tactics",
    args.note || "Tactics stage unlocked for open gaps.",
  );
}

/** Everything else a gap holds, for its version row (KAN-97). */
function versionSnapshot(gap: IegpState["gaps"][0], extra?: Partial<GapVersionSnapshot>): GapVersionSnapshot {
  return {
    settings: gap.settings,
    metadata: gap.metadata,
    objective_id: gap.objective_id,
    status_override: gap.status_override,
    human_validated: gap.human_validated,
    validated_by: gap.validated_by ?? null,
    validated_at: gap.validated_at ?? null,
    validation_rationale: gap.validation_rationale ?? null,
    new_source_at: gap.new_source_at ?? null,
    related_gap_ids: gap.related_gap_ids ?? [],
    ...extra,
  };
}

async function insertGapVersion(args: {
  live_gap_id: string;
  retired_gap_id: string;
  snapshot: IegpState["gaps"][0];
  event: IegpState["gap_versions"][0]["event"];
  actor_name: string;
  actor_function: ActorFunction;
  /** What the version records beyond the gap row: carried links, the priority it had. */
  extra?: Partial<GapVersionSnapshot>;
}, transaction?: StoreTransaction) {
  const state = transaction ? await readState(transaction) : await loadState();
  const id = await allocateId(
    "GV",
    state.gap_versions.map((row) => row.id),
    transaction,
  );
  await (transaction ?? db()).insert(t.gapVersions).values({
    id,
    live_gap_id: args.live_gap_id,
    retired_gap_id: args.retired_gap_id,
    name: args.snapshot.name,
    statement: args.snapshot.statement,
    status: args.snapshot.status,
    domain: args.snapshot.domain,
    event: args.event,
    at: now(),
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    snapshot: versionSnapshot(args.snapshot, args.extra),
  });
}

type RetiredGapTargets = {
  /** The successor that keeps the open question: it takes the priority, ideas and pending suggestions. */
  open: string | null;
  /** Every successor: each takes the groups, related gaps and rejected mappings. */
  all: string[];
};

const rowsOf = (result: unknown) => (Array.isArray(result) ? result : ((result as { rows?: unknown[] })?.rows ?? [])) as Record<string, unknown>[];

/**
 * Moves or closes everything that hangs off a gap a split or rewrite retires
 * (KAN-97), inside the caller's transaction, so nothing is left pointing at a
 * retired id: the S8 placement (to the open successor, to be validated again),
 * ideas, breakout groups, related gaps, pending overlap suggestions, rejected
 * mappings, timeline activities and expansion scopes. The parent's residual is
 * closed; coverages a person did not carry stay on the retired gap and are named
 * in its version. Returns what the version records about it.
 */
async function carryRetiredGapLinks(
  transaction: StoreTransaction,
  args: { from: IegpState["gaps"][0]; targets: RetiredGapTargets; event: "split" | "rewrite"; actor_name: string; actor_function: ActorFunction },
): Promise<Partial<GapVersionSnapshot>> {
  const fromId = args.from.id;
  const { open, all } = args.targets;
  const state = await readState(transaction);
  const at = now();
  const carried: Record<string, string[]> = {};
  const verb = args.event === "split" ? "split" : "rewritten";

  // The scored question has retired. Keep the entire placement in its version history.
  const [placement] = rowsOf(await transaction.execute(sql`DELETE FROM priority_placements WHERE gap_id = ${fromId} RETURNING *`));
  const ideas = rowsOf(await transaction.execute(sql`SELECT id FROM ideation_proposals WHERE gap_id = ${fromId}`));
  if (ideas.length > 0) {
    await transaction.execute(sql`UPDATE ideation_proposals
      SET status = 'rejected', decided_by = ${args.actor_name}, decided_at = ${at},
          decision_rationale = ${`Superseded: ${fromId} was ${verb}. Review ideas against the successor question.`}
      WHERE gap_id = ${fromId} AND status = 'proposed'`);
    carried.historical_ideas = ideas.map(row => String(row.id));
  }

  // Breakout groups, related gaps and rejected mappings belong to every successor.
  const groups = state.breakout_group_gaps.filter((row) => row.gap_id === fromId).map((row) => row.group_id);
  for (const group_id of groups) {
    for (const gap_id of all) await transaction.insert(t.breakoutGroupGaps).values({ group_id, gap_id }).onConflictDoNothing();
  }
  if (groups.length > 0) {
    await transaction.delete(t.breakoutGroupGaps).where(eq(t.breakoutGroupGaps.gap_id, fromId));
    carried.breakout_groups = groups;
  }
  const related = args.from.related_gap_ids ?? [];
  for (const gap_id of all) {
    const child = state.gaps.find((g) => g.id === gap_id);
    const merged = [...new Set([...(child?.related_gap_ids ?? []), ...related])].filter((id) => id !== gap_id);
    if (merged.length) await transaction.update(t.gaps).set({ related_gap_ids: merged }).where(eq(t.gaps.id, gap_id));
  }
  for (const other of state.gaps.filter((g) => g.id !== fromId && (g.related_gap_ids ?? []).includes(fromId))) {
    const next = [...new Set((other.related_gap_ids ?? []).flatMap((id) => (id === fromId ? all : [id])))].filter((id) => id !== other.id);
    await transaction.update(t.gaps).set({ related_gap_ids: next }).where(eq(t.gaps.id, other.id));
  }
  const rejections = state.mapping_suggestions.filter((m) => m.gap_id === fromId && m.status === "rejected" && m.lock.locked);
  for (const rejection of rejections) {
    for (const gap_id of all) {
      await transaction
        .insert(t.mappingSuggestions)
        .values({ gap_id, tactic_id: rejection.tactic_id, status: "rejected", lock: rejection.lock })
        .onConflictDoNothing();
    }
  }
  if (rejections.length > 0) carried.mapping_rejections = rejections.map((m) => m.tactic_id);

  // An overlap waiting on a person is about the question, which now lives on the successor.
  const pending = state.gap_suggestions.filter((row) => row.gap_id === fromId && row.status === "pending");
  const suggestionTarget = open ?? all[0] ?? null;
  if (pending.length > 0 && suggestionTarget) {
    await transaction.update(t.gapSuggestions).set({ gap_id: suggestionTarget })
      .where(and(eq(t.gapSuggestions.gap_id, fromId), eq(t.gapSuggestions.status, "pending")));
    carried.suggestions = pending.map((row) => row.id);
  }

  // The parent's queued leftover is closed; the open successor gets its own.
  const residuals = state.residuals.filter((r) => r.gap_id === fromId && r.review_status !== "rejected");
  for (const residual of residuals) {
    await transaction.update(t.residuals).set({
      review_status: "rejected",
      lock: makeLock(args.actor_name, args.actor_function, `Closed: ${fromId} was ${verb}${open ? `; ${open} carries the open question` : ""}.`),
    }).where(eq(t.residuals.id, residual.id));
  }

  // Timeline activities point at the successors whose coverage holds their tactic.
  const coveredBy = (tacticId: string) => all.filter((gap_id) => state.coverages.some((c) => c.gap_id === gap_id && c.tactic_id === tacticId));
  const fallback = open ? [open] : all;
  const activities = rowsOf(await transaction.execute(sql`SELECT id, tactic_id, gap_ids FROM timeline_activities WHERE gap_ids @> ${JSON.stringify([fromId])}::jsonb`));
  for (const activity of activities) {
    const ids = (activity.gap_ids as string[]) ?? [];
    const successors = coveredBy(String(activity.tactic_id));
    const replacement = successors.length ? successors : fallback;
    const next = [...new Set(ids.flatMap((id) => (id === fromId ? replacement : [id])))];
    await transaction.execute(sql`UPDATE timeline_activities SET gap_ids = ${JSON.stringify(next)}::jsonb, updated_at = ${at} WHERE id = ${String(activity.id)}`);
  }
  if (activities.length > 0) carried.timeline_activities = activities.map((row) => String(row.id));

  // Expansion scopes: the retired id leaves (its lineage stays in the scope's history).
  const expansions = state.expansions.filter((e) => e.gap_ids.includes(fromId));
  for (const expansion of expansions) {
    const kept = expansion.gap_ids.filter((id) => id !== fromId);
    const successors = coveredBy(expansion.tactic_id);
    const next = kept.some((id) => all.includes(id)) ? kept : [...kept, ...(successors.length ? successors : fallback)];
    await transaction.update(t.tacticExpansions).set({ gap_ids: [...new Set(next)], updated_at: at }).where(eq(t.tacticExpansions.id, expansion.id));
  }
  if (expansions.length > 0) carried.expansions = expansions.map((e) => e.id);

  const leftBehind = state.coverages
    .filter((c) => c.gap_id === fromId)
    .map((c) => ({ id: c.id, tactic_id: c.tactic_id, expansion_id: c.expansion_id ?? null, overall: c.overall }));
  await appendAudit(args.actor_name, args.actor_function, "gap", fromId, "carry_links",
    Object.entries(carried).map(([kind, ids]) => `${kind}: ${ids.length}`).join(", ") || "nothing to carry", transaction);
  return { priority: placement ?? null, coverages_left_behind: leftBehind, carried };
}

async function retireGap(gap_id: string, transaction?: StoreTransaction) {
  await (transaction ?? db())
    .update(t.gaps)
    .set({
      retired: true,
      human_validated: true,
      lock: unlocked(),
    })
    .where(eq(t.gaps.id, gap_id));
}

/** Save an intended closing relationship provisionally until its new scope is reviewed. */
async function insertProvisionalClosingCoverage(args: {
  gap_id: string;
  tactic_id: string;
  expansion_id?: string | null;
  source?: IegpState["coverages"][0];
  note: string;
}, transaction?: StoreTransaction) {
  const state = transaction ? await readState(transaction) : await loadState();
  const existing = state.coverages.find(
    (c) => c.gap_id === args.gap_id && c.tactic_id === args.tactic_id && (c.expansion_id ?? null) === (args.expansion_id ?? null),
  );
  if (existing) {
    await (transaction ?? db())
      .update(t.coverages)
      .set({
        overall: "full",
        human_adopted: true,
        assessment_origin: "workflow",
        overall_rationale: args.note,
        overall_lock: unlocked(),
        confirmed_requirement_basis: null,
        stale: false,
        needs_review: false,
      })
      .where(eq(t.coverages.id, existing.id));
    return;
  }
  // Canonical IDs include timestamps; parsing their digits exceeds safe integer precision.
  const coverageId = newId("COV");
  await (transaction ?? db()).insert(t.coverages).values({
    id: coverageId,
    gap_id: args.gap_id,
    tactic_id: args.tactic_id,
    expansion_id: args.expansion_id ?? null,
    dimensions: args.source?.dimensions ?? emptyDimensions(),
    overall: "full",
    human_adopted: true,
    assessment_origin: "workflow",
    overall_rationale: args.note,
    overall_lock: unlocked(),
    confirmed_requirement_basis: null,
    stale: false,
    needs_review: false,
  });
}

/** Confirm a live Open or Addressed gap using its status under the gap row lock. */
export async function validateGap(args: {
  gap_id: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}): Promise<void> {
  if (!inWorkspaceTransaction()) {
    await loadState();
    return withWorkspaceTransaction(() => validateGap(args));
  }
  await db().execute(sql`select id from gaps where id = ${args.gap_id ?? null} for update`);
  const state = await loadState();
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap || !isLiveGap(gap)) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const shown = displayedGapStatus(gap);
  if (shown === "validated_partial") {
    throw new TrustedApplicationError("Partially Addressed cannot stay. Split or rewrite this gap first.");
  }
  if (shown !== "validated_open" && shown !== "validated_addressed") {
    throw new TrustedApplicationError("Only Open or Addressed gaps can be validated.");
  }
  await db()
    .update(t.gaps)
    .set({
      human_validated: true,
      lock: makeLock(args.actor_name, args.actor_function, args.note),
      ...(await confirmationBy(args.actor_name, args.actor_function, args.note || `Confirmed ${shown}`)),
    })
    .where(eq(t.gaps.id, args.gap_id));
  if (shown === "validated_open") {
    await ensurePriorityResidual(args.gap_id, args.actor_name, args.actor_function);
  }
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "gap",
    args.gap_id,
    "validate",
    args.note || `Validated ${shown}`,
  );
}

async function ensurePriorityResidual(
  gap_id: string,
  actor_name: string,
  actor_function: ActorFunction,
  transaction?: StoreTransaction,
) {
  const state = transaction ? await readState(transaction) : await loadState();
  const gap = state.gaps.find((g) => g.id === gap_id);
  if (!gap) return;
  if (state.residuals.some((r) => r.gap_id === gap_id)) return;
  await (transaction ?? db()).insert(t.residuals).values({
    id: await allocateId(
      "RES",
      state.residuals.map((r) => r.id),
      transaction,
    ),
    gap_id,
    statement: gap.name,
    domain: gap.domain,
    draft_rationale: "Open gap queued for priority.",
    review_status: "accepted",
    created_gap_id: null,
    lock: makeLock(actor_name, actor_function, "Open gap ready to prioritize."),
  });
}

function uniqueIds(ids?: (string | undefined | null)[] | null): string[] {
  return [...new Set((ids ?? []).map((id) => (id ?? "").trim()).filter(Boolean))];
}

type SplitEvidenceScope = {tactic_id: string; expansion_id: string | null; source?: IegpState["coverages"][0]};

/** Resolve explicit target IDs without inventing parent evidence for a child. */
function splitEvidenceScope(state: IegpState, sourceGapId: string, id: string, addressed: boolean): SplitEvidenceScope {
  const child = state.expansions.find(e => e.id === id);
  const tacticId = child?.tactic_id ?? id;
  const tactic = state.tactics.find(tactic => tactic.id === tacticId);
  if (!tactic || tactic.review_status !== "accepted") throw new TrustedApplicationError("Select a known accepted tactic or expansion scope.");
  const source = state.coverages.find(c => c.gap_id === sourceGapId && c.tactic_id === tacticId && (c.expansion_id ?? null) === (child?.id ?? null));
  if (child && (!source || !child.gap_ids.includes(sourceGapId) || child.status === "cancelled")) throw new TrustedApplicationError("Expansion scope is unavailable for this gap.");
  if (addressed && (child ? !countingCoverages([source!], state.tactics, state.expansions).length : !tacticCountsTowardAddressing(tactic))) {
    throw new TrustedApplicationError("Only counting evidence scope can close the addressed slice.");
  }
  // A supplied parent ID remains parent scope, never an alias for its child.
  if (!child && !source && state.coverages.some(c => c.gap_id === sourceGapId && c.tactic_id === tacticId && c.expansion_id)) {
    throw new TrustedApplicationError("Select the expansion scope explicitly; its parent is not mapped evidence here.");
  }
  return {tactic_id: tacticId, expansion_id: child?.id ?? null, source};
}

/** Persist explicit inheritance with a new child version and immutable lineage evidence. */
async function inheritSplitScope(selected: SplitEvidenceScope, sourceGapId: string, targetGapId: string,
  actor: {actor_name: string; actor_function: ActorFunction; note?: string}, transaction: StoreTransaction) {
  if (!selected.expansion_id) return;
  const [row] = await transaction.select().from(t.tacticExpansions).where(eq(t.tacticExpansions.id, selected.expansion_id));
  const child = row as IegpState["expansions"][0] | undefined;
  if (!child || !selected.source) throw new TrustedApplicationError("Expansion lineage is unavailable.");
  const version = newId("EXV"), at = nowIso();
  const rationale = actor.note?.trim() || "Human authorized split/rewrite scope inheritance.";
  await transaction.update(t.tacticExpansions).set({gap_ids: [...new Set([...child.gap_ids, targetGapId])], version, updated_at: at,
    history: [...child.history, {action: "inherit", at, actor: {name: actor.actor_name, function: actor.actor_function}, rationale,
      status: child.status, version, source_gap_id: sourceGapId, target_gap_id: targetGapId, source_coverage_id: selected.source.id}]}).where(eq(t.tacticExpansions.id, child.id));
  await appendAudit(actor.actor_name, actor.actor_function, "tactic_expansion", child.id, "inherit",
    `${sourceGapId}/${selected.source.id} → ${targetGapId}: ${rationale}`, transaction);
}

/** Split a Partial gap atomically, preserving each explicitly selected parent or expansion scope. */
async function splitPartialGapChange(args: {
  parent_gap_id: string;
  expected_resolution?: string;
  expected_proposal_resolution?: string;
  split_proposal?: GapVersionSnapshot["split_proposal"];
  addressed_name: string;
  addressed_statement?: string;
  open_name: string;
  open_statement?: string;
  tactic_id?: string;
  /** Explicit scope target IDs: a parent tactic ID or an expansion ID. */
  tactic_ids?: string[];
  open_tactic_ids?: string[];
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const addressed_name = args.addressed_name.trim();
  const open_name = args.open_name.trim();
  const addressed_statement = (args.addressed_statement ?? addressed_name).trim();
  const open_statement = (args.open_statement ?? open_name).trim();
  if (!addressed_name || !open_name) throw new TrustedApplicationError("Both split titles are required.");
  if (!addressed_statement || !open_statement) throw new TrustedApplicationError("Both split statements are required.");
  const addressedTacticIds = uniqueIds([...(args.tactic_ids ?? []), args.tactic_id]);
  if (addressedTacticIds.length === 0) {
    throw new TrustedApplicationError("Select at least one tactic that addresses the closed slice.");
  }
  const reviewedState = await loadState(); // Resolve lock targets before reserving the transaction.
  return db().transaction(async transaction => {
    const selectedIds = uniqueIds([...(args.tactic_ids ?? []), args.tactic_id, ...(args.open_tactic_ids ?? [])]);
    const parentIds = uniqueIds([
      ...reviewedState.coverages.filter(row => row.gap_id === args.parent_gap_id).map(row => row.tactic_id),
      ...reviewedState.mapping_suggestions.filter(row => row.gap_id === args.parent_gap_id).map(row => row.tactic_id),
      ...reviewedState.expansions.filter(row => row.gap_ids.includes(args.parent_gap_id)).map(row => row.tactic_id),
      ...selectedIds,
    ]);
    for (const id of parentIds.sort()) await transaction.select().from(t.tactics).where(eq(t.tactics.id, id)).for("update");
    const scopeIds = uniqueIds([...selectedIds, ...reviewedState.expansions.filter(row => row.gap_ids.includes(args.parent_gap_id)).map(row => row.id)]);
    for (const id of scopeIds.sort()) await transaction.select().from(t.tacticExpansions).where(eq(t.tacticExpansions.id, id)).for("update");
    const sourceGapId = args.parent_gap_id;
    await transaction.select().from(t.gaps).where(eq(t.gaps.id, sourceGapId)).for("update");
    const state = await readState(transaction);
    requireGapResolutionSnapshot(state, args.parent_gap_id, args.expected_resolution);
    if (args.expected_proposal_resolution !== undefined) requireGapResolutionSnapshot(state, args.parent_gap_id, args.expected_proposal_resolution);
    const parent = state.gaps.find((g) => g.id === args.parent_gap_id);
    if (!parent || !isLiveGap(parent)) throw new TrustedApplicationError("Gap not found", "not_found", 404);
    if (displayedGapStatus(parent) !== "validated_partial") {
      throw new TrustedApplicationError("Only Partially Addressed gaps can split.");
    }
    const addressedScopes = addressedTacticIds.map(id => splitEvidenceScope(state, parent.id, id, true));
    const addressedSet = new Set(addressedTacticIds);
    const rejectedParents = new Set(state.mapping_suggestions.filter(m => m.gap_id === parent.id && m.status === "rejected" && m.lock.locked).map(m => m.tactic_id));
    const leftoverIds = uniqueIds(args.open_tactic_ids ?? splitLeftoverScopeIds(state, parent.id, addressedTacticIds));
    if ([...leftoverIds, ...addressedTacticIds].some(id => rejectedParents.has(id))) {
      throw new TrustedApplicationError("A reviewer rejected this tactic mapping. Resolve the rejection before adding the tactic to a split.");
    }
    const leftoverScopes = leftoverIds.filter(id => !addressedSet.has(id))
      .map(id => splitEvidenceScope(state, parent.id, id, false));
    const addressedId = await createGap({
      name: addressed_name,
      statement: addressed_statement,
      domain: parent.domain,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: "Split: addressed slice.",
      parent_gap_id: parent.id,
    }, transaction);
    const openId = await createGap({
      name: open_name,
      statement: open_statement,
      domain: parent.domain,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: "Split: residual open leftover.",
      parent_gap_id: parent.id,
    }, transaction);
    await copyNeedGapLinks(parent.id, addressedId, transaction);
    await copyNeedGapLinks(parent.id, openId, transaction);
    await ensureGapHasConstituentNeed(addressedId, transaction);
    await ensureGapHasConstituentNeed(openId, transaction);
    for (const selected of addressedScopes) {
      await inheritSplitScope(selected, parent.id, addressedId, args, transaction);
      await insertProvisionalClosingCoverage({gap_id: addressedId, tactic_id: selected.tactic_id, expansion_id: selected.expansion_id, source: selected.source,
        note: "Split: proposed Full for this slice; requirement review pending."}, transaction);
    }
    for (const selected of leftoverScopes) {
      await inheritSplitScope(selected, parent.id, openId, args, transaction);
      await transaction.insert(t.coverages).values({id: newId("COV"), gap_id: openId, tactic_id: selected.tactic_id,
        expansion_id: selected.expansion_id, dimensions: emptyDimensions(),
        human_adopted: true, overall: "unassessed", overall_rationale: "Split: scope mapped to the open leftover; overall not assessed.",
        overall_lock: unlocked(), stale: false, needs_review: true});
    }
    await syncComputedGapStatuses(addressedId, undefined, transaction);
    await transaction
      .update(t.gaps)
      .set({
        status: "validated_open",
        computed_status: "validated_open",
        human_validated: true,
        lock: makeLock(args.actor_name, args.actor_function, "Split open leftover."),
        ...(await confirmationBy(args.actor_name, args.actor_function, args.note || `Split from ${parent.id}: open leftover.`)),
      })
      .where(eq(t.gaps.id, openId));
    const carried = await carryRetiredGapLinks(transaction, {
      from: parent,
      targets: { open: openId, all: [addressedId, openId] },
      event: "split",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
    if (args.split_proposal) carried.split_proposal = args.split_proposal;
    await ensurePriorityResidual(openId, args.actor_name, args.actor_function, transaction);
    await insertGapVersion({
      live_gap_id: addressedId,
      retired_gap_id: parent.id,
      snapshot: parent,
      event: "split",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      extra: carried,
    }, transaction);
    await insertGapVersion({
      live_gap_id: openId,
      retired_gap_id: parent.id,
      snapshot: parent,
      event: "split",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      extra: carried,
    }, transaction);
    await retireGap(parent.id, transaction);
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "gap",
      parent.id,
      "split",
      `${parent.id} → addressed ${addressedId}, open ${openId}`,
      transaction,
    );
    return { addressedId, openId };
  });
}

/** Retire and replace a Partial gap atomically without converting child evidence into parent coverage. */
async function rewritePartialGapChange(args: {
  gap_id: string;
  expected_resolution?: string;
  expected_proposal_resolution?: string;
  name: string;
  statement?: string;
  status: "validated_open" | "validated_addressed";
  tactic_id?: string;
  /** Explicit scope target IDs: a parent tactic ID or an expansion ID. */
  tactic_ids?: string[];
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  const name = args.name.trim();
  const statement = (args.statement ?? name).trim();
  if (!name) throw new TrustedApplicationError("Rewritten gap title is required.");
  if (!statement) throw new TrustedApplicationError("Rewritten gap statement is required.");
  const tacticIds = uniqueIds([...(args.tactic_ids ?? []), args.tactic_id]);
  if (args.status === "validated_addressed" && tacticIds.length === 0) {
    throw new TrustedApplicationError("Addressed gaps need an accompanying tactic.");
  }
  const reviewedState = await loadState(); // Resolve lock targets before reserving the transaction.
  return db().transaction(async transaction => {
    const selectedIds = uniqueIds([...(args.tactic_ids ?? []), args.tactic_id]);
    const parentIds = uniqueIds([
      ...reviewedState.coverages.filter(row => row.gap_id === args.gap_id).map(row => row.tactic_id),
      ...reviewedState.mapping_suggestions.filter(row => row.gap_id === args.gap_id).map(row => row.tactic_id),
      ...reviewedState.expansions.filter(row => row.gap_ids.includes(args.gap_id)).map(row => row.tactic_id),
      ...selectedIds,
    ]);
    for (const id of parentIds.sort()) await transaction.select().from(t.tactics).where(eq(t.tactics.id, id)).for("update");
    const scopeIds = uniqueIds([...selectedIds, ...reviewedState.expansions.filter(row => row.gap_ids.includes(args.gap_id)).map(row => row.id)]);
    for (const id of scopeIds.sort()) await transaction.select().from(t.tacticExpansions).where(eq(t.tacticExpansions.id, id)).for("update");
    const sourceGapId = args.gap_id;
    await transaction.select().from(t.gaps).where(eq(t.gaps.id, sourceGapId)).for("update");
    const state = await readState(transaction);
    requireGapResolutionSnapshot(state, args.gap_id, args.expected_resolution);
    if (args.expected_proposal_resolution !== undefined) requireGapResolutionSnapshot(state, args.gap_id, args.expected_proposal_resolution);
    const original = state.gaps.find((g) => g.id === args.gap_id);
    if (!original || !isLiveGap(original)) throw new TrustedApplicationError("Gap not found", "not_found", 404);
    if (displayedGapStatus(original) !== "validated_partial") {
      throw new TrustedApplicationError("Only Partially Addressed gaps can be rewritten this way.");
    }
    const scopes = tacticIds.map(id => splitEvidenceScope(state, original.id, id, args.status === "validated_addressed"));
    const liveId = await createGap({
      name,
      statement,
      domain: original.domain,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      note: args.note || "Rewritten from a Partially Addressed gap. Original retired to history.",
      parent_gap_id: original.id,
    }, transaction);
    await copyNeedGapLinks(original.id, liveId, transaction);
    await ensureGapHasConstituentNeed(liveId, transaction);
    if (args.status === "validated_addressed") {
      for (const selected of scopes) {
        await inheritSplitScope(selected, original.id, liveId, args, transaction);
        await insertProvisionalClosingCoverage({
          gap_id: liveId,
          tactic_id: selected.tactic_id,
          expansion_id: selected.expansion_id,
          source: selected.source,
          note: "Rewrite: proposed Full for this scope; requirement review pending.",
        }, transaction);
      }
    }
    await syncComputedGapStatuses(liveId, undefined, transaction);
    if (args.status === "validated_open") {
      await transaction
        .update(t.gaps)
        .set({
          status: args.status,
          computed_status: args.status,
          human_validated: true,
          lock: makeLock(args.actor_name, args.actor_function, args.note),
          ...(await confirmationBy(args.actor_name, args.actor_function, args.note || `Rewritten from ${original.id}.`)),
        })
        .where(eq(t.gaps.id, liveId));
    }
    const carried = await carryRetiredGapLinks(transaction, {
      from: original,
      targets: { open: args.status === "validated_open" ? liveId : null, all: [liveId] },
      event: "rewrite",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
    if (args.status === "validated_open") {
      await ensurePriorityResidual(liveId, args.actor_name, args.actor_function, transaction);
    }
    await insertGapVersion({
      live_gap_id: liveId,
      retired_gap_id: original.id,
      snapshot: original,
      event: "rewrite",
      actor_name: args.actor_name,
      actor_function: args.actor_function,
      extra: carried,
    }, transaction);
    await retireGap(original.id, transaction);
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "gap",
      original.id,
      "rewrite",
      `${original.id} → ${liveId} (${args.status})`,
      transaction,
    );
    return liveId;
  });
}

async function createAddressedGapChange(args: {
  name?: string;
  statement?: string;
  settings?: string[];
  metadata?: unknown;
  domain?: EvidenceDomain;
  tactic_id?: string;
  missed_name?: string;
  missed_type?: IegpState["tactics"][0]["type"];
  missed_status?: string;
  missed_evidence_question?: string;
  missed_description?: string;
  catch_up_reason?: string;
  actor_name: string;
  actor_function: ActorFunction;
  note?: string;
}) {
  let tacticId = args.tactic_id?.trim();
  if (tacticId) {
    // Own the tactic while validating review and committing its new coverage.
    await db().execute(sql`select id from tactics where id = ${tacticId} for update`);
    const tactic = (await loadState()).tactics.find((x) => x.id === tacticId);
    if (!tactic) throw new Error(`Tactic ${tacticId} does not exist. Choose one from the library, or record the missed tactic.`);
    if (tactic.review_status !== "accepted") {
      throw new TrustedApplicationError("Only an accepted tactic can address a gap. Choose an accepted tactic or record the missed tactic.");
    }
    if (tactic.status === "proposed" || tactic.status === "cancelled") {
      throw new Error(`${tactic.name} is ${tactic.status}, so it cannot address a gap. Choose a completed, ongoing or planned tactic.`);
    }
  }
  if (!tacticId) {
    if (!args.missed_name?.trim()) {
      throw new TrustedApplicationError("Addressed gaps need an accompanying tactic.");
    }
    // The missed study's type and question are the person's; none is assumed.
    if (!args.missed_type) throw new TrustedApplicationError("Choose the missed tactic's type.");
    if (!args.missed_evidence_question?.trim()) throw new TrustedApplicationError("Enter the missed tactic's evidence question.");
    tacticId = await recordMissedTactic({
      name: args.missed_name,
      type: args.missed_type,
      description: args.missed_description,
      evidence_question: args.missed_evidence_question,
      status: args.missed_status || "",
      catch_up_reason: args.catch_up_reason,
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
  }
  const id = await createGap({
    name: args.name,
    statement: args.statement,
    domain: args.domain,
    settings: args.settings,
    metadata: args.metadata,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
    note: args.note,
  });
  await insertProvisionalClosingCoverage({
    gap_id: id,
    tactic_id: tacticId,
    note: "Created with proposed Full coverage; requirement review pending.",
  });
  await syncComputedGapStatuses(id);
  return id;
}

/**
 * Breakout groups are a workshop-day organizational overlay, not a locked
 * evidence object — no version history, just a plain audit line.
 */
export async function createBreakoutGroup(args: {
  name: string;
  note?: string;
  /** Gaps to start with. All are checked first: a bad one creates nothing (KAN-18). */
  gap_ids?: string[];
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<string> {
  const name = args.name.trim();
  if (!name) throw new TrustedApplicationError("A breakout group needs a name.");
  const state = await loadState();
  const gapIds = [...new Set(args.gap_ids ?? [])];
  const known = new Set(state.gaps.map((gap) => gap.id));
  if (gapIds.some((id) => !known.has(id))) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const id = await allocateId(
    "BRK",
    state.breakout_groups.map((g) => g.id),
  );
  // The group and its starting gaps land together, or not at all.
  await db().transaction(async (transaction) => {
    await transaction.insert(t.breakoutGroups).values({
      id,
      name,
      note: args.note?.trim() || null,
      created_at: now(),
      actor_name: args.actor_name,
      actor_function: args.actor_function,
    });
    if (gapIds.length > 0) {
      await transaction.insert(t.breakoutGroupGaps).values(gapIds.map((gap_id) => ({ group_id: id, gap_id })));
    }
  });
  await appendAudit(args.actor_name, args.actor_function, "breakout_group", id, "create", name);
  if (gapIds.length > 0) {
    await appendAudit(
      args.actor_name,
      args.actor_function,
      "breakout_group",
      id,
      "assign_gaps",
      `${gapIds.length} gap${gapIds.length === 1 ? "" : "s"} → ${name}`,
    );
  }
  return id;
}

export async function deleteBreakoutGroup(args: {
  group_id: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const state = await loadState();
  const group = state.breakout_groups.find((g) => g.id === args.group_id);
  if (!group) throw new TrustedApplicationError("Breakout group not found", "not_found", 404);
  await db().delete(t.breakoutGroupGaps).where(eq(t.breakoutGroupGaps.group_id, args.group_id));
  await db().delete(t.breakoutGroups).where(eq(t.breakoutGroups.id, args.group_id));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "breakout_group",
    args.group_id,
    "delete",
    group.name,
  );
}

export async function assignGapToBreakoutGroup(args: {
  group_id: string;
  gap_id: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const state = await loadState();
  const group = state.breakout_groups.find((g) => g.id === args.group_id);
  if (!group) throw new TrustedApplicationError("Breakout group not found", "not_found", 404);
  const gap = state.gaps.find((g) => g.id === args.gap_id);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const existing = state.breakout_group_gaps.find(
    (row) => row.group_id === args.group_id && row.gap_id === args.gap_id,
  );
  if (existing) return;
  await db().insert(t.breakoutGroupGaps).values({ group_id: args.group_id, gap_id: args.gap_id });
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "breakout_group",
    args.group_id,
    "assign_gap",
    `${gap.name} → ${group.name}`,
  );
}

export async function unassignGapFromBreakoutGroup(args: {
  group_id: string;
  gap_id: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  await db()
    .delete(t.breakoutGroupGaps)
    .where(
      and(eq(t.breakoutGroupGaps.group_id, args.group_id), eq(t.breakoutGroupGaps.gap_id, args.gap_id)),
    );
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "breakout_group",
    args.group_id,
    "unassign_gap",
    args.gap_id,
  );
}

/** Renames a breakout group or changes its focus note (KAN-55). */
export async function updateBreakoutGroup(args: {
  group_id: string;
  name?: string;
  note?: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  const state = await loadState();
  const group = state.breakout_groups.find((g) => g.id === args.group_id);
  if (!group) throw new TrustedApplicationError("Breakout group not found", "not_found", 404);
  const name = args.name === undefined ? group.name : args.name.trim();
  if (!name) throw new TrustedApplicationError("A breakout group needs a name.");
  const note = args.note === undefined ? group.note : args.note.trim() || null;
  await db().update(t.breakoutGroups).set({ name, note }).where(eq(t.breakoutGroups.id, args.group_id));
  await appendAudit(args.actor_name, args.actor_function, "breakout_group", args.group_id, "update", name);
}

/** Adds several gaps to one group in one call; gaps already in it are skipped (KAN-55). */
export async function assignGapsToBreakoutGroup(args: {
  group_id: string;
  gap_ids: string[];
  actor_name: string;
  actor_function: ActorFunction;
}): Promise<number> {
  const state = await loadState();
  const group = state.breakout_groups.find((g) => g.id === args.group_id);
  if (!group) throw new TrustedApplicationError("Breakout group not found", "not_found", 404);
  const already = new Set(state.breakout_group_gaps.filter((row) => row.group_id === args.group_id).map((row) => row.gap_id));
  const known = new Set(state.gaps.map((gap) => gap.id));
  const fresh = [...new Set(args.gap_ids)].filter((id) => known.has(id) && !already.has(id));
  if (args.gap_ids.some((id) => !known.has(id))) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  if (fresh.length === 0) return 0;
  await db().insert(t.breakoutGroupGaps).values(fresh.map((gap_id) => ({ group_id: args.group_id, gap_id })));
  await appendAudit(
    args.actor_name,
    args.actor_function,
    "breakout_group",
    args.group_id,
    "assign_gaps",
    `${fresh.length} gap${fresh.length === 1 ? "" : "s"} → ${group.name}`,
  );
  return fresh.length;
}

/** Moves a gap from one group to another (KAN-55). */
export async function moveGapToBreakoutGroup(args: {
  gap_id: string;
  from_group_id: string;
  to_group_id: string;
  actor_name: string;
  actor_function: ActorFunction;
}) {
  if (args.from_group_id === args.to_group_id) return;
  await assignGapToBreakoutGroup({
    group_id: args.to_group_id,
    gap_id: args.gap_id,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
  });
  await unassignGapFromBreakoutGroup({
    group_id: args.from_group_id,
    gap_id: args.gap_id,
    actor_name: args.actor_name,
    actor_function: args.actor_function,
  });
}

export function assignTacticToGap(args: Parameters<typeof assignTacticToGapChange>[0]) {
  return withRelationshipChange({ ...args, model: args.model || (!args.human && ((!!args.coverage && args.coverage !== "unassessed") || !!Object.keys(args.dimensions ?? {}).length)) }, () => assignTacticToGapChange(args));
}

export function unassignTacticFromGap(args: Parameters<typeof unassignTacticFromGapChange>[0]) {
  return withRelationshipChange(args, () => unassignTacticFromGapChange(args));
}

export function lockCoverageDimension(args: Parameters<typeof lockCoverageDimensionChange>[0]) {
  return withRelationshipChange({ ...args, adoption: { coverage_id: args.coverage_id } }, () => lockCoverageDimensionChange(args));
}

export function lockCoverageOverall(args: Parameters<typeof lockCoverageOverallChange>[0]) {
  return withRelationshipChange({ ...args, adoption: { coverage_id: args.coverage_id } }, () => lockCoverageOverallChange(args));
}

export function confirmCoverageReview(args: Parameters<typeof confirmCoverageReviewChange>[0]) {
  return withRelationshipChange({ ...args, adoption: { coverage_id: args.coverage_id } }, () => confirmCoverageReviewChange(args));
}

export function acceptMapping(args: Parameters<typeof acceptMappingChange>[0]) {
  return withRelationshipChange({ ...args, adoption: { gap_id: args.gap_id, tactic_ids: [args.tactic_id] } }, () => {
    if (args.model && (!args.supplied_records?.length || !args.expected_tactic_version)) {
      throw new TrustedApplicationError("Model judgement context is unavailable. Regenerate it or make a manual judgement with a reason.");
    }
    return acceptMappingChange(args);
  });
}

export function rejectMapping(args: Parameters<typeof rejectMappingChange>[0]) {
  return withRelationshipChange(args, () => rejectMappingChange(args));
}

export function saveMappingTableRow(args: Parameters<typeof saveMappingTableRowChange>[0]) {
  const normalized = { ...args, tactic_ids: [...new Set(args.tactic_ids.map(id => id.trim()).filter(Boolean))] };
  return withRelationshipChange({ ...normalized, adoption: { gap_id: normalized.gap_id, tactic_ids: normalized.tactic_ids } }, () => saveMappingTableRowChange(normalized));
}

export function createProposedTactic(args: Parameters<typeof createProposedTacticChange>[0]) {
  return withWorkspaceTransaction(() => createProposedTacticChange(args));
}

export function recordMissedTactic(args: Parameters<typeof recordMissedTacticChange>[0]) {
  return withWorkspaceTransaction(() => recordMissedTacticChange(args));
}

export function createAddressedGap(args: Parameters<typeof createAddressedGapChange>[0]) {
  return withRelationshipChange(args, () => createAddressedGapChange(args));
}

export function splitPartialGap(args: Parameters<typeof splitPartialGapChange>[0]) {
  return withRelationshipChange(args, () => splitPartialGapChange(args));
}

export function rewritePartialGap(args: Parameters<typeof rewritePartialGapChange>[0]) {
  return withRelationshipChange(args, () => rewritePartialGapChange(args));
}

export function acceptGapMerge(args: Parameters<typeof acceptGapMergeChange>[0]) {
  return withRelationshipChange(args, () => acceptGapMergeChange(args));
}
