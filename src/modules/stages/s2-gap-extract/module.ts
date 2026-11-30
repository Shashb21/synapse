import { resolveSourceCitation, sourceContextSchema } from "@/lib/ingest/source-citation";
import { SOURCE_FILES_DDL } from "@/modules/stages/s0-upload/schema";
import { PARSED_DOCUMENTS_DDL } from "@/modules/stages/s1-parse/schema";
import { stageWrite } from "@/modules/kernel/stage-publication";
import { quotedRepair, repairText, repairUserMessage, type RepairMessage } from "@/modules/kernel/repair-guidance";
import { extractionCriticEvidence, extractionSections, promptBlockId, quotedBlock, reconcileSections, proposeSections, reviseSection, sourceBlockId, usesExtractionHandles, type ExtractionSection } from "../extraction-sections";
import { sourcesForStage, goldMetaForSource } from "@/modules/eval-gold/velmara-curated";
import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db, ensurePlatformSchema } from "@/modules/kernel/db";
import { newId, nowIso } from "@/modules/kernel/ids";
import { registerModule } from "@/modules/kernel/registry";
import {
  PROPOSER_CRITIC_EXCHANGES,
  runAgenticCycle,
  type Critique,
  type JudgedCandidate,
} from "@/modules/kernel/agentic";
import { modelRows } from "@/modules/kernel/model-rows";
import { completeAll, isTestStub, requireLlm } from "@/modules/kernel/llm";
import { NoRouteError } from "@/modules/llm/provider";
import type { ModuleContext, SynapseModule } from "@/modules/kernel/contracts";
import { reclassifiedFindings, scopeSourceFinding, sourceFindingKey } from "@/lib/ingest/source-findings";
import { supportingBlockId } from "@/lib/ingest/manual-blocks";
import type { IegpState } from "@/lib/iegp/types";
import { EVIDENCE_DOMAINS, type EvidenceDomain } from "@/lib/iegp/enums";
import { addSuggestionSources, commitExtractedRecords, loadState, readStageState, withExtractionCommit } from "@/lib/iegp/store";
import { validatedPlacementGapIds } from "@/modules/stages/s8-prioritization/module";
import { extractCandidateGaps, isLiveGap } from "@/lib/iegp/engine";
import { lockCurrentExtractionDocuments, currentExtractionDocuments, selectedExtractionDocuments, type ParsedDocumentRecord } from "@/modules/stages/s1-parse/module";
import { GAP_CANDIDATES_DDL, GAP_BLOCK_DDL, gapCandidates } from "./schema";
import { promptVariantInstruction } from "@/modules/kernel/prompt-versions";
import { augmentSystemPrompt } from "@/modules/kernel/prompt-variant";
import { extractionEvalCases } from "@/modules/eval-gold";
import { scoreMustMatch } from "@/modules/eval-gold/types";
import {
  GAP_CRITIC_SYSTEM,
  GAP_JUDGE_SYSTEM,
  GAP_PROPOSER_SYSTEM,
  GAP_REVISER_SYSTEM,
  gapProposerUser,
} from "./prompts";
import { plural } from "@/lib/plural";

const inputSchema = z.object({
  /** Defaults to every parsed document. */
  document_ids: z.array(z.string()).optional(),
  /** Propose and judge without committing to the domain store. Used by evals. */
  dry_run: z.boolean().default(false),
});

const candidateSchema = z.object({
  id: z.string(),
  document_id: z.string(),
  block_id: z.string().nullable().optional(),
  source_id: z.string(),
  name: z.string(),
  statement: z.string(),
  domain: z.string(),
  source_quote: z.string(),
  source_context: sourceContextSchema.nullable().optional(),
  citation_error: z.string().nullable().optional(),
  /** The judge's confidence in its verdict, 0–100, as the model gave it. */
  score: z.number(),
  verdict: z.string(),
  critic_note: z.string(),
  /** Existing live plan gap the judge found this candidate to be the same as. */
  duplicate_of: z.string().nullable(),
  /** The judge's match (KAN-74): same as a gap or candidate, overlapping a gap, or new. */
  match: z.enum(["same", "overlaps", "new"]),
  match_gap_id: z.string().nullable(),
  same_as_candidate: z.string().nullable(),
});

const outputSchema = z.object({
  mode: z.enum(["llm", "deterministic"]),
  proposed: z.number(),
  accepted: z.array(candidateSchema),
  rejected: z.array(candidateSchema),
  committed_gap_ids: z.array(z.string()),
  committed_need_ids: z.array(z.string()),
  /** Existing gaps an accepted candidate's source joined. */
  joined_gap_ids: z.array(z.string()),
  /** Overlap suggestions waiting on a person (KAN-75). */
  suggestion_ids: z.array(z.string()),
});

export type GapExtractInput = z.infer<typeof inputSchema>;
export type GapExtractOutput = z.infer<typeof outputSchema>;

type GapCandidate = {
  source_section?: number;
  id: string;
  document_id: string;
  source_id: string;
  name: string;
  statement: string;
  domain: EvidenceDomain;
  source_quote: string;
  proposed_block_id: string | null;
  block_id?: string | null;
  source_context?: z.infer<typeof sourceContextSchema> | null;
  citation_error?: string | null;
  /** Set only by the model judge. Null until then, and for a new gap. */
  duplicate_of: string | null;
} & Partial<MatchFields>;

type Match = "same" | "overlaps" | "new";

/** What an overlap needs before a person can choose a merge or a split (KAN-74). */
type OverlapParts = {
  shared_part: string;
  new_part: string;
  merged_name: string;
  merged_statement: string;
  split_name: string;
  split_statement: string;
};

const OVERLAP_FIELDS = [
  "shared_part",
  "new_part",
  "merged_name",
  "merged_statement",
  "split_name",
  "split_statement",
] as const satisfies readonly (keyof OverlapParts)[];

/** The judge's match, carried on an accepted candidate into commit. */
type MatchFields = {
  match: Match;
  /** The plan gap a "same" or "overlaps" candidate matches. */
  match_gap_id: string | null;
  /** The candidate a "same" candidate repeats, in this run. */
  same_as_candidate: string | null;
  overlap: OverlapParts | null;
};

/**
 * A gap already in the plan. `set_aside` marks one a person excluded or parked:
 * it is still shown to the critic and judge so a repeat maps onto it (match
 * "same") instead of re-creating a gap the person set aside.
 */
