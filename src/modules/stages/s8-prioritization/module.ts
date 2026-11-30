import { commitStageMutation } from "@/modules/kernel/stage-publication";
import { TrustedApplicationError } from "@/modules/kernel/stage-errors";
import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { ensureCurrentSchemaTables } from "@/lib/iegp/db";
import { z } from "zod";
import { db, ensurePlatformSchema } from "@/modules/kernel/db";
import { priorityPlacements as placementsTable } from "@/modules/kernel/schema";
import { nowIso } from "@/modules/kernel/ids";
import { registerModule } from "@/modules/kernel/registry";
import { PROPOSER_CRITIC_EXCHANGES, runAgenticCycle } from "@/modules/kernel/agentic";
import { completeAll, isTestStub, requireLlm } from "@/modules/kernel/llm";
import { modelRows } from "@/modules/kernel/model-rows";
import { NoRouteError } from "@/modules/llm/provider";
import { recordEdit } from "@/modules/kernel/edit-records";
import type { Actor, CompletionRole, ModuleContext, SynapseModule } from "@/modules/kernel/contracts";
import { displayedGapStatus, gapPrioritizationReadiness, isLiveGap } from "@/lib/iegp/engine";
import { isTacticDate } from "@/lib/iegp/tactic-dates";
import { enteredAssetDetails } from "@/lib/iegp/asset";
import { prioritizationContextFromState } from "@/lib/iegp/planning-context";
import { gaps } from "@/lib/iegp/schema";
import { lockObjectiveContext, loadState } from "@/lib/iegp/store";
import type { EvidenceGap, IegpState } from "@/lib/iegp/types";
import {
  DEFAULT_AXES,
  loadAxes,
  quadrantBand,
  quadrantScore,
  scoreFromFavourability,
  type MatrixBand,
  type PriorityAxis,
  type StoredAxes,
} from "./axes";
import { plural } from "@/lib/plural";
import { inspectJudgementReferences, inspectSuppliedJudgementReferences, judgementReferenceSchema, suppliedJudgementRecords, type JudgementReference } from "@/lib/iegp/judgement-references";
import { priorityReviewHash } from "./review-basis";
import { captureBandDecision } from "@/lib/iegp/learning-capture";

/**
 * The placement columns (human_axes, human_band) are part of every workspace
 * schema's tables (workspace-tables.ts), created once per schema.
 */
async function ensurePlacementSchema() {
  await ensurePlatformSchema();
  await ensureCurrentSchemaTables();
  await db().execute(sql.raw("ALTER TABLE priority_placements ADD COLUMN IF NOT EXISTS run_id text"));
}

const humanAxesOf = (row: { human_axes: unknown } | undefined): string[] =>
  Array.isArray(row?.human_axes) ? (row.human_axes as unknown[]).map(String) : [];

const inputSchema = z.object({
  gap_ids: z.array(z.string()).optional(),
  /**
   * The two axes the user picked for this matrix. Only these are scored, and
   * the band is the quadrant they put the gap in. Without them every configured
   * axis is scored and the saved default pair decides the quadrant.
   */
  x_axis: z.string().optional(),
  y_axis: z.string().optional(),
  /** The treatment setting being prioritized, as context for the suggester. */
  setting: z.string().optional(),
  /** Leave gaps that already have scores on both plotted axes where they are. */
  only_missing: z.boolean().optional(),
  /** Asset and company context the suggestion should weigh. */
  context: z
    .object({
      key_decision: z.string().optional(),
      decision_date: z.string().optional(),
      competitor_pressure: z.string().optional(),
      launch_timeline: z.string().optional(),
      company_situation: z.string().optional(),
      lifecycle_stage: z.string().optional(),
      strategic_importance: z.number().min(1).max(5).optional(),
    })
    .optional(),
  dry_run: z.boolean().default(false),
});

const placementSchema = z.object({
  gap_id: z.string(),
  gap_name: z.string(),
  axis_scores: z.record(z.string(), z.number()),
  score: z.number().nullable(),
  suggested_band: z.enum(["high", "medium", "low", "defer"]).nullable(),
  rationale: z.string(),
  references: z.array(judgementReferenceSchema),
  support_status: z.enum(["supported", "unsupported"]),
});

const outputSchema = z.object({
  mode: z.enum(["llm", "deterministic"]),
  axes: z.array(z.object({ id: z.string(), label: z.string(), weight: z.number() })),
  placements: z.array(placementSchema),
  skipped: z.number(),
});

export type PrioritizationInput = z.infer<typeof inputSchema>;
export type PrioritizationOutput = z.infer<typeof outputSchema>;

type Placement = z.infer<typeof placementSchema>;

const PRIORITY_SYSTEM = `You place open evidence gaps from a pharma Integrated Evidence Generation Plan on a two-axis prioritization matrix.

Score each given axis from 0 to 100 for each gap, where 0 is the axis's "low" end and 100 its "high" end, using the gap, the asset, treatment setting, company context, and any worked_examples of similar past reviewer decisions (examples, not rules). Score the axis as described — for a cost-style axis a high score means high cost. Do not assign the band yourself; the tool derives it from the quadrant and the user validates it. Keep each rationale to one or two sentences naming what drove the scores.

When a gap carries a previous placement and a critic objection, answer the objection: move the scores it names, or keep them and say why in the rationale.

Answer every axis. Use null when the evidence cannot distinguish a score, and explain the missing evidence in the rationale. Use the supplied days to deadline for time pressure and avoid inferring a date.

Cite only records in each gap's supplied references, using their exact entity_type and entity_id. Each reference needs a reason explaining which claim in your rationale it supports. If no supplied record supports your reasoning, return an empty references array. Never generate decision dates or evidence deadlines.

Return JSON only: {"gaps":[{"gap_id":"","scores":{"<axis_id>":0},"rationale":"","references":[{"entity_type":"gap","entity_id":"","reason":""}]}]}`;

