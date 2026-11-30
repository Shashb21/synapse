/** Source classification guidance shared by extraction proposers, revisers and critics. */
import type { EvidenceDomain, TacticType } from "@/lib/iegp/enums";

const domains: Record<EvidenceDomain, string> = {
  efficacy: "Benefit under controlled study conditions",
  safety: "Harms and tolerability",
  comparative_effectiveness: "Differences in outcomes between treatment alternatives",
  disease_burden: "Consequences of the disease for affected people or society",
  epidemiology: "Frequency and distribution of disease",
  natural_history: "Disease progression over time without the intervention",
  treatment_patterns: "Which treatments people receive in practice",
  unmet_need: "Where current care falls short",
  patient_experience: "Patients' experiences, preferences or priorities",
  qol_pro: "Health-related quality of life or measured patient-reported outcomes",
  caregiver_burden: "Consequences for unpaid caregivers",
  hcru: "Use of healthcare services and resources",
  economics: "Costs and economic consequences outside a more specific economic domain",
  cost_effectiveness: "Incremental costs relative to health outcomes",
  budget_impact: "Financial effect on a payer's budget",
  treatment_sequencing: "Order and timing of successive therapies",
  implementation: "How an intervention is adopted or delivered",
  diagnostic_pathway: "How a condition is identified and diagnosed",
  biomarkers: "Biological measures used to identify, stratify or monitor patients",
  adherence: "Whether people take or continue treatment",
  long_term_outcomes: "Outcomes beyond initial follow-up",
  subpopulations: "Variation among defined patient groups",
  health_system_impact: "Effects on health system capacity or performance",
  not_recorded: "The source supports the question but does not establish a listed domain",
};

const tacticTypes: Record<TacticType, string> = {
  phase3_trial: "Confirmatory phase III clinical trial",
  rwe_study: "Study using routine-care data without a more specific documented design",
  registry: "Organized longitudinal patient data collection",
  chart_review: "Retrospective medical record abstraction",
  hcru_study: "Study measuring healthcare use",
  slr: "Systematic search and synthesis of existing evidence",
  nma: "Network meta-analysis across multiple connected treatments",
  itc: "Indirect comparison via a common comparator",
  maic: "Matching-adjusted indirect comparison using patient-level reweighting",
  pro_study: "Study measuring patient-reported outcomes",
  patient_survey: "Survey collecting patient or caregiver responses",
  cea: "Economic analysis of cost per health outcome",
  budget_impact_model: "Model of spending for a defined payer or population",
  iis: "Study initiated by an investigator",
  academic_collaboration: "Joint work with an academic partner without a documented investigator-initiated study",
  secondary_analysis: "Further analysis of previously collected data",
  subgroup_analysis: "Analysis within specified participant subgroups",
  long_term_followup: "Extended observation after the original study period",
  publication: "Journal manuscript or article",
  congress_abstract: "Conference abstract or conference presentation",
  evidence_dissemination: "Communication of existing evidence through another channel",
  natural_history_study: "Study characterizing disease progression over time",
  not_recorded: "The source describes an activity but does not establish a listed design",
};

export const EVIDENCE_DOMAIN_GUIDE = Object.entries(domains).map(([key, definition]) => `${key}: ${definition}`).join("\n");
export const TACTIC_TYPE_GUIDE = Object.entries(tacticTypes).map(([key, definition]) => `${key}: ${definition}`).join("\n");