type PlanGap = { id: string; name: string; statement: string; set_aside?: "excluded" | "parked" };

const SET_ASIDE_NOTE =
  'plan_gaps marked set_aside were excluded or parked by a person. A candidate asking the same question is still "same": set match_gap_id to that gap\'s id. It joins as provenance and the gap stays set aside. Do not use "overlaps" against a set-aside gap.';

type RawGap = {
  id?: unknown;
  withdraw?: unknown;
  reason?: unknown;
  name?: unknown;
  statement?: unknown;
  domain?: unknown;
  source_quote?: unknown;
  block_id?: unknown;
};

type JudgeDecision = {
  verdict: "accept" | "reject";
  confidence: number;
  reason: string;
} & MatchFields;

type RawDecision = {
  subject?: unknown;
  verdict?: unknown;
  confidence?: unknown;
  reason?: unknown;
  match?: unknown;
  match_gap_id?: unknown;
  /** The judge contract before KAN-74; still read as match "same". */
  duplicate_of?: unknown;
  same_as_candidate?: unknown;
} & Partial<Record<keyof OverlapParts, unknown>>;

const REMEDY = "run gap extraction again or switch the S2 route in /admin/control.";

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * Schema check on one proposed gap. A row with any problem is not used as is:
 * the proposer is asked to fix it or withdraw it. Nothing is filled in here.
 */
function gapProblems(raw: RawGap): RepairMessage[] {
  const problems: RepairMessage[] = [];
  if (!text(raw.name)) problems.push("name is missing");
  if (!text(raw.statement)) problems.push("statement is missing");
  const domain = text(raw.domain);
  if (!EVIDENCE_DOMAINS.includes(domain as EvidenceDomain)) {
    problems.push(
      domain
        ? quotedRepair(domain, value => `domain "${value}" is not one of: ${EVIDENCE_DOMAINS.join(", ")}`)
        : `domain is missing; use one of: ${EVIDENCE_DOMAINS.join(", ")}`,
    );
  }
  if (!text(raw.source_quote)) problems.push("source_quote is missing; quote the document verbatim or withdraw the gap");
  return problems;
}

function toCandidate(id: string, section: ExtractionSection, raw: RawGap): GapCandidate {
  const { document } = section;
  return {
    id,
    source_section: section.number,
    document_id: document.id,
    source_id: document.source_id,
    name: text(raw.name),
    statement: text(raw.statement),
    domain: text(raw.domain) as EvidenceDomain,
    source_quote: text(raw.source_quote),
    proposed_block_id: text(raw.block_id) || null,
    duplicate_of: null,
  };
}

/** The block a candidate's quote comes from, when one block holds it (KAN-97). */
export function blockIdFor(document: ParsedDocumentRecord | undefined, quote: string): string | null {
  return supportingBlockId(document?.blocks ?? [], quote);
}

/** Resolve previously extracted questions to their current owners, giving explicit review outcomes priority. */
async function recordedGapEvidence(state: IegpState, sourceIds: Set<string>) {
  type Destination = { gap_id?: string; suggestion_id?: string };
  const evidence = new Map<string, Destination>();
  const activeIds = new Set(state.gaps.filter(g => !g.retired).map(g => g.id));
  const selectedNeeds = state.needs.filter(need => sourceIds.has(need.source_id));
  const needs = new Map(selectedNeeds.map(n => [n.id, n]));
  // Human edits can replace the displayed statement or quote. The candidate row retains the original.
  const candidateIds = selectedNeeds.flatMap(need => need.candidate_row_id ? [need.candidate_row_id] : []);
  const originals = candidateIds.length ? await db().select({
    id: gapCandidates.id, source_id: gapCandidates.source_id, source_quote: gapCandidates.source_quote,
    domain: gapCandidates.domain, statement: gapCandidates.statement,
  }).from(gapCandidates).where(inArray(gapCandidates.id, candidateIds)) : [];
  const byCandidate = new Map(originals.map(row => [row.id, row]));
  const keyOf = (need: IegpState["needs"][number]) => {
    const row = (need.candidate_row_id && byCandidate.get(need.candidate_row_id)) || need;
    return scopeSourceFinding(sourceFindingKey(row.source_id, row.source_quote, row.domain, row.statement), need.block_id);
  };
  for (const link of state.need_gap_links) {
    const need = needs.get(link.need_id);
    if (!need || !activeIds.has(link.gap_id)) continue;
    const key = keyOf(need);
    const previous = evidence.get(key);
    // Historical links do not compete with the current owner after a rewrite.
    evidence.set(key, !previous || previous.gap_id === link.gap_id ? { gap_id: link.gap_id } : {});
  }
  for (const need of selectedNeeds) {
    const key = keyOf(need);
    if (!evidence.has(key)) evidence.set(key, {});
  }
  for (const suggestion of state.gap_suggestions) {
    const gapId = suggestion.status === "split" ? suggestion.result_gap_id : suggestion.gap_id;
    const destination: Destination = suggestion.status === "pending" && activeIds.has(suggestion.gap_id)
      ? { suggestion_id: suggestion.id }
      : suggestion.status !== "rejected" && gapId && activeIds.has(gapId) ? { gap_id: gapId } : {};
    for (const row of [suggestion, ...suggestion.extra_sources]) {
      const blockId = "provenance" in row ? row.provenance?.block_id ?? row.block_id : row.block_id;
      const key = scopeSourceFinding(sourceFindingKey(row.source_id, row.source_quote, row.domain ?? suggestion.domain, row.statement), blockId);
      // Closed history can coexist with a live need owner after a rewrite or promotion.
      if (!destination.gap_id && !destination.suggestion_id && evidence.get(key)?.gap_id) continue;
      evidence.set(key, destination);
    }
  }
  return evidence;
}

function gapFindingKey(candidate: GapCandidate): string {
  return scopeSourceFinding(sourceFindingKey(candidate.source_id, candidate.source_quote, candidate.domain, candidate.statement), candidate.block_id);
}

const titleOf = (document: ParsedDocumentRecord) => (document.blocks[0]?.heading ?? document.source_id).slice(0, 200);

/**
 * Test stub only: the kernel calls this when SYNAPSE_TEST_STUB_LLM is set and
 * never otherwise. Rule-based extraction stands in for the model so the rest of
 * the pipeline has rows to work with; it is labelled test output, not judgement.
 */
