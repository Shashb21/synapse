import { validateQuoteAgainstBlock } from "@/lib/ingest/quote-validator";
import type { SourceContext } from "@/lib/ingest/source-citation";
import { TrustedApplicationError } from "@/modules/kernel/stage-errors";
import { assessmentDesignVersion, getRequirementBasisReview, hasSupportedFullConfirmation } from "./requirement-basis";
import { gapResolutionVersion } from "./relationship-version";
import { relationshipVersionsForGap } from "./relationship-version";
import {
  COVERAGE_DIMENSIONS,
  DOMAIN_LABELS,
  type CoverageDimension,
  type DimensionValue,
  type EvidenceDomain,
  type GapStatus,
  type MappedGapStatus,
  type OverallCoverage,
  type TacticStatus,
  type TacticType,
} from "./enums";
import type {
  DimensionAssessment,
  GapTacticCoverage,
  TacticExpansion,
  GapStatusOverride,
  EvidenceGap,
  IegpState,
  Tactic,
  GapMetadata,
  Lock,
  RequirementDimension,
} from "./types";
import { statementSimilarity } from "@/lib/text";
import { plannedSettings } from "./planning-context";
import { gapVersionsFor } from "./gap-history";

/**
 * Test-stub support only. No production path ranks or assigns gap ↔ tactic
 * pairs from these scores: S4 is the only source of coverage verdicts.
 */
export {
  MAPPING_SCORE_FLOOR,
  scoreGapTacticMapping,
  isDisseminationTactic,
  type MappingScore,
  type MappingScoreExtras,
} from "./mapping";

/** Reconcile a verified occurrence while preserving uncertainty about a historical citation. */
export function reconcileHistoricalCitation(
  blocks: { id: string; text: string }[],
  historicalQuote: string,
  observedId: string,
  observedIds: string[] | null | undefined,
): { block_id: string } | { observed_block_ids: string[] } | null {
  if (observedIds?.includes(observedId)) return null;
  const matches = blocks.filter(block => validateQuoteAgainstBlock({ block, quote: historicalQuote }).ok);
  if (!matches.some(block => block.id === observedId)) return null;
  if (matches.length === 1 && !observedIds?.length) return { block_id: observedId };
  return { observed_block_ids: [...(observedIds ?? []), observedId] };
}

export const unlocked = (): {
  locked: false;
  actor_name: null;
  actor_function: null;
  locked_at: null;
  note: null;
} => ({
  locked: false,
  actor_name: null,
  actor_function: null,
  locked_at: null,
  note: null,
});

export const emptyDimensions = (): Record<
  CoverageDimension,
  DimensionAssessment
> => {
  const row = {} as Record<CoverageDimension, DimensionAssessment>;
  for (const dim of COVERAGE_DIMENSIONS) {
    row[dim] = { value: "unknown", rationale: "", lock: unlocked() };
  }
  return row;
};

/**
 * Dimensions no relevant coverage row answers "yes" on. Reads the recorded
 * per-dimension verdicts (S4 model or human); it weighs nothing.
 */
export function uncoveredDimensions(
  coverages: GapTacticCoverage[],
): CoverageDimension[] {
  if (coverages.length === 0) return [...COVERAGE_DIMENSIONS];
  const relevant = coverages.filter((c) => c.overall !== "not_relevant");
  const pool = relevant.length > 0 ? relevant : coverages;
  return COVERAGE_DIMENSIONS.filter(
    (dim) => !pool.some((c) => c.dimensions[dim].value === "yes"),
  );
}

type TacticAddressingStatus = Pick<Tactic, "status" | "type" | "evidence_available"> &
  Partial<Pick<Tactic, "review_status">>;

export type AddressingTactic = Pick<Tactic, "id"> & TacticAddressingStatus;

const PUBLICATION_TYPES: ReadonlySet<TacticType> = new Set([
  "publication",
  "congress_abstract",
  "evidence_dissemination",
]);

/**
 * Publications are tactics. They count as published literature when status is
 * completed, or when the type is a publication tactic with evidence in hand
 * (`evidence_available` set). Proposed generation tactics never count.
 */
export function isPublishedLiterature(
  tactic: Pick<Tactic, "type" | "status" | "evidence_available">,
): boolean {
  if (!PUBLICATION_TYPES.has(tactic.type)) return false;
  if (tactic.status === "completed") return true;
  return Boolean(tactic.evidence_available?.trim());
}

/** Rejected tactics contribute no evidence. Otherwise use the delivery lifecycle and publication evidence. */
export function tacticCountsTowardAddressing(tactic: TacticAddressingStatus): boolean {
  if (tactic.review_status === "rejected" || tactic.status === "cancelled") return false;
  if (tactic.status === "completed" || tactic.status === "ongoing" || tactic.status === "planned") {
    return true;
  }
  return isPublishedLiterature(tactic);
}

/** Active mapped scopes eligible to follow an open slice without overriding a rejected mapping. */
export function splitLeftoverScopeIds(state: IegpState, gapId: string, addressedIds: string[]): string[] {
  const rejected = new Set(state.mapping_suggestions.filter(row => row.gap_id === gapId && row.status === "rejected" && row.lock.locked).map(row => row.tactic_id));
  const all = state.coverages.filter(row => row.gap_id === gapId
    && state.tactics.some(tactic => tactic.id === row.tactic_id && tactic.review_status === "accepted")
    && (row.expansion_id ? state.expansions.some(child => child.id === row.expansion_id && child.tactic_id === row.tactic_id && child.gap_ids.includes(gapId) && child.status !== "cancelled") : !rejected.has(row.tactic_id)))
    .map(row => row.expansion_id ?? row.tactic_id);
  return [...new Set(all)].filter(id => !addressedIds.includes(id)).sort();
}

/** An accepted expansion can receive its first assessment while every review lock is open. */
export function canAssessExpansionPlaceholder(coverage: GapTacticCoverage): boolean {
  return Boolean(coverage.expansion_id) && coverage.overall === "unassessed" && !coverage.overall_lock.locked
    && Object.values(coverage.dimensions).every(dimension => !dimension.lock.locked);
}

export function countingCoverages(
  coverages: GapTacticCoverage[],
  tactics: AddressingTactic[],
  expansions: TacticExpansion[] = [],
): GapTacticCoverage[] {
  const byId = new Map(tactics.map((t) => [t.id, t]));
  return coverages.filter((c) => {
    const tactic = byId.get(c.tactic_id);
    if (!tactic) return false;
    if (!c.expansion_id) return tacticCountsTowardAddressing(tactic);
    if (tactic.review_status === "rejected") return false;
    const child = expansions.find((e) => e.id === c.expansion_id);
    return Boolean(child && child.tactic_id === c.tactic_id && child.gap_ids.includes(c.gap_id) &&
      ["planned", "ongoing", "completed"].includes(child.status));
  });
}

/**
 * Open / Partially Addressed / Addressed read straight off the recorded
 * coverage verdicts (S4's model verdict or a human's locked overall). No
 * weights, fractions or thresholds:
 * - no assessed counting coverage other than "not relevant" → Open;
 * - a human-locked "full" coverage → Addressed;
 * - any other assessed counting coverage (partial, limited, or a model "full" a human
 *   has not locked) → Partially Addressed.
 * Proposed tactics do not count. Split leftovers: a confirmed child gap means
 * the parent is the addressed part.
 */
export function computeGapStatus(
  coverages: GapTacticCoverage[],
  tactics?: AddressingTactic[],
  extras?: { hasAcceptedChild?: boolean; expansions?: TacticExpansion[] },
): MappedGapStatus {
  if (extras?.hasAcceptedChild) return "validated_addressed";
  const pool = tactics ? countingCoverages(coverages, tactics, extras?.expansions) : coverages.filter((c) => !c.expansion_id);
  const relevant = pool.filter((c) => c.overall !== "not_relevant" && c.overall !== "unassessed");
  if (relevant.length === 0) return "validated_open";
  if (relevant.some((c) => hasSupportedFullConfirmation(c))) {
    return "validated_addressed";
  }
  return "validated_partial";
}