const CRITIC_SYSTEM = `You review suggested placements of open evidence gaps on a two-axis prioritization matrix for a pharma Integrated Evidence Generation Plan.

For each gap, judge whether each axis score is defensible given the gap statement, the axis definition, the asset, treatment setting, company context and any worked_examples of similar past reviewer decisions (examples, not rules). Challenge scores that the gap text does not support or that ignore the context.

verdict is "keep" when the placement is defensible and "revise" when any score should move. A gap is never dropped. confidence is 0–100 that the placement is right. note names the axis, the direction it should move and why; for "keep" say briefly why it holds.

Keep null when evidence is insufficient for an axis. Review every gap you are given. Check that supporting_references cite supplied references and explain claims in the rationale; confidence alone is not supporting evidence.

Return JSON only: {"reviews":[{"gap_id":"","verdict":"keep","confidence":0,"note":""}]}`;

const REMEDY = "run prioritization again or switch the S8 route in /admin/control.";

type PlanningContext = PrioritizationInput["context"] & {
  launch_timeline?: string;
  company_situation?: string;
  lifecycle_stage?: string;
  strategic_importance?: number;
};

type Suggestion = { scores: Record<string, number>; rationale: string; references: JudgementReference[] };
type Review = { verdict: "keep" | "revise"; confidence: number; note: string };

type PromptGap = {
  id: string;
  name: string;
  statement: string;
  domain: string;
  references: ReturnType<typeof suppliedJudgementRecords>;
  previous?: { scores: Record<string, number>; rationale: string };
  objection?: string;
};

function promptContext(args: {
  asset: IegpState["asset"];
  setting?: string;
  context: PlanningContext;
  axes: PriorityAxis[];
  hints: string;
}) {
  return {
    worked_examples: args.hints || undefined,
    // Only what setup has entered: a blank plan sends no asset rather than empty strings.
    asset: enteredAssetDetails(args.asset),
    setting: args.setting || "All treatment settings",
    context: args.context,
    scoring_guidance: "Strategic importance uses a separate 1–5 setup scale. It informs the rationale. A feasibility score needs explicit capability evidence. If it is missing, return null.",
    axes: args.axes.map((axis) => ({
      id: axis.id,
      label: axis.label,
      description: axis.description,
      low: axis.low_label,
      high: axis.high_label,
      higher_is_priority: axis.higher_is_priority !== false,
      anchors: {
        "0": axis.low_label,
        "50": `Material evidence for both ${axis.low_label} and ${axis.high_label}; explain the trade-off.`,
        "100": axis.high_label,
      },
    })),
  };
}

// These are transport budgets for the scorer and reviewer, independent of band cutoffs.
// Limit both input size (UTF-8 bytes) and expected output rows on small-context routes.
const PRIORITY_PROMPT_BYTES = 48_000;
const GAPS_PER_PRIORITY_CALL = 8;
const REFERENCE_EXCERPT_CHARS = 2_000;

async function priorityAnswers<T extends { id: string } | { gap_id: string }>(
  ctx: ModuleContext,
  args: {
    rows: T[];
    header: Record<string, unknown>;
    field: "gaps" | "placements";
    reply: "gaps" | "reviews";
    purpose: string;
    system: string;
    role: CompletionRole;
  },
): Promise<Map<string, Record<string, unknown>>> {
  const { rows, header, field, system } = args;
  const encode = (batch: T[]) => JSON.stringify({ ...header, [field]: batch });
  const overhead = Buffer.byteLength(system) + Buffer.byteLength(encode([]));
  const idOf = (row: T) => "id" in row ? row.id : row.gap_id;
  const answers = new Map<string, Record<string, unknown>>();
  let batch: T[] = [];
  let size = overhead;
  async function send() {
    const payload = await ctx.complete({ role: args.role, system, user: encode(batch), purpose: args.purpose });
    const rows = modelRows({
      payload,
      field: args.reply,
      idField: "gap_id",
      ids: batch.map(idOf),
      problems: new Map(),
      report: (details) => ctx.run.note("answer:invalid", details),
    });
    for (const [id, row] of rows) answers.set(id, row);
  }
  for (const row of rows) {
    const bytes = Buffer.byteLength(JSON.stringify(row));
    if (overhead + bytes > PRIORITY_PROMPT_BYTES) {
      throw new TrustedApplicationError(`Priority context for ${idOf(row)} exceeds the model request budget. Shorten its evidence or plan context, or place this gap manually.`);
    }
    if (batch.length && (batch.length === GAPS_PER_PRIORITY_CALL || size + bytes + 1 > PRIORITY_PROMPT_BYTES)) {
      await send();
      batch = [];
      size = overhead;
    }
    size += bytes + (batch.length ? 1 : 0);
    batch.push(row);
  }
  if (batch.length) await send();
  return answers;
}

async function llmScores(
  ctx: ModuleContext,
  args: Parameters<typeof promptContext>[0] & { gaps: PromptGap[]; retry: boolean; role: "proposer" | "reviser" },
): Promise<Map<string, Suggestion>> {
  const answers = await priorityAnswers(ctx, {
    role: args.role,
    system: PRIORITY_SYSTEM, purpose: "priority-suggester", field: "gaps", reply: "gaps",
    rows: args.gaps,
    header: {
      ...promptContext(args),
      note: args.retry
        ? "An earlier answer left these gaps unscored or without a rationale. Return a number or explicit null for each axis and explain why."
        : undefined,
    },
  });
  const map = new Map<string, Suggestion>();
  for (const [gapId, row] of answers) {
    const rawScores = row.scores && typeof row.scores === "object"
      ? row.scores as Record<string, unknown>
      : {};
    const scores: Record<string, number> = {};
    for (const axis of args.axes) {
      const value = rawScores[axis.id];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100) {
        scores[axis.id] = Math.round(value);
      }
    }
    const rationale = typeof row.rationale === "string" ? row.rationale.trim() : "";
    // Incomplete rows are left out so the caller asks again for them.
    if (!rationale || args.axes.some((axis) => typeof scores[axis.id] !== "number" && rawScores[axis.id] !== null)) continue;
    const supplied = args.gaps.find(gap => gap.id === gapId)?.references ?? [];
    const references = inspectSuppliedJudgementReferences(supplied, row.references)
      .map(({ entity_type, entity_id, reason }) => ({ entity_type, entity_id, reason }));
    map.set(gapId, { scores, rationale, references });
  }
  return map;
}

