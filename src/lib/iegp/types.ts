import type { SourceContext } from "@/lib/ingest/source-citation";
import type { CustomTacticType } from "./custom-tactic-type";
import type {
  ActorFunction,
  CoverageDimension,
  DimensionValue,
  EvidenceDomain,
  ExclusionReason,
  GapStatus,
  MappedGapStatus,
  NeedStatus,
  OverallCoverage,
  SourceType,
  ResidualReviewStatus,
  TacticReviewStatus,
  TacticStatus,
  TacticType,
} from "./enums";

export type Actor = {
  name: string;
  function: ActorFunction;
};

export type Lock = {
  locked: boolean;
  actor_name: string | null;
  actor_function: ActorFunction | null;
  locked_at: string | null;
  note: string | null;
};

export type DimensionAssessment = {
  value: DimensionValue;
  rationale: string;
  lock: Lock;
};

export type Asset = {
  id: string;
  name: string;
  inn: string;
  indication: string;
  geography: string;
  wizard_complete: boolean;
  tactics_unlocked: boolean;
  /** Product setup wizard (asset questionnaire + journey) finished. */
  setup_complete: boolean;
  planning_context: unknown;
};

export type StrategicObjective = {
  id: string;
  name: string;
  description: string;
  lifecycle_stage: string;
  indication: string;
  geography: string;
  strategic_importance: number;
  key_decision: string;
  decision_date: string;
  /** Separate shared evidence deadline; absent on older records, never inferred. */
  evidence_needed_by?: string | null;
  owner: string;
};

export type SourceDocument = {
  id: string;
  filename: string;
  title: string;
  source_type: SourceType;
  stakeholder_function: ActorFunction;
  ingested_at: string;
  full_text: string;
};

export type SourceBlock = {
  id: string;
  source_id: string;
  heading: string;
  text: string;
  location: string;
};

export type EvidenceNeed = {
  id: string;
  statement: string;
  domain: EvidenceDomain;
  stakeholder: ActorFunction;
  objective_id: string;
  decision_supported: string;
  geography: string;
  population: string;
  intervention: string;
  comparator: string;
  outcome: string;
  timing: string;
  source_id: string;
  source_quote: string;
  /** Original cited text retained when an unquoted block is split or merged. */
  source_basis_text?: string | null;
  /** Null until a model or a human scores it. */
  confidence: number | null;
  status: NeedStatus;
  status_lock: Lock;
  /** Provenance (KAN-97): the S2 run and candidate row the need came from, and its source block. */
  run_id?: string | null;
  candidate_row_id?: string | null;
  block_id?: string | null;
  source_context?: SourceContext | null;
  /** Verified occurrences of an older quote whose original block is ambiguous. */
  observed_block_ids?: string[] | null;
};

export type GapStatusOverride = {
  status: MappedGapStatus;
  from: GapStatus;
  to: MappedGapStatus;
  reason: string;
  actor_name: string;
  actor_function: ActorFunction;
  at: string;
  stale: boolean;
};

/** A requirement keeps the original linked evidence and the human's applicability decision. */
export type RequirementSource = {
  kind: "gap" | "need";
  gap_id: string;
  need_id?: string;
  source_id?: string;
  block_id?: string | null;
  quote: string;
  value: string;
};

export type RequirementDimension = {
  applicability: "required" | "not_applicable" | "undetermined";
  requirement: string;
  rationale: string;
  sources: RequirementSource[];
  /** Distinct sourced values remain visible even after a human resolves the disagreement. */
  conflicts: string[];
  resolution: string;
};

/** A whole-basis review; individual requirement fields need no separate approval. */
export type RequirementBasis = {
  version: string;
  source_version: string;
  origin: "human" | "ai" | "extraction";
  dimensions: Record<CoverageDimension, RequirementDimension>;
  confirmation: Lock;
  rationale: string;
  history: Omit<RequirementBasis, "history">[];
};