function stubProposals(documents: ParsedDocumentRecord[]): GapCandidate[] {
  if (!isTestStub()) throw new NoRouteError("Gap extraction has no rule-based fallback.");
  return documents.flatMap((document) =>
    extractCandidateGaps(document.blocks).map((gap, index) => ({
      id: `${document.id}-G${String(index + 1).padStart(3, "0")}`,
      document_id: document.id,
      source_id: document.source_id,
      name: gap.name,
      statement: gap.statement,
      domain: gap.domain,
      source_quote: gap.source_quote,
      proposed_block_id: gap.block_id ?? null,
      duplicate_of: null,
    })),
  );
}

type RevisionItem = {
  candidate: Pick<GapCandidate, "id"> & Partial<Omit<GapCandidate, "id">>;
  /** The critic's objection this revision answers. */
  objection?: string;
  /** What made the candidate incomplete or invalid. */
  problems?: RepairMessage[];
};

/**
 * The proposer model answers each item: a complete, valid revision or a
 * withdrawal with a reason. An item it never answers fails the run.
 */
async function reviseWithModel(
  ctx: ModuleContext,
  args: { section: ExtractionSection; hints: string; exchange: string; items: RevisionItem[]; role?: "proposer" | "reviser" },
): Promise<Map<string, GapCandidate | null>> {
  const byId = new Map(args.items.map((item) => [item.candidate.id, item]));
  const lastProblems = new Map<string, RepairMessage[]>();
  const answers = await completeAll<GapCandidate | null>({
    ids: args.items.map((item) => item.candidate.id),
    what: "gap revision",
    remedy: REMEDY,
    ask: async (missing, attempt) => {
      const payload = (await ctx.complete({
        role: args.role ?? "reviser",
        dialogueFields: ["candidates"],
        system: augmentSystemPrompt(GAP_REVISER_SYSTEM),
        ...repairUserMessage(describe => ({
          source_document: titleOf(args.section.document),
          exchange: args.exchange,
          worked_examples: args.hints || undefined,
          note:
            attempt > 1
              ? "An earlier answer left these candidates unanswered, incomplete or invalid. Revise each completely or withdraw it with a reason."
              : undefined,
          candidates: missing.map((id) => {
            const item = byId.get(id)!;
            return {
              id,
              name: item.candidate.name,
              statement: item.candidate.statement,
              domain: item.candidate.domain,
              source_quote: item.candidate.source_quote,
              block_id: promptBlockId(args.section, item.candidate.proposed_block_id),
              objection: item.objection,
              problems: (lastProblems.get(id) ?? item.problems)?.map(describe),
            };
          }),
          document: args.section.body,
        })),
        purpose: `gap-reviser:${args.section.document.id}`,
      })) as { gaps?: RawGap[] } | null;
      const map = new Map<string, GapCandidate | null>();
      for (const row of payload?.gaps ?? []) {
        const id = text(row.id);
        if (!missing.includes(id) || map.has(id)) continue;
        if (row.withdraw === true) {
          const reason = text(row.reason);
          if (reason) {
            ctx.run.note("proposer:withdrew", { id, reason });
            map.set(id, null);
          } else {
            lastProblems.set(id, ["a withdrawal needs a reason"]);
          }
          continue;
        }
        const problems = gapProblems(row);
        if (problems.length > 0) {
          lastProblems.set(id, problems);
          continue;
        }
        map.set(id, toCandidate(id, args.section, {
          ...row, block_id: row.block_id ?? promptBlockId(args.section, byId.get(id)?.candidate.block_id),
        }));
      }
      return map;
    },
  });
  return answers;
}

/** First proposal for one source section; incomplete rows go back to the model. */
async function proposeFromSection(
  ctx: ModuleContext,
  section: ExtractionSection,
  hints: string,
): Promise<GapCandidate[]> {
  const { document } = section;
  const payload = (await ctx.complete({
    role: "proposer",
    system: augmentSystemPrompt(GAP_PROPOSER_SYSTEM),
    user: gapProposerUser({ title: titleOf(document), body: section.body, hints }),
    purpose: `gap-proposer:${document.id}`,
  })) as { gaps?: RawGap[] } | null;
  if (!Array.isArray(payload?.gaps)) throw new Error(`Incomplete gap extraction for ${document.id}, section ${section.number}: missing gaps array.`);
  const drafts = payload.gaps
    .filter((gap) => gap && typeof gap === "object")
    .filter((gap) => [gap.name, gap.statement, gap.domain, gap.source_quote].some((field) => text(field)))
    .map((gap, index) => ({ id: `${document.id}-L${String(index + 1).padStart(3, "0")}${section.number > 1 ? `-W${section.number}` : ""}`, raw: gap }));
  const incomplete = drafts
    .map((draft) => ({ ...draft, problems: gapProblems(draft.raw) }))
    .filter((draft) => draft.problems.length > 0);
  const repaired =
    incomplete.length === 0
      ? new Map<string, GapCandidate | null>()
      : await reviseWithModel(ctx, {
          section,
          hints,
          exchange: "initial proposal",
          role: "proposer",
          items: incomplete.map((draft) => ({
            candidate: {
              id: draft.id,
              name: text(draft.raw.name),
              statement: text(draft.raw.statement),
              domain: text(draft.raw.domain) as EvidenceDomain,
              source_quote: text(draft.raw.source_quote),
            },
            problems: draft.problems,
          })),
        });
  return drafts.flatMap((draft) => {
    if (!repaired.has(draft.id)) return [toCandidate(draft.id, section, draft.raw)];
    const fixed = repaired.get(draft.id);
    return fixed ? [fixed] : [];
  });
}

type Review = { verdict: Critique["verdict"]; confidence: number; note: string; issues?: string[] };

/** Bound individual source evidence so a critic can verify a quote without receiving a whole document. */
const CRITIC_SOURCE_BLOCK_LIMIT = 1_600;
const GAP_CRITIC_CRITERIA = "Keep only atomic, decision-relevant evidence gaps that the cited source block supports in the stated domain.";

