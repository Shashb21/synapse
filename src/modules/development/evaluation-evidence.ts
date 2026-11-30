/** Project frozen domain evidence into the blind grader's request. */
import { z } from 'zod';
import { COVERAGE_DIMENSIONS } from '@/lib/iegp/enums';
import { judgementReferenceSchema } from '@/lib/iegp/judgement-references';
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

/** Keep source passages, allowable answer fields and the domain records needed to interpret mapping IDs. */
export function blindEvaluationEvidence(manifest: EvaluationManifest, useRubric: boolean, useReference: boolean) {
  const { section, output } = manifest;
  const includeSubjects = section === 'matching_coverage' || section === 'partial_splitting';
  return {
    section, criteria: useRubric ? manifest.criteria : [],
    sources: manifest.sources.map(source => ({ id: source.id, ...sourceBlocks.parse(source.parsed) })),
    output_items: evaluationOutputItems(manifest).map(item => ({ id: item.id, answer: schemas[section].parse(item.answer) })),
    subjects: includeSubjects ? {
      gaps: output.local_state.gaps.map(({ id, name, statement, domain }) => ({ id, name, statement, domain })),
      tactics: output.local_state.tactics.map(({ id, name, evidence_question, type, status }) => ({ id, name, evidence_question, type, status })),
    } : {},
    reference_items: useReference ? manifest.reference_items : [],
  };
}