/** Alias for computeGapStatus — engine default shown on every gap surface. */
export function suggestGapStatus(
  coverages: GapTacticCoverage[],
  tactics?: AddressingTactic[],
  extras?: { hasAcceptedChild?: boolean; expansions?: TacticExpansion[] },
): MappedGapStatus {
  return computeGapStatus(coverages, tactics, extras);
}

export function requireOverrideReason(reason: string | undefined | null): string {
  const trimmed = (reason ?? "").trim();
  if (!trimmed) {
    throw new TrustedApplicationError("A reason is required to override computed gap status.");
  }
  return trimmed;
}

/** Displayed status: human override wins (even when stale); else computed. */
export function displayedGapStatus(
  gap: Pick<EvidenceGap, "status" | "computed_status" | "status_override">,
): GapStatus {
  if (gap.status === "candidate" || gap.status === "excluded") return gap.status;
  if (gap.status_override) return gap.status_override.status;
  return gap.computed_status ?? gap.status;
}

/** Engine computes Open / Partial / Addressed. Human validation is a separate gate. */
export function engineMaySetStatus(status: GapStatus): boolean {
  return (
    status === "validated_open" ||
    status === "validated_partial" ||
    status === "validated_addressed"
  );
}

/**
 * Template leftover text. Kept only for test stubs of the S6 stage; no store or
 * UI path drafts leftovers from it.
 */
export function draftResidualStatement(args: {
  gap: Pick<EvidenceGap, "name" | "statement" | "domain">;
  coverages: GapTacticCoverage[];
}): { statement: string; rationale: string; domain: EvidenceGap["domain"] } {
  const missing = uncoveredDimensions(args.coverages);
  const including = missing
    .slice(0, 4)
    .map((dim) => dim.replaceAll("_", " "))
    .join(", ");
  const status = suggestGapStatus(args.coverages);
  const domainLabel = DOMAIN_LABELS[args.gap.domain];
  let statement: string;
  if (status === "validated_addressed") {
    statement = "No residual leftover from existing tactics";
  } else if (missing.includes("comparator")) {
    statement = "Comparative outcomes versus the relevant standard of care";
  } else if (missing.includes("population")) {
    statement = "Population representation in the relevant setting";
  } else if (args.gap.domain === "economics" || missing.includes("outcomes")) {
    statement = `${domainLabel} leftover after mapped tactics`;
  } else {
    statement = including
      ? `Uncovered coverage dimensions, including ${including}`
      : "Uncovered coverage leftover after mapped tactics";
  }
  statement = gapNameFromStatement(statement);
  const rationale = `Drafted from ${args.coverages.length} tactic mapping(s). Suggested gap status ${status}. Uncovered dimensions: ${missing.join(", ") || "none"}. Original gap is preserved.`;
  return { statement, rationale, domain: args.gap.domain };
}

export type ResidualGapSuggestion = {
  parent_gap_id: string;
  parent_name: string;
  parent_statement: string;
  statement: string;
  reasons: string[];
  domain: EvidenceGap["domain"];
};

/**
 * Template leftover draft. Kept only for test stubs of the S6 stage; no store or
 * UI path drafts leftovers from it — S6 is the only source of leftovers.
 */
export function draftResidualGapSuggestion(args: {
  gap: Pick<EvidenceGap, "id" | "name" | "statement" | "domain">;
  coverages: GapTacticCoverage[];
}): ResidualGapSuggestion {
  const draft = draftResidualStatement({ gap: args.gap, coverages: args.coverages });
  let statement = draft.statement;
  if (
    similarRecord(statement, args.gap.statement, 0.62) ||
    similarRecord(statement, args.gap.name, 0.62)
  ) {
    const missing = uncoveredDimensions(args.coverages);
    const leftoverDims = missing
      .slice(0, 4)
      .map((dim) => dim.replaceAll("_", " "))
      .join(", ");
    statement = gapNameFromStatement(
      leftoverDims
        ? `Uncovered coverage dimensions, including ${leftoverDims}`
        : "Uncovered coverage leftover after mapped tactics",
    );
  }
  const locked = args.coverages.filter((c) => c.overall_lock.locked);
  const pool = locked.length > 0 ? locked : args.coverages;
  const overalls = [...new Set(pool.map((c) => c.overall))];
  const missing = uncoveredDimensions(args.coverages);
  const status = suggestGapStatus(args.coverages);
  return {
    parent_gap_id: args.gap.id,
    parent_name: args.gap.name,
    parent_statement: args.gap.statement,
    statement,
    reasons: [
      `Pressure-test coverage overall ${overalls.join(", ")} (${locked.length ? "human-locked" : "engine draft"}).`,
      `Suggested gap status ${status}. Parent stays; leftover is a new gap.`,
      `Uncovered or partial dimensions: ${missing.join(", ") || "none"}.`,
    ],
    domain: draft.domain,
  };
}

/**
 * Leftover-as-new-gap drafts for Review, read from the persisted table. S6 is
 * the only thing that drafts a leftover (a human may edit it); the engine never
 * writes one. A leftover is shown while it is a pending candidate, its parent
 * is live and has no child gap yet.
 */
export function persistedResidualGaps(state: IegpState): ResidualGapSuggestion[] {
  const childByParent = new Set(
    state.gaps.map((gap) => gap.parent_gap_id).filter((id): id is string => Boolean(id)),
  );
  const out: ResidualGapSuggestion[] = [];
  for (const row of state.residual_gap_suggestions) {
    if (row.status !== "candidate") continue;
    const gap = state.gaps.find((g) => g.id === row.parent_gap_id);
    if (!gap || !isLiveGap(gap) || childByParent.has(gap.id)) continue;
    out.push({
      parent_gap_id: gap.id,
      parent_name: gap.name,
      parent_statement: gap.statement,
      statement: row.statement,
      reasons: row.reasons,
      domain: gap.domain,
    });
  }
  return out;
}

export type NeedPairKind = "exact" | "partial" | "new" | "wrong" | "missed";

export function pairNeeds(
  extracted: { id: string; statement: string; source_id: string }[],
  gold: { id: string; statement: string; source_id: string; must_find: boolean }[],
): {
  kind: NeedPairKind;
  extract_id?: string;
  gold_id?: string;
  similarity: number;
}[] {
  const usedGold = new Set<string>();
  const usedExtract = new Set<string>();
  const rows: {
    kind: NeedPairKind;
    extract_id?: string;
    gold_id?: string;
    similarity: number;
  }[] = [];
  const ranked: { e: (typeof extracted)[0]; g: (typeof gold)[0]; sim: number }[] =
    [];
  for (const e of extracted) {
    for (const g of gold) {
      if (e.source_id !== g.source_id) continue;
      ranked.push({ e, g, sim: statementSimilarity(e.statement, g.statement) });
    }
  }
  ranked.sort((a, b) => b.sim - a.sim);
  for (const row of ranked) {
    if (usedExtract.has(row.e.id) || usedGold.has(row.g.id)) continue;
    if (row.sim >= 0.58) {
      rows.push({
        kind: "exact",
        extract_id: row.e.id,
        gold_id: row.g.id,
        similarity: row.sim,
      });
      usedExtract.add(row.e.id);
      usedGold.add(row.g.id);
    } else if (row.sim >= 0.32) {
      rows.push({
        kind: "partial",
        extract_id: row.e.id,
        gold_id: row.g.id,
        similarity: row.sim,
      });
      usedExtract.add(row.e.id);
      usedGold.add(row.g.id);
    }
  }
  for (const e of extracted) {
    if (usedExtract.has(e.id)) continue;
    const grounded = gold.some(
      (g) => g.source_id === e.source_id && statementSimilarity(e.statement, g.statement) >= 0.28,
    );
    rows.push({
      kind: grounded ? "new" : "wrong",
      extract_id: e.id,
      similarity: 0,
    });
  }
  for (const g of gold) {
    if (usedGold.has(g.id)) continue;
    rows.push({ kind: "missed", gold_id: g.id, similarity: 0 });
  }
  return rows;
}