export type EvidenceGap = {
  requirement_basis?: RequirementBasis | null;
  id: string;
  name: string;
  statement: string;
  domain: EvidenceDomain;
  objective_id: string;
  /** Initiating context-edit event; null until this gap first changes context. */
  priority_context_version?: string | null;
  status: GapStatus;
  exclusion_reason: ExclusionReason | null;
  exclusion_note: string | null;
  status_lock: Lock;
  parent_gap_id: string | null;
  /** Engine-computed Open / Partial / Addressed. Null for candidate or excluded. */
  computed_status: MappedGapStatus | null;
  /** Human override. Wins until cleared or marked stale on ingest/coverage refresh. */
  status_override: GapStatusOverride | null;
  retired: boolean;
  human_validated: boolean;
  /** Set aside by a human as not a real gap. Excludes from Prioritize and Tactics until unparked. */
  parked_at: string | null;
  parked_reason: string | null;
  /**
   * Treatment settings the gap belongs to (e.g. "1L", "Perioperative"). Free
   * tags a human adds; a gap can carry several. Prioritize scopes on them.
   */
  settings: string[];
  /** The design's gap metadata (KAN-49): who it affects, where, and notes. Written by a person. */
  metadata: GapMetadata;
  /** The gap's number as people read it (001, 002…); the id stays the key (KAN-56). */
  number: number;
  /**
   * Set when a new source joined the gap after a person had validated it or its
   * priority (KAN-74); cleared when a person marks it reviewed.
   */
  new_source_at?: string | null;
  /** The need that joined, for the "New source added" note. */
  new_source_need_id?: string | null;
  /** Gaps split from a shared question (KAN-75): each side lists the other. */
  related_gap_ids?: string[];
  /**
   * Who confirmed the gap (KAN-97): validated it, or made it by a split or rewrite.
   * Written once per confirmation; later edits do not overwrite it. Null when not confirmed.
   */
  validated_by?: GapConfirmer | null;
  validated_at?: string | null;
  validation_rationale?: string | null;
  /** The gap an accepted S2 split suggestion took this one from (not a parent: both stay live). */
  origin_gap_id?: string | null;
};

/** The person who confirmed a gap, as the session knew them. */
export type GapConfirmer = {
  principal: string;
  name: string;
  function: ActorFunction;
  role: string | null;
};

export type GapSuggestionStatus = "pending" | "merged" | "split" | "rejected";

/** A source sentence waiting on a suggestion: it follows the suggestion's outcome. */
export type NeedProvenance = {
  run_id?: string | null;
  candidate_row_id?: string | null;
  block_id?: string | null;
  source_context?: SourceContext | null;
  /** Current extraction can require a live citation even when no block was unique at proposal time. */
  requires_current_citation?: boolean;
};
export type GapSuggestionSource = {
  block_id?: string | null;
  source_id: string;
  statement: string;
  source_quote: string;
  source_context?: SourceContext | null;
  domain?: EvidenceDomain;
  provenance?: NeedProvenance;
};

/**
 * A candidate gap the S2 judge found to overlap an existing gap (KAN-74): part of
 * its question is the gap's, part is new. Nothing changes until a person accepts
 * the merged wording, accepts the split, or rejects it (KAN-75).
 */
export type GapSuggestion = {
  id: string;
  gap_id: string;
  run_id: string;
  /** The S2 candidate row (gap_candidates), so a rejected one can be promoted later. */
  candidate_row_id: string | null;
  block_id?: string | null;
  requires_current_citation?: boolean;
  source_id: string;
  name: string;
  statement: string;
  domain: EvidenceDomain;
  source_quote: string;
  source_context?: SourceContext | null;
  shared_part: string;
  new_part: string;
  merged_name: string;
  merged_statement: string;
  split_name: string;
  split_statement: string;
  /** Repeats of the same candidate from other sources in the same run. */
  extra_sources: GapSuggestionSource[];
  status: GapSuggestionStatus;
  /** The gap a split created. */
  result_gap_id: string | null;
  decided_by: string | null;
  rationale: string | null;
  created_at: string;
  decided_at: string | null;
};

export type GapMetadata = {
  /** Impacted stakeholders as tags: payers, HTA bodies, KOLs, patients… */
  stakeholders: string[];
  geography: string;
  /** How the gap differs by country or region. */
  regional_nuances: string;
  notes: string;
};

/** "merge": an overlap merged into the gap kept its id; the version holds the wording before (KAN-90). */
export type GapVersionEvent = "split" | "rewrite" | "merge";

export type GapVersion = {
  id: string;
  live_gap_id: string;
  retired_gap_id: string;
  name: string;
  statement: string;
  status: GapStatus;
  domain: EvidenceDomain;
  event: GapVersionEvent;
  at: string;
  actor_name: string;
  actor_function: ActorFunction;
  /** What else the gap held when this version was taken (KAN-97). Null on older rows. */
  snapshot?: GapVersionSnapshot | null;
};

/**
 * The rest of a gap at the moment a version was taken (KAN-97): its settings,
 * metadata, objective, override and confirmation, plus what a split or rewrite
 * did not carry to a successor (the priority it had, coverages left behind).
 */
