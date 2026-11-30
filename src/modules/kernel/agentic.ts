import { inEvaluationIsolation } from "./evaluation-isolation";
import { evidenceHash, saveReplaySnapshot } from "./decision-replay";
import type { EvalScore, ModuleContext, StageId } from "./contracts";
import { canPrompt } from "./routing";
import { NoRouteError } from "@/modules/llm/provider";
import { isTestStub } from "./llm";
import { similarExamples, learningExclusions, workedExamplesAsPrompt, type DecisionKind } from "./decision-examples";
import { isDemoModeWorkspace } from "@/lib/demo/mode";

/**
 * Shared shape of every agentic stage: propose → critique → revise, with at
 * most three revision opportunities. The judge receives direct evidence for
 * the final candidate revision, and the loop stops when more dialogue cannot
 * change that evidence.
 */
export const PROPOSER_CRITIC_EXCHANGES = 3;

export type Critique = {
  subject: string;
  /** Immutable identity of the candidate revision the kernel presented to the critic. */
  revision?: string;
  verdict: "keep" | "revise" | "drop";
  note: string;
  /** 0–100 confidence that this candidate belongs in the output. */
  score: number;
  /**
   * Machine-readable defects the reviser can act on, e.g. `no_quote`,
   * `duplicate`, `too_long`. Free-text notes stay in `note`.
   */
  issues?: string[];
};

export type JudgedCandidate<C> = {
  candidate: C;
  subject: string;
  verdict: "accept" | "reject";
  score: number;
  note: string;
};

export type ProposerArgs<C> = {
  /**
   * Worked examples: past reviewer decisions on similar cases, for calibration
   * (KAN-79). Empty when there are none. They are examples, never standing rules.
   */
  hints: string;
  /** 1 on the first proposal; 2 and 3 are revisions answering the critic. */
  round: number;
  /** Critiques of `previous`. Empty on round 1. */
  critiques: Critique[];
  /** What the proposer said last round. Empty on round 1. */
  previous: C[];
};

export type AgenticCycle<C> = {
  /**
   * Stable identity. A revision keeps a candidate's subject so critiques, the
   * judge and the trace all line up across rounds.
   */
  subjectOf: (candidate: C) => string;
  proposer: {
    /** LLM path. The loop throws when the route cannot prompt. */
    llm?: (args: ProposerArgs<C>) => Promise<C[]>;
    /** Only runs under SYNAPSE_TEST_STUB_LLM; never a production fallback. */
    local: (args: ProposerArgs<C>) => C[] | Promise<C[]>;
  };
  critic: (candidates: C[], round: number) => Promise<Critique[]> | Critique[];
  /** Runs after the kernel has obtained evidence for the final candidate revisions. */
  judge: (args: { candidates: C[]; critiques: Critique[] }) => Promise<JudgedCandidate<C>[]> | JudgedCandidate<C>[];
};

export type AgenticRound = {
  round: number;
  /** Where this round's candidate set came from. */
  proposer: "llm" | "local";
  in: number;
  critiqued: number;
  kept: number;
  to_revise: number;
  dropped: number;
  /** Candidate count the proposer handed forward after answering the critic. */
  out: number;
  avg_score: number;
};

export type AgenticOutcome<C> = {
  unreviewed: C[];
  mode: "llm" | "deterministic";
  /** The first proposal, before any critique. */
  proposed: C[];
  /** One entry per proposer↔critic exchange, in order. */
  rounds: AgenticRound[];
  /** Critiques from the last exchange, the ones the judge saw. */
  critiques: Critique[];
  /**
   * Candidates the proposer withdrew during the dialogue, with the last critique
   * against them. They never reach the judge, so without this they would vanish
   * from the record.
   */
  withdrawn: { subject: string; revision?: string; note: string; score: number; issues?: string[] }[];
  judged: JudgedCandidate<C>[];
  accepted: C[];
  rejected: JudgedCandidate<C>[];
  metrics: EvalScore[];
};

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** What a stage tells the kernel so it can find similar past decisions (KAN-79). */
export type LearningInput = {
  /** The decision kinds this stage's output is later accepted, edited or rejected as. */
  kinds: DecisionKind[];
  subject_ids?: string[];
  /** The case text this run works on (documents, gaps); similarity is measured against it. */
  text: string;
};

/**
 * Up to four past decisions like this run's case, as worked examples. Same-plan
 * cases may be shown as they were; other plans only as scrubbed lessons. A lookup
 * failure never fails the stage: it runs without examples.
 */
