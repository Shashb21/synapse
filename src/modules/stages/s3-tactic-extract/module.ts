import { TACTIC_TYPE_GUIDE } from "../extraction-taxonomies";
import { resolveSourceCitation, sourceContextSchema } from "@/lib/ingest/source-citation";
import { SOURCE_FILES_DDL } from "@/modules/stages/s0-upload/schema";
import { PARSED_DOCUMENTS_DDL } from "@/modules/stages/s1-parse/schema";
import { stageWrite } from "@/modules/kernel/stage-publication";
import { quotedRepair, repairText, repairUserMessage, type RepairMessage } from "@/modules/kernel/repair-guidance";
import { extractionCriticEvidence, extractionSections, promptBlockId, quotedBlock, reconcileSections, proposeSections, reviseSection, sourceBlockId, usesExtractionHandles, type ExtractionSection } from "../extraction-sections";
import { sourcesForStage, goldMetaForSource } from "@/modules/eval-gold/velmara-curated";
import { desc, inArray, sql } from "drizzle-orm";
import { tactics } from "@/lib/iegp/schema";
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
import { promptVariantInstruction } from "@/modules/kernel/prompt-versions";
import { augmentSystemPrompt } from "@/modules/kernel/prompt-variant";
import { extractionEvalCases } from "@/modules/eval-gold";
import { scoreMustMatch } from "@/modules/eval-gold/types";
import type { EvalScore, ModuleContext, SynapseModule } from "@/modules/kernel/contracts";
import {
  TACTIC_STATUSES,
  TACTIC_TYPES,
  type TacticStatus,
  type TacticType,
} from "@/lib/iegp/enums";
import { tacticVersion, expansionScopeSchema } from "@/lib/iegp/tactic-expansions";
import { matchingSourceQuestions, reclassifiedFindings, scopeSourceFinding, sourceFindingKey } from "@/lib/ingest/source-findings";
import { createTacticSuggestion, recordedTacticEvidence, separateTacticOptionSchema } from "./suggestions";
import type { ExpansionScope, SeparateTacticOption, Tactic } from "@/lib/iegp/types";
import { lockRelationships } from "@/lib/iegp/relationship-change";
import { commitExtractedRecords, loadState, readStageState, withExtractionCommit } from "@/lib/iegp/store";
import { extractCandidateTactics } from "@/lib/iegp/engine";
import { lockCurrentExtractionDocuments, currentExtractionDocuments, selectedExtractionDocuments, listParsedDocuments, type ParsedDocumentRecord } from "@/modules/stages/s1-parse/module";
import { validateQuoteAgainstBlock } from "@/lib/ingest/quote-validator";
import { TACTIC_CANDIDATES_DDL, TACTIC_BLOCK_DDL, TACTIC_CANDIDATES_DUPLICATE_DDL, TACTIC_MATCHING_DDL, tacticCandidates } from "./schema";
import { plural } from "@/lib/plural";

const inputSchema = z.object({
  document_ids: z.array(z.string()).optional(),
  dry_run: z.boolean().default(false),
});

const candidateSchema = z.object({
  id: z.string(),
  document_id: z.string(),
  block_id: z.string().nullable().optional(),
  source_id: z.string(),
  name: z.string(),
  type: z.string(),
  status: z.string(),
  evidence_question: z.string(),
  source_quote: z.string(),
  source_context: sourceContextSchema.nullable().optional(),
  citation_error: z.string().nullable().optional(),
  score: z.number(),
  verdict: z.string(),
  critic_note: z.string(),
  /** The library tactic the model judge said this candidate is the same as. */
  duplicate_of: z.string().nullable(),
  match: z.enum(["same", "overlaps", "new"]),
  target_tactic_id: z.string().nullable(),
  shared_scope: z.string().nullable(), new_scope: z.string().nullable(),
  expansion: expansionScopeSchema.nullable(), separate: separateTacticOptionSchema.nullable(),
});

const outputSchema = z.object({
  mode: z.enum(["llm", "deterministic"]),
  proposed: z.number(),
  accepted: z.array(candidateSchema),
  rejected: z.array(candidateSchema),
  committed_tactic_ids: z.array(z.string()),
});

export type TacticExtractInput = z.infer<typeof inputSchema>;
export type TacticExtractOutput = z.infer<typeof outputSchema>;

type TacticCandidate = {
  source_section?: number;
  id: string;
  document_id: string;
  source_id: string;
  name: string;
  type: TacticType;
  status: TacticStatus;
  evidence_question: string;
  source_quote: string;
  proposed_block_id: string | null;
  block_id?: string | null;
  source_context?: z.infer<typeof sourceContextSchema> | null;
  citation_error?: string | null;
  /** Set by the judge only; null until then and for a new tactic. */
  duplicate_of: string | null;
  match: "same" | "overlaps" | "new"; target_tactic_id: string | null;
  shared_scope: string | null; new_scope: string | null;
  expansion: ExpansionScope | null; separate: SeparateTacticOption | null;
};

type LibraryTactic = Tactic;

/** A proposer answer for one row: a complete tactic, or the model withdrawing it. */
type ProposerAnswer = { kind: "tactic"; tactic: TacticCandidate } | { kind: "withdrawn"; reason: string };

type Review = { verdict: Critique["verdict"]; confidence: number; note: string };
type Decision = Pick<TacticCandidate, "duplicate_of" | "match" | "target_tactic_id" | "shared_scope" | "new_scope" | "expansion" | "separate"> & { verdict: "accept" | "reject"; confidence: number; reason: string };

const REMEDY = "run tactic extraction again or switch the S3 route in /admin/control.";
const CRITIC_SOURCE_BLOCK_LIMIT = 1_600;
const TACTIC_CRITIC_CRITERIA = "Keep only source-described tactics whose type, status, evidence question and quote are mutually supported by this source block.";