export type GapVersionSnapshot = {
  settings: string[];
  metadata: GapMetadata;
  objective_id: string;
  status_override: GapStatusOverride | null;
  human_validated: boolean;
  validated_by: GapConfirmer | null;
  validated_at: string | null;
  validation_rationale: string | null;
  new_source_at: string | null;
  related_gap_ids: string[];
  /** Model claims kept with their originating run after the reviewer applies a split. */
  split_proposal?: { run_id: string; uncovered_dimensions: string[] };
  /** The S8 placement it held, before it moved to a successor or was closed. */
  priority?: Record<string, unknown> | null;
  /** Coverages the split or rewrite did not select: they stay on the retired gap. */
  coverages_left_behind?: { id: string; tactic_id: string; expansion_id: string | null; overall: string }[];
  /** Where each kind of linked record went. */
  carried?: Record<string, string[]>;
};

export type NeedGapLink = {
  need_id: string;
  gap_id: string;
  role: "primary" | "supporting";
};

/**
 * A workshop-day organizational grouping of gaps (e.g. one per breakout theme).
 * Not a locked evidence object — deleting one only ungroups its gaps, so there
 * is no version history or audit ceremony around it beyond a plain audit line.
 */
export type BreakoutGroup = {
  id: string;
  name: string;
  note: string | null;
  created_at: string;
  actor_name: string;
  actor_function: ActorFunction;
};

export type BreakoutGroupGap = {
  group_id: string;
  gap_id: string;
};

export type Tactic = {
  id: string;
  name: string;
  type: TacticType;
  description: string;
  evidence_question: string;
  population: string;
  intervention: string;
  comparator: string;
  outcomes: string;
  geography: string;
  data_source: string;
  study_design: string;
  lifecycle_stage: string;
  status: TacticStatus;
  review_status: TacticReviewStatus;
  start_date: string | null;
  evidence_available: string | null;
  owner: string;
  function: ActorFunction;
  budget: string | null;
  intended_use: string;
  lock: Lock;
  /** The source sentence S3 extracted this tactic from. Empty for hand-created tactics. */
  source_quote?: string;
  block_id?: string | null;
  source_context?: SourceContext | null;
  /** A person's own type name and colour, shown over the standard type (KAN-51). */
  custom_type?: CustomTacticType | null;
};

/** Added study scope, kept separate from the parent's locked evidence question. */
export type ExpansionScope = {
  /** Recorded child design; absent on historical/source scopes that never supplied it. */
  type?: TacticType;
  comparator?: string;
  data_source?: string;
  name: string;
  evidence_question: string;
  population: string;
  outcomes: string;
  geography: string;
  data_cut: string;
  analysis: string;
  instrument: string;
  study_design: string;
  gap_coverage: string;
  cost_effort: string;
  timing: string;
  feasibility_risks: string;
  post_hoc: boolean;
  prospective_enrolment: boolean;
  protocol_amendment: boolean;
  start_date: string | null;
  evidence_available: string | null;
};

export type ExpansionHistoryEntry = {
  action: "accept" | "status" | "inherit";
  source_gap_id?: string;
  target_gap_id?: string;
  source_coverage_id?: string;
  at: string;
  actor: Actor;
  rationale: string;
  status: TacticStatus;
  version: string;
};

/** An accepted added scope with an independent lifecycle and append-only history. */
export type TacticExpansion = {
  id: string;
  tactic_id: string;
  gap_ids: string[];
  scope: ExpansionScope;
  status: TacticStatus;
  proposal_id: string;
  version: string;
  history: ExpansionHistoryEntry[];
  created_at: string;
  updated_at: string;
  actor: Actor;
};

/** Previous judgements remain available after invalidation and explicit reassessment. */
export type AssessmentHistoryEntry = {
  action: "invalidate" | "reassess";
  at: string;
  reason: string;
  basis: { requirements: string; design: string };
  overall: OverallCoverage;
  overall_lock: Lock;
  overall_rationale: string;
  dimensions: Record<CoverageDimension, DimensionAssessment>;
  confirmed_requirement_basis: RequirementBasis | null;
};