async function llmReviews(
  ctx: ModuleContext,
  args: Parameters<typeof promptContext>[0] & {
    round: number;
    placements: { gap_id: string; name: string; statement: string; domain: string; scores: Record<string, number>; rationale: string; references: ReturnType<typeof suppliedJudgementRecords>; supporting_references: JudgementReference[] }[];
    retry: boolean;
  },
): Promise<Map<string, Review>> {
  const answers = await priorityAnswers(ctx, {
    role: "critic",
    system: CRITIC_SYSTEM, purpose: "priority-critic", field: "placements", reply: "reviews",
    rows: args.placements,
    header: {
      ...promptContext(args),
      exchange: `${args.round} of ${PROPOSER_CRITIC_EXCHANGES}`,
      note: args.retry ? "An earlier answer left these gaps unreviewed. Review each." : undefined,
    },
  });
  const map = new Map<string, Review>();
  for (const [gap_id, row] of answers) {
    if (row.verdict !== "keep" && row.verdict !== "revise") continue;
    if (typeof row.confidence !== "number" || !Number.isFinite(row.confidence)) continue;
    const note = typeof row.note === "string" ? row.note.trim() : "";
    if (!note) continue;
    map.set(gap_id, {
      verdict: row.verdict,
      confidence: Math.max(0, Math.min(100, Math.round(row.confidence))),
      note,
    });
  }
  return map;
}