async function workedExamplesFor(ctx: ModuleContext, stage: StageId, learning: LearningInput | undefined): Promise<string> {
  if (ctx.replay?.evaluation || inEvaluationIsolation()) {
    ctx.run.note("learning:worked-examples", { used: [], reason: "evaluation" });
    return "";
  }
  // A client-demo workspace (KAN-138) never shows other plans' decisions: its prompts stay
  // the recorded ones, and no other workspace's lessons can end up in the recording.
  if (ctx.route?.demo || await isDemoModeWorkspace(ctx.workspace_id)) {
    ctx.run.note("learning:worked-examples", { used: [], reason: "client demo mode" });
    return "";
  }
  if (!learning || !learning.text.trim()) {
    await saveReplaySnapshot(ctx, stage, []);
    ctx.run.note("learning:worked-examples", { used: [] });
    return "";
  }
  try {
    const examples = await similarExamples({ stage, kinds: learning.kinds, subject_ids: learning.subject_ids, text: learning.text, workspace_id: ctx.workspace_id, exclude_ids: [...learningExclusions()], allow_cross_workspace: true });
    ctx.run.note(
      "learning:worked-examples",
      { used: examples.map((example) => ({ id: example.id, scope: example.scope, kind: example.kind })) },
      `${examples.length} similar past decision(s) shown as examples`,
    );
    await saveReplaySnapshot(ctx, stage, examples);
    return workedExamplesAsPrompt(examples);
  } catch (error) {
    ctx.run.note("learning:worked-examples", { used: [], error: error instanceof Error ? error.message : String(error) });
    return "";
  }
}

type CriticObservation = Pick<Critique, "subject" | "score" | "issues">;

type CriticEvidence = {
  critiques: Critique[];
  incomplete: { subject: string; reason: "duplicate_candidate_subject" | "missing" | "duplicate" }[];
};

/** The model never supplies this; it binds a critic reply to the exact presented value. */
function candidateRevision<C>(candidate: C): string {
  return evidenceHash(candidate);
}

function candidateSignature<C>(candidates: C[], subjectOf: (candidate: C) => string): string[] {
  return candidates
    .map((candidate) => `${subjectOf(candidate)}:${candidateRevision(candidate)}`)
    .sort();
}

function hasSameCandidateRevisions<C>(left: C[], right: C[], subjectOf: (candidate: C) => string): boolean {
  const leftSignature = candidateSignature(left, subjectOf);
  const rightSignature = candidateSignature(right, subjectOf);
  return leftSignature.length === rightSignature.length && leftSignature.every((value, index) => value === rightSignature[index]);
}

/**
 * Only a single critic row for a uniquely identified current candidate is usable.
 * Everything else becomes conservative evidence instead of being accidentally
 * attributed to another candidate or an earlier revision.
 */
function normalizeCritiques<C>(candidates: C[], raw: Critique[], subjectOf: (candidate: C) => string): CriticEvidence {
  const candidateSubjects = new Map<string, number>();
  for (const candidate of candidates) {
    const subject = subjectOf(candidate);
    candidateSubjects.set(subject, (candidateSubjects.get(subject) ?? 0) + 1);
  }
  const rowsBySubject = new Map<string, Critique[]>();
  for (const critique of raw) {
    const rows = rowsBySubject.get(critique.subject) ?? [];
    rows.push(critique);
    rowsBySubject.set(critique.subject, rows);
  }

  const incomplete: CriticEvidence["incomplete"] = [];
  const critiques = candidates.map((candidate) => {
    const subject = subjectOf(candidate);
    const candidateCount = candidateSubjects.get(subject) ?? 0;
    const rows = rowsBySubject.get(subject) ?? [];
    const reason = candidateCount !== 1
      ? "duplicate_candidate_subject" as const
      : rows.length === 0
        ? "missing" as const
        : rows.length === 1
          ? null
          : "duplicate" as const;
    if (!reason) return { ...rows[0]!, revision: candidateRevision(candidate) };
    incomplete.push({ subject, reason });
    return {
      subject,
      revision: candidateRevision(candidate),
      verdict: "revise" as const,
      score: 0,
      note: "Critic evidence is missing or ambiguous for the current candidate revision.",
      issues: ["critic_evidence_incomplete"],
    };
  });
  return { critiques, incomplete };
}

/** Only subjects scored once in both rounds support a paired change. */
export function matchedCriticGain(first: CriticObservation[], last: CriticObservation[]): EvalScore | null {
  function scores(rows: CriticObservation[]) {
    const result = new Map<string, number>();
    for (const row of rows) {
      const usable = !row.issues?.includes("critic_evidence_incomplete");
      result.set(row.subject, result.has(row.subject) || !usable ? NaN : row.score);
    }
    return result;
  }
  const start = scores(first);
  const differences = [...scores(last)].flatMap(([subject, end]) => {
    const before = start.get(subject);
    return before !== undefined && Number.isFinite(before) && Number.isFinite(end) ? [end - before] : [];
  });
  return differences.length ? { name: "critic_score_gain", unit: "ratio",
    value: Number((average(differences) / 100).toFixed(3)), detail: `${differences.length} matched subject(s), first to final critique` } : null;
}