const TACTIC_FIELDS = `Each tactic has:
- name: a short name for the activity.
- type: use the definitions below, including not_recorded if the activity is evidenced but its design is unclear.
${TACTIC_TYPE_GUIDE}
- status: exactly one of ${TACTIC_STATUSES.join(", ")}, reflecting what the document says about it.
- evidence_question: the question the tactic answers, in one sentence.
- block_id: the ID of the block containing the full quotation.
- source_quote: a verbatim sentence or passage from the document that describes the tactic. Never paraphrase and never leave it empty.`;

const TACTIC_PROPOSER_SYSTEM = `You extract tactics already described in pharma evidence-planning source material.

A tactic is a study, analysis, publication or dissemination activity that exists, is running, is planned, or is explicitly proposed in the document. Do not invent tactics and do not turn an evidence gap into a tactic.

${TACTIC_FIELDS}

Return JSON only: {"tactics":[{"name":"","type":"","status":"","evidence_question":"","source_quote":"","block_id":""}]}`;

const TACTIC_REVISER_SYSTEM = `You extracted tactics from pharma evidence-planning source material and now answer for specific rows.

Each row carries its id, what you said before (if anything), and either a validation problem or a critic's objection. For every row, either return a corrected tactic under the same id, or withdraw it when the document does not support it as a tactic. When you disagree with an objection you may return the tactic unchanged, but every field must still be valid.

${TACTIC_FIELDS}

Answer every row you are given.

Return JSON only: {"tactics":[{"id":"","withdraw":false,"reason":"","name":"","type":"","status":"","evidence_question":"","source_quote":"","block_id":""}]}
Set "withdraw": true with a "reason" to withdraw a row; the tactic fields are then ignored.`;

const TACTIC_CRITIC_SYSTEM = `You review tactic candidates extracted from pharma evidence-planning source material before they enter the tactic library of an Integrated Evidence Generation Plan.

Use these type definitions, including not_recorded when a specific design is unsupported.
${TACTIC_TYPE_GUIDE}

For each candidate, check that:
- it is a real study, analysis, publication or dissemination activity the source describes, not an evidence gap or a wish;
- its type and status match what the source quote says;
- its evidence question is a clear, specific question the tactic answers;
- its source quote actually describes it;
- it distinguishes identical library scope from added scope that needs human review; library repeats may attach provenance and must not overwrite a locked parent;
- it does not repeat an identical row from the same source. Preserve distinct source provenance for the same library scope.

verdict is "keep" when the candidate is right as it stands, "revise" when a field should change, and "drop" when it should not enter the library at all. confidence is 0–100 that the candidate belongs in the library as written. note must be actionable: name the field and what it should become, or name the library tactic id or candidate id it duplicates; for "keep" say briefly why it holds.

Review every candidate you are given.

Return JSON only: {"reviews":[{"id":"","verdict":"keep","confidence":0,"note":""}]}`;

const TACTIC_JUDGE_SYSTEM = `You are the judge deciding which tactic candidates enter the tactic library of a pharma Integrated Evidence Generation Plan. The candidates have been through three rounds of critique and revision; each carries the critic's last review.

For each candidate decide:
- verdict: "accept" when it is a real tactic the source describes, with a defensible type, status, evidence question and quote; otherwise "reject".
- match: exactly "same", "overlaps" or "new". Same is the same activity and scope; overlaps shares an existing activity but adds distinct scope; new is an independent activity.
- target_tactic_id: an existing library id for same/overlaps, null for new. Never target a batch candidate.
- shared_scope and new_scope: nonblank descriptions for overlaps, null otherwise.
- expansion: for overlaps a complete added scope with name, evidence_question, population, outcomes, geography, data_cut, analysis, instrument, study_design, gap_coverage, cost_effort, timing, feasibility_risks, post_hoc, prospective_enrolment, protocol_amendment, start_date, evidence_available. Optional type, comparator and data_source may be included only when the source explicitly supports that child design; omit them when not recorded, never copy the parent or separate alternative. All required fields must be explicit; unused dimensions may be empty strings and dates may be null. Specify at least one added dimension; describe unknown costs/timing/risks honestly, never invent commitments. Dates must be ISO calendar dates (YYYY-MM-DD) or null, and evidence_available must not precede start_date. Use JSON booleans for post_hoc, prospective_enrolment and protocol_amendment. Completed studies cannot acquire prospective enrolment. If analysis describes post-hoc work, set post_hoc to true. Null otherwise.
- separate: for overlaps a separate linked activity option with name, type, status and evidence_question supported by the source; preserve the candidate's documented type and status. Null otherwise.
- duplicate_of: optional batch-repeat id only for rejecting repeats of another candidate; keep the better one. Same library references are recorded through target_tactic_id.
- confidence: 0–100 in your verdict.
- reason: one or two sentences naming what decided it.

Decide every candidate you are given. The full batch is listed under "batch" so you can spot repeats.

Return JSON only: {"decisions":[{"id":"","verdict":"accept","match":"new","target_tactic_id":null,"shared_scope":null,"new_scope":null,"expansion":null,"separate":null,"duplicate_of":null,"confidence":0,"reason":""}]}`;

