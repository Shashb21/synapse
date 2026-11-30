/** Project frozen domain evidence into the blind grader's request. */
import { z } from 'zod';
import { COVERAGE_DIMENSIONS } from '@/lib/iegp/enums';
import { expansionScopeSchema } from '@/lib/iegp/tactic-expansions';
import { judgementReferenceSchema, suppliedJudgementRecords } from '@/lib/iegp/judgement-references';
import { partialSplitEvidence } from '@/modules/stages/s6-partial-split/module';
import type { EvaluationManifest } from './evaluation-store';
import { evaluationOutputItems } from './evaluation-scoring';

const sourceBlocks = z.object({ blocks: z.array(z.object({ id: z.string(), text: z.string() })) });
const extraction = z.object({
  name: z.string(), document_id: z.string(), source_quote: z.string(), block_id: z.string().nullable().optional(),
});
const gap = extraction.extend({ statement: z.string(), domain: z.string() });
const tactic = extraction.extend({ type: z.string(), evidence_question: z.string(), status: z.string() });
const mapping = z.object({
  gap_id: z.string(), gap_name: z.string(), mapping_status: z.string(),
  mappings: z.array(z.object({
    tactic_id: z.string(), tactic_name: z.string(), coverage: z.string(), rationale: z.string(),
    dimensions: z.partialRecord(z.enum(COVERAGE_DIMENSIONS), z.string()).nullable(),
    references: z.array(judgementReferenceSchema).optional(),
  })),
});
const split = z.object({
  parent_gap_id: z.string(), addressed_name: z.string(), addressed_statement: z.string(),
  open_name: z.string(), open_statement: z.string(), addressed_tactic_ids: z.array(z.string()),
  uncovered_dimensions: z.array(z.string()),
});
const schemas = { gap_extraction: gap, tactic_extraction: tactic, matching_coverage: mapping, partial_splitting: split };

/** Historical snapshots may include fields outside the public scope contract. */
function allowedScope(scope: object) {
  return Object.fromEntries(Object.entries(scope).filter(([key]) => Object.hasOwn(expansionScopeSchema.shape, key)));
}

/** Keep source passages, allowable answer fields and the domain records needed to interpret mapping IDs. */
export function blindEvaluationEvidence(manifest: Pick<EvaluationManifest, 'section' | 'output' | 'sources' | 'criteria' | 'reference_items'>, useRubric: boolean, useReference: boolean) {
  const { section, output } = manifest;
  const items = evaluationOutputItems(manifest).map(item => ({ id: item.id, answer: schemas[section].parse(item.answer) }));
  const gapIds = new Set<string>(), tacticIds = new Set<string>();
  for (const { answer } of items) {
    if ('mappings' in answer) {
      gapIds.add(answer.gap_id);
      for (const target of answer.mappings) tacticIds.add(target.tactic_id);
    } else if ('addressed_tactic_ids' in answer) {
      gapIds.add(answer.parent_gap_id);
      for (const id of answer.addressed_tactic_ids) tacticIds.add(id);
    }
  }
  const state = output.local_state;
  const gaps = state.gaps.filter(gap => gapIds.has(gap.id));
  // Isolated S6 runs receive only assessed, relevant coverage from the generated prerequisite.
  const splitState = section === 'partial_splitting' && output.prerequisite_ids.matching_coverage
    ? { ...state, coverages: state.coverages.filter(row => row.overall !== 'not_relevant' && row.overall !== 'unassessed') } : state;
  const splitEvidence = section === 'partial_splitting' ? gaps.map(gap => {
    const facts = partialSplitEvidence(splitState, gap);
    return { ...facts, mapped_tactics: facts.mapped_tactics.map(tactic => ({
      ...tactic, expansion_scope: tactic.expansion_scope ? allowedScope(tactic.expansion_scope) : null,
    })) };
  }) : undefined;
  const expansions = (state.expansions ?? []).filter(child => tacticIds.has(child.id)).map(child => {
    tacticIds.add(child.tactic_id);
    return { id: child.id, parent_tactic_id: child.tactic_id, status: child.status,
      scope: allowedScope(child.scope) };
  });
  const includeSubjects = section === 'matching_coverage' || section === 'partial_splitting';
  return {
    section, criteria: useRubric ? manifest.criteria : [],
    sources: manifest.sources.map(source => ({ id: source.id, ...(source.source_record_id ? { source_record_id: source.source_record_id } : {}), ...sourceBlocks.parse(source.parsed) })),
    output_items: items,
    subjects: includeSubjects ? {
      expansions, ...(splitEvidence ? { split_evidence: splitEvidence } : {}),
      supporting_records: suppliedJudgementRecords(state, [...gapIds]).map(({ entity_type, entity_id, title, excerpt }) => ({ entity_type, entity_id, title, excerpt })),
      gaps: gaps.map(({ id, name, statement, domain }) => ({ id, name, statement, domain })),
      tactics: state.tactics.filter(tactic => tacticIds.has(tactic.id)).map(({
        id, name, evidence_question, type, status, population, intervention, comparator,
        outcomes, geography, data_source, study_design,
      }) => ({
        id, name, evidence_question, type, status, population, intervention, comparator,
        outcomes, geography, data_source, study_design,
      })),
    } : {},
    reference_items: useReference ? manifest.reference_items : [],
  };
}