export function needEvalMetrics(
  pairs: ReturnType<typeof pairNeeds>,
  gold: { id: string; must_find: boolean }[],
  extractedCount: number,
) {
  const exact = pairs.filter((p) => p.kind === "exact").length;
  const partial = pairs.filter((p) => p.kind === "partial").length;
  const wrong = pairs.filter((p) => p.kind === "wrong").length;
  const missed = pairs.filter((p) => p.kind === "missed").length;
  const must = gold.filter((g) => g.must_find);
  const mustIds = new Set(must.map(row => row.id));
  const mustPaired = pairs.reduce((sum, pair) => {
    if (!pair.gold_id || !mustIds.has(pair.gold_id)) return sum;
    return sum + (pair.kind === "exact" ? 1 : pair.kind === "partial" ? 0.5 : 0);
  }, 0);
  const precision =
    gold.length && extractedCount > 0 ? (exact + 0.5 * partial) / extractedCount : null;
  // With no must-find gold there is nothing to recall: recall, F1 and the
  // composite are unscored (null), never a perfect 1 (KAN-62).
  const wrongRate = precision === null ? null : wrong / extractedCount;
  if (must.length === 0) {
    return { exact, partial, wrong, missed, precision, recall: null, f1: null, wrongRate, composite: null, scored: false as const };
  }
  const recall = mustPaired / must.length;
  const f1 =
    precision === null || precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const composite = f1;
  return { exact, partial, wrong, missed, precision, recall, f1, wrongRate, composite, scored: true as const };
}

export function coverageEval(
  live: { gap_id: string; tactic_id: string; overall: OverallCoverage }[],
  gold: { gap_id: string; tactic_id: string; overall: OverallCoverage }[],
) {
  let exact = 0;
  let missed = 0;
  let wrong = 0;
  for (const g of gold) {
    const hit = live.find(
      (l) => l.gap_id === g.gap_id && l.tactic_id === g.tactic_id,
    );
    if (!hit) missed += 1;
    else if (hit.overall === g.overall) exact += 1;
    else wrong += 1;
  }
  return {
    exact,
    missed,
    wrong,
    recall: gold.length === 0 ? null : exact / gold.length,
  };
}

/*
 * Keyword cues, the extractCandidate* functions and the guess* helpers below
 * exist only for the S2/S3 test stubs (SYNAPSE_TEST_STUB_LLM). No production
 * path extracts, classifies or dates records from them: S2 and S3 are LLM
 * stages and throw without a connected model.
 */
const NEED_CUES =
  /\b(need to (know|understand|characterise|characterize|quantify)|insufficient|limited evidence|not (adequately )?characterised|not (adequately )?characterized|evidence gap|unknown whether|no (comparative|rwe|real-world)|lack of|unresolved|open question)\b/i;

const TACTIC_CUES =
  /\b(phase\s*(iii|3)|vel-\d+|prospective \w+ registry|registry will|chart review|study [a-c]\b|publication|manuscript|congress abstract|budget-impact|cost-effectiveness|network meta|indirect treatment|patient survey|claims study|long-term follow-up)\b/i;

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.?!])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 24);
}

export function guessDomain(text: string): EvidenceDomain {
  const t = text.toLowerCase();
  if (/\b(comparat|versus|vs\.? |standard of care|soc)\b/.test(t)) {
    return "comparative_effectiveness";
  }
  if (/\b(ira|budget impact|net-price)\b/.test(t)) return "budget_impact";
  if (/\b(cost|economic burden|repeat procedure)\b/.test(t)) return "economics";
  if (/\b(cns|intracranial|brain metast)\b/.test(t)) return "efficacy";
  if (/\bsequenc/.test(t)) return "treatment_sequencing";
  if (/\b(hcru|hospitalisation|hospitalization|emergency-department|ed use)\b/.test(t)) {
    return "hcru";
  }
  if (/\bcaregiver/.test(t)) return "caregiver_burden";
  if (/\b(qol|pro|eortc)\b/.test(t)) return "qol_pro";
  if (/\b(persist|discontinu)/.test(t)) return "adherence";
  if (/\b(ild|safety|qt|pneumonitis)\b/.test(t)) return "safety";
  if (/\b(overall survival|\bos\b)\b/.test(t)) return "long_term_outcomes";
  if (/\b(65|elderly|frail|subpopulation)/.test(t)) return "subpopulations";
  return "unmet_need";
}

export function guessTacticType(text: string): TacticType {
  const t = text.toLowerCase();
  if (/\b(publication|manuscript)/.test(t)) return "publication";
  if (/\bcongress abstract/.test(t)) return "congress_abstract";
  if (/\bphase\s*(iii|3)|vel-\d+/.test(t)) return "phase3_trial";
  if (/\bregistry/.test(t)) return "registry";
  if (/\bchart review/.test(t)) return "chart_review";
  if (/\bbudget-impact|\bbim\b/.test(t)) return "budget_impact_model";
  if (/\bcost-effectiveness|\bcea\b/.test(t)) return "cea";
  if (/\bnetwork meta|\bnma\b/.test(t)) return "nma";
  if (/\bindirect treatment|\bitc\b/.test(t)) return "itc";
  if (/\bsurvey/.test(t)) return "patient_survey";
  if (/\bclaims/.test(t)) return "rwe_study";
  if (/\bslr|systematic literature/.test(t)) return "slr";
  if (/\blong-term follow/.test(t)) return "long_term_followup";
  return "rwe_study";
}

export function guessTacticStatus(text: string): TacticStatus {
  const t = text.toLowerCase();
  if (/\b(completed|published|in press|csr\b|already generated)\b/.test(t)) return "completed";
  if (/\b(ongoing|currently enrolling|in progress|underway)\b/.test(t)) return "ongoing";
  if (/\b(planned|will initiate|will start|protocol (is )?final|to be initiated)\b/.test(t)) {
    return "planned";
  }
  return "proposed";
}

const SOURCE_TITLE_CUES =
  /\b(interview|excerpt|dossier|strategy|advisory|stakeholder|clinical development plan|literature review)\b/i;