async function reviewWithModel(
  ctx: ModuleContext,
  args: {
    candidates: GapCandidate[];
    documents: Map<string, ParsedDocumentRecord>;
    sectionFor: (candidate: GapCandidate) => ExtractionSection | undefined;
    planGaps: PlanGap[];
    hints: string;
    round: number;
  },
): Promise<Map<string, Review>> {
  const byId = new Map(args.candidates.map((candidate) => [candidate.id, candidate]));
  const problems = new Map<string, string>();
  return completeAll<Review>({
    ids: args.candidates.map((candidate) => candidate.id),
    what: "review",
    describe: (id) => byId.get(id)?.name || id,
    remedy: REMEDY,
    ask: async (missing, attempt) => {
      const payload = (await ctx.complete({
        role: "critic",
        dialogueFields: ["candidates"],
        system: GAP_CRITIC_SYSTEM,
        user: JSON.stringify({
          exchange: `${args.round} of ${PROPOSER_CRITIC_EXCHANGES}`,
          worked_examples: args.hints || undefined,
          note: attempt > 1 ? "An earlier answer left these candidates unreviewed. Review each." : undefined,
          plan_gaps: args.planGaps,
          plan_gaps_note: args.planGaps.some((gap) => gap.set_aside) ? SET_ASIDE_NOTE : undefined,
          candidates: missing.map((id) => {
            const candidate = byId.get(id)!;
            const document = args.documents.get(candidate.document_id);
            return {
              subject: id,
              source_document: document ? titleOf(document) : candidate.source_id,
              problem: problems.get(id),
              name: candidate.name,
              statement: candidate.statement,
              domain: candidate.domain,
              source_quote: candidate.source_quote,
              // Demo recordings must retain the same prompt contract when they
              // are captured and replayed. Exclude live-only review context for
              // every demo execution mode, not only playback.
              review_criteria: ctx.route.demo ? undefined : GAP_CRITIC_CRITERIA,
              source_block: ctx.route.demo ? undefined
                : extractionCriticEvidence(document, args.sectionFor(candidate), candidate, CRITIC_SOURCE_BLOCK_LIMIT),
            };
          }),
        }),
        purpose: "gap-critic",
      })) as {
        critiques?: { subject?: unknown; verdict?: unknown; confidence?: unknown; note?: unknown; issues?: unknown }[];
      } | null;
      const map = new Map<string, Review>();
      for (const [subject, row] of modelRows({
        payload,
        field: "critiques",
        idField: "subject",
        ids: missing,
        problems,
        report: details => ctx.run.note("answer:invalid", details),
      })) {
        if (row.verdict !== "keep" && row.verdict !== "revise" && row.verdict !== "drop") continue;
        if (typeof row.confidence !== "number" || !Number.isFinite(row.confidence)) continue;
        const note = text(row.note);
        if (!note) continue;
        const issues = Array.isArray(row.issues)
          ? row.issues.filter((issue): issue is string => typeof issue === "string" && issue.trim().length > 0)
          : undefined;
        map.set(subject, {
          verdict: row.verdict,
          confidence: Math.max(0, Math.min(100, Math.round(row.confidence))),
          note,
          issues: issues?.length ? issues : undefined,
        });
      }
      return map;
    },
  });
}

/**
 * Checks one judge decision (KAN-74). A decision with any problem is asked for
 * again with the problems listed; nothing is filled in here. The judge contract
 * before KAN-74 (duplicate_of, a rejected sibling) is read where it still makes
 * sense: duplicate_of counts as match "same".
 */
export function parseJudgeDecision(
  row: RawDecision,
  scope: { subject: string; candidateIds: Set<string>; planIds: Set<string>; setAsideIds: Set<string> },
): { decision: JudgeDecision; problems?: never } | { decision?: never; problems: string[] } {
  const result = validateJudgeDecision(row, scope);
  return result.problems ? { problems: result.problems.map(repairText) } : result;
}

function validateJudgeDecision(
  row: RawDecision,
  scope: { subject: string; candidateIds: Set<string>; planIds: Set<string>; setAsideIds: Set<string> },
): { decision: JudgeDecision; problems?: never } | { decision?: never; problems: RepairMessage[] } {
  const problems: RepairMessage[] = [];
  const verdict = row.verdict === "accept" || row.verdict === "reject" ? row.verdict : null;
  if (!verdict) problems.push('verdict must be "accept" or "reject"');
  const confidence =
    typeof row.confidence === "number" && Number.isFinite(row.confidence)
      ? Math.max(0, Math.min(100, Math.round(row.confidence)))
      : null;
  if (confidence === null) problems.push("confidence must be a number from 0 to 100");
  const reason = text(row.reason);
  if (!reason) problems.push("reason is missing");
  const matchGapId = text(row.match_gap_id) || text(row.duplicate_of) || null;
  const sameAs = text(row.same_as_candidate) || null;
  const rawMatch = text(row.match);
  const match: Match | null = rawMatch
    ? rawMatch === "same" || rawMatch === "overlaps" || rawMatch === "new"
      ? rawMatch
      : null
    : matchGapId || sameAs
      ? "same"
      : "new";
  if (!match) problems.push(quotedRepair(rawMatch, value => `match "${value}" must be "same", "overlaps" or "new"`));
  if (matchGapId && !scope.planIds.has(matchGapId)) problems.push(quotedRepair(matchGapId, value => `match_gap_id "${value}" is not a plan gap id`));
  if (sameAs && (sameAs === scope.subject || !scope.candidateIds.has(sameAs))) {
    problems.push(quotedRepair(sameAs, value => `same_as_candidate "${value}" is not another candidate id`));
  }
  if (verdict === "reject") {
    if (sameAs) {
      problems.push(
        'a candidate that repeats another candidate is accepted with match "same" so its source is kept; reject only a candidate that does not belong in the plan',
      );
    }
    if (problems.length > 0) return { problems };
    return {
      decision: { verdict, confidence: confidence!, reason, match: "new", match_gap_id: null, same_as_candidate: null, overlap: null },
    };
  }
  if (match === "same") {
    if (matchGapId && sameAs) problems.push('give match_gap_id or same_as_candidate for match "same", not both');
    if (!matchGapId && !sameAs) {
      problems.push('match "same" needs match_gap_id (a plan gap) or same_as_candidate (another candidate)');
    }
  }
  if (match === "new" && (matchGapId || sameAs)) {
    problems.push('match "new" takes no match_gap_id or same_as_candidate; use "same" or "overlaps"');
  }
  let overlap: OverlapParts | null = null;
  if (match === "overlaps") {
    if (!matchGapId) problems.push('match "overlaps" needs match_gap_id (the plan gap it overlaps)');
    if (matchGapId && scope.setAsideIds.has(matchGapId)) {
      problems.push(quotedRepair(matchGapId, value => `${value} is set aside; use "same" if it asks the same question, otherwise "new"`));
    }
    if (sameAs) problems.push('match "overlaps" is only against a plan gap; leave same_as_candidate null');
    const missing = OVERLAP_FIELDS.filter((field) => !text(row[field]));
    if (missing.length > 0) problems.push(`match "overlaps" needs ${missing.join(", ")}`);
    else overlap = Object.fromEntries(OVERLAP_FIELDS.map((field) => [field, text(row[field])])) as OverlapParts;
  }
  if (problems.length > 0) return { problems };
  return {
    decision: {
      verdict: verdict!,
      confidence: confidence!,
      reason,
      match: match!,
      match_gap_id: matchGapId,
      same_as_candidate: match === "same" ? sameAs : null,
      overlap,
    },
  };
}

