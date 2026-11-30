/** Admit explicitly selected, immutable downstream production facts from an owner's bound workspace. */
import { z } from 'zod';
import { countingCoverages, gapEligibleForMapping, tacticEligibleForMapping } from '@/lib/iegp/engine';
import type { IegpState } from '@/lib/iegp/types';
import { originatingSnapshot, evidenceHash } from '@/modules/kernel/decision-replay';
import { withAdminWorkspace } from '@/modules/workspaces/admin-context';
import { kgMappingModule } from '@/modules/stages/s4-kg-mapping/module';
import { partialSplitModule } from '@/modules/stages/s6-partial-split/module';
import { DevelopmentError, type DevelopmentDocument } from './schema';
import { SECTION_STAGES } from './execution-schema';
import { developmentModuleIdentity } from './stage-execution';

export type ReviewedSection = 'matching_coverage' | 'partial_splitting';
export type ReviewedReplay = { run_id: string; workspace_id: string; identity: string; input: Record<string, unknown>; state: IegpState };
function blocked(reason: string): never { throw new DevelopmentError(409, 'reviewed_replay_unavailable', reason); }
const envelope = z.object({
  version: z.literal(1), execution: z.literal('routed'), workspace_id: z.string(), run_id: z.string(),
  stage: z.string(), module_id: z.string(), module_version: z.string(),
  input: z.record(z.string(), z.unknown()), facts: z.object({ state: z.record(z.string(), z.unknown()) }), examples: z.array(z.unknown()),
});

/** Require frozen reviewed subjects, matching source passages, active module and replayable stage input. */
export function validateReviewedReplay(raw: unknown, workspace: string, section: ReviewedSection, runId: string, sources: DevelopmentDocument[]): ReviewedReplay {
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) return blocked('Select a complete routed production snapshot for this stage.');
  const snap = parsed.data, implementation = developmentModuleIdentity(section);
  if (snap.run_id !== runId || snap.workspace_id !== workspace || snap.stage !== SECTION_STAGES[section] ||
      snap.module_id !== implementation.id || snap.module_version !== implementation.version) return blocked('The originating workspace, stage or module differs.');
  if (snap.examples.length) return blocked('This snapshot used worked examples which Development cannot replay.');
  const state = snap.facts.state as IegpState;
  if (!['sources','blocks','gaps','tactics','needs','need_gap_links','coverages','expansions'].every(key => Array.isArray(snap.facts.state[key]))) return blocked('The production snapshot lacks required plan records.');
  if (!sources.length || sources.some(doc => doc.origin !== 'workspace' || doc.source_workspace_id !== workspace || !doc.source_record_id)) return blocked('Import the workspace source files again to capture their original source identities.');
  const recordIds = new Set(sources.map(doc => doc.source_record_id));
  if (recordIds.size !== sources.length || state.sources.length !== recordIds.size || state.sources.some(source => !recordIds.has(source.id)) || state.blocks.some(block => !recordIds.has(block.source_id))) return blocked('The selected source files differ from the originating snapshot.');
  const blocks = z.object({ blocks: z.array(z.object({ id: z.string(), text: z.string(), heading: z.string().nullish(), location: z.string().nullish() })).min(1) });
  for (const doc of sources) {
    const frozen = blocks.safeParse(doc.parsed);
    const project = (rows: z.infer<typeof blocks>['blocks']) => rows.map(row => [row.id, row.text, row.heading ?? '', row.location ?? '']).sort(([a],[b]) => a.localeCompare(b));
    if (!frozen.success || evidenceHash(project(frozen.data.blocks)) !== evidenceHash(project(state.blocks.filter(block => block.source_id === doc.source_record_id)))) return blocked('Source block identities or content differ from the originating snapshot.');
  }
  const input = section === 'matching_coverage' ? kgMappingModule.inputSchema.safeParse(snap.input) : partialSplitModule.inputSchema.safeParse(snap.input);
  if (!input.success || snap.input.apply) return blocked('The originating stage input cannot be replayed read-only.');
  if (section === 'matching_coverage') {
    const selection = kgMappingModule.inputSchema.parse(input.data);
    if (!state.gaps.some(g => !g.retired && gapEligibleForMapping(g.status) && (!selection.gap_ids?.length || selection.gap_ids.includes(g.id))) ||
        !state.tactics.some(t => tacticEligibleForMapping(t) && (!selection.tactic_ids?.length || selection.tactic_ids.includes(t.id))))
      return blocked('The selected snapshot has no eligible reviewed gaps or tactics.');
  } else {
    const id = partialSplitModule.inputSchema.parse(input.data).gap_id;
    const gap = state.gaps.find(g => g.id === id);
    const coverages = state.coverages.filter(c => c.gap_id === id);
    if (gap?.status !== 'validated_partial' || gap.retired || !coverages.length || coverages.some(c =>
        !c.human_adopted || c.stale || c.needs_review || !state.tactics.some(t => t.id === c.tactic_id && tacticEligibleForMapping(t))) ||
        !countingCoverages(coverages, state.tactics, state.expansions).length) return blocked('The split needs a reviewed partial gap, accepted tactics, and current human-adopted coverage.');
  }
  return { run_id: runId, workspace_id: workspace, identity: evidenceHash({ workspace, section, state, input: input.data }), input: input.data, state };
}

/** Read only the owner-selected run in the bound workspace; never reconstruct missing historical facts. */
export async function freezeReviewedReplay(workspace: string | null, section: ReviewedSection, runId: string, sources: DevelopmentDocument[]) {
  if (!workspace) return blocked('Reviewed replay requires an experiment bound to the source workspace.');
  return withAdminWorkspace(async () => validateReviewedReplay(await originatingSnapshot(runId, workspace, SECTION_STAGES[section]), workspace, section, runId, sources), workspace);
}