/** Short in-document labels such as "Elderly" or "CNS", not the source title. */
export function isSectionHeading(line: string, sourceTitle?: string): boolean {
  const t = line.trim().replace(/^#+\s*/, "");
  if (t.length < 2 || t.length > 42) return false;
  if (/[.?!]$/.test(t) || /[—–]/.test(t)) return false;
  if (sourceTitle && t.toLowerCase() === sourceTitle.trim().toLowerCase()) return false;
  const words = t.split(/\s+/);
  if (words.length > 6) return false;
  if (SOURCE_TITLE_CUES.test(t) && words.length >= 3) return false;
  if (words.length === 1) return /[A-Za-z]/.test(t);
  return words.every(
    (w) => /^[A-Z0-9]/.test(w) || /^(and|of|vs|versus|the|in|for)$/i.test(w),
  );
}

export function splitSourceIntoBlocks(
  text: string,
  sourceTitle?: string,
): { heading: string; text: string }[] {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const blocks: { heading: string; text: string }[] = [];
  let heading = "";
  let buf: string[] = [];

  const flush = () => {
    const body = buf.join("\n").trim();
    if (!body) {
      heading = "";
      buf = [];
      return;
    }
    blocks.push({ heading: heading || "Note", text: body });
    heading = "";
    buf = [];
  };

  for (const line of lines) {
    if (isSectionHeading(line, sourceTitle)) {
      flush();
      heading = line.trim().replace(/^#+\s*/, "");
      continue;
    }
    buf.push(line);
  }
  flush();
  if (blocks.length === 0) {
    return [{ heading: "Note", text: text.trim() }];
  }
  return blocks;
}

const NAME_TRAILING_FUNCTION =
  /^(the|a|an|of|vs\.?|versus|and|or|but|in|on|for|with|after|before|to|from|by|as|at|into|than|associated|including)$/i;

const ACTOR_NEED_PREFIX =
  /^(?:(?:we|i|they|kols?|payers?|htas?|affiliates?|stakeholders?|aetna(?: and unitedhealthcare)?|unitedhealthcare)\s+)?need(?:s)? to (?:know|understand|characterise|characterize|quantify|have)\s+/i;

const LACK_PREFIX =
  /^(?:there is (?:no|a lack of(?:\s+evidence(?:\s+on)?)?)|it has no|it does not (?:have|include)|we don'?t have enough evidence(?:\s+(?:on|in))?|unknown whether)\s+/i;

const LIMITED_PREFIX =
  /^(?:(?:limited|insufficient) evidence (?:characterises|characterizes|remains on|on|will be available for)|(?:insufficient|limited) data on|evidence gap on|need(?:ed)?(?:\s+to)?)\s+/i;

const INSUFFICIENT_IN = /^(?:limited|insufficient) evidence\s+(in|for)\s+/i;

const TRAILING_DUMMIES = [
  /\s+is not adequately (?:characterised|characterized)\.?$/i,
  /\s+is not closed\.?$/i,
  /\s+remains an open question(?: for .+)?\.?$/i,
  /\s+remains residual\.?$/i,
  /\s+will miss the \d{4} value story\.?$/i,
  /\s+because the registry is single-arm\.?$/i,
  /\s+(?:is|are) planned as a dissemination tactic\.?$/i,
  /\s+(?:is|are) planned for \d{4}, but that is dissemination.*$/i,
  /, but that is dissemination.*$/i,
  /\s+(?:is|are) planned for \d{4}\.?$/i,
  /\s+is proposed but has not started\.?$/i,
  /; long-term follow-up is planned\.?$/i,
];

function stripTrailingDummies(text: string): string {
  let body = text.trim();
  for (let i = 0; i < 6; i += 1) {
    const next = TRAILING_DUMMIES.reduce((acc, re) => acc.replace(re, ""), body).trim();
    if (next === body) break;
    body = next;
  }
  return body;
}

function stripNamePrefixes(text: string): string {
  let body = text.trim();
  for (let i = 0; i < 4; i += 1) {
    const next = stripTrailingDummies(
      body
        .replace(/^(?:limited|insufficient) evidence will be available for\s+/i, "evidence availability for ")
        .replace(ACTOR_NEED_PREFIX, "")
        .replace(LACK_PREFIX, "")
        .replace(LIMITED_PREFIX, "")
        .replace(INSUFFICIENT_IN, "evidence $1 ")
        .replace(/\band on\b/gi, "and"),
    );
    if (next === body) break;
    body = next;
  }
  return body;
}

/** Turn leftover clauses into a noun phrase instead of a dummy-subject sentence. */
function clauseToNounPhrase(text: string): string {
  let body = text.trim();

  const blocking = body.match(/^(.*?)\s+is blocking formulary$/i);
  if (blocking && blocking[1]!.trim()) {
    return `${blocking[1]!.trim()} for formulary`;
  }

  body = stripTrailingDummies(body);

  const noArm = body.match(/^(?:no\s+)?comparative arm versus\s+(.+)$/i);
  if (noArm) return `Comparative effectiveness versus ${noArm[1]}`;

  const isA = body.match(/^(study\s+[a-c])\s+is a\s+(.+)$/i);
  if (isA) return `${isA[1]} ${isA[2]}`;

  const underway = body.match(/^(.*?)\s+(?:is|are)\s+already underway(?:\s+(in\s+.+))?$/i);
  if (underway && wordCount(underway[1]!) >= 3) {
    return [underway[1], underway[2]].filter(Boolean).join(" ");
  }

  const addresses = body.match(/^(.*?)\s+addresses\s+(.+)$/i);
  if (addresses && wordCount(addresses[1]!) >= 2) {
    return `${addresses[1]} for ${addresses[2]}`;
  }

  const willCollect = body.match(/^(.*?)\s+will collect\s+(.+)$/i);
  if (willCollect && wordCount(willCollect[1]!) >= 2) {
    return `${willCollect[1]}, including ${willCollect[2]}`;
  }

  const doesNotInclude = body.match(/^(.*?)\s+does not include\s+(.+)$/i);
  if (doesNotInclude && wordCount(doesNotInclude[1]!) >= 2) {
    return doesNotInclude[1]!;
  }

  const measures = body.match(
    /^(.*?)\s+(?:measures?|reports?|characterises|characterizes|includes?)\s+(.+)$/i,
  );
  if (measures && /^(study\s+[a-c]|the .+ registry|.+ model|.+ bim)$/i.test(measures[1]!.trim())) {
    return `${measures[1]}, including ${measures[2]}`;
  }

  const reflects = body.match(/^(?:the |a |an )?(.+?)\s+reflects?\s+(.+)$/i);
  if (reflects) return `${reflects[2]} in ${reflects[1]}`;

  const sits = body.match(/^(?:where |whether )?(.+?)\s+sits?\s+versus\s+(.+)$/i);
  if (sits) return `${sits[1]} versus ${sits[2]}`;

  const whether = body.match(/^whether\s+(.+)$/i);
  if (whether) return whether[1]!;

  body = body.replace(/\beconomic burden associated with\b/i, "economic burden of");
  body = body.replace(/\band on\b/gi, "and");
  return body;
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Keep a compact topic title: ~8–24 words, never a hanging preposition. */
function clipToTopicTitle(text: string): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const cutAt = (n: number) => words.slice(0, n).join(" ").replace(/[,;:]+$/, "");
  if (words.length <= 24) {
    let n = words.length;
    while (n > 6 && NAME_TRAILING_FUNCTION.test(words[n - 1]!)) n -= 1;
    return cutAt(n);
  }
  for (let i = 24; i >= 12; i -= 1) {
    if (/[,;]$/.test(words[i - 1]!)) return cutAt(i);
  }
  let n = 24;
  while (n > 8 && NAME_TRAILING_FUNCTION.test(words[n - 1]!)) n -= 1;
  while (n < words.length && n < 26 && NAME_TRAILING_FUNCTION.test(words[n - 1]!)) n += 1;
  return cutAt(n);
}

function stripLeadingArticles(text: string): string {
  return text.replace(/^(?:the|a|an)\s+/i, "").trim();
}

function sentenceCaseTopic(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function includingFromRest(statement: string, title: string): string {
  if (/\bincluding\b/i.test(title)) return title;
  const rest = statement.replace(/\s+/g, " ").trim();
  const firstBreak = rest.search(/[.?!]\s/);
  if (firstBreak < 0) return title;
  const extra = rest.slice(firstBreak + 1).trim();
  if (!extra) return title;
  const inc = extra.match(/\bincluding\s+([^.?!]+)/i);
  if (inc) return `${title}, including ${inc[1]!.trim()}`;
  const lim = extra.match(
    /(?:limited|insufficient) evidence (?:characterises|characterizes|remains on|on)\s+([^.?!]+)/i,
  );
  if (lim) {
    const raw = lim[1]!.trim();
    const clause = stripLeadingArticles(clauseToNounPhrase(stripNamePrefixes(raw)));
    if (clause && !title.toLowerCase().includes(clause.slice(0, 18).toLowerCase())) {
      return `${title}, including ${clause}`;
    }
  }
  return title;
}

/**
 * Card title for a gap or extracted tactic: a compact evidence-topic noun phrase.
 * Derived from the evidence statement only — never a section heading prefix such as
 * "Burden:" or "Elderly:", and never the source title.
 */
export function gapNameFromStatement(statement: string, heading?: string): string {
  void heading;
  const cleaned = statement.replace(/\s+/g, " ").trim();
  if (!cleaned) return "Unnamed gap";

  let body = cleaned.replace(/[.?!]+$/g, "").trim();
  const firstBreak = body.search(/[.?!]\s/);
  const first = firstBreak > 0 ? body.slice(0, firstBreak).trim() : body;

  body = stripNamePrefixes(first);
  body = clauseToNounPhrase(body);
  body = stripLeadingArticles(body);
  if (wordCount(body) < 3) {
    const retry = clauseToNounPhrase(stripNamePrefixes(first));
    if (wordCount(retry) >= wordCount(body)) body = stripLeadingArticles(retry);
  }
  body = includingFromRest(cleaned, body);
  body = clipToTopicTitle(body.replace(/\s+/g, " ").trim());
  if (!body) return "Unnamed gap";
  return sentenceCaseTopic(body).replace(/[.?!]+$/g, "").trim() || "Unnamed gap";
}

export type ExtractedGap = {
  id: string;
  name: string;
  statement: string;
  domain: EvidenceDomain;
  source_id: string;
  source_quote: string;
  block_id?: string | null;
  source_context?: SourceContext | null;
  /**
   * Set by the stage's LLM judge: the id of the existing live gap this one is
   * the same as. Commit merges only when this is set; it never decides
   * equivalence itself.
   */
  duplicate_of?: string | null;
};

export function extractCandidateGaps(
  blocks: { id: string; source_id: string; text: string; heading: string }[],
): ExtractedGap[] {
  const out: ExtractedGap[] = [];
  let n = 0;
  for (const block of blocks) {
    for (const sentence of sentencesOf(block.text)) {
      if (!NEED_CUES.test(sentence) && !NEED_CUES.test(block.heading)) continue;
      n += 1;
      const statement = sentence.replace(/\s+/g, " ");
      out.push({
        id: `XGAP-${String(n).padStart(3, "0")}`,
        name: gapNameFromStatement(statement),
        statement,
        domain: guessDomain(`${block.heading} ${statement}`),
        source_id: block.source_id,
        source_quote: sentence.slice(0, 280),
        block_id: block.id,
      });
    }
  }
  return out;
}

export type ExtractedTactic = {
  id: string;
  name: string;
  type: TacticType;
  status: TacticStatus;
  evidence_question: string;
  source_id: string;
  source_quote: string;
  block_id?: string | null;
  source_context?: SourceContext | null;
  /**
   * Set by the stage's LLM judge: the id of the existing live tactic this one is
   * the same as. Commit merges only when this is set; it never decides
   * equivalence itself.
   */
  duplicate_of?: string | null;
  /**
   * The S3 judge's review verdict. S3 commits only rows its judge accepted, so
   * an absent value is stored "accepted"; "candidate" holds a row for human
   * review on the Gaps workbench.
   */
  review_status?: "accepted" | "candidate";
};

export function extractCandidateTactics(
  blocks: { id: string; source_id: string; text: string; heading: string }[],
): ExtractedTactic[] {
  const out: ExtractedTactic[] = [];
  let n = 0;
  for (const block of blocks) {
    for (const sentence of sentencesOf(block.text)) {
      if (!TACTIC_CUES.test(sentence) && !TACTIC_CUES.test(block.heading)) continue;
      n += 1;
      const statement = sentence.replace(/\s+/g, " ");
      const typeFromSentence = guessTacticType(statement);
      const type =
        typeFromSentence === "rwe_study"
          ? guessTacticType(`${block.heading} ${statement}`)
          : typeFromSentence;
      let status = guessTacticStatus(`${block.heading} ${statement}`);
      if (status === "proposed" && PUBLICATION_TYPES.has(type)) status = "completed";
      out.push({
        id: `XTAC-${String(n).padStart(3, "0")}`,
        name: gapNameFromStatement(statement),
        type,
        status,
        evidence_question: statement,
        source_id: block.source_id,
        source_quote: sentence.slice(0, 280),
        block_id: block.id,
      });
    }
  }
  return out;
}

export function similarRecord(a: string, b: string, floor = 0.5): boolean {
  return statementSimilarity(a, b) >= floor;
}

export function isLiveGap(
  gap: Pick<EvidenceGap, "status" | "retired" | "parked_at">,
): boolean {
  return !gap.retired && gap.status !== "excluded" && !gap.parked_at;
}

/** Parked: a human set this aside as not a real gap. Reversible, unlike Excluded. */
export function isParked(gap: Pick<EvidenceGap, "parked_at">): boolean {
  return Boolean(gap.parked_at);
}

export type PrioritizationBlocker =
  | { gapId: null; reason: string }
  | { gapId: string; gapName: string; reason: string };

export type GapPrioritizationReadiness = {
  liveCount: number;
  blockers: PrioritizationBlocker[];
};

/** Reports which live evidence assessments need human review before prioritization. */
export function gapPrioritizationReadiness(state: Pick<IegpState, "gaps">): GapPrioritizationReadiness {
  const live = state.gaps.filter(isLiveGap);
  const blockers: PrioritizationBlocker[] = [];
  if (live.length === 0) {
    blockers.push({ gapId: null, reason: "Add and confirm at least one live gap in Evidence Inventory." });
  }
  for (const gap of live) {
    const shown = displayedGapStatus(gap);
    let reason: string;
    if (shown === "validated_partial") {
      reason = "Coverage is Partially Addressed and still provisional. Split or rewrite this gap as Open or Addressed, then confirm the assessment.";
    } else if (shown === "candidate") {
      reason = "Review this Candidate. Add and confirm an Open or Addressed gap if it belongs in the inventory, then park the Candidate.";
    } else if (!gap.human_validated) {
      reason = "Confirm the evidence assessment with your reason. If the computed status needs an Open or Addressed override, record the override with a reason.";
    } else {
      continue;
    }
    blockers.push({ gapId: gap.id, gapName: gap.name, reason });
  }
  return { liveCount: live.length, blockers };
}

/** Whether every live assessment is settled and the inventory is nonempty. */
export function gapsReadyForPrioritize(state: IegpState): boolean {
  return gapPrioritizationReadiness(state).blockers.length === 0;
}

const ACCEPTED_GAP_FOR_MAPPING: GapStatus[] = ["validated_open", "validated_partial"];

export function gapEligibleForMapping(status: GapStatus): boolean {
  return ACCEPTED_GAP_FOR_MAPPING.includes(status);
}

export function tacticEligibleForMapping(tactic: Pick<Tactic, "review_status" | "status">): boolean {
  return tactic.review_status === "accepted" && tactic.status !== "cancelled";
}

export type PlanTactic = {
  id: string;
  expansion_id?: string;
  name: string;
  type: Tactic["type"];
  custom_type: Tactic["custom_type"];
  status: TacticStatus;
  overall: OverallCoverage | null;
  stale: boolean;
  needs_review: boolean;
  counts_toward_addressing: boolean;
  /** Per-dimension yes/partial/no/unknown for this gap–tactic pair. Null when there is no coverage row. */
  dimensions: Record<CoverageDimension, DimensionValue> | null;
  /** Relationship-specific explanation; optional for old serialized plan snapshots. */
  fit?: RelationshipFitModel;
};

/** Recorded fit facts for one pair. Design text supplies context, never a computed match. */
export type RelationshipFitModel = {
  /** Optimistic requirement-basis token for deliberate library confirmation. */
  requirement_basis_version?: string;
  design_version?: string;
  gap_id: string;
  tactic_id: string;
  expansion_id: string | null;
  coverage_id: string | null;
  overall: OverallCoverage;
  overall_rationale: string;
  assessment_origin: GapTacticCoverage["assessment_origin"];
  confirmation: Lock;
  requirement_confirmation: Lock;
  stale: boolean;
  needs_review: boolean;
  source_changed: boolean;
  full_eligible: boolean;
  review_reasons: string[];
  dimensions: {
    dimension: CoverageDimension;
    requirement: RequirementDimension;
    documented_tactic: string | null;
    verdict: DimensionValue;
    rationale: string;
    confirmation: Lock;
    fit: "documented_match" | "known_mismatch" | "partial" | "unknown" | "not_applicable";
    unanswered: boolean;
  }[];
  contribution: {
    evidence_question: string;
    description: string;
    status: TacticStatus;
    evidence_available: string | null;
    counts_toward_addressing: boolean;
  };
};

/**
 * Explain a linked or previewed pair from recorded facts, without writes or text matching.
 * Invalid gap, tactic or expansion identities throw before any scoped data is exposed.
 */
export function relationshipFit(state: IegpState, gapId: string, tacticId: string, expansionId?: string | null): RelationshipFitModel {
  const gap = state.gaps.find(g => g.id === gapId);
  if (!gap) throw new TrustedApplicationError("Gap not found", "not_found", 404);
  const tactic = state.tactics.find(t => t.id === tacticId);
  if (!tactic) throw new TrustedApplicationError("Tactic not found", "not_found", 404);
  const expansion = expansionId ? state.expansions.find(e => e.id === expansionId) : undefined;
  if (expansionId && (!expansion || expansion.tactic_id !== tacticId || !expansion.gap_ids.includes(gapId))) {
    throw new TrustedApplicationError("Expansion scope does not belong to this tactic and gap");
  }
  const coverage = state.coverages.find(c => c.gap_id === gapId && c.tactic_id === tacticId && (c.expansion_id ?? null) === (expansionId ?? null));
  const review = getRequirementBasisReview(state, gapId, coverage);
  // A child scope must never borrow missing design details from its parent.
  const scope = expansion?.scope;
  const design: Partial<Record<CoverageDimension, string | null | undefined>> = scope ? {
    relevance: scope.evidence_question, population: scope.population, comparator: scope.comparator,
    outcomes: scope.outcomes, geography: scope.geography, timing: scope.timing,
    methodology: scope.study_design, decision_utility: scope.gap_coverage,
  } : {
    relevance: tactic.evidence_question, population: tactic.population, intervention: tactic.intervention,
    comparator: tactic.comparator, outcomes: tactic.outcomes, geography: tactic.geography,
    timing: tactic.evidence_available, methodology: tactic.study_design, decision_utility: tactic.intended_use,
  };
  const reasons: string[] = [];
  if (!coverage || coverage.overall === "unassessed") reasons.push("This relationship has not been assessed.");
  else if (!coverage.overall_lock.locked) reasons.push("The saved overall judgement has not been confirmed by a human.");
  for (const finding of state.source_reviews ?? []) {
    if (finding.kind === "discrepancy" && finding.status === "pending" &&
      (finding.coverage_id ? finding.coverage_id === coverage?.id :
        (!finding.gap_id || finding.gap_id === gapId) && (!finding.tactic_id || finding.tactic_id === tacticId))) {
      reasons.push(`Pending source discrepancy (${finding.id}): ${finding.rationale}. Current confirmation is challenged; recorded verdict is retained.`);
    }
  }
  if (coverage?.stale) reasons.push(...(coverage.stale_reasons?.length ? coverage.stale_reasons : ["The recorded assessment is outdated; review it against the current question and tactic design."]));
  if (coverage?.needs_review) reasons.push(coverage.ownership_review_reason || "A sibling assessment changed; this relationship is marked for review independently. Acknowledgement does not reassess an outdated basis.");
  if (review.source_changed) reasons.push("Requirement sources changed since the saved basis review.");
  if (review.legacy_unsupported_full) reasons.push("Historical Full has no confirmed requirement basis and does not supply verified current Full.");
  if (!review.basis.confirmation.locked) reasons.push("The requirement basis has not been confirmed by a human.");
  reasons.push(...review.issues);
  return {
    gap_id: gapId, tactic_id: tacticId, expansion_id: expansionId ?? null, coverage_id: coverage?.id ?? null,
    overall: coverage?.overall ?? "unassessed", overall_rationale: coverage?.overall_rationale ?? "",
    assessment_origin: coverage?.assessment_origin ?? null, confirmation: coverage?.overall_lock ?? unlocked(),
    requirement_basis_version: review.version,
    design_version: assessmentDesignVersion(state, { tactic_id: tacticId, expansion_id: expansionId }),
    requirement_confirmation: review.basis.confirmation,
    stale: coverage?.stale ?? false, needs_review: coverage?.needs_review ?? false,
    source_changed: review.source_changed, full_eligible: review.full_eligible, review_reasons: [...new Set(reasons)],
    dimensions: COVERAGE_DIMENSIONS.map(dimension => {
      const assessment = coverage?.dimensions[dimension];
      const requirement = review.basis.dimensions[dimension];
      const verdict = assessment?.value ?? "unknown";
      const fit = requirement.applicability === "not_applicable" ? "not_applicable" :
        verdict === "yes" ? "documented_match" : verdict === "no" ? "known_mismatch" : verdict === "partial" ? "partial" : "unknown";
      return { dimension, requirement, documented_tactic: design[dimension]?.trim() || null,
        verdict, rationale: assessment?.rationale ?? "", confirmation: assessment?.lock ?? unlocked(), fit,
        unanswered: requirement.applicability === "undetermined" || (requirement.applicability === "required" && verdict !== "yes") ||
          (requirement.conflicts.length > 0 && !requirement.resolution.trim()),
      };
    }),
    contribution: {
      evidence_question: scope ? scope.evidence_question : tactic.evidence_question,
      description: scope ? scope.gap_coverage : tactic.description,
      status: expansion?.status ?? tactic.status,
      evidence_available: scope ? scope.evidence_available : tactic.evidence_available,
      counts_toward_addressing: coverage
        ? countingCoverages([coverage], state.tactics, state.expansions).length > 0
        : !expansion && tacticCountsTowardAddressing(tactic),
    },
  };
}

export type PlanGapCard = {
  relationship_versions?: Record<string, string>;
  gap_id: string;
  gap_name: string;
  statement: string;
  residual: string;
  gap_status: GapStatus;
  computed_status: MappedGapStatus | null;
  status_override: GapStatusOverride | null;
  residual_id: string | null;
  tactics: PlanTactic[];
  parent_gap_id: string | null;
};

/** The source that joined a validated gap, for its "New source added" note (KAN-74). */
function newSourceOf(state: IegpState, gap: EvidenceGap): ReviewGapCard["new_source"] {
  if (!gap.new_source_at) return null;
  const need = state.needs.find((row) => row.id === gap.new_source_need_id);
  const source = need ? state.sources.find((row) => row.id === need.source_id) : undefined;
  return { at: gap.new_source_at, statement: need?.statement ?? null, source_title: source?.title ?? null };
}

export type ReviewNeedSnippet = {
  id: string;
  statement: string;
  role: "primary" | "supporting";
  source_title: string | null;
};

export type ReviewGapCard = {
  resolution_version?: string;
  gap_id: string;
  gap_name: string;
  statement: string;
  domain: EvidenceDomain;
  tactics: PlanTactic[];
  computed_status: MappedGapStatus;
  gap_status: GapStatus;
  status_override: GapStatusOverride | null;
  human_validated: boolean;
  residual: ResidualGapSuggestion | null;
  parent_gap_id: string | null;
  history_count: number;
  need_count: number;
  needs: ReviewNeedSnippet[];
  needs_review: boolean;
  settings: string[];
  metadata: GapMetadata;
  number: number;
  /**
   * A source that joined after a person validated the gap or its priority (KAN-74):
   * when it arrived and what it said. Null once a person marks it reviewed.
   */
  new_source: { at: string; statement: string | null; source_title: string | null } | null;
  /** Gaps split from a shared question (KAN-75). */
  related: { gap_id: string; number: number; name: string }[];
};

export type OpenGapCard = {
  /** Pure parent-tactic previews scoped to this gap; optional for historical snapshots. */
  fit_previews?: Record<string, RelationshipFitModel>;
  relationship_versions?: Record<string, string>;
  gap_id: string;
  gap_name: string;
  statement: string;
  domain: EvidenceDomain;
  settings: string[];
  metadata: GapMetadata;
  number: number;
  gap_status: GapStatus;
  computed_status: MappedGapStatus;
  suggested_status: GapStatus;
  status_override: GapStatusOverride | null;
  counting_join_count: number;
  tactics: PlanTactic[];
  parent_gap_id: string | null;
  residual: ResidualGapSuggestion | null;
  /**
   * The gap's validated band on the Prioritize matrix (S8). Bands live in S8's
   * placements, not in IEGP state, so loaders that read them fill this in.
   */
  band: "high" | "medium" | "low" | "defer" | null;
};

export type ReviewTacticCard = {
  tactic_id: string;
  name: string;
  type: Tactic["type"];
  evidence_question: string;
  description: string;
};

const STATUS_ORDER: Record<TacticStatus, number> = {
  ongoing: 0,
  planned: 1,
  proposed: 2,
  completed: 3,
  cancelled: 4,
};

export function coverageDimensionValues(
  dimensions: Record<CoverageDimension, DimensionAssessment>,
): Record<CoverageDimension, DimensionValue> {
  const out = {} as Record<CoverageDimension, DimensionValue>;
  for (const dim of COVERAGE_DIMENSIONS) {
    out[dim] = dimensions[dim].value;
  }
  return out;
}

function asPlanTactic(
  tactic: Tactic,
  overall: OverallCoverage | null,
  stale: boolean,
  needs_review = false,
  dimensions: Record<CoverageDimension, DimensionValue> | null = null,
): PlanTactic {
  return {
    id: tactic.id,
    name: tactic.name,
    type: tactic.type,
    custom_type: tactic.custom_type ?? null,
    status: tactic.status,
    overall,
    stale,
    needs_review,
    counts_toward_addressing: tacticCountsTowardAddressing(tactic),
    dimensions,
  };
}

function childGapIds(state: IegpState): Set<string> {
  return new Set(
    state.gaps.map((gap) => gap.parent_gap_id).filter((id): id is string => Boolean(id)),
  );
}

function computedForGap(state: IegpState, gap: EvidenceGap, children: Set<string>): MappedGapStatus {
  return computeGapStatus(
    state.coverages.filter((c) => c.gap_id === gap.id),
    state.tactics,
    { hasAcceptedChild: children.has(gap.id), expansions: state.expansions },
  );
}

export function mappedTactics(state: IegpState, gapId: string): PlanTactic[] {
  const mapped: PlanTactic[] = [];
  for (const coverage of state.coverages.filter((c) => c.gap_id === gapId)) {
    const tactic = state.tactics.find((t) => t.id === coverage.tactic_id);
    if (!tactic) continue;
    const child = coverage.expansion_id ? state.expansions?.find(e => e.id === coverage.expansion_id) : undefined;
    if (coverage.expansion_id && (!child || child.tactic_id !== tactic.id || !child.gap_ids.includes(gapId))) continue;
    const row = asPlanTactic(
        tactic,
        coverage.overall,
        coverage.stale,
        coverage.needs_review,
        coverageDimensionValues(coverage.dimensions),
      );
    row.fit = relationshipFit(state, gapId, tactic.id, coverage.expansion_id);
    if (child) {
      row.expansion_id = child.id;
      row.name = child.scope.name;
      row.status = child.status;
      row.counts_toward_addressing = countingCoverages([coverage], state.tactics, state.expansions).length > 0;
    }
    mapped.push(row);
  }
  return mapped.sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name),
  );
}

export type TacticLibraryItem = {
  id: string;
  name: string;
  type: Tactic["type"];
  custom_type: Tactic["custom_type"];
  status: TacticStatus;
  gaps: { id: string; name: string }[];
};

export function buildTacticLibrary(state: IegpState): TacticLibraryItem[] {
  return state.tactics
    .filter((t) => t.status !== "cancelled" && t.review_status === "accepted")
    .map((t) => {
      const gapIds = [
        ...new Set(state.coverages.filter((c) => c.tactic_id === t.id).map((c) => c.gap_id)),
      ];
      const gaps = gapIds
        .map((id) => state.gaps.find((row) => row.id === id))
        .filter((row): row is NonNullable<typeof row> => Boolean(row))
        // Retired (split or rewritten), excluded and parked gaps are not counted.
        .filter(isLiveGap)
        .map((row) => ({ id: row.id, name: row.name }));
      return { id: t.id, name: t.name, type: t.type, custom_type: t.custom_type ?? null, status: t.status, gaps };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function buildPlanWorkspace(state: IegpState): {
  review: ReviewGapCard[];
  reviewTactics: ReviewTacticCard[];
  reviewResiduals: ResidualGapSuggestion[];
  openGaps: OpenGapCard[];
  addressed: PlanGapCard[];
  availableTactics: TacticLibraryItem[];
  residualGapSuggestions: ResidualGapSuggestion[];
} {
  const children = childGapIds(state);
  const reviewResiduals = persistedResidualGaps(state);
  const residualByParent = new Map(
    reviewResiduals.map((row) => [row.parent_gap_id, row] as const),
  );

  const review: ReviewGapCard[] = [];
  for (const gap of state.gaps.filter(isLiveGap)) {
    const shown = displayedGapStatus(gap);
    if (shown === "candidate") continue;
    const coverages = state.coverages.filter((c) => c.gap_id === gap.id);
    const linkedNeeds = needsForReviewCard(state, gap.id);
    review.push({
      resolution_version: gapResolutionVersion(state, gap.id),
      gap_id: gap.id,
      gap_name: gap.name,
      statement: gap.statement,
      domain: gap.domain,
      tactics: mappedTactics(state, gap.id),
      computed_status: computedForGap(state, gap, children),
      gap_status: shown,
      status_override: gap.status_override ?? null,
      human_validated: gap.human_validated,
      residual: residualByParent.get(gap.id) ?? null,
      parent_gap_id: gap.parent_gap_id,
      history_count: gapVersionsFor(state, gap.id).length,
      need_count: linkedNeeds.length,
      needs: linkedNeeds,
      needs_review: coverages.some((c) => c.needs_review),
      settings: gap.settings ?? [],
      metadata: gap.metadata,
      number: gap.number,
      new_source: newSourceOf(state, gap),
      related: (gap.related_gap_ids ?? [])
        .map((id) => state.gaps.find((row) => row.id === id))
        .filter((row): row is EvidenceGap => Boolean(row))
        .map((row) => ({ gap_id: row.id, number: row.number, name: row.name })),
    });
  }
  review.sort(compareReviewGapCards);

  const openGaps: OpenGapCard[] = [];
  for (const gap of state.gaps) {
    if (!isLiveGap(gap)) continue;
    const shown = displayedGapStatus(gap);
    if (shown !== "validated_open") continue;
    const coverages = state.coverages.filter((c) => c.gap_id === gap.id);
    const computed = computedForGap(state, gap, children);
    openGaps.push({
      relationship_versions: relationshipVersionsForGap(state, gap.id),
      gap_id: gap.id,
      gap_name: gap.name,
      statement: gap.statement,
      domain: gap.domain,
      settings: gap.settings ?? [],
      metadata: gap.metadata,
      number: gap.number,
      gap_status: shown,
      computed_status: computed,
      suggested_status: computed,
      status_override: gap.status_override ?? null,
      counting_join_count: countingCoverages(coverages, state.tactics, state.expansions).length,
      fit_previews: Object.fromEntries(state.tactics.map(tactic => [tactic.id, relationshipFit(state, gap.id, tactic.id)])),
      tactics: mappedTactics(state, gap.id),
      parent_gap_id: gap.parent_gap_id,
      residual: residualByParent.get(gap.id) ?? null,
      band: null,
    });
  }

  const reviewTactics: ReviewTacticCard[] = state.tactics
    .filter((t) => t.review_status === "candidate")
    .map((t) => ({
      tactic_id: t.id,
      name: t.name,
      type: t.type,
      evidence_question: t.evidence_question,
      description: t.description,
    }));

  const addressed: PlanGapCard[] = [];
  for (const gap of state.gaps) {
    if (!isLiveGap(gap)) continue;
    if (displayedGapStatus(gap) !== "validated_addressed") continue;
    const residual = state.residuals.find((r) => r.gap_id === gap.id);
    const computed = computedForGap(state, gap, children);
    addressed.push({
      relationship_versions: relationshipVersionsForGap(state, gap.id),
      gap_id: gap.id,
      gap_name: gap.name,
      statement: gap.statement,
      residual: residual?.statement ?? "No residual — this gap is addressed.",
      gap_status: "validated_addressed",
      computed_status: computed,
      status_override: gap.status_override ?? null,
      residual_id: residual?.id ?? null,
      tactics: mappedTactics(state, gap.id),
      parent_gap_id: gap.parent_gap_id,
    });
  }

  return {
    review,
    reviewTactics,
    reviewResiduals,
    openGaps,
    addressed,
    availableTactics: buildTacticLibrary(state),
    residualGapSuggestions: reviewResiduals,
  };
}

export const PLAN_PLACES = ["upload", "gaps", "plan", "tactics"] as const;
export type PlanPlace = (typeof PLAN_PLACES)[number];

export function isPlanPlace(value: string | undefined): value is PlanPlace {
  return Boolean(value && (PLAN_PLACES as readonly string[]).includes(value));
}

export function planGates(state: IegpState): {
  hasSources: boolean;
  gapsUnlocked: boolean;
  planUnlocked: boolean;
  tacticsUnlocked: boolean;
} {
  const hasSources = state.sources.length > 0;
  return {
    hasSources,
    gapsUnlocked: hasSources,
    planUnlocked: state.asset.wizard_complete || gapsReadyForPrioritize(state),
    tacticsUnlocked: Boolean(state.asset.tactics_unlocked),
  };
}

export function defaultPlanPlace(
  state: IegpState,
  workspace: Pick<ReturnType<typeof buildPlanWorkspace>, "review">,
): PlanPlace {
  if (state.asset.tactics_unlocked) return "tactics";
  if (state.asset.wizard_complete) return "plan";
  if (state.sources.length === 0) return "upload";
  if (workspace.review.length > 0) return "gaps";
  return "gaps";
}

export function planNavCounts(workspace: ReturnType<typeof buildPlanWorkspace>): {
  gaps: number;
  unvalidated: number;
} {
  return {
    gaps: workspace.review.length,
    unvalidated: workspace.review.filter(
      (g) => !g.human_validated || g.gap_status === "validated_partial",
    ).length,
  };
}

function needsForReviewCard(state: IegpState, gapId: string): ReviewNeedSnippet[] {
  const links = state.need_gap_links.filter((link) => link.gap_id === gapId);
  const out: ReviewNeedSnippet[] = [];
  for (const link of links) {
    const need = state.needs.find((row) => row.id === link.need_id);
    if (!need) continue;
    const source = state.sources.find((row) => row.id === need.source_id);
    out.push({
      id: need.id,
      statement: need.statement,
      role: link.role,
      source_title: source?.title ?? null,
    });
  }
  return out;
}

export function reviewGapSortRank(card: Pick<ReviewGapCard, "gap_status" | "human_validated" | "gap_name">): number {
  if (card.gap_status === "validated_partial") return 0;
  if (!card.human_validated) return 1;
  if (card.gap_status === "validated_open") return 2;
  if (card.gap_status === "validated_addressed") return 3;
  return 4;
}

export function compareReviewGapCards(
  a: Pick<ReviewGapCard, "gap_status" | "human_validated" | "gap_name">,
  b: Pick<ReviewGapCard, "gap_status" | "human_validated" | "gap_name">,
): number {
  return reviewGapSortRank(a) - reviewGapSortRank(b) || a.gap_name.localeCompare(b.gap_name);
}

export function sortReviewGapCards<T extends Pick<ReviewGapCard, "gap_status" | "human_validated" | "gap_name">>(
  cards: T[],
): T[] {
  return [...cards].sort(compareReviewGapCards);
}

export const REVIEW_GAP_FILTERS = [
  "all",
  "partial",
  "open",
  "addressed",
  "needs_validation",
  "needs_attention",
] as const;
export type ReviewGapFilter = (typeof REVIEW_GAP_FILTERS)[number];

type ReviewGapAssessment = Pick<ReviewGapCard, "gap_status" | "human_validated"> &
  Partial<Pick<ReviewGapCard, "needs_review" | "new_source" | "tactics">>;

/** Outstanding human work is independent of the evidence assessment. */
export function reviewGapTasks(card: ReviewGapAssessment): string[] {
  const tasks: string[] = [];
  if (card.gap_status === "validated_partial") tasks.push("Resolve partial gap");
  if (card.needs_review || card.tactics?.some((tactic) => tactic.needs_review)) tasks.push("Review tactic mappings");
  if (card.new_source) tasks.push("Review new source");
  if (!card.human_validated) tasks.push("Confirm status");
  return tasks;
}

export function filterReviewGapCards<T extends ReviewGapAssessment>(
  cards: T[],
  filter: ReviewGapFilter,
): T[] {
  if (filter === "needs_attention") return cards.filter((card) => reviewGapTasks(card).length > 0);
  if (filter === "partial") return cards.filter((c) => c.gap_status === "validated_partial");
  if (filter === "open") return cards.filter((c) => c.gap_status === "validated_open");
  if (filter === "addressed") return cards.filter((c) => c.gap_status === "validated_addressed");
  if (filter === "needs_validation") {
    return cards.filter((c) => !c.human_validated || c.gap_status === "validated_partial");
  }
  return cards;
}

export function reviewGapFilterCounts(cards: ReviewGapAssessment[]): Record<
  ReviewGapFilter,
  number
> {
  return {
    all: cards.length,
    needs_attention: filterReviewGapCards(cards, "needs_attention").length,
    partial: cards.filter((c) => c.gap_status === "validated_partial").length,
    open: cards.filter((c) => c.gap_status === "validated_open").length,
    addressed: cards.filter((c) => c.gap_status === "validated_addressed").length,
    needs_validation: cards.filter(
      (c) => !c.human_validated || c.gap_status === "validated_partial",
    ).length,
  };
}

export function liveGapsMappedToTactic(
  state: IegpState,
  tacticId: string,
  exceptGapId?: string,
): { id: string; name: string }[] {
  const live = new Set(state.gaps.filter(isLiveGap).map((g) => g.id));
  const ids = [
    ...new Set(
      state.coverages
        .filter((c) => c.tactic_id === tacticId && live.has(c.gap_id) && c.gap_id !== exceptGapId)
        .map((c) => c.gap_id),
    ),
  ];
  return ids
    .map((id) => state.gaps.find((g) => g.id === id))
    .filter((g): g is NonNullable<typeof g> => Boolean(g))
    .map((g) => ({ id: g.id, name: g.name }));
}

/**
 * Every setting tag in use on live gaps, plus the treatment settings named in
 * setup (when the asset is given), first spelling wins, sorted for pickers.
 */
export function settingOptions(state: Pick<IegpState, "gaps"> & Partial<Pick<IegpState, "asset">>): string[] {
  const seen = new Map<string, string>();
  if (state.asset) {
    for (const tag of plannedSettings({ asset: state.asset })) {
      if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
    }
  }
  for (const gap of state.gaps) {
    if (!isLiveGap(gap)) continue;
    for (const tag of gap.settings ?? []) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) seen.set(key, tag);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** Whether a gap is in a Prioritize scope: a setting tag, or "all". */
export function gapInSetting(gap: Pick<EvidenceGap, "settings">, scope: string): boolean {
  if (scope === "all") return true;
  const key = scope.toLowerCase();
  return (gap.settings ?? []).some((tag) => tag.toLowerCase() === key);
}