async function judgeWithModel(
  ctx: ModuleContext,
  args: { candidates: GapCandidate[]; critiques: Critique[]; planGaps: PlanGap[]; hints: string },
): Promise<Map<string, JudgeDecision>> {
  const byId = new Map(args.candidates.map((candidate) => [candidate.id, candidate]));
  const planIds = new Set(args.planGaps.map((gap) => gap.id));
  const setAsideIds = new Set(args.planGaps.filter((gap) => gap.set_aside).map((gap) => gap.id));
  const candidateIds = new Set(byId.keys());
  const lastProblems = new Map<string, RepairMessage[]>();
  return completeAll<JudgeDecision>({
    ids: args.candidates.map((candidate) => candidate.id),
    what: "judge decision",
    describe: (id) => byId.get(id)?.name || id,
    remedy: REMEDY,
    ask: async (missing, attempt) => {
      const payload = (await ctx.complete({
        role: "internal_judge",
        dialogueFields: ["candidates"],
        system: GAP_JUDGE_SYSTEM,
        ...repairUserMessage(describe => ({
          worked_examples: args.hints || undefined,
          note:
            attempt > 1
              ? "An earlier answer left these candidates undecided or its decision was invalid. Decide each."
              : undefined,
          plan_gaps: args.planGaps,
          plan_gaps_note: args.planGaps.some((gap) => gap.set_aside) ? SET_ASIDE_NOTE : undefined,
          // Every candidate is listed so a sibling duplicate can name the one it matches.
          candidates: args.candidates.map((candidate) => {
            const critique = args.critiques.find((item) => item.subject === candidate.id);
            return {
              subject: candidate.id,
              decide: missing.includes(candidate.id),
              name: candidate.name,
              statement: candidate.statement,
              domain: candidate.domain,
              source_quote: candidate.source_quote,
              critic: critique
                ? { verdict: critique.verdict, confidence: critique.score, note: critique.note }
                : undefined,
              problems: lastProblems.get(candidate.id)?.map(describe),
            };
          }),
        })),
        purpose: "gap-judge",
      })) as { decisions?: RawDecision[] } | null;
      const map = new Map<string, JudgeDecision>();
      for (const row of payload?.decisions ?? []) {
        const subject = text(row.subject);
        if (!missing.includes(subject) || map.has(subject)) continue;
        const parsed = validateJudgeDecision(row, { subject, candidateIds, planIds, setAsideIds });
        if (parsed.problems) {
          lastProblems.set(subject, parsed.problems);
          continue;
        }
        map.set(subject, parsed.decision);
      }
      return map;
    },
  });
}