type RawTactic = {
  id?: unknown;
  withdraw?: unknown;
  reason?: unknown;
  name?: unknown;
  type?: unknown;
  status?: unknown;
  evidence_question?: unknown;
  source_quote?: unknown;
  block_id?: unknown;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** What is wrong with a proposed row, in words the model can act on. Empty when valid. */
function tacticProblems(raw: RawTactic, passages: string[]): RepairMessage[] {
  const problems: RepairMessage[] = [];
  if (!text(raw.name)) problems.push("name is missing");
  if (!TACTIC_TYPES.includes(text(raw.type) as TacticType)) {
    problems.push(quotedRepair(text(raw.type), value => `type "${value}" is not one of ${TACTIC_TYPES.join(", ")}`));
  }
  if (!TACTIC_STATUSES.includes(text(raw.status) as TacticStatus)) {
    problems.push(quotedRepair(text(raw.status), value => `status "${value}" is not one of ${TACTIC_STATUSES.join(", ")}`));
  }
  if (!text(raw.evidence_question)) problems.push("evidence_question is missing");
  const quote = text(raw.source_quote);
  if (!quote) problems.push("source_quote is missing; give the verbatim passage from the document");
  else if (!passages.some(passage => validateQuoteAgainstBlock({ block: { text: passage }, quote }).ok)) {
    problems.push("source_quote must be a verbatim passage from one block in the supplied document excerpt");
  }
  return problems;
}

function toCandidate(section: ExtractionSection, id: string, raw: RawTactic): TacticCandidate {
  const { document } = section;
  return {
    id,
    source_section: section.number,
    document_id: document.id,
    source_id: document.source_id,
    name: text(raw.name),
    type: text(raw.type) as TacticType,
    status: text(raw.status) as TacticStatus,
    evidence_question: text(raw.evidence_question),
    source_quote: text(raw.source_quote),
    proposed_block_id: text(raw.block_id) || null,
    duplicate_of: null,
    match: "new", target_tactic_id: null, shared_scope: null, new_scope: null, expansion: null, separate: null,
  };
}

const tacticFields = (candidate: TacticCandidate, section?: ExtractionSection) => ({
  name: candidate.name,
  type: candidate.type,
  status: candidate.status,
  evidence_question: candidate.evidence_question,
  source_quote: candidate.source_quote,
  block_id: promptBlockId(section, candidate.proposed_block_id),
});

type ProposerRow = {
  id: string;
  previous?: RawTactic | ReturnType<typeof tacticFields>;
  problem?: RepairMessage[];
  objection?: string;
};

/**
 * Asks the model to fix or answer for specific rows of one document, re-asking
 * for any row whose answer is incomplete or invalid. Nothing is filled in: a
 * row the model never answers validly fails the stage.
 */
async function answerRows(
  ctx: ModuleContext,
  args: { section: ExtractionSection; hints: string; rows: ProposerRow[]; library?: LibraryTactic[]; batch?: TacticCandidate[]; purpose: string; role?: "proposer" | "reviser" },
): Promise<Map<string, ProposerAnswer>> {
  const rowById = new Map(args.rows.map((row) => [row.id, { ...row }]));
  const problems = new Map<string, string>();
  const passages = args.section.blocks.map(block => block.text);
  const demoHandles = usesExtractionHandles(ctx);
  return completeAll({
    ids: args.rows.map((row) => row.id),
    what: "tactic",
    problems,
    describe: (id) => `${id} (${args.section.document.source_id})`,
    remedy: REMEDY,
    ask: async (missing, attempt) => {
      const payload = (await ctx.complete({
        role: args.role ?? "reviser",
        dialogueFields: ["rows"],
        system: augmentSystemPrompt(TACTIC_REVISER_SYSTEM),
        ...repairUserMessage(describe => ({
          worked_examples: args.hints || undefined,
          source: args.section.document.source_id,
          library: args.library,
          batch: args.batch?.map(candidate => ({ id: candidate.id, source: candidate.source_id, ...tacticFields(candidate, args.section) })),
          note:
            attempt > 1
              ? "An earlier answer left these rows unanswered or invalid. Answer each, fixing the problem named."
              : undefined,
          rows: missing.map(id => {
            const row = rowById.get(id)!;
            const problem = problems.get(id);
            return { ...row, problem: (row.problem ?? (problem ? [problem] : undefined))?.map(describe).join("; ") };
          }),
          document: args.section.body,
        })),
        purpose: `${args.purpose}:${args.section.document.id}`,
      })) as { tactics?: RawTactic[] } | null;
      const answers = new Map<string, ProposerAnswer>();
      for (const id of missing) rowById.get(id)!.problem = undefined;
      for (const [id, raw] of modelRows({ payload, field: "tactics", idField: "id", ids: missing, problems, report: details => ctx.run.note("answer:invalid", details) })) {
        const row = rowById.get(id)!;
        if (raw.withdraw === true) {
          const reason = text(raw.reason);
          if (reason) answers.set(id, { kind: "withdrawn", reason });
          else problems.set(id, "withdraw needs a reason");
          continue;
        }
        const issues = tacticProblems(raw, passages);
        if (issues.length > 0) {
          row.previous = demoHandles ? { ...raw, id: undefined } : raw;
          row.problem = issues;
          problems.set(id, issues.map(repairText).join("; "));
          continue;
        }
        answers.set(id, { kind: "tactic", tactic: toCandidate(args.section, id, { ...raw, block_id: raw.block_id ?? row.previous?.block_id }) });
      }
      return answers;
    },
  });
}

/** Round 1: the model lists the tactics in each document; any invalid row is sent back to it. */
async function proposeSection(
  ctx: ModuleContext,
  section: ExtractionSection,
  hints: string,
): Promise<TacticCandidate[]> {
  const out: TacticCandidate[] = [];
  const { document } = section;
  const listProblem = "The response must contain a tactics list. Use an empty list if the source has no tactics.";
  const problems = new Map<string, string>();
  const lists = await completeAll<RawTactic[]>({
    ids: [document.id],
    what: "tactics list",
    describe: () => `${document.source_id} section ${section.number}/${section.total}`,
    problems,
    remedy: REMEDY,
    ask: async (_missing, attempt) => {
      const payload = (await ctx.complete({
        role: "proposer",
        system: augmentSystemPrompt(TACTIC_PROPOSER_SYSTEM),
        user: [hints, `Source: ${document.source_id}`, attempt > 1 ? listProblem : "", section.body].filter(Boolean).join("\n\n"),
        purpose: `tactic-proposer:${document.id}`,
      })) as { tactics?: RawTactic[] } | null;
      if (Array.isArray(payload?.tactics)) return new Map([[document.id, payload.tactics]]);
      problems.set(document.id, listProblem);
      return new Map();
    },
  });
  const invalid: ProposerRow[] = [];
  const proposed: { id: string; candidate?: TacticCandidate }[] = [];
  const passages = section.blocks.map(block => block.text);
  for (const [index, value] of lists.get(document.id)!.entries()) {
    const raw = value && typeof value === "object" ? value : {};
    const id = `${document.id}-LT${String(index + 1).padStart(3, "0")}${section.number > 1 ? `-W${section.number}` : ""}`;
    const issues = tacticProblems(raw, passages);
    if (issues.length > 0) {
      invalid.push({ id, previous: raw, problem: issues });
      proposed.push({ id });
    } else {
      proposed.push({ id, candidate: toCandidate(section, id, raw) });
    }
  }
  const fixed =
    invalid.length > 0
      ? await answerRows(ctx, { section, hints, rows: invalid, purpose: "tactic-proposer-fix", role: "proposer" })
      : new Map<string, ProposerAnswer>();
  for (const row of proposed) {
    if (row.candidate) {
      out.push(row.candidate);
      continue;
    }
    const answer = fixed.get(row.id);
    if (answer?.kind === "tactic") out.push(answer.tactic);
  }
  return out;
}

/** Rounds 2+: the model answers each objection — revise, defend, or withdraw. */
async function llmRevisions(
  ctx: ModuleContext,
  args: {
    sections: ExtractionSection[];
    hints: string;
    round: number;
    previous: TacticCandidate[];
    library: LibraryTactic[];
    critiques: Critique[];
  },
): Promise<TacticCandidate[]> {
  const objections = new Map(
    args.critiques
      .filter((critique) => critique.verdict !== "keep")
      .map((critique) => [critique.subject, `${critique.verdict}: ${critique.note}`]),
  );
  if (objections.size === 0) return args.previous;
  const answers = new Map<string, ProposerAnswer>();
  for (const section of args.sections) {
    const rows = args.previous
      .filter((candidate) => candidate.document_id === section.document.id && candidate.source_section === section.number && objections.has(candidate.id))
      .map((candidate) => ({
        id: candidate.id,
        previous: tacticFields(candidate, section),
        objection: objections.get(candidate.id),
      }));
    if (rows.length === 0) continue;
    const answered = await reviseSection(ctx.run, section, args.round - 1, () => answerRows(ctx, {
      section,
      hints: [
        args.hints,
        `Exchange ${args.round - 1} of ${PROPOSER_CRITIC_EXCHANGES}: answer the critic for each row, keeping its id.`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      rows,
      library: args.library,
      batch: args.previous,
      purpose: "tactic-proposer-revise",
    }));
    for (const [id, answer] of answered) answers.set(id, answer);
  }
  return args.previous.flatMap((candidate) => {
    const answer = answers.get(candidate.id);
    if (!answer) return [candidate];
    return answer.kind === "tactic" ? [answer.tactic] : [];
  });
}

async function llmReviews(
  ctx: ModuleContext,
  args: {
    candidates: TacticCandidate[];
    fieldsFor: (candidate: TacticCandidate) => ReturnType<typeof tacticFields>;
    sourceEvidenceFor: (candidate: TacticCandidate) => { id: string; heading: string; location: string; text: string } | undefined;
    library: LibraryTactic[];
    hints: string;
    round: number;
    retry: boolean;
    problems: Map<string, string>;
  },
): Promise<Map<string, Review>> {
  const payload = (await ctx.complete({
    role: "critic",
    dialogueFields: ["candidates"],
    system: augmentSystemPrompt(TACTIC_CRITIC_SYSTEM),
    user: JSON.stringify({
      worked_examples: args.hints || undefined,
      exchange: `${args.round} of ${PROPOSER_CRITIC_EXCHANGES}`,
      note: args.retry ? "An earlier answer left these candidates unreviewed. Review each." : undefined,
      library: args.library,
      candidates: args.candidates.map((candidate) => ({
        id: candidate.id,
        source: candidate.source_id,
        problem: args.problems.get(candidate.id),
        ...args.fieldsFor(candidate),
        // A demo recording and its playback must issue identical requests.
        // Keep the richer evidence prompt for ordinary routed executions only.
        review_criteria: ctx.route.demo ? undefined : TACTIC_CRITIC_CRITERIA,
        source_block: ctx.route.demo ? undefined : args.sourceEvidenceFor(candidate),
      })),
    }),
    purpose: "tactic-critic",
  })) as { reviews?: { id?: unknown; verdict?: unknown; confidence?: unknown; note?: unknown }[] } | null;
  const map = new Map<string, Review>();
  for (const [id, row] of modelRows({ payload, field: "reviews", idField: "id", ids: args.candidates.map(candidate => candidate.id), problems: args.problems, report: details => ctx.run.note("answer:invalid", details) })) {
    if (row.verdict !== "keep" && row.verdict !== "revise" && row.verdict !== "drop") {
      args.problems.set(id, "verdict must be keep, revise or drop");
    } else if (typeof row.confidence !== "number" || !Number.isFinite(row.confidence)) {
      args.problems.set(id, "confidence must be numeric");
    } else if (!text(row.note)) {
      args.problems.set(id, "note must explain the review");
    } else {
      map.set(id, { verdict: row.verdict, confidence: Math.max(0, Math.min(100, Math.round(row.confidence))), note: text(row.note) });
    }
  }
  return map;
}

async function llmDecisions(
  ctx: ModuleContext,
  args: {
    batch: TacticCandidate[];
    fieldsFor: (candidate: TacticCandidate) => ReturnType<typeof tacticFields>;
    ask: string[];
    critiques: Critique[];
    library: LibraryTactic[];
    hints: string;
    retry: boolean;
    problems: Map<string, string>;
  },
): Promise<Map<string, Decision>> {
  const critiqueOf = (id: string) => args.critiques.find((critique) => critique.subject === id);
  const payload = (await ctx.complete({
    role: "internal_judge",
    dialogueFields: ["batch", "decide"],
    system: augmentSystemPrompt(TACTIC_JUDGE_SYSTEM),
    user: JSON.stringify({
      worked_examples: args.hints || undefined,
      note: args.retry
        ? "An earlier answer left these candidates undecided or invalid. Decide each with valid match/target combination and complete overlap options; only reject may reference a batch duplicate."
        : undefined,
      library: args.library,
      batch: args.batch.map((candidate) => ({ id: candidate.id, name: candidate.name, evidence_question: candidate.evidence_question })),
      decide: args.batch
        .filter((candidate) => args.ask.includes(candidate.id))
        .map((candidate) => {
          const critique = critiqueOf(candidate.id);
          return {
            id: candidate.id,
            source: candidate.source_id,
            problem: args.problems.get(candidate.id),
            ...args.fieldsFor(candidate),
            critic: critique
              ? { verdict: critique.verdict, confidence: critique.score, note: critique.note }
              : undefined,
          };
        }),
    }),
    purpose: "tactic-judge",
  })) as {
    decisions?: { id?: unknown; verdict?: unknown; duplicate_of?: unknown; confidence?: unknown; reason?: unknown; match?: unknown; target_tactic_id?: unknown; shared_scope?: unknown; new_scope?: unknown; expansion?: unknown; separate?: unknown }[];
  } | null;
  const libraryIds = new Set(args.library.map((tactic) => tactic.id));
  const batchIds = new Set(args.batch.map((candidate) => candidate.id));
  const map = new Map<string, Decision>();
  for (const [id, row] of modelRows({ payload, field: "decisions", idField: "id", ids: args.ask, problems: args.problems, report: details => ctx.run.note("answer:invalid", details) })) {
    const reject = (problem: string) => args.problems.set(id, problem);
    if (row.verdict !== "accept" && row.verdict !== "reject") { reject("verdict must be accept or reject"); continue; }
    if (typeof row.confidence !== "number" || !Number.isFinite(row.confidence)) { reject("confidence must be numeric"); continue; }
    const reason = text(row.reason);
    if (!reason) { reject("reason must explain the decision"); continue; }
    if (row.match !== "same" && row.match !== "overlaps" && row.match !== "new") { reject("match must be same, overlaps or new"); continue; }
    const target_tactic_id = row.target_tactic_id === null ? null : text(row.target_tactic_id);
    if (row.match === "new" ? target_tactic_id !== null : !target_tactic_id || !libraryIds.has(target_tactic_id)) {
      reject("target_tactic_id must be null for new and name a supplied library tactic for same or overlaps"); continue;
    }
    let expansion: ExpansionScope | null = null, separate: SeparateTacticOption | null = null;
    const shared_scope = row.match === "overlaps" ? text(row.shared_scope) : null;
    const new_scope = row.match === "overlaps" ? text(row.new_scope) : null;
    if (row.match === "overlaps") {
      const parsedExpansion = expansionScopeSchema.safeParse(row.expansion), parsedSeparate = separateTacticOptionSchema.safeParse(row.separate);
      const candidate = args.batch.find(c => c.id === id);
      if (!shared_scope || !new_scope) { reject("overlap needs shared_scope and new_scope"); continue; }
      if (!parsedExpansion.success) { reject(parsedExpansion.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")); continue; }
      if (!parsedSeparate.success || parsedSeparate.data.status !== candidate?.status || parsedSeparate.data.type !== candidate?.type) { reject("separate must be a complete option preserving the candidate type and status"); continue; }
      const target = args.library.find(t => t.id === target_tactic_id);
      if (target?.status === "completed" && parsedExpansion.data.prospective_enrolment) { reject("completed targets cannot add prospective enrolment"); continue; }
      if (/post[- ]?hoc/i.test(parsedExpansion.data.analysis) && !parsedExpansion.data.post_hoc) { reject("post-hoc analysis requires post_hoc: true"); continue; }
      expansion = parsedExpansion.data; separate = parsedSeparate.data;
    }
    let duplicate_of = row.match === "same" ? target_tactic_id : null;
    if (row.duplicate_of != null) {
      const duplicate = text(row.duplicate_of);
      if (batchIds.has(duplicate) && duplicate !== id && row.verdict === "reject") duplicate_of = duplicate;
      else if (duplicate !== target_tactic_id || row.match !== "same") { reject("duplicate_of must name a supplied library match or a different supplied batch candidate on rejection"); continue; }
    }
    map.set(id, {
      verdict: row.verdict,
      confidence: Math.max(0, Math.min(100, Math.round(row.confidence))),
      reason, match: row.match, target_tactic_id, shared_scope, new_scope, expansion, separate,
      duplicate_of,
    });
  }
  return map;
}

/**
 * Test stub only: exact-name matches stand in for the model judge so the
 * pipeline tests can exercise re-runs. Never runs outside SYNAPSE_TEST_STUB_LLM.
 */
function stubDecisions(candidates: TacticCandidate[], library: LibraryTactic[]): Map<string, Decision> {
  const key = (name: string) => name.trim().toLowerCase();
  const seen = new Map<string, string>();
  const map = new Map<string, Decision>();
  for (const candidate of candidates) {
    const inLibrary = library.find((tactic) => key(tactic.name) === key(candidate.name));
    const sibling = seen.get(key(candidate.name));
    if (!sibling) seen.set(key(candidate.name), candidate.id);
    map.set(candidate.id, {
      verdict: sibling ? "reject" : "accept",
      confidence: 50,
      reason: "Test stub: exact-name match only; no model judge was called.",
      duplicate_of: inLibrary?.id ?? sibling ?? null,
      match: inLibrary ? "same" : "new", target_tactic_id: inLibrary?.id ?? null,
      shared_scope: null, new_scope: null, expansion: null, separate: null,
    });
  }
  return map;
}

function withJudgeMetrics(metrics: EvalScore[], judged: JudgedCandidate<TacticCandidate>[]): EvalScore[] {
  const accepted = judged.filter((item) => item.verdict === "accept").length;
  const confidence =
    judged.length === 0 ? 0 : judged.reduce((sum, item) => sum + item.score, 0) / judged.length / 100;
  return metrics.map((metric) => {
    if (metric.name === "accept_rate") {
      return { ...metric, value: judged.length === 0 ? 0 : Number((accepted / judged.length).toFixed(3)) };
    }
    if (metric.name === "judge_confidence") return { ...metric, value: Number(confidence.toFixed(3)) };
    return metric;
  });
}

export const tacticExtractModule: SynapseModule<TacticExtractInput, TacticExtractOutput> = {
  manifest: {
    id: "s3-tactic-extract.pcj",
    stage: "S3",
    version: "3.2.0",
    title: "Tactic extraction (proposer → critic → judge)",
    summary:
      "A model proposes the tactics the source material describes, a model critic challenges each over three exchanges, and a model judge classifies same, overlapping and new scope. Overlaps await human source review. Needs a connected LLM.",
    contract: 1,
    agentic: true,
    capabilities: ["llm-proposer", "llm-critic", "llm-judge", "worked-examples"],
  },
  inputSchema,
  outputSchema,
  migrations: [SOURCE_FILES_DDL, PARSED_DOCUMENTS_DDL, TACTIC_CANDIDATES_DDL, TACTIC_BLOCK_DDL, TACTIC_CANDIDATES_DUPLICATE_DDL, ...TACTIC_MATCHING_DDL.split(";").filter(s => s.trim())],
  freeze: freezeFacts,
  async run(input, ctx) {
    requireLlm(ctx, "Tactic extraction");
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
          committed_tactic_ids: [],
        },
        summary: "No parsed documents to extract from",
      };
    }

    const stableHandles = usesExtractionHandles(ctx);
    const sections = isTestStub() ? [] : documents.flatMap(document => extractionSections(document, stableHandles));
    const documentById = new Map(documents.map((document) => [document.id, document]));
    const sectionsByDocument = new Map(documents.map(document => [document.id, [] as ExtractionSection[]]));
    for (const section of sections) sectionsByDocument.get(section.document.id)!.push(section);
    const sectionFor = (candidate: TacticCandidate) =>
      candidate.source_section ? sectionsByDocument.get(candidate.document_id)?.[candidate.source_section - 1] : undefined;
    const fieldsFor = (candidate: TacticCandidate) => tacticFields(candidate, stableHandles ? sectionFor(candidate) : undefined);
    const sourceEvidenceFor = (candidate: TacticCandidate) =>
      extractionCriticEvidence(documentById.get(candidate.document_id), sectionFor(candidate), candidate, CRITIC_SOURCE_BLOCK_LIMIT);
    const ground = (candidate: TacticCandidate): TacticCandidate => {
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
    const library: LibraryTactic[] = state.tactics;
    // The kernel hands similar past reviewer decisions (worked examples, KAN-79) to the proposer; the critic and judge see them too.
    let reviewerHints = "";

    const outcome = await runAgenticCycle<TacticCandidate>(ctx, "S3", {
      subjectOf: (candidate) => candidate.id,
      proposer: {
        /**
         * Test stub only: the kernel calls this when SYNAPSE_TEST_STUB_LLM is set
         * and never otherwise. Candidates come from the engine's sentence cues
         * and are never revised; no model ran.
         */
        local: ({ round, previous }) => {
          if (!isTestStub()) throw new NoRouteError("Tactic extraction has no rule-based fallback.");
          if (round > 1) return previous;
          return documents.flatMap((document) =>
            extractCandidateTactics(document.blocks).map((tactic, index) => ({
              id: `${document.id}-T${String(index + 1).padStart(3, "0")}`,
              document_id: document.id,
              source_id: document.source_id,
              name: tactic.name,
              type: tactic.type,
              status: tactic.status,
              evidence_question: tactic.evidence_question,
              source_quote: tactic.source_quote,
              proposed_block_id: tactic.block_id ?? null,
              duplicate_of: null,
              match: "new" as const, target_tactic_id: null, shared_scope: null, new_scope: null, expansion: null, separate: null,
            })).map(ground),
          );
        },
        llm: async ({ hints, round, critiques, previous }) => {
          reviewerHints = hints;
          const candidates = round === 1
            ? await proposeSections(ctx.run, sections, section => proposeSection(ctx, section, hints))
            : await llmRevisions(ctx, { sections, hints, round, previous, library, critiques });
          return reconcileSections(candidates.map(ground), row => [row.name, row.evidence_question, row.type, row.status]);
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
        const problems = new Map<string, string>();
        const reviews = await completeAll({
          ids: candidates.map((candidate) => candidate.id),
          what: "review",
          problems,
          describe: (id) => candidates.find((candidate) => candidate.id === id)?.name ?? id,
          remedy: REMEDY,
          ask: (missing, attempt) =>
            llmReviews(ctx, {
              candidates: candidates.filter((candidate) => missing.includes(candidate.id)),
              fieldsFor,
              sourceEvidenceFor,
              library,
              hints: reviewerHints,
              round,
              retry: attempt > 1,
              problems,
            }),
        });
        return candidates.map((candidate) => {
          const review = reviews.get(candidate.id)!;
          return { subject: candidate.id, verdict: review.verdict, note: review.note, score: review.confidence };
        });
      },
      /**
       * The kernel's judge is synchronous, so it only hands the survivors on.
       * The model judge below decides every one of them.
       */
      judge: ({ candidates, critiques }) =>
        candidates.map((candidate) => {
          const critique = critiques.find((item) => item.subject === candidate.id);
          return {
            candidate,
            subject: candidate.id,
            verdict: "accept" as const,
            score: critique?.score ?? 0,
            note: critique?.note ?? "not reviewed",
          };
        }),
    }, { kinds: ["tactic_suggestion"], subject_ids: documents.map(item => item.id), text: documents.flatMap((document) => document.blocks.map((block) => block.text)).join(" ").slice(0, 20_000) });

    if (ctx.execution_policy === "single_pass") return {
      output: { mode: outcome.mode, proposed: outcome.proposed.length, accepted: [], rejected: [], committed_tactic_ids: [], suggestion_ids: [] },
      agentic: { ...outcome, unreviewed: outcome.unreviewed.map(candidate => { const proposal = { ...candidate }; delete (proposal as Partial<TacticCandidate>).match; return proposal; }) },
      summary: `${outcome.unreviewed.length} unreviewed tactic proposal(s)`, evals: outcome.metrics,
    };

    const survivors = outcome.judged.map((item) => item.candidate);
    const decisionProblems = new Map<string, string>();
    const grounded = survivors.filter((candidate) => !candidate.citation_error);
    const decisions = await ctx.run.step(
      "judge:model",
      () =>
        isTestStub()
          ? Promise.resolve(stubDecisions(grounded, library))
          : completeAll({
              ids: grounded.map((candidate) => candidate.id),
              what: "judge decision",
              problems: decisionProblems,
              describe: (id) => grounded.find((candidate) => candidate.id === id)?.name ?? id,
              remedy: REMEDY,
              ask: (missing, attempt) =>
                llmDecisions(ctx, {
                  batch: grounded,
                  fieldsFor,
                  ask: missing,
                  critiques: outcome.critiques,
                  library,
                  hints: reviewerHints,
                  retry: attempt > 1,
                  problems: decisionProblems,
                }),
            }),
      `${grounded.length} candidate(s) for the model judge`,
    );
    const judged: JudgedCandidate<TacticCandidate>[] = survivors.map((candidate) => {
      if (candidate.citation_error) {
        return { candidate, subject: candidate.id, verdict: "reject", score: 0, note: candidate.citation_error };
      }
      const decision = decisions.get(candidate.id)!;
      return {
        candidate: { ...candidate, duplicate_of: decision.duplicate_of, match: decision.match, target_tactic_id: decision.target_tactic_id, shared_scope: decision.shared_scope, new_scope: decision.new_scope, expansion: decision.expansion, separate: decision.separate },
        subject: candidate.id,
        verdict: decision.verdict,
        score: decision.confidence,
        note: decision.reason,
      };
    });
    const accepted = judged.filter((item) => item.verdict === "accept").map((item) => item.candidate);
    const rejected = judged.filter((item) => item.verdict === "reject");

    const rows = judged.map((item) => ({
      id: newId("tc"),
      run_id: ctx.run.id,
      document_id: item.candidate.document_id,
      source_id: item.candidate.source_id,
      name: item.candidate.name,
      type: item.candidate.type,
      status: item.candidate.status,
      evidence_question: item.candidate.evidence_question,
      source_quote: item.candidate.source_quote,
      block_id: item.candidate.block_id ?? null,
      source_context: item.candidate.source_context ?? null,
      citation_error: item.candidate.citation_error ?? null,
      score: item.score,
      verdict: item.verdict,
      critic_note: item.note,
      duplicate_of: item.candidate.duplicate_of,
      match: item.candidate.match, target_tactic_id: item.candidate.target_tactic_id,
      matching: {shared_scope: item.candidate.shared_scope, new_scope: item.candidate.new_scope, expansion: item.candidate.expansion, separate: item.candidate.separate},
      proposer: outcome.mode,
      created_at: nowIso(),
    }));
    const committed_tactic_ids: string[] = [];
    await stageWrite(ctx, () => withExtractionCommit("S3", async () => {
      if (rows.length > 0) await db().insert(tacticCandidates).values(rows);
      if (input.dry_run) return;
      // Human decisions take source then tactic. Join their lock before taking either row.
      await lockRelationships();
      // Match S4 and setup writers that take gap membership before tactics and sources.
      await db().execute(sql`LOCK TABLE gaps IN ROW EXCLUSIVE MODE`);
      const targetIds = [...new Set(accepted.flatMap(candidate => candidate.target_tactic_id ? [candidate.target_tactic_id] : []))];
      if (targetIds.length) {
        await db().select({ id: tactics.id }).from(tactics)
          .where(inArray(tactics.id, targetIds)).orderBy(tactics.id).for("update");
      }
      await lockCurrentExtractionDocuments(documents);
      const recorded = await recordedTacticEvidence(documents.map(doc => doc.source_id), (await loadState()).tactics, accepted);
      const semanticKey = (candidate: TacticCandidate) => sourceFindingKey(
        candidate.source_id, candidate.source_quote, candidate.type, candidate.evidence_question, candidate.name,
      );
      const keyOf = (candidate: TacticCandidate) => scopeSourceFinding(semanticKey(candidate), candidate.block_id);
      // A recognised library tactic can have a paraphrased title. Only its own
      // recorded references can disambiguate that verdict on the same passage.
      const represented: string[] = [];
      const pending = accepted.filter(candidate => {
        const target = candidate.target_tactic_id;
        if (candidate.match !== "same" || !target) return true;
        const owned = [...recorded].filter(([, entry]) => entry.owners.has(target)).map(([key]) => key);
        const question = scopeSourceFinding(sourceFindingKey(candidate.source_id, candidate.source_quote, candidate.type, candidate.evidence_question), candidate.block_id);
        const matches = matchingSourceQuestions(question, owned);
        represented.push(...matches);
        return !matches.length;
      });
      const batchKeys = [...represented, ...pending.map(keyOf)];
      const reclassified = reclassifiedFindings(batchKeys, recorded.keys(), key => recorded.get(key)!.labels);
      const representedPriorKeys = new Set(batchKeys.map(key => reclassified.get(key) ?? key).filter(key => recorded.has(key)));
      const claimed = new Set(recorded.keys());
      const unrecorded = pending.filter(candidate => {
        const key = keyOf(candidate);
        if (claimed.has(key) || reclassified.has(key)) return false;
        claimed.add(key);
        return true;
      });
      for (const document of documents) {
        const fromDocument = unrecorded.filter((candidate) => candidate.document_id === document.id && candidate.match !== "overlaps");
        if (fromDocument.length === 0) continue;
        const source = state.sources.find((row) => row.id === document.source_id);
        const result = await ctx.run.step(`commit:${document.id}`, () =>
          commitExtractedRecords({
            source_id: document.source_id,
            require_grounded_sources: true,
            title: source?.title ?? document.source_id,
            stakeholder_function: source?.stakeholder_function ?? ctx.actor.function,
            actor_name: ctx.actor.name,
            actor_function: ctx.actor.function,
            needs: [],
            gaps: [],
            tactics: fromDocument.map((candidate) => ({
              id: candidate.id,
              name: candidate.name,
              type: candidate.type,
              status: candidate.status,
              evidence_question: candidate.evidence_question,
              source_id: candidate.source_id,
              source_quote: candidate.source_quote,
              block_id: candidate.block_id,
              source_context: candidate.source_context,
              duplicate_of: candidate.duplicate_of,
              finding_key: semanticKey(candidate),
            })),
            apply_mappings: false,
          }),
        );
        committed_tactic_ids.push(...result.tactic_ids);
      }

      for (const candidate of unrecorded.filter(c => c.match === "overlaps")) {
        const parent = state.tactics.find(t => t.id === candidate.target_tactic_id)!;
        await createTacticSuggestion({require_grounded_source: true, finding_key: semanticKey(candidate), run_id: ctx.run.id, document_id: candidate.document_id, source_id: candidate.source_id, source_quote: candidate.source_quote,
          block_id: candidate.block_id, source_context: candidate.source_context,
          target_tactic_id: parent.id, expected_tactic_version: tacticVersion(parent), shared_scope: candidate.shared_scope!, new_scope: candidate.new_scope!, expansion: candidate.expansion!, separate: candidate.separate!}, representedPriorKeys);
      }
    }));

    const toOut = (item: JudgedCandidate<TacticCandidate>) => ({
      id: item.candidate.id,
      block_id: item.candidate.block_id,
      document_id: item.candidate.document_id,
      source_id: item.candidate.source_id,
      name: item.candidate.name,
      type: item.candidate.type,
      status: item.candidate.status,
      evidence_question: item.candidate.evidence_question,
      source_quote: item.candidate.source_quote,
      source_context: item.candidate.source_context ?? null,
      citation_error: item.candidate.citation_error ?? null,
      score: item.score,
      verdict: item.verdict,
      critic_note: item.note,
      duplicate_of: item.candidate.duplicate_of,
      match: item.candidate.match, target_tactic_id: item.candidate.target_tactic_id,
      shared_scope: item.candidate.shared_scope, new_scope: item.candidate.new_scope, expansion: item.candidate.expansion, separate: item.candidate.separate,
    });

    return {
      agentic: { ...outcome, judged },
      output: {
        mode: outcome.mode,
        proposed: outcome.proposed.length,
        accepted: judged.filter((item) => item.verdict === "accept").map(toOut),
        rejected: rejected.map(toOut),
        committed_tactic_ids,
      },
      get summary() { return `${accepted.length} of ${plural(outcome.proposed.length, "tactic candidate")} accepted${
        input.dry_run ? " (dry run)" : `, ${committed_tactic_ids.length} added to the library`
      }`; },
      evals: withJudgeMetrics(outcome.metrics, judged),
    };
  },
  evals: {
    variantInstruction: promptVariantInstruction,
    ...extractionEvalCases("S3"),
    score({ case: testCase, output }) {
      const accepted = output.accepted;
      const real = accepted.filter((candidate) => candidate.status !== "proposed").length;
      // Nothing accepted means the library already covers the document, which is
      // not a quality failure, so those cases carry no target.
      const curated = scoreMustMatch(
        accepted.map((row) => row.evidence_question),
        testCase.gold?.must_match,
      );
      if (accepted.length === 0) {
        return [
          { name: "curated_must_match", value: curated.value, unit: "ratio", target: testCase.gold?.must_match?.length ? 0.3 : undefined, detail: curated.detail },
          { name: "accepted_with_quote", value: 0, unit: "ratio", detail: "no new candidates" },
          { name: "real_inventory_share", value: 0, unit: "ratio", detail: "no new candidates" },
        ];
      }
      return [
        { name: "curated_must_match", value: curated.value, unit: "ratio", target: testCase.gold?.must_match?.length ? 0.3 : undefined, detail: curated.detail },
        {
          name: "accepted_with_quote",
          value:
            accepted.length === 0
              ? 0
              : Number(
                  (accepted.filter((candidate) => candidate.source_quote.trim().length > 0).length /
                    accepted.length).toFixed(3),
                ),
          unit: "ratio",
          target: 1,
        },
        {
          name: "real_inventory_share",
          value: accepted.length === 0 ? 0 : Number((real / accepted.length).toFixed(3)),
          unit: "ratio",
        },
      ];
    },
  },
};

registerModule(tacticExtractModule);

export async function listTacticCandidates(limit = 200) {
  await ensurePlatformSchema(tacticExtractModule.migrations);
  return db().select().from(tacticCandidates).orderBy(desc(tacticCandidates.created_at)).limit(limit);
}

/** Freeze the current source editor blocks while preserving each selected parse ID. */
async function freezeFacts(input: z.infer<typeof inputSchema>) {
  return { ...await currentExtractionDocuments(input.document_ids), state: await readStageState() };
}
