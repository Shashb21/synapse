/** Freeze the current production stage settings independently of owner experiment overrides. */
import { routeConfigs, resolveRoute } from '@/modules/kernel/routing';
import { activeRevisionPointer, getPromptRevision } from '@/modules/kernel/prompt-revisions';
import { activeModule } from '@/modules/kernel/registry';
import { findProvider } from '@/modules/llm/provider';
import { withAdminWorkspace } from '@/modules/workspaces/admin-context';
import { SECTION_STAGES, EXECUTION_ROLES, type ExecutionConfig } from './execution-schema';
import { developmentModuleIdentity, type SectionPromptIdentity } from './stage-execution';
import { DevelopmentError, sectionSchema, type DevelopmentSection } from './schema';
import { freezeRoutes, type FrozenRoutes } from './routes';

export type SettingsSource = 'production' | 'experimental';

/** Resolve approved instructions only inside the experiment's permanently bound workspace. */
export async function productionPrompts(workspaceId: string | null) {
  const prompts = {} as Record<DevelopmentSection, SectionPromptIdentity>;
  for (const section of sectionSchema.options) prompts[section] = { id: 'v1.0-baseline', instruction: '' };
  if (workspaceId) await withAdminWorkspace(async () => {
    for (const section of sectionSchema.options) {
      const { revision_id } = await activeRevisionPointer(workspaceId, SECTION_STAGES[section]);
      if (!revision_id) continue;
      const revision = await getPromptRevision(revision_id, workspaceId);
      if (!revision || revision.stage !== SECTION_STAGES[section]) throw new DevelopmentError(409, 'prompt_unavailable', 'The active stage instruction cannot be verified for this workspace.');
      prompts[section] = { id: revision.id, instruction: revision.instruction_text };
    }
  }, workspaceId);
  return prompts;
}

/** Record production configuration alongside the actually selected route for each active role. */
export async function freezeGenerationSettings(input: ExecutionConfig, sections: DevelopmentSection[], source: SettingsSource) {
  const config = structuredClone(input);
  const saved = await routeConfigs();
  const production = {} as ExecutionConfig['stages'];
  const routes = {} as FrozenRoutes;
  for (const section of sectionSchema.options) {
    const stage = SECTION_STAGES[section];
    const row = saved.find(item => item.stage === stage)!;
    const route = { provider_id: row.provider_id, model: row.model, ...row.params, fallbacks: row.fallbacks };
    production[section] = { route, overrides: {} };
    if (source !== 'production') continue;
    config.stages[section] = production[section];
    if (!sections.includes(section)) continue;
    const active = (await activeModule(stage)).manifest;
    const implementation = developmentModuleIdentity(section);
    if (active.id !== implementation.id || active.version !== implementation.version)
      throw new DevelopmentError(409, 'module_mismatch', 'The active production stage is incompatible with this Development adapter.');
    const actual = await resolveRoute(stage, row);
    const frozen = { requested: route, actual, actual_temperature: findProvider(actual.provider_id)?.sendsTemperature?.(actual.model) === false ? null : actual.params.temperature };
    routes[section] = Object.fromEntries(EXECUTION_ROLES.filter(role => config.mode !== 'single_pass' || role === 'proposer').map(role => [role, frozen]));
  }
  return { config, production, routes: source === 'production' ? routes : freezeRoutes(config, sections) };
}