export const gapExtractModule: SynapseModule<GapExtractInput, GapExtractOutput> = {
  manifest: {
    id: "s2-gap-extract.pcj",
    stage: "S2",
    version: "1.1.0",
    title: "Gap extraction (proposer → critic → judge)",
    summary:
      "A model proposes evidence gaps per parsed document, a model critic challenges them over three exchanges, and a model judge decides what commits and which plan gaps they duplicate. Needs a connected LLM.",
    contract: 1,
    agentic: true,
    capabilities: ["llm-proposer", "llm-critic", "llm-judge", "worked-examples"],
  },
  inputSchema,
  outputSchema,
  migrations: [SOURCE_FILES_DDL, PARSED_DOCUMENTS_DDL, ...GAP_CANDIDATES_DDL.split(";").filter((statement) => statement.trim())],
  freeze: freezeFacts,
  async run(input, ctx) {
    requireLlm(ctx, "Gap extraction");
    const frozen = ctx.replay?.facts as Awaited<ReturnType<typeof freezeFacts>> | undefined;
    const sourceFacts = frozen ?? await freezeFacts(input);
    const state = sourceFacts.state;
    const documents = selectedExtractionDocuments(sourceFacts, input.document_ids);
    if (documents.length === 0) {
      return {
        output: {
          mode: isTestStub() ? "deterministic" : "llm",
          proposed: 0,
          accepted: [],
          rejected: [],
          committed_gap_ids: [],
          committed_need_ids: [],
          joined_gap_ids: [],
          suggestion_ids: [],
        },
        summary: "No parsed documents to extract from; no model was called",
      };
    }

    // Excluded and parked gaps are listed too (marked set_aside) so the judge maps
    // a repeat onto them; commit then leaves them excluded or parked.
    const planGaps: PlanGap[] = state.gaps
      .filter((gap) => !gap.retired)
      .map((gap) => ({
        id: gap.id,
        name: gap.name,
        statement: gap.statement,
        ...(isLiveGap(gap)
          ? {}
          : { set_aside: gap.status === "excluded" ? ("excluded" as const) : ("parked" as const) }),
      }));
    const stableHandles = usesExtractionHandles(ctx);
    const sections = isTestStub() ? [] : documents.flatMap(document => extractionSections(document, stableHandles));
    const documentById = new Map(documents.map((document) => [document.id, document]));
    const sectionsByDocument = new Map(documents.map(document => [document.id, [] as ExtractionSection[]]));
    for (const section of sections) sectionsByDocument.get(section.document.id)!.push(section);
    const sectionFor = (candidate: GapCandidate) =>
      candidate.source_section ? sectionsByDocument.get(candidate.document_id)?.[candidate.source_section - 1] : undefined;
    const ground = (candidate: GapCandidate): GapCandidate => {
      const documentBlocks = documentById.get(candidate.document_id)?.blocks ?? [];
      const section = sectionFor(candidate);
      if (ctx.execution_scope === "development") {
        return section
          ? { ...candidate, block_id: quotedBlock(section.blocks, candidate.source_quote, candidate.proposed_block_id) }
          : candidate;
      }
      const displayed = section ? section.blocks.flatMap(fragment => {
        const block = documentBlocks.find(row => row.id === fragment.id);
        return block ? [{ ...block, text: fragment.text }] : [];
      }) : documentBlocks;
      const citation = resolveSourceCitation({
        source_id: candidate.source_id,
        quote: candidate.source_quote,
        proposed_block_id: sourceBlockId(section, candidate.proposed_block_id),
        displayed,
        retained: state.blocks,
      });
      return { ...candidate, ...citation };
    };
    // The kernel hands similar past reviewer decisions (worked examples, KAN-79) to the proposer; the critic and judge see them too.
    let reviewerHints = "";
    const outcome = await runAgenticCycle<GapCandidate>(ctx, "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: {
        local: ({ round, previous }) => {
          if (!isTestStub()) throw new NoRouteError("Gap extraction has no rule-based fallback.");
          return round === 1 ? stubProposals(documents).map(ground) : previous;
        },
        llm: async ({ hints, round, critiques, previous }) => {
          reviewerHints = hints;
          let candidates: GapCandidate[];
          if (round === 1) {
            candidates = await proposeSections(ctx.run, sections, section => proposeFromSection(ctx, section, hints));
          } else {
            // Revisions answer only what the critic objected to.
            const objections = new Map(
              critiques
                .filter((critique) => critique.verdict !== "keep")
                .map((critique) => [critique.subject, `${critique.verdict}: ${critique.note}`]),
            );
            const revised = new Map<string, GapCandidate | null>();
            for (const section of sections) {
              const items = previous
                .filter((candidate) => candidate.document_id === section.document.id && candidate.source_section === section.number && objections.has(candidate.id))
                .map((candidate) => ({ candidate, objection: objections.get(candidate.id) }));
              if (items.length === 0) continue;
              const answers = await reviseSection(ctx.run, section, round - 1, () => reviseWithModel(ctx, {
                section,
                hints,
                exchange: `revision after critique ${round - 1} of ${PROPOSER_CRITIC_EXCHANGES}`,
                items,
              }));
              for (const [id, answer] of answers) revised.set(id, answer);
            }
            candidates = previous.flatMap((candidate) => {
              if (!revised.has(candidate.id)) return [candidate];
              const answer = revised.get(candidate.id);
              return answer ? [answer] : [];
            });
          }
          candidates = candidates.map(ground);
          candidates = reconcileSections(candidates, row => [row.statement, row.domain]);
          return candidates;
        },
      },
      critic: async (candidates, round) => {
        if (isTestStub()) {
          return candidates.map((candidate) => ({
            subject: candidate.id,
            verdict: "keep" as const,
            note: "Test stub: no model critic was called.",
            score: 50,
          }));
        }
        if (candidates.length === 0) return [];
        const reviews = await reviewWithModel(ctx, {
          candidates,
          documents: documentById,
          sectionFor,
          planGaps,
          hints: reviewerHints,
          round,
        });
        return candidates.map((candidate) => {
          const review = reviews.get(candidate.id)!;
          return {
            subject: candidate.id,
            verdict: review.verdict,
            note: review.note,
            score: review.confidence,
            issues: review.issues,
          };
        });
      },
      judge: async ({ candidates, critiques }): Promise<JudgedCandidate<GapCandidate>[]> => {
        if (isTestStub()) {
          return candidates.map((candidate) => ({
            candidate,
            subject: candidate.id,
            verdict: candidate.citation_error ? "reject" : "accept",
            score: critiques.find((item) => item.subject === candidate.id)?.score ?? 50,
            note: candidate.citation_error ?? "Test stub: no model judge was called.",
          }));
        }
        const grounded = candidates.filter((candidate) => !candidate.citation_error);
        const decided = grounded.length === 0
          ? new Map<string, JudgeDecision>()
          : await ctx.run.step(
              "judge:model",
              () => judgeWithModel(ctx, { candidates: grounded, critiques, planGaps, hints: reviewerHints }),
              `${grounded.length} candidate(s) for the model judge`,
            );
        return candidates.map((candidate) => {
          if (candidate.citation_error) {
            return { candidate, subject: candidate.id, verdict: "reject", score: 0, note: candidate.citation_error };
          }
          const decision = decided.get(candidate.id);
          if (!decision) {
            throw new Error(`The model judge did not decide ${candidate.name || candidate.id}. Nothing was saved; ${REMEDY}`);
          }
          const note = decision.same_as_candidate
            ? `${decision.reason} (same as candidate ${decision.same_as_candidate})`
            : decision.match === "same"
              ? `${decision.reason} (same as plan gap ${decision.match_gap_id})`
              : decision.match === "overlaps"
                ? `${decision.reason} (overlaps plan gap ${decision.match_gap_id})`
                : decision.reason;
          return {
            candidate: {
              ...candidate,
              match: decision.match,
              match_gap_id: decision.match_gap_id,
              same_as_candidate: decision.same_as_candidate,
              overlap: decision.overlap,
              // Only a "same" match onto a plan gap merges straight away.
              duplicate_of: decision.match === "same" ? decision.match_gap_id : null,
            },
            subject: candidate.id,
            verdict: decision.verdict,
            score: decision.confidence,
            note,
          };
        });
      },
    }, { kinds: ["gap_suggestion"], subject_ids: documents.map(item => item.id), text: documents.flatMap((document) => document.blocks.map((block) => block.text)).join(" ").slice(0, 20_000) });

    if (ctx.execution_policy === "single_pass") return {
      output: { mode: outcome.mode, proposed: outcome.proposed.length, accepted: [], rejected: [], committed_gap_ids: [], committed_need_ids: [], joined_gap_ids: [], suggestion_ids: [] },
      agentic: outcome, summary: `${outcome.unreviewed.length} unreviewed gap proposal(s)`, evals: outcome.metrics,
    };

    // The candidate row each judged candidate became: an overlap keeps a pointer to it,
    // so a rejected suggestion can still be promoted by hand later.
    const rowIdByCandidate = new Map(outcome.judged.map((item) => [item.candidate.id, newId("gc")]));
    const rows = outcome.judged.map((item) => ({
      id: rowIdByCandidate.get(item.candidate.id)!,
      run_id: ctx.run.id,
      document_id: item.candidate.document_id,
      source_id: item.candidate.source_id,
      name: item.candidate.name,
      statement: item.candidate.statement,
      domain: item.candidate.domain,
      source_quote: item.candidate.source_quote,
      block_id: item.candidate.block_id ?? null,
      source_context: item.candidate.source_context ?? null,
      citation_error: item.candidate.citation_error ?? null,
      score: item.score,
      verdict: item.verdict,
      critic_note: item.note,
      proposer: outcome.mode,
      committed_gap_id: null as string | null,
      created_at: nowIso(),
    }));
    const committed_gap_ids: string[] = [];
    const committed_need_ids: string[] = [];
    const joined_gap_ids: string[] = [];
    const suggestion_ids: string[] = [];
    await stageWrite(ctx, () => withExtractionCommit("S2", async () => {
      if (rows.length > 0) await db().insert(gapCandidates).values(rows);
      if (input.dry_run) return;
      await lockCurrentExtractionDocuments(documents);
      const accepted = new Map(outcome.accepted.map((candidate) => [candidate.id, candidate]));
      // A candidate that repeats another follows the one it repeats (KAN-74); one whose
      // chain cannot be followed (a cycle, or a candidate the judge rejected) stands on
      // its own as a new gap, so its source is never dropped.
      const recorded = await recordedGapEvidence(await loadState(), new Set(documents.map(document => document.source_id)));
      for (const [key, previous] of reclassifiedFindings(outcome.accepted.map(gapFindingKey), recorded.keys())) {
        recorded.set(key, recorded.get(previous)!);
      }
      const gapByCandidate = new Map<string, string>();
      const suggestionByCandidate = new Map<string, string>();
      const representative = new Map<string, GapCandidate>();
      const firstByFinding = new Map<string, GapCandidate>();
      const aliases = new Map<string, GapCandidate>();
      const unrecorded = outcome.accepted.filter(candidate => {
        const key = gapFindingKey(candidate);
        const first = firstByFinding.get(key);
        if (first) {
          aliases.set(candidate.id, first);
          return false;
        }
        firstByFinding.set(key, candidate);
        const previous = recorded.get(key);
        if (previous?.gap_id) gapByCandidate.set(candidate.id, previous.gap_id);
        if (previous?.suggestion_id) suggestionByCandidate.set(candidate.id, previous.suggestion_id);
        return !previous;
      });
      for (const candidate of unrecorded) {
        const target = followSameAs(candidate, accepted, aliases, recorded);
        if (!target || target.id === candidate.id) continue;
        const previous = recorded.get(gapFindingKey(target));
        // A closed destination (e.g. a rejected suggestion) cannot consume a new source.
        if (!previous || previous.gap_id || previous.suggestion_id) representative.set(candidate.id, target);
      }
      const validatedGapIds = await validatedPlacementGapIds();
      // Each need records where it came from (KAN-97): this run, its candidate row and the block it quotes.
      const provenanceOf = (candidate: GapCandidate) => ({
        requires_current_citation: true,
        run_id: ctx.run.id,
        candidate_row_id: rowIdByCandidate.get(candidate.id) ?? null,
        block_id: candidate.block_id,
        source_context: candidate.source_context,
      });
      const commitFor = (document: ParsedDocumentRecord, rows: Omit<Parameters<typeof commitExtractedRecords>[0], "source_id" | "title" | "stakeholder_function" | "actor_name" | "actor_function" | "tactics" | "validated_gap_ids">) => {
        const source = state.sources.find((row) => row.id === document.source_id);
        return commitExtractedRecords({
          source_id: document.source_id,
          require_grounded_sources: true,
          title: source?.title ?? document.source_id,
          stakeholder_function: source?.stakeholder_function ?? ctx.actor.function,
          actor_name: ctx.actor.name,
          actor_function: ctx.actor.function,
          tactics: [],
          validated_gap_ids: validatedGapIds,
          ...rows,
        });
      };
      // First every candidate that stands for its own question: a new gap, a source
      // joining a plan gap, or an overlap suggestion.
      for (const document of documents) {
        const own = unrecorded.filter(
          (candidate) => candidate.document_id === document.id && !representative.has(candidate.id),
        );
        if (own.length === 0) continue;
        const asGap = own.filter((candidate) => candidate.match !== "overlaps");
        const asOverlap = own.filter((candidate) => candidate.match === "overlaps" && candidate.overlap);
        const result = await ctx.run.step(`commit:${document.id}`, () =>
          commitFor(document, {
            needs: asGap.map((candidate) => ({
              id: candidate.id,
              statement: candidate.statement,
              source_quote: candidate.source_quote,
              provenance: provenanceOf(candidate),
            })),
            gaps: asGap.map((candidate) => ({
              id: candidate.id,
              name: candidate.name,
              statement: candidate.statement,
              domain: candidate.domain,
              source_id: candidate.source_id,
              source_quote: candidate.source_quote,
              // The model judge's call; commit merges only when it is set.
              duplicate_of: candidate.duplicate_of,
            })),
            overlaps: asOverlap.map((candidate) => ({
              id: candidate.id,
              gap_id: candidate.match_gap_id!,
              ...provenanceOf(candidate),
              name: candidate.name,
              statement: candidate.statement,
              domain: candidate.domain,
              source_quote: candidate.source_quote,
              block_id: candidate.block_id,
              source_context: candidate.source_context,
              ...candidate.overlap!,
            })),
          }),
        );
        committed_gap_ids.push(...result.gap_ids);
        committed_need_ids.push(...result.need_ids);
        joined_gap_ids.push(...result.merged_gap_ids);
        for (const [id, gapId] of Object.entries(result.gap_id_by_row)) gapByCandidate.set(id, gapId);
        for (const [id, suggestionId] of Object.entries(result.suggestion_id_by_row)) {
          suggestionByCandidate.set(id, suggestionId);
          suggestion_ids.push(suggestionId);
        }
      }
      // Then the repeats: each joins whatever the candidate it repeats became.
      for (const document of documents) {
        const repeats = unrecorded.filter(
          (candidate) => candidate.document_id === document.id && representative.has(candidate.id),
        );
        if (repeats.length === 0) continue;
        const onGap = repeats.filter((candidate) => gapByCandidate.has(representative.get(candidate.id)!.id));
        for (const candidate of repeats) {
          const suggestionId = suggestionByCandidate.get(representative.get(candidate.id)!.id);
          if (!suggestionId) continue;
          await addSuggestionSources(suggestionId, [
            { source_id: candidate.source_id, statement: candidate.statement, source_quote: candidate.source_quote,
              domain: candidate.domain, block_id: candidate.block_id, source_context: candidate.source_context,
              provenance: provenanceOf(candidate) },
          ]);
        }
        if (onGap.length === 0) continue;
        const result = await ctx.run.step(`commit-repeats:${document.id}`, () =>
          commitFor(document, {
            needs: onGap.map((candidate) => ({
              id: candidate.id,
              statement: candidate.statement,
              source_quote: candidate.source_quote,
              gap_id: gapByCandidate.get(representative.get(candidate.id)!.id)!,
              domain: candidate.domain,
              provenance: provenanceOf(candidate),
            })),
            gaps: [],
          }),
        );
        committed_need_ids.push(...result.need_ids);
        joined_gap_ids.push(...Object.values(result.gap_id_by_row));
        for (const [id, gapId] of Object.entries(result.gap_id_by_row)) gapByCandidate.set(id, gapId);
      }
      for (const [id, first] of aliases) {
        const gapId = gapByCandidate.get(first.id);
        if (gapId) gapByCandidate.set(id, gapId);
      }
      // Every candidate row says which gap it became or joined (KAN-97).
      for (const [candidateId, gapId] of gapByCandidate) {
        const rowId = rowIdByCandidate.get(candidateId);
        if (rowId) await db().update(gapCandidates).set({ committed_gap_id: gapId }).where(eq(gapCandidates.id, rowId));
      }
    }));

    const toOut = (item: (typeof outcome.judged)[number]) => ({
      id: item.candidate.id,
      block_id: item.candidate.block_id,
      document_id: item.candidate.document_id,
      source_id: item.candidate.source_id,
      name: item.candidate.name,
      statement: item.candidate.statement,
      domain: item.candidate.domain,
      source_quote: item.candidate.source_quote,
      source_context: item.candidate.source_context ?? null,
      citation_error: item.candidate.citation_error ?? null,
      score: item.score,
      verdict: item.verdict,
      critic_note: item.note,
      duplicate_of: item.candidate.duplicate_of,
      match: item.candidate.match ?? ("new" as const),
      match_gap_id: item.candidate.match_gap_id ?? null,
      same_as_candidate: item.candidate.same_as_candidate ?? null,
    });

    return {
      agentic: outcome,
      output: {
        mode: outcome.mode,
        proposed: outcome.proposed.length,
        accepted: outcome.judged.filter((item) => item.verdict === "accept").map(toOut),
        rejected: outcome.rejected.map(toOut),
        committed_gap_ids,
        committed_need_ids,
        joined_gap_ids,
        suggestion_ids,
      },
      get summary() { return `${outcome.accepted.length} of ${plural(outcome.proposed.length, "gap candidate")} accepted${
        input.dry_run
          ? " (dry run)"
          : `: ${plural(committed_gap_ids.length, "new gap")} committed, ${
              joined_gap_ids.length === 1 ? "1 joined an existing gap" : `${joined_gap_ids.length} joined existing gaps`
            }, ${plural(suggestion_ids.length, "overlap")} to review`
      }`; },
      evals: outcome.metrics,
    };
  },
  evals: {
    variantInstruction: promptVariantInstruction,
    ...extractionEvalCases("S2"),
    score({ case: testCase, output }) {
      const accepted = output.accepted.length;
      const total = accepted + output.rejected.length;
      const statements = output.accepted.map((row) => row.statement);
      const curated = scoreMustMatch(statements, testCase.gold?.must_match);
      if (accepted === 0) {
        return [
          { name: "curated_must_match", value: curated.value, unit: "ratio", target: testCase.gold?.must_match?.length ? 0.5 : undefined, detail: curated.detail },
          { name: "gold_accept_rate", value: 0, unit: "ratio", detail: "no new candidates" },
          { name: "accepted_with_quote", value: 0, unit: "ratio", detail: "no new candidates" },
        ];
      }
      return [
        { name: "curated_must_match", value: curated.value, unit: "ratio", target: testCase.gold?.must_match?.length ? 0.5 : undefined, detail: curated.detail },
        { name: "gold_accept_rate", value: total === 0 ? 0 : Number((accepted / total).toFixed(3)), unit: "ratio" },
        { name: "accepted_with_quote", value: accepted === 0 ? 0 : Number((output.accepted.filter((c) => c.source_quote.trim().length > 0).length / accepted).toFixed(3)), unit: "ratio", target: 1 },
      ];
    },
  },
};