/**
 * The loop every agentic stage shares. Stages supply the three roles; the kernel
 * supplies routing, the worked examples that precede the first proposal, the
 * exchange limit, and a trace of the rounds that ran.
 */
export async function runAgenticCycle<C>(
  ctx: ModuleContext,
  stage: StageId,
  cycle: AgenticCycle<C>,
  learning?: LearningInput,
): Promise<AgenticOutcome<C>> {
  const hints = await workedExamplesFor(ctx, stage, learning);

  const propose = async (args: ProposerArgs<C>): Promise<{ candidates: C[]; via: "llm" | "local" }> => {
    if (isTestStub()) {
      return { candidates: await cycle.proposer.local(args), via: "local" };
    }
    if (!canPrompt(ctx.route)) {
      throw new NoRouteError(
        ctx.route.reason ??
          "No LLM provider has an API key. Set one in the server environment (status in /admin/control) before running this stage.",
      );
    }
    if (!cycle.proposer.llm) {
      throw new NoRouteError("This stage has no LLM proposer configured.");
    }
    const candidates = await cycle.proposer.llm(args);
    return { candidates, via: "llm" };
  };

  const first = await ctx.run.step(
    "round1:proposer",
    () => propose({ hints, round: 1, critiques: [], previous: [] }),
    "initial proposal",
  );
  const proposed = first.candidates;
  if (ctx.execution_policy === "single_pass") {
    ctx.run.note("single-pass:unreviewed", { omitted_roles: ["critic", "reviser", "internal_judge"] });
    return { mode: first.via === "llm" ? "llm" : "deterministic", proposed,
      unreviewed: proposed, rounds: [], critiques: [], withdrawn: [], judged: [],
      accepted: [], rejected: [], metrics: [{ name: "proposed", value: proposed.length, unit: "count" }] };
  }
  let candidates = first.candidates;
  let usedLlm = first.via === "llm";
  let critiques: Critique[] = [];
  const rounds: AgenticRound[] = [];
  let firstCritiques: Critique[] = [];
  const lastCritiqueBySubject = new Map<string, Critique>();

  for (let round = 1; round <= PROPOSER_CRITIC_EXCHANGES; round += 1) {
    const incoming = candidates.length;
    const rawCritiques = await ctx.run.step(
      `round${round}:critic`,
      () => cycle.critic(candidates, round),
      `${incoming} candidate(s) under review`,
    );
    const evidence = normalizeCritiques(candidates, rawCritiques, cycle.subjectOf);
    critiques = evidence.critiques;
    if (evidence.incomplete.length > 0) {
      ctx.run.note("critic-evidence-incomplete", evidence.incomplete, `${evidence.incomplete.length} incomplete critic evidence row(s)`);
    }
    const scores = critiques.map((critique) => critique.score);
    if (round === 1) firstCritiques = critiques;
    for (const critique of critiques) lastCritiqueBySubject.set(critique.subject, critique);

    // Current revisions already have sufficient direct evidence. Do not open a
    // no-op proposal/revision cycle merely to repeat the same judgement.
    if (critiques.every((critique) => critique.verdict === "keep")) {
      rounds.push({
        round,
        proposer: usedLlm ? "llm" : "local",
        in: incoming,
        critiqued: critiques.length,
        kept: critiques.length,
        to_revise: 0,
        dropped: 0,
        out: candidates.length,
        avg_score: Math.round(average(scores)),
      });
      break;
    }

    // The proposer answers this critique.
    const previousCandidates = candidates;
    const revision = await ctx.run.step(
      `round${round}:proposer-revise`,
      () => propose({ hints, round: round + 1, critiques, previous: candidates }),
      `answering ${critiques.filter((critique) => critique.verdict !== "keep").length} objection(s)`,
    );
    candidates = revision.candidates;
    if (revision.via === "llm") usedLlm = true;

    rounds.push({
      round,
      proposer: revision.via,
      in: incoming,
      critiqued: critiques.length,
      kept: critiques.filter((critique) => critique.verdict === "keep").length,
      to_revise: critiques.filter((critique) => critique.verdict === "revise").length,
      dropped: critiques.filter((critique) => critique.verdict === "drop").length,
      out: candidates.length,
      avg_score: Math.round(average(scores)),
    });

    // If the reviser left every revision unchanged, the evidence above remains
    // exactly applicable and another critic call could only repeat it.
    if (hasSameCandidateRevisions(candidates, previousCandidates, cycle.subjectOf) || candidates.length === 0) break;

    // The last allowed revision changed the candidate set, so collect direct
    // evidence for the final values without allowing a fourth revision.
    // Only historical recordings end at the third reviser without final evidence.
    const demo = ctx.route.demo;
    if (round === PROPOSER_CRITIC_EXCHANGES && (demo?.mode !== "replay" || demo.final_revision_critique)) {
      const finalRawCritiques = await ctx.run.step(
        `round${round}:critic-final`,
        () => cycle.critic(candidates, round),
        `${candidates.length} final candidate(s) under review`,
      );
      const finalEvidence = normalizeCritiques(candidates, finalRawCritiques, cycle.subjectOf);
      critiques = finalEvidence.critiques;
      if (finalEvidence.incomplete.length > 0) {
        ctx.run.note("critic-evidence-incomplete", finalEvidence.incomplete, `${finalEvidence.incomplete.length} incomplete final critic evidence row(s)`);
      }
      for (const critique of critiques) lastCritiqueBySubject.set(critique.subject, critique);
    }
  }

  const judgeCandidates = candidates.map((candidate) => ({
    subject: cycle.subjectOf(candidate),
    revision: candidateRevision(candidate),
  }));
  const surviving = new Set(judgeCandidates.map((candidate) => candidate.subject));
  const judgeCritiques = critiques.filter((critique) => judgeCandidates.some(
    (candidate) => candidate.subject === critique.subject && candidate.revision === critique.revision,
  ));
  const withdrawn = [...lastCritiqueBySubject.values()]
    .filter((critique) => !surviving.has(critique.subject))
    .map((critique) => ({
      subject: critique.subject,
      revision: critique.revision ?? "",
      note: critique.note,
      score: critique.score,
      issues: critique.issues,
    }));
  if (withdrawn.length > 0) {
    ctx.run.note("withdrawn-in-dialogue", withdrawn, `${withdrawn.length} candidate(s) never reached the judge`);
  }
  ctx.run.note("judge:evidence", {
    candidates: judgeCandidates,
    critiques: judgeCritiques.map(({ subject, revision }) => ({ subject, revision })),
  });
  const judged = await ctx.run.step(
    "judge",
    () => cycle.judge({ candidates, critiques: judgeCritiques }),
    `${candidates.length} candidate(s) after ${rounds.length} exchange(s)`,
  );
  const accepted = judged.filter((item) => item.verdict === "accept").map((item) => item.candidate);
  const rejected = judged.filter((item) => item.verdict === "reject");

  const acceptRate = judged.length === 0 ? 0 : accepted.length / judged.length;
  const judgeConfidence = average(judged.map((item) => item.score)) / 100;
  const gain = matchedCriticGain(firstCritiques, critiques);

  const metrics: EvalScore[] = [
    { name: "proposed", value: proposed.length, unit: "count" },
    { name: "exchanges", value: rounds.length, unit: "count" },
    ...(proposed.length ? [{
      name: "dialogue_retention",
      value: Number((candidates.length / proposed.length).toFixed(3)),
      unit: "ratio" as const,
      detail: `${proposed.length} proposed, ${candidates.length} survived the dialogue`,
    }] : []),
    ...(gain ? [gain] : []),
    { name: "withdrawn_in_dialogue", value: withdrawn.length, unit: "count" },
    ...(judged.length ? [
      { name: "accept_rate", value: Number(acceptRate.toFixed(3)), unit: "ratio" as const },
      { name: "judge_confidence", value: Number(judgeConfidence.toFixed(3)), unit: "ratio" as const },
    ] : []),
  ];

  ctx.run.note("exchanges", rounds, `${rounds.length} proposer↔critic exchange(s) before the judge`);

  return {
    unreviewed: [],
    mode: usedLlm ? "llm" : "deterministic",
    proposed,
    rounds,
    critiques,
    withdrawn,
    judged,
    accepted,
    rejected,
    metrics,
  };
}

/**
 * Reviser default: the proposer concedes every drop and keeps the rest. Stages
 * that can actually repair a candidate pass their own reviser instead.
 */
export function concedeDrops<C>(subjectOf: (candidate: C) => string) {
  return ({ previous, critiques }: { previous: C[]; critiques: Critique[] }): C[] =>
    previous.filter(
      (candidate) =>
        critiques.find((critique) => critique.subject === subjectOf(candidate))?.verdict !== "drop",
    );
}

/** True when a critique flagged this defect. */
export function hasIssue(critique: Critique | undefined, issue: string): boolean {
  return Boolean(critique?.issues?.includes(issue));
}