export const prioritizationModule: SynapseModule<PrioritizationInput, PrioritizationOutput> = {
  manifest: {
    id: "s8-prioritization.axes",
    stage: "S8",
    version: "2.1.0",
    title: "Prioritization on configurable axes",
    summary:
      "A model scores every open gap on the matrix axes and a model critic challenges each score over three exchanges; the band is the quadrant and the user validates it. Needs a connected LLM.",
    contract: 1,
    agentic: true,
    capabilities: ["configurable-axes", "llm-suggester", "llm-critic", "matrix-placement"],
  },
  inputSchema,
  outputSchema,
  freeze: freezeFacts,
  async run(input, ctx) {
    const { state, axesConfig, asOf } = (ctx.replay?.facts as Awaited<ReturnType<typeof freezeFacts>> | undefined) ?? await freezeFacts(input);
    const ownerEvaluation = input.dry_run && ctx.purpose === "owner_evaluation";
    if (!ctx.replay?.evaluation && !ownerEvaluation) {
      requirePrioritizationReadiness(state);
      for (const gapId of input.gap_ids ?? []) requireOpenGap(state, gapId);
    }
    requireLlm(ctx, "Prioritization");
    const axisById = (id: string | undefined) => axesConfig.axes.find((axis) => axis.id === id);
    const xAxis = axisById(input.x_axis) ?? axisById(axesConfig.x_axis) ?? axesConfig.axes[0]!;
    const yAxis =
      axisById(input.y_axis) ?? axisById(axesConfig.y_axis) ?? axesConfig.axes.find((axis) => axis !== xAxis)!;
    if (xAxis.id === yAxis.id) throw new TrustedApplicationError("Pick two different axes for the matrix.");
    const pairOnly = Boolean(input.x_axis && input.y_axis);
    // A pair a person picked (in this run or saved), or only the catalog's
    // fallback? With no chosen pair the model still scores every axis, but its
    // quadrant on an unchosen pair never becomes the working band (KAN-16).
    const pairChosen = pairOnly || axesConfig.updated_by !== "default";
    const scoredAxes = pairOnly ? [xAxis, yAxis] : axesConfig.axes;
    const place = (scores: Record<string, number>) => scores[xAxis.id] === undefined || scores[yAxis.id] === undefined ? { score: null, suggested_band: null } : ({
      score: quadrantScore({ xAxis, yAxis, scores }),
      suggested_band: quadrantBand({ xAxis, yAxis, scores }),
    });
    const planningContext: PlanningContext = { ...prioritizationContextFromState(state), ...input.context };
    const openGaps = state.gaps.filter(
      (gap) =>
        isLiveGap(gap) &&
        displayedGapStatus(gap) === "validated_open" &&
        (!input.gap_ids?.length || input.gap_ids.includes(gap.id)),
    );
    if (openGaps.length === 0) {
      return {
        output: {
          mode: isTestStub() ? "deterministic" : "llm",
          axes: scoredAxes.map((axis) => ({ id: axis.id, label: axis.label, weight: axis.weight })),
          placements: [],
          skipped: 0,
        },
        summary: "No open gaps to prioritize",
      };
    }

    const gapById = new Map(openGaps.map((gap) => [gap.id, gap]));
    function gapFacts(id: string) {
      const gap = gapById.get(id)!;
      const deadline = state.objectives.find(row => row.id === gap.objective_id)?.evidence_needed_by;
      const days = asOf && deadline?.length === 10 && isTacticDate(deadline)
        ? (Date.parse(deadline) - Date.parse(asOf)) / 86_400_000 : null;
      return { days_to_evidence_deadline: days, references: suppliedJudgementRecords(state, [id]).map(row => ({
        ...row, excerpt: row.excerpt.slice(0, REFERENCE_EXCERPT_CHARS),
      })) };
    }
    const describeGap = (id: string) => gapById.get(id)?.name ?? id;
    // The kernel hands similar past reviewer decisions (worked examples, KAN-79) to the proposer; the critic sees them too.
    let reviewerHints = "";
    const shared = () => ({
      asset: state.asset,
      setting: input.setting,
      context: planningContext,
      axes: scoredAxes,
      hints: reviewerHints,
    });
    const toPlacement = (gapId: string, suggestion: Suggestion): Placement => ({
      gap_id: gapId,
      gap_name: describeGap(gapId),
      axis_scores: suggestion.scores,
      ...place(suggestion.scores),
      rationale: suggestion.rationale,
      references: suggestion.references,
      support_status: suggestion.references.length ? "supported" : "unsupported",
    });

    const outcome = await runAgenticCycle<Placement>(ctx, "S8", {
      subjectOf: (placement) => placement.gap_id,
      proposer: {
        /**
         * Test stub only: the kernel calls this when SYNAPSE_TEST_STUB_LLM is set
         * and never otherwise. Every axis sits at the midpoint and the rationale
         * says no model ran, so a stub placement cannot pass for a judgement.
         */
        local: ({ round, previous }) => {
          if (!isTestStub()) throw new NoRouteError("Prioritization has no rule-based fallback.");
          if (round > 1) return previous;
          return openGaps.map((gap) =>
            toPlacement(gap.id, {
              scores: Object.fromEntries(scoredAxes.map((axis) => [axis.id, 50])),
              rationale: "Test stub: no model was called.",
              references: [],
            }),
          );
        },
        llm: async ({ hints, round, critiques, previous }) => {
          reviewerHints = hints;
          const objections = new Map(
            critiques
              .filter((critique) => critique.verdict !== "keep")
              .map((critique) => [critique.subject, critique.note]),
          );
          // Revisions only re-score what the critic objected to.
          const targets = round === 1 ? openGaps.map((gap) => gap.id) : [...objections.keys()];
          if (round > 1 && targets.length === 0) return previous;
          const byId = new Map(previous.map((placement) => [placement.gap_id, placement]));
          const suggestions = await completeAll({
            ids: targets,
            what: "score",
            describe: describeGap,
            remedy: REMEDY,
            ask: (missing, attempt) =>
              llmScores(ctx, {
                ...shared(),
                role: round === 1 ? "proposer" : "reviser",
                retry: attempt > 1,
                gaps: missing.map((id) => {
                  const gap = gapById.get(id)!;
                  const before = byId.get(id);
                  return {
                    id,
                    name: gap.name,
                    statement: gap.statement,
                    domain: gap.domain,
                    ...gapFacts(id),
                    previous: before ? { scores: before.axis_scores, rationale: before.rationale } : undefined,
                    objection: objections.get(id),
                  };
                }),
              }),
          });
          if (round === 1) return targets.map((id) => toPlacement(id, suggestions.get(id)!));
          return previous.map((placement) => {
            const revised = suggestions.get(placement.gap_id);
            return revised ? toPlacement(placement.gap_id, revised) : placement;
          });
        },
      },
      critic: async (placements, round) => {
        if (isTestStub()) {
          return placements.map((placement) => ({
            subject: placement.gap_id,
            verdict: "keep" as const,
            note: "Test stub: no model critic was called.",
            score: 50,
          }));
        }
        const reviews = await completeAll({
          ids: placements.map((placement) => placement.gap_id),
          what: "review",
          describe: describeGap,
          remedy: REMEDY,
          ask: (missing, attempt) =>
            llmReviews(ctx, {
              ...shared(),
              round,
              retry: attempt > 1,
              placements: placements
                .filter((placement) => missing.includes(placement.gap_id))
                .map((placement) => {
                  const gap = gapById.get(placement.gap_id)!;
                  return {
                    gap_id: placement.gap_id,
                    name: gap.name,
                    statement: gap.statement,
                    domain: gap.domain,
                    scores: placement.axis_scores,
                    rationale: placement.rationale,
                    ...gapFacts(placement.gap_id),
                    supporting_references: placement.references,
                  };
                }),
            }),
        });
        return placements.map((placement) => {
          const review = reviews.get(placement.gap_id)!;
          return {
            subject: placement.gap_id,
            verdict: review.verdict,
            note: review.note,
            score: review.confidence,
          };
        });
      },
      /**
       * Every open gap needs a spot on the matrix, and the human who validates
       * the band is the judge. The judge only carries the critic's last
       * confidence and note forward; it does not filter.
       */
      judge: ({ candidates, critiques }) =>
        candidates.map((placement) => {
          const critique = critiques.find((item) => item.subject === placement.gap_id);
          return {
            candidate: placement,
            subject: placement.gap_id,
            verdict: "accept" as const,
            score: critique?.score ?? 0,
            note: critique?.note ?? "not reviewed",
          };
        }),
    }, { kinds: ["s8_band"], subject_ids: openGaps.map(item => item.id), text: openGaps.map((gap) => `${gap.name} ${gap.statement}`).join(" ") });

    if (!ctx.replay?.evaluation && !input.dry_run) {
      await ensurePlacementSchema();
      await commitStageMutation(ctx, async (markWritten) => {
        const tx = db();
        // Protect inventory membership and status throughout the short placement write.
        await tx.execute(sql`LOCK TABLE gaps IN EXCLUSIVE MODE`);
        await lockObjectiveContext();
        const latest = await loadState();
        requirePrioritizationReadiness(latest);
        for (const placement of [...outcome.accepted].sort((a, b) => a.gap_id.localeCompare(b.gap_id))) {
          const gap = requireOpenGap(latest, placement.gap_id);
          const original = gapById.get(placement.gap_id)!;
          if (gap.statement !== original.statement || gap.objective_id !== original.objective_id || gap.priority_context_version !== original.priority_context_version) throw new TrustedApplicationError("Priority context changed. Regenerate suggestions against the current context.");
          const references = inspectJudgementReferences(latest, [placement.gap_id], placement.references);
          if (placement.references.length && !references.length) throw new TrustedApplicationError("Supporting references changed. Regenerate the suggestion.");
          const current = await currentPlacement(placement.gap_id);
          const currentScores = (current?.axis_scores as Record<string, number> | undefined) ?? {};
          const locked = Boolean(current?.validated);
          const humanAxes = humanAxesOf(current);
          const humanBand = current?.human_band ?? false;
          const placedAlready =
            typeof currentScores[xAxis.id] === "number" && typeof currentScores[yAxis.id] === "number";
          if (current && input.only_missing && placedAlready && !current.needs_review) continue;
          // Once a human has validated a band, the suggestion they judged is kept:
          // losing it would erase the suggestion-versus-validation delta. A
          // validated gap only gains scores on axes it was never placed on, so it
          // has a spot on a matrix drawn on new axes. The new suggestion is still
          // in this run's output and trace.
          //
          // An unvalidated gap takes the new suggestion, except where a person
          // already put it: axes they set keep their score, and a band they set
          // stays the working band. The model's own suggested band and rationale
          // are refreshed either way, so the delta stays visible.
          const humanScores = Object.fromEntries(
            humanAxes.filter((id) => typeof currentScores[id] === "number").map((id) => [id, currentScores[id]!]),
          );
          const values = locked
            ? {
                gap_id: placement.gap_id,
                run_id: current!.run_id,
                axis_scores: { ...placement.axis_scores, ...currentScores },
                suggested_band: current!.suggested_band,
                suggested_rationale: current!.suggested_rationale,
                suggested_references: current!.suggested_references,
                band: current!.band,
                validated: current!.validated,
                needs_review: current!.needs_review,
                review_reason: current!.review_reason,
                review_event_id: current!.review_event_id,
                rationale: current!.rationale,
                actor_name: current!.actor_name,
                actor_function: current!.actor_function,
                at: current!.at,
                human_axes: humanAxes,
                human_band: humanBand,
              }
            : {
                gap_id: placement.gap_id,
                run_id: ctx.run.id,
                axis_scores: { ...Object.fromEntries(Object.entries(currentScores).filter(([id]) => !scoredAxes.some(axis => axis.id === id))), ...placement.axis_scores, ...humanScores },
                suggested_band: placement.suggested_band,
                suggested_rationale: placement.rationale,
                suggested_references: placement.references,
                // The working band: the quadrant until someone drags, sets or validates it.
                band:
                  humanBand && current?.band
                    ? current.band
                    : pairChosen
                      ? placement.suggested_band
                      : null,
                validated: false,
                needs_review: current?.needs_review ?? false,
                review_reason: current?.review_reason ?? null,
                review_event_id: current?.review_event_id ?? null,
                rationale: humanBand ? (current?.rationale ?? null) : null,
                actor_name: humanBand ? (current?.actor_name ?? null) : null,
                actor_function: humanBand ? (current?.actor_function ?? null) : null,
                at: humanBand && current ? current.at : nowIso(),
                human_axes: humanAxes,
                human_band: humanBand && Boolean(current?.band),
              };
          await tx
            .insert(placementsTable)
            .values(values)
            .onConflictDoUpdate({ target: placementsTable.gap_id, set: values });
          markWritten();
        }
      });
    }

    return {
      output: {
        mode: outcome.mode,
        axes: scoredAxes.map((axis) => ({ id: axis.id, label: axis.label, weight: axis.weight })),
        placements: outcome.accepted,
        skipped: outcome.rejected.length,
      },
      summary: `${plural(outcome.accepted.length, "open gap")} ${
        pairChosen
          ? `placed on ${xAxis.label} × ${yAxis.label}`
          : `scored on every axis; no axis pair was chosen, so no working band was set (suggestion shown on ${xAxis.label} × ${yAxis.label})`
      }${input.dry_run ? " (dry run)" : ""}`,
      evals: [
        ...outcome.metrics,
        {
          name: "high_share",
          value:
            outcome.accepted.length === 0
              ? 0
              : Number(
                  (
                    outcome.accepted.filter((placement) => placement.suggested_band === "high").length /
                    outcome.accepted.length
                  ).toFixed(3),
                ),
          unit: "ratio",
        },
      ],
    };
  },
  evals: {
    async reserveGold(facts, subject_ids) {
      const source = facts as Awaited<ReturnType<typeof freezeFacts>>;
      const gaps = source.state.gaps.filter(gap => subject_ids.includes(gap.id) && isLiveGap(gap) && displayedGapStatus(gap) === "validated_open");
      const ids = gaps.map(gap => gap.id);
      // Retain only the source records actually supplied for these reserved gaps;
      // unrelated subjects and human answers still cannot enter gold facts.
      const links = source.state.need_gap_links.filter(link => ids.includes(link.gap_id));
      const needIds = new Set(links.map(link => link.need_id));
      const needs = source.state.needs.filter(need => needIds.has(need.id));
      const sourceIds = new Set(needs.map(need => need.source_id));
      const consumed: Partial<IegpState> = { gaps, needs, need_gap_links: links, sources: source.state.sources.filter(record => sourceIds.has(record.id)) };
      const state = Object.fromEntries(Object.entries(source.state).map(([key, value]) =>
        [key, key in consumed ? consumed[key as keyof IegpState] : key === "asset" || key === "objectives" ? value : Array.isArray(value) ? [] : value],
      )) as typeof source.state;
      return {
        facts: { state, axesConfig: structuredClone(source.axesConfig), asOf: source.asOf }, subject_ids: ids,
        // Completeness/explanation ratios and band spread retain their definitions,
        // now measured only on the explicitly reserved open-gap subset.
        cases: ids.length ? [{ name: "heldout-open-list", input: { gap_ids: ids, dry_run: true } }] : [],
      };
    },
    async cases() {
      return [{ name: "open-list", input: { dry_run: true } }];
    },
    score({ output }) {
      const placements = output.placements;
      const complete = placements.filter(
        (placement) => output.axes.every((axis) => typeof placement.axis_scores[axis.id] === "number"),
      ).length;
      const explained = placements.filter((placement) => placement.rationale.trim().length > 0).length;
      return [
        {
          name: "axis_scores_complete",
          value: placements.length === 0 ? 0 : Number((complete / placements.length).toFixed(3)),
          unit: "ratio",
          target: 1,
        },
        {
          name: "suggestions_explained",
          value: placements.length === 0 ? 0 : Number((explained / placements.length).toFixed(3)),
          unit: "ratio",
          target: 1,
        },
        {
          name: "band_spread",
          value: new Set(placements.flatMap(placement => placement.suggested_band ? [placement.suggested_band] : [])).size,
          unit: "count",
        },
      ];
    },
  },
};