export type GapTacticCoverage = {
  /** Creation ownership is recorded only by the inserting workflow, never inferred. */
  creation_run_id?: string | null;
  /** Durable retention of the exact relationship explicitly saved or reviewed by a person. */
  human_adopted?: boolean;
  ownership_review_reason?: string | null;
  assessed_basis?: { requirements: string; design: string } | null;
  stale_reasons?: string[];
  assessment_history?: AssessmentHistoryEntry[];
  /** Author of the current overall judgement, not the reviewer or relationship creator. Null for unrecorded history. */
  assessment_origin?: "human" | "ai" | "workflow" | null;
  /** Exact reviewed basis supporting an explicit overall confirmation; absent on historical rows. */
  confirmed_requirement_basis?: RequirementBasis | null;
  review_version?: string | null;
  id: string;
  /** Null/absent means original parent scope; otherwise this assessment is child-only. */
  expansion_id?: string | null;
  gap_id: string;
  tactic_id: string;
  dimensions: Record<CoverageDimension, DimensionAssessment>;
  overall: OverallCoverage;
  overall_rationale: string;
  overall_lock: Lock;
  /** The relationship’s own requirement/design basis changed after its judgement. */
  stale: boolean;
  /** Sibling coverage flagged after a dimension/overall change on another live gap for the same tactic. Values are not copied. */
  needs_review: boolean;
};

export type ResidualNeed = {
  id: string;
  gap_id: string;
  statement: string;
  domain: EvidenceDomain;
  draft_rationale: string;
  review_status: ResidualReviewStatus;
  created_gap_id: string | null;
  lock: Lock;
};

export type AuditEvent = {
  id: string;
  at: string;
  actor_name: string;
  actor_function: ActorFunction;
  entity_type: string;
  entity_id: string;
  action: string;
  detail: string;
};

export type GoldNeed = {
  id: string;
  statement: string;
  source_id: string;
  must_find: boolean;
};

export type GoldCoverage = {
  id: string;
  gap_id: string;
  tactic_id: string;
  overall: OverallCoverage;
};

export type MappingSuggestionRecord = {
  gap_id: string;
  tactic_id: string;
  status: "accepted" | "rejected";
  lock: Lock;
};

export type ResidualGapSuggestionRecord = {
  parent_gap_id: string;
  statement: string;
  reasons: string[];
  status: "candidate" | "accepted" | "rejected";
  lock: Lock;
};

/** Saved citation and review decision, independent of coverage freshness and verdicts. */
export type SourceReview = {
  id: string; version: string; kind: "support" | "discrepancy"; origin: "human" | "ai";
  source_id: string; block_id: string; passage: string; source_title: string; source_location: string;
  gap_id: string | null; tactic_id: string | null; coverage_id: string | null;
  rationale: string; status: "linked" | "pending" | "dismissed" | "accepted";
  created_at: string; created_by: { name: string; function: ActorFunction };
  history: { decision: "dismiss" | "accept"; rationale: string; at: string; actor: { name: string; function: ActorFunction };
    correction?: { target: "gap" | "tactic"; field: string; before: string; value: string } }[];
};

export type IegpState = {
  source_comparisons?: import("../ingest/comparison-types").SourceComparison[];
  source_reviews?: SourceReview[];
  asset: Asset;
  objectives: StrategicObjective[];
  sources: SourceDocument[];
  blocks: SourceBlock[];
  needs: EvidenceNeed[];
  gaps: EvidenceGap[];
  need_gap_links: NeedGapLink[];
  tactics: Tactic[];
  expansions: TacticExpansion[];
  coverages: GapTacticCoverage[];
  mapping_suggestions: MappingSuggestionRecord[];
  residual_gap_suggestions: ResidualGapSuggestionRecord[];
  residuals: ResidualNeed[];
  audit: AuditEvent[];
  gold_needs: GoldNeed[];
  gold_coverages: GoldCoverage[];
  gap_versions: GapVersion[];
  breakout_groups: BreakoutGroup[];
  breakout_group_gaps: BreakoutGroupGap[];
  gap_suggestions: GapSuggestion[];
};

/** Source-owned overlap proposal; model baseline and human edits are retained separately. */
export type TacticSuggestion = {
  id: string; version: string; run_id: string; document_id: string; source_id: string; source_quote: string;
  finding_key?: string;
  block_id?: string | null;
  source_context?: SourceContext | null;
  target_tactic_id: string; expected_tactic_version: string; reviewed_parent: Tactic;
  shared_scope: string; new_scope: string; expansion: ExpansionScope; original_expansion: ExpansionScope;
  separate: SeparateTacticOption; original_separate: SeparateTacticOption; gap_id: string | null;
  status: "pending" | "expanded" | "separate" | "rejected";
  result_expansion_id: string | null; result_tactic_id: string | null;
  history: {action: "edit" | "expand" | "separate" | "reject"; actor: Actor; rationale: string; at: string; expansion: ExpansionScope; separate: SeparateTacticOption; gap_id: string | null}[];
  created_at: string; updated_at: string;
};
/** The source, rather than the model's preference, supplies the activity lifecycle. */
export type SeparateTacticOption = {name: string; type: TacticType; status: TacticStatus; evidence_question: string};