registerModule(gapExtractModule);

/**
 * The candidate a "same" candidate stands for: follows same_as_candidate links to
 * one that points nowhere. Null for a cycle or a link to a candidate not accepted.
 */
function followSameAs(
  candidate: GapCandidate,
  accepted: Map<string, GapCandidate>,
  aliases: Map<string, GapCandidate>,
  recorded: ReadonlyMap<string, unknown>,
): GapCandidate | null {
  const seen = new Set<string>();
  let current = candidate;
  while (current.same_as_candidate && !recorded.has(gapFindingKey(current))) {
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    const next = aliases.get(current.same_as_candidate) ?? accepted.get(current.same_as_candidate);
    if (!next) return null;
    current = next;
  }
  return current;
}

export async function listGapCandidates(limit = 200) {
  await ensurePlatformSchema([GAP_CANDIDATES_DDL, GAP_BLOCK_DDL]);
  return db().select().from(gapCandidates).orderBy(desc(gapCandidates.created_at)).limit(limit);
}

export async function gapCandidatesForRun(run_id: string) {
  await ensurePlatformSchema([GAP_CANDIDATES_DDL, GAP_BLOCK_DDL]);
  return db().select().from(gapCandidates).where(eq(gapCandidates.run_id, run_id));
}

/** Freeze the source facts this stage consumes, before any proposal or human decision. */
async function freezeFacts(input: z.infer<typeof inputSchema>) {
  return { ...await currentExtractionDocuments(input.document_ids), state: await readStageState() };
}