registerModule(prioritizationModule);

export type PlacementRecord = {
  gap_id: string;
  run_id?: string | null;
  /** Opaque snapshot token; send null only for a previously unset judgement. */
  version: string;
  axis_scores: Record<string, number>;
  suggested_band: MatrixBand | null;
  /** Empty when no model has suggested a placement (a hand-placed gap). */
  suggested_rationale: string;
  suggested_references?: JudgementReference[];
  support_status?: "supported" | "unsupported";
  /** "defer" is a deliberate, validated choice to leave the gap out of this cycle. */
  band: MatrixBand | null;
  validated: boolean;
  needs_review?: boolean;
  review_reason?: string | null;
  review_event_id?: string | null;
  rationale: string | null;
  actor_name: string | null;
  at: string;
  /** Axis ids a person set; a re-run keeps these scores. */
  human_axes?: string[];
  /** True when the working band is a person's; a re-run keeps it. */
  human_band?: boolean;
};

type Band = MatrixBand;
type PlacementRow = typeof placementsTable.$inferSelect;

function toRecord(row: PlacementRow, state: IegpState): PlacementRecord {
  return {
    gap_id: row.gap_id,
    run_id: row.run_id,
    version: placementVersion(row),
    axis_scores: (row.axis_scores as Record<string, number>) ?? {},
    suggested_band: row.suggested_band as Band | null,
    suggested_rationale: row.suggested_rationale,
    suggested_references: row.suggested_references,
    support_status: inspectJudgementReferences(state, [row.gap_id], row.suggested_references).length ? "supported" : "unsupported",
    band: (row.band as Band | null) ?? null,
    validated: row.validated,
    needs_review: row.needs_review,
    review_reason: row.review_reason,
    review_event_id: row.review_event_id,
    rationale: row.rationale,
    actor_name: row.actor_name,
    at: row.at,
    human_axes: humanAxesOf(row),
    human_band: row.human_band,
  };
}

/** The displayed judgement and its concurrency token must come from the same saved row. */
export async function readPlacementSnapshot(gapId: string) {
  await ensurePlacementSchema();
  const current = await currentPlacement(gapId);
  return current ? { ...current, version: placementVersion(current) } : null;
}

export async function listPlacements(): Promise<PlacementRecord[]> {
  await ensurePlacementSchema();
  return readPlacements(await loadState());
}

/** Project placement rows against the same captured state as the model. */
export async function readPlacements(state: IegpState): Promise<PlacementRecord[]> {
  const rows = await db().select().from(placementsTable);
  return rows.map(row => toRecord(row, state));
}

/**
 * Puts a gap's validated band back to draft (KAN-75): its question changed, so the
 * band a person validated was for different wording. Scores, the band and any
 * human markers stay as they were; only the validation is withdrawn. Returns
 * whether there was a validated band to reset.
 */
export async function resetPlacementValidation(gapId: string): Promise<boolean> {
  await ensurePlacementSchema();
  const current = await currentPlacement(gapId);
  if (!current?.validated) return false;
  await db().update(placementsTable).set({ validated: false, at: nowIso() }).where(eq(placementsTable.gap_id, gapId));
  return true;
}

/**
 * Consequence of an audited context edit. Join its transaction, lock the same
 * gap as manual reviews/S8, and re-read its live status before withdrawing
 * confirmation. Gap statement/assignment edits reuse this owner.
 */
export async function requirePriorityContextReview(args: {
  gap_id: string; reason: string; actor: Actor; event_id: string;
}): Promise<boolean> {
  await ensurePlacementSchema();
  return db().transaction(async tx => {
    const [gap] = await tx.select().from(gaps).where(eq(gaps.id, args.gap_id)).for("update");
    if (!gap || gap.retired) return false;
    // Every editable gap needs a fresh edit snapshot after a context change,
    // even when its current status makes it ineligible for priority review.
    // The revision exists without a placement or a priority-history entry.
    await tx.update(gaps).set({ priority_context_version: args.event_id }).where(eq(gaps.id, args.gap_id));
    const context = {
      status: gap.status as EvidenceGap["status"], retired: gap.retired, parked_at: gap.parked_at,
      computed_status: gap.computed_status as EvidenceGap["computed_status"],
      status_override: gap.status_override as EvidenceGap["status_override"],
    };
    if (!isLiveGap(context) || displayedGapStatus(context) !== "validated_open") return false;
    const [current] = await tx.select().from(placementsTable).where(eq(placementsTable.gap_id, args.gap_id)).for("update");
    if (!current) return false;
    const at = new Date(Math.max(Date.now(), Date.parse(current.at) + 1)).toISOString();
    await tx.update(placementsTable).set({
      validated: false, needs_review: true, review_reason: args.reason,
      review_event_id: args.event_id, at,
    }).where(eq(placementsTable.gap_id, args.gap_id));
    await recordEdit({
      stage: "S8", entity_type: "gap", entity_id: args.gap_id, field: "priority_context", action: "edit",
      before: current.validated ? "Priority confirmed" : current.needs_review ? "Needs priority review" : "Priority not confirmed",
      after: `Needs priority review · context change ${args.event_id}`,
      rationale: args.reason, actor: args.actor,
    }, tx);
    return true;
  });
}

/** Gaps whose band a person validated: a new source on one is flagged for a look (KAN-74). */
export async function validatedPlacementGapIds(): Promise<string[]> {
  return (await listPlacements()).filter((row) => row.validated).map((row) => row.gap_id);
}

/**
 * How far Prioritize has got: the Open gaps (the ones the matrix places) and
 * how many of them have a validated band. The same count the Prioritize
 * footer shows.
 */
export async function prioritizationProgress(state: IegpState): Promise<{ validated: number; open: number }> {
  const validated = new Set((await listPlacements()).filter((row) => row.validated).map((row) => row.gap_id));
  const open = state.gaps.filter((gap) => isLiveGap(gap) && displayedGapStatus(gap) === "validated_open");
  return { open: open.length, validated: open.filter((gap) => validated.has(gap.id)).length };
}

async function currentPlacement(gapId: string): Promise<PlacementRow | undefined> {
  const rows = await db().select().from(placementsTable).where(eq(placementsTable.gap_id, gapId)).limit(1);
  return rows[0];
}

/** Checks the whole inventory even when a priority action targets one gap. */
function requirePrioritizationReadiness(state: IegpState): void {
  const [blocker] = gapPrioritizationReadiness(state).blockers;
  if (!blocker) return;
  const gap = blocker.gapId ? `Gap ${blocker.gapId} (${blocker.gapName}). ` : "";
  throw new TrustedApplicationError(`Prioritization is paused. ${gap}${blocker.reason}`);
}

/** A priority target must be a live Open gap after the inventory is ready. */
function requireOpenGap(state: IegpState, gapId: string) {
  const gap = state.gaps.find((row) => row.id === gapId);
  if (!gap || !isLiveGap(gap)) {
    throw new TrustedApplicationError("A selected gap is missing from the live inventory. Review Evidence Inventory and select an Open gap.");
  }
  if (displayedGapStatus(gap) !== "validated_open") {
    throw new TrustedApplicationError(`Selected gap ${gapId} (${gap.name}) is not Open. Select an Open gap to prioritize.`);
  }
  return gap;
}

/** A snapshot token also changes when a model supplies new scores on other axes. */
function placementVersion(row: PlacementRow): string {
  return createHash("sha256").update(JSON.stringify(Object.entries({
    ...row, axis_scores: Object.entries((row.axis_scores ?? {}) as Record<string, number>).sort(([a], [b]) => a.localeCompare(b)),
  }).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
}

type ManualDecision = {
  displayed_axes?: unknown;
  x_axis?: string;
  y_axis?: string;
  setting?: string;
  gap_id: string;
  actor: Actor;
  workspace_id?: string;
  /** Separate from the retained priority rationale. Required for every decision. */
  reason: string;
  /** Explicit supported-model acceptance; omitted means an attributable manual judgement. */
  accept_suggestion?: boolean;
  expected_version: string | null;
  /** For a first decision, the gap's context snapshot. Null means context never changed. */
  expected_context_version?: string | null;
  /** Omit to retain the priority rationale; an explicit empty value clears it. */
  rationale?: string;
};

function requireDecisionReason(reason: string | undefined): string {
  const value = (reason ?? "").trim();
  if (value.length < 3) throw new TrustedApplicationError("A meaningful reason is required for every priority decision.");
  return value;
}

/** The shared save owner for scores, overrides, drags and intentional reconfirmations. */
async function saveManualDecision(args: ManualDecision, decide: (current: PlacementRow | undefined) => {
  band: Band; axis_scores: Record<string, number>; human_axes: string[]; validated: boolean;
}, confirm: boolean, scoredAxes?: StoredAxes): Promise<PlacementRecord> {
  const reason = requireDecisionReason(args.reason);
  await ensurePlacementSchema();
  const result = await db().transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE gaps IN EXCLUSIVE MODE`);
    await lockObjectiveContext();
    const state = await loadState();
    const [current] = await tx.select().from(placementsTable).where(eq(placementsTable.gap_id, args.gap_id)).for("update");
    // A context edit deliberately withdraws only this placement's confirmation.
    // Let its owner revalidate that existing judgement while the broader inventory
    // remains paused; ordinary placement edits still require full readiness.
    if (!(confirm && current?.needs_review)) requirePrioritizationReadiness(state);
    const gap = requireOpenGap(state, args.gap_id);
    if (args.expected_version === undefined || args.expected_version !== (current ? placementVersion(current) : null)) {
      throw new TrustedApplicationError("Priority changed or its version is missing. Your values and reason have not been saved. Close this dialog, refresh the page and review the latest priority, then retry with your reason.");
    }
    if (!current && (args.expected_context_version ?? null) !== (gap.priority_context_version ?? null)) {
      throw new TrustedApplicationError("Priority context changed. Your values and reason have not been saved. Close this dialog, refresh the page and review the current context before making the first priority decision.");
    }
    const decision = decide(current);
    let references: JudgementReference[] = [];
    if (args.accept_suggestion) {
      if (!confirm || !current || current.human_band || current.needs_review || humanAxesOf(current).length || decision.band !== current.suggested_band || !current.suggested_rationale.trim()) throw new TrustedApplicationError("This priority requires an explicit manual judgement with a reason.");
      references = inspectJudgementReferences(state, [args.gap_id], current.suggested_references).map(({ entity_type, entity_id, reason }) => ({ entity_type, entity_id, reason }));
      if (!references.length) throw new TrustedApplicationError("Supporting references not recorded for this suggestion. Regenerate it or make an explicit manual judgement with a reason.");
    }
    const rationale = args.accept_suggestion ? current!.suggested_rationale : args.rationale === undefined ? current?.rationale ?? null : args.rationale.trim() || null;
    // Saving the same scores/band/rationale is not a decision. Explicit confirmation always is.
    const sameScores = current && JSON.stringify(Object.entries(current.axis_scores as Record<string, number>).sort()) === JSON.stringify(Object.entries(decision.axis_scores).sort());
    if (!confirm && current && sameScores && current.band === decision.band && current.rationale === rationale && current.validated === decision.validated) {
      return { row: current, current, eventId: null, state, gap, reviewHash: null };
    }
    const row: PlacementRow = {
      gap_id: args.gap_id, run_id: current?.run_id ?? null,
      // A persisted null is an explicit model finding, not an absent row to fill.
      suggested_band: current ? current.suggested_band : decision.band,
      suggested_rationale: current?.suggested_rationale ?? "",
      suggested_references: current?.suggested_references ?? [],
      ...decision, rationale, human_band: true,
      needs_review: confirm ? false : current?.needs_review ?? false,
      review_reason: confirm ? null : current?.review_reason ?? null,
      review_event_id: confirm ? null : current?.review_event_id ?? null,
      actor_name: args.actor.name, actor_function: args.actor.function, at: nowIso(),
    };
    // Every intentional confirmation must change its concurrency token, even in the same millisecond.
    if (current && Date.parse(row.at) <= Date.parse(current.at)) row.at = new Date(Date.parse(current.at) + 1).toISOString();
    await tx.insert(placementsTable).values(row).onConflictDoUpdate({ target: placementsTable.gap_id, set: row });
    const snapshot = (value: PlacementRow) => JSON.stringify({
      band: value.band, axis_scores: value.axis_scores, rationale: value.rationale,
      confirmed: value.validated, suggested_band: value.suggested_band, suggested_rationale: value.suggested_rationale,
      actor_name: value.actor_name, actor_function: value.actor_function, at: value.at,
      human_axes: humanAxesOf(value), human_band: value.human_band, run_id: value.run_id,
      suggested_references: value.suggested_references,
    });
    const edit = await recordEdit({
      workspace_id: args.workspace_id, stage: "S8", entity_type: "gap", entity_id: args.gap_id,
      field: "placement", action: confirm ? "validate" : current ? "edit" : "add",
      before: current ? snapshot(current) : null, after: JSON.stringify({ ...JSON.parse(snapshot(row)), decision_origin: args.accept_suggestion ? "supported_ai" : "manual" }), rationale: reason, actor: args.actor, references, reference_gap_ids: [args.gap_id],
    }, tx);
    const reviewHash = confirm && current?.run_id && args.x_axis && args.y_axis
      ? priorityReviewHash(state, scoredAxes ?? await loadAxes(), gap.id, args) : null;
    return { row, current, eventId: edit.id, state, gap, reviewHash };
  });
  const { current, eventId, gap, reviewHash } = result;
  if (confirm && eventId && current?.run_id && current.suggested_band) {
    await captureBandDecision({
      gap, run_id: current.run_id, capture_key: eventId, actor: args.actor, workspace_id: args.workspace_id,
      priority_review_hash: reviewHash, suggested_band: current.suggested_band,
      suggested_rationale: current.suggested_rationale, band: result.row.band as Band, rationale: reason,
    });
  }
  return toRecord(result.row, result.state);
}

/** Confirmation and reconfirmation retain the previous rationale unless explicitly edited. */
export async function validatePlacement(args: ManualDecision & { band: Band }): Promise<PlacementRecord> {
  return saveManualDecision(args, (current) => ({
    band: args.band, axis_scores: (current?.axis_scores as Record<string, number>) ?? {},
    human_axes: humanAxesOf(current), validated: true,
  }), true);
}

/**
 * A person places a gap by hand, with no model run: typed axis scores (raw
 * 0–100 on each axis's own scale), a band, or both. With both plotted axes
 * scored and no band given, the band is the quadrant. The scores and band are
 * marked as the person's, so a later S8 run keeps them. `validate` also locks
 * the band, as the validate gate does; otherwise a validated gap keeps its
 * validation only while its band is unchanged.
 */
export async function setPlacement(args: ManualDecision & {
  axis_scores?: Record<string, number>; band?: Band; validate?: boolean;
}): Promise<PlacementRecord> {
  requireDecisionReason(args.reason);
  const axes = await loadAxes();
  const typed: Record<string, number> = {};
  for (const [id, value] of Object.entries(args.axis_scores ?? {})) {
    const axis = axes.axes.find((candidate) => candidate.id === id);
    if (!axis) throw new Error(`Unknown matrix axis ${id}.`);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
      throw new TrustedApplicationError(`${DEFAULT_AXES.axes.find((candidate) => candidate.id === id)?.label ?? "Selected axis"} score must be a number from 0 to 100.`);
    }
    typed[id] = Math.round(value);
  }
  const xAxis = args.x_axis ? axes.axes.find((axis) => axis.id === args.x_axis) : undefined;
  const yAxis = args.y_axis ? axes.axes.find((axis) => axis.id === args.y_axis) : undefined;
  if ((args.x_axis && !xAxis) || (args.y_axis && !yAxis)) throw new TrustedApplicationError("Unknown matrix axis.");
  if (xAxis && yAxis && xAxis.id === yAxis.id) throw new TrustedApplicationError("Pick two different axes for the matrix.");
  if (Object.keys(typed).length === 0 && !args.band) throw new TrustedApplicationError("Give an axis score or a band to place the gap.");
  return saveManualDecision(args, (current) => {
    const axis_scores = { ...((current?.axis_scores as Record<string, number>) ?? {}), ...typed };
    const quadrant = xAxis && yAxis && typeof axis_scores[xAxis.id] === "number" && typeof axis_scores[yAxis.id] === "number"
      ? quadrantBand({ xAxis, yAxis, scores: axis_scores }) : null;
    const band = args.band ?? quadrant ?? ((current?.band ?? current?.suggested_band) as Band | null);
    if (!band) throw new TrustedApplicationError("Give a band, or score both plotted axes so the quadrant sets it.");
    return { band, axis_scores, human_axes: [...new Set([...humanAxesOf(current), ...Object.keys(typed)])],
      validated: Boolean(args.validate) || Boolean(current?.validated && current.band === band) };
  }, Boolean(args.validate), axes);
}

/** A drag is a reasoned score edit through the same audited owner as typed scores. */
export async function movePlacement(args: ManualDecision & {
  x_axis: string; y_axis: string; x: number; y: number;
}): Promise<PlacementRecord> {
  requireDecisionReason(args.reason);
  const axes = await loadAxes();
  const xAxis = axes.axes.find((axis) => axis.id === args.x_axis);
  const yAxis = axes.axes.find((axis) => axis.id === args.y_axis);
  if (!xAxis || !yAxis) throw new TrustedApplicationError("Unknown matrix axis.");
  if (xAxis.id === yAxis.id) throw new TrustedApplicationError("Pick two different axes for the matrix.");
  if (![args.x, args.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 100)) {
    throw new TrustedApplicationError("A matrix position needs two numbers from 0 to 100.");
  }
  return setPlacement({ ...args, axis_scores: {
    [xAxis.id]: scoreFromFavourability(xAxis, args.x), [yAxis.id]: scoreFromFavourability(yAxis, args.y),
  } });
}

export type { StoredAxes };

/** Freeze the source facts this stage consumes, before any proposal or human decision. */
async function freezeFacts(input: z.infer<typeof inputSchema>) {
  const [state, axesConfig] = await Promise.all([loadState(), loadAxes()]); return { state, axesConfig, asOf: nowIso().slice(0, 10) };
}
