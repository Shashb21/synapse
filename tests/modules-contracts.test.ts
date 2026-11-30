import { describe, expect, it } from "vitest";
import { z } from "zod";
import "@/modules";
import {
  KERNEL_CONTRACT,
  STAGES,
  STAGE_IDS,
  type ModuleContext,
  type StageId,
  type SynapseModule,
} from "@/modules/kernel/contracts";
import { manifests, modulesForStage, registerModule } from "@/modules/kernel/registry";
import {
  PROPOSER_CRITIC_EXCHANGES,
  hasIssue,
  runAgenticCycle,
  type Critique,
  type JudgedCandidate,
} from "@/modules/kernel/agentic";
import { RunRecorder } from "@/modules/kernel/observability";
import { evidenceHash } from "@/modules/kernel/decision-replay";
import { canPrompt, DEFAULT_FALLBACKS, DEFAULT_PROVIDER_ID, resolveRoute } from "@/modules/kernel/routing";
import { WORKED_EXAMPLES_FRAMING, workedExamplesAsPrompt } from "@/modules/kernel/decision-examples";
import { compositeScore } from "@/modules/kernel/baselines";
import { promptVersionsFor } from "@/modules/kernel/prompt-versions";
import { scoreMustMatch } from "@/modules/eval-gold/types";
import { scoresPassed } from "@/modules/kernel/evals";
import { requireRationale, RATIONALE_REQUIRED } from "@/modules/kernel/edit-records";
import {
  ALTERNATE_ROUTE_PROVIDER,
  DEFAULT_ROUTE_PROVIDER,
  PROVIDERS,
} from "@/modules/llm/provider";
import { providerConfigured } from "@/modules/llm/api-keys";
import { can, capabilitiesOf, roleForFunction } from "@/modules/auth/roles";
import { DEFAULT_AXES, parseAxesConfig, validateAxes } from "@/modules/stages/s8-prioritization/axes";
import { addMonths, buildTimeline, monthsBetween, timelineCandidates } from "@/modules/stages/s10-timeline/build";
import { buildSeed } from "@/lib/iegp/seed";
import { displayedGapStatus } from "@/lib/iegp/engine";
import { revisionCompletion } from "@/modules/kernel/prompt-variant";
import { VELMARA_DEMO_FIXTURE } from "@/lib/demo/replay-provider";


/** Test-only judge for exercising the kernel loop: accepts what the critic kept above a floor. */
function testJudge<C>(subjectOf: (candidate: C) => string, floor = 40) {
  return ({ candidates, critiques }: { candidates: C[]; critiques: Critique[] }): JudgedCandidate<C>[] =>
    candidates.map((candidate) => {
      const subject = subjectOf(candidate);
      const critique = critiques.find((item) => item.subject === subject);
      const score = critique?.score ?? 50;
      return {
        candidate,
        subject,
        verdict: critique?.verdict !== "drop" && score >= floor ? ("accept" as const) : ("reject" as const),
        score,
        note: critique?.note ?? "no critique",
      };
    });
}

describe("module contracts", () => {
  it("registers exactly one implementation per stage, all on the kernel contract", () => {
    for (const stage of STAGE_IDS) {
      const modules = modulesForStage(stage);
      expect(modules.length, `stage ${stage} has no module`).toBeGreaterThan(0);
      for (const candidate of modules) {
        expect(candidate.manifest.contract).toBe(KERNEL_CONTRACT);
        expect(candidate.manifest.stage).toBe(stage);
        expect(candidate.manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
      }
    }
    expect(manifests().length).toBeGreaterThanOrEqual(STAGE_IDS.length);
  });

  it("marks every agentic stage's module as agentic", () => {
    for (const stage of STAGE_IDS) {
      if (STAGES[stage].kind !== "agentic") continue;
      expect(modulesForStage(stage).some((candidate) => candidate.manifest.agentic)).toBe(true);
    }
  });

  it("refuses a module that speaks another contract version", () => {
    const stray = {
      manifest: {
        id: "s0-upload.from-the-future",
        stage: "S0",
        version: "9.0.0",
        title: "Future upload",
        summary: "Speaks a contract the kernel does not know.",
        contract: 2,
        agentic: false,
      },
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      async run() {
        return { output: {}, summary: "never runs" };
      },
    } as unknown as SynapseModule<unknown, unknown>;
    expect(() => registerModule(stray)).toThrow(/contract/i);
  });
});

describe("the locked agentic loop", () => {
  type Candidate = { id: string; text: string };

  function fakeContext(run: RunRecorder, stage: StageId = "S2"): ModuleContext {
    return {
      ai: true,
      workspace_id: "test",
      actor: { name: "Loop Test", function: "medical_affairs" as const },
      role: "medical_affairs",
      run,
      route: {
        stage,
        provider_id: "xai-grok",
        provider_label: "xAI · Grok",
        model: "grok-4",
        auth: "api_key",
        connected: false,
        params: { temperature: 0, max_tokens: 8192 },
        fallbacks: DEFAULT_FALLBACKS,
        degraded: true,
        reason: "test fixture",
      },
      complete: async () => {
        throw new Error("test fixture does not prompt");
      },
      // Evaluation replay keeps this kernel-unit fixture independent of the
      // workspace database used to look up worked examples.
      replay: {
        evaluation: true,
        input: {},
        facts: {},
        module_id: "loop.test",
        module_version: "1.0.0",
        prompt_version: "test",
      },
    };
  }

  it("stops once a repaired current revision has direct keep evidence", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S2",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    const proposerCalls: number[] = [];
    const criticRounds: number[] = [];

    const outcome = await runAgenticCycle<Candidate>(fakeContext(recorder), "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: {
        local: ({ round, previous, critiques }) => {
          proposerCalls.push(round);
          if (round === 1) {
            return [
              { id: "a", text: "keep me" },
              { id: "b", text: "drop me" },
              { id: "c", text: "fix me" },
            ];
          }
          // Concede the drops, repair what the critic asked for.
          return previous
            .filter(
              (candidate) =>
                critiques.find((critique) => critique.subject === candidate.id)?.verdict !== "drop",
            )
            .map((candidate) =>
              hasIssue(
                critiques.find((critique) => critique.subject === candidate.id),
                "needs_fix",
              )
                ? { ...candidate, text: "fixed" }
                : candidate,
            );
        },
      },
      critic: (candidates, round) => {
        criticRounds.push(round);
        return candidates.map((candidate) => {
          if (candidate.id === "b") {
            return { subject: candidate.id, verdict: "drop" as const, note: "not a gap", score: 10 };
          }
          if (candidate.text === "fix me") {
            return {
              subject: candidate.id,
              verdict: "revise" as const,
              note: "needs a fix",
              score: 45,
              issues: ["needs_fix"],
            };
          }
          return { subject: candidate.id, verdict: "keep" as const, note: "fine", score: 80 };
        });
      },
      judge: testJudge<Candidate>((candidate) => candidate.id, 50),
    });

    expect(criticRounds).toEqual([1, 2]);
    // Initial proposal plus the one revision that repaired the candidate.
    expect(proposerCalls).toEqual([1, 2]);
    expect(outcome.rounds).toHaveLength(2);
    expect(outcome.rounds[0]!.in).toBe(3);
    expect(outcome.rounds[0]!.dropped).toBe(1);
    expect(outcome.rounds[0]!.out).toBe(2);
    expect(outcome.rounds[1]!.in).toBe(2);

    // The dialogue repaired "fix me" and withdrew "drop me" before the judge saw anything.
    expect(outcome.judged.map((item) => item.subject).sort()).toEqual(["a", "c"]);
    expect(outcome.accepted.find((candidate) => candidate.id === "c")?.text).toBe("fixed");
    expect(outcome.rounds[1]!.avg_score).toBeGreaterThan(outcome.rounds[0]!.avg_score);

    const stepNames = recorder.steps().map((step) => step.name);
    expect(stepNames).toEqual([
      "learning:worked-examples",
      "round1:proposer",
      "round1:critic",
      "round1:proposer-revise",
      "round2:critic",
      "withdrawn-in-dialogue",
      "judge:evidence",
      "judge",
      "exchanges",
    ]);
    // A candidate conceded mid-dialogue is still in the record, with the last word against it.
    expect(outcome.withdrawn.map((item) => item.subject)).toEqual(["b"]);
    expect(outcome.withdrawn[0]!.note).toBe("not a gap");
    expect(outcome.withdrawn[0]!.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(outcome.metrics.find((metric) => metric.name === "withdrawn_in_dialogue")!.value).toBe(1);

    const metricNames = outcome.metrics.map((metric) => metric.name);
    expect(metricNames).toContain("exchanges");
    expect(metricNames).toContain("dialogue_retention");
    expect(metricNames).toContain("critic_score_gain");
    expect(outcome.metrics.find((metric) => metric.name === "exchanges")!.value).toBe(
      2,
    );
    expect(outcome.metrics.find((metric) => metric.name === "critic_score_gain")!.value).toBeGreaterThan(0);
  });

  it("stops after withdrawing every candidate instead of spending empty exchanges", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S4",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    const outcome = await runAgenticCycle<Candidate>(fakeContext(recorder, "S4"), "S4", {
      subjectOf: (candidate) => candidate.id,
      proposer: { local: ({ round }) => (round === 1 ? [{ id: "only", text: "one" }] : []) },
      critic: (candidates) =>
        candidates.map((candidate) => ({
          subject: candidate.id,
          verdict: "drop" as const,
          note: "no",
          score: 5,
        })),
      judge: testJudge<Candidate>((candidate) => candidate.id),
    });
    expect(outcome.rounds).toHaveLength(1);
    expect(outcome.judged).toHaveLength(0);
    expect(outcome.metrics.find((metric) => metric.name === "dialogue_retention")!.value).toBe(0);
  });

  it("judges a revised candidate only with critique evidence for that exact revision", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S2",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    const reviewed: string[] = [];
    const outcome = await runAgenticCycle<Candidate>(fakeContext(recorder), "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: {
        local: ({ round }) => [{ id: "candidate", text: round === 1 ? "draft" : "revised" }],
      },
      critic: (candidates) => {
        reviewed.push(candidates[0]!.text);
        return [{
          subject: "candidate",
          verdict: candidates[0]!.text === "draft" ? "revise" : "keep",
          note: candidates[0]!.text,
          score: candidates[0]!.text === "draft" ? 20 : 90,
        }];
      },
      judge: testJudge<Candidate>((candidate) => candidate.id),
    });

    expect(reviewed).toEqual(["draft", "revised"]);
    expect(outcome.critiques).toMatchObject([{ subject: "candidate", note: "revised", score: 90 }]);
    expect(outcome.judged[0]!.note).toBe("revised");
  });

  it("collects final critique evidence after the last permitted revision", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S2",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    const reviewed: string[] = [];
    const outcome = await runAgenticCycle<Candidate>(fakeContext(recorder), "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: { local: ({ round }) => [{ id: "candidate", text: `revision-${round}` }] },
      critic: (candidates) => {
        const text = candidates[0]!.text;
        reviewed.push(text);
        return [{
          subject: "candidate",
          verdict: text === "revision-4" ? "keep" as const : "revise" as const,
          note: text,
          score: text === "revision-4" ? 95 : 20,
        }];
      },
      judge: testJudge<Candidate>((candidate) => candidate.id),
    });

    expect(reviewed).toEqual(["revision-1", "revision-2", "revision-3", "revision-4"]);
    expect(outcome.rounds).toHaveLength(PROPOSER_CRITIC_EXCHANGES);
    expect(outcome.critiques).toMatchObject([{ note: "revision-4", score: 95 }]);
    expect(outcome.judged[0]!.note).toBe("revision-4");
    const finalRevision = { subject: "candidate", revision: evidenceHash({ id: "candidate", text: "revision-4" }) };
    expect(recorder.steps().find(step => step.name === "judge:evidence")?.data).toEqual({
      candidates: [finalRevision],
      critiques: [finalRevision],
    });
    expect(recorder.steps().find(step => step.name === "round3:critic-final")?.data).toEqual([
      { subject: "candidate", verdict: "keep", note: "revision-4", score: 95 },
    ]);
  });

  it("preserves the checked-in demo dialogue without a fourth critic request", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test", stage: "S2", module_id: "loop.test", module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" }, input: {},
    });
    const context = fakeContext(recorder);
    context.route.demo = { workspace_id: "test", fixture: VELMARA_DEMO_FIXTURE, mode: "replay" };
    const reviewed: string[] = [];
    await runAgenticCycle<Candidate>(context, "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: { local: ({ round }) => [{ id: "candidate", text: `revision-${round}` }] },
      critic: (candidates) => {
        const text = candidates[0]!.text;
        reviewed.push(text);
        return [{ subject: "candidate", verdict: "revise" as const, note: text, score: 20 }];
      },
      judge: testJudge<Candidate>((candidate) => candidate.id),
    });

    expect(reviewed).toEqual(["revision-1", "revision-2", "revision-3"]);
  });

  it("stops before another revision cycle when current candidates already have usable evidence", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S2",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    const proposerRounds: number[] = [];
    const criticRounds: number[] = [];
    const outcome = await runAgenticCycle<Candidate>(fakeContext(recorder), "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: { local: ({ round }) => { proposerRounds.push(round); return [{ id: "candidate", text: "unchanged" }]; } },
      critic: (candidates, round) => {
        criticRounds.push(round);
        return candidates.map(candidate => ({ subject: candidate.id, verdict: "keep" as const, note: "sufficient", score: 85 }));
      },
      judge: testJudge<Candidate>((candidate) => candidate.id),
    });

    expect(proposerRounds).toEqual([1]);
    expect(criticRounds).toEqual([1]);
    expect(outcome.rounds).toHaveLength(1);
    expect(outcome.metrics.find(metric => metric.name === "exchanges")!.value).toBe(1);
    expect(recorder.steps().find(step => step.name === "judge")!.detail).toContain("after 1 exchange");
  });

  it("runs an asynchronous final judge after the early-stop critic evidence", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S2",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    const events: string[] = [];

    const outcome = await runAgenticCycle<Candidate>(fakeContext(recorder), "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: { local: () => [{ id: "candidate", text: "ready" }] },
      critic: (candidates) => {
        events.push("critic");
        return candidates.map(candidate => ({ subject: candidate.id, verdict: "keep" as const, note: "final evidence", score: 90 }));
      },
      judge: async ({ candidates, critiques }) => {
        events.push(`judge:${critiques[0]?.note}`);
        return candidates.map(candidate => ({ candidate, subject: candidate.id, verdict: "accept" as const, score: 90, note: "accepted" }));
      },
    });

    expect(events).toEqual(["critic", "judge:final evidence"]);
    expect(outcome.accepted).toEqual([{ id: "candidate", text: "ready" }]);
  });

  it("marks missing or ambiguous critic rows as incomplete current evidence instead of reusing another row", async () => {
    const recorder = new RunRecorder({
      workspace_id: "test",
      stage: "S2",
      module_id: "loop.test",
      module_version: "1.0.0",
      actor: { name: "Loop Test", function: "medical_affairs" },
      input: {},
    });
    let judgeCritiques: Critique[] = [];
    await runAgenticCycle<Candidate>(fakeContext(recorder), "S2", {
      subjectOf: (candidate) => candidate.id,
      proposer: { local: () => [{ id: "first", text: "one" }, { id: "second", text: "two" }] },
      critic: () => [
        { subject: "first", verdict: "keep", note: "first copy", score: 90 },
        { subject: "first", verdict: "keep", note: "duplicate copy", score: 90 },
      ],
      judge: ({ candidates, critiques }) => {
        judgeCritiques = critiques;
        return candidates.map(candidate => ({ candidate, subject: candidate.id, verdict: "reject" as const, score: 0, note: "fixture" }));
      },
    });

    expect(judgeCritiques).toHaveLength(2);
    expect(judgeCritiques.map(critique => critique.subject).sort()).toEqual(["first", "second"]);
    expect(judgeCritiques).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "first", verdict: "revise", issues: ["critic_evidence_incomplete"] }),
      expect.objectContaining({ subject: "second", verdict: "revise", issues: ["critic_evidence_incomplete"] }),
    ]));
  });
});

describe("approved prompt revision scope", () => {
  it("applies candidate-authoring lessons only to proposer and reviser calls", async () => {
    const calls: { role?: string; system: string }[] = [];
    const complete = revisionCompletion(async (args) => {
      calls.push({ role: args.role, system: args.system });
      return {};
    }, "Use explicit evidence links.");

    for (const role of ["proposer", "reviser", "critic", "internal_judge"] as const) {
      await complete({ role, system: "Base instructions", user: "fixture", purpose: "fixture" });
    }

    expect(calls.slice(0, 2).map((call) => call.system)).toEqual([
      "Base instructions\n\nApproved stage instructions:\nUse explicit evidence links.",
      "Base instructions\n\nApproved stage instructions:\nUse explicit evidence links.",
    ]);
    expect(calls.slice(2).map((call) => call.system)).toEqual(["Base instructions", "Base instructions"]);
  });
});

describe("routing defaults", () => {
  it("defaults to Grok with Claude as the standing alternate", () => {
    expect(DEFAULT_PROVIDER_ID).toBe("xai-grok");
    expect(DEFAULT_ROUTE_PROVIDER).toBe("xai-grok");
    expect(ALTERNATE_ROUTE_PROVIDER).toBe("anthropic-claude");
    expect(DEFAULT_FALLBACKS[0]).toBe("anthropic-claude");
    expect(DEFAULT_FALLBACKS).toEqual(["anthropic-claude", "openai"]);
  });

  it("ships the five locked API-key providers", () => {
    const ids = PROVIDERS.map((provider) => provider.id);
    expect(ids).toEqual([
      "xai-grok",
      "anthropic-claude",
      "openai",
      "google-gemini",
      "openrouter",
    ]);
    for (const provider of PROVIDERS) {
      expect(provider.auth).toBe("api_key");
      expect("oauth" in provider).toBe(false);
    }
  });

  it("treats a provider as configured only when its API key is set", () => {
    const saved = process.env.OPENROUTER_API_KEY;
    try {
      delete process.env.OPENROUTER_API_KEY;
      expect(providerConfigured(PROVIDERS.find((provider) => provider.id === "openrouter")!)).toBe(false);
      process.env.OPENROUTER_API_KEY = "sk-or-test";
      expect(providerConfigured(PROVIDERS.find((provider) => provider.id === "openrouter")!)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  });

  it("blocks agentic routing when no provider has a key", async () => {
    const keyEnvs = ["ANTHROPIC_API_KEY", "XAI_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"] as const;
    const saved: Record<string, string | undefined> = {};
    for (const name of keyEnvs) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    try {
      await expect(resolveRoute("S2")).rejects.toThrow(/server environment/i);
    } finally {
      for (const name of keyEnvs) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
    expect(
      canPrompt({
        stage: "S2",
        provider_id: "xai-grok",
        provider_label: "xAI · Grok",
        model: "grok-4",
        auth: "api_key",
        connected: false,
        params: { temperature: 0, max_tokens: 8192 },
        fallbacks: DEFAULT_FALLBACKS,
        degraded: true,
        reason: "no API key",
      }),
    ).toBe(false);
    expect(
      canPrompt({
        stage: "S2",
        provider_id: "xai-grok",
        provider_label: "xAI · Grok",
        model: "grok-4",
        auth: "api_key",
        connected: true,
        params: { temperature: 0, max_tokens: 8192 },
        fallbacks: DEFAULT_FALLBACKS,
        degraded: false,
        reason: null,
      }),
    ).toBe(true);
  });
});

describe("curated eval gold", () => {
  it("scores must-match needles against accepted statements", () => {
    const hit = scoreMustMatch(["intracranial outcomes in brain metastases"], ["intracranial", "sequencing"]);
    expect(hit.value).toBeGreaterThan(0);
    expect(hit.detail).toContain("1/2");
  });
});

describe("hillclimb prompt variants", () => {
  it("registers multiple versions for agentic stages", () => {
    expect(promptVersionsFor("S2").length).toBeGreaterThan(1);
    expect(promptVersionsFor("S0")).toEqual(["v1.0-baseline"]);
  });

  it("composites targeted metrics for baseline comparison", () => {
    const high = compositeScore([{ name: "a", value: 0.9, target: 0.8 }]);
    const low = compositeScore([{ name: "a", value: 0.4, target: 0.8 }]);
    expect(high).toBeGreaterThan(low!);
  });
});

describe("rationale, evals and hillclimb plumbing", () => {
  it("requires a rationale on every edit", () => {
    expect(() => requireRationale("")).toThrow(RATIONALE_REQUIRED);
    expect(() => requireRationale("no")).toThrow(RATIONALE_REQUIRED);
    expect(requireRationale("  HTA asked for it  ")).toBe("HTA asked for it");
  });

  it("renders worked examples as calibration, not rules, and nothing when there are none (KAN-79)", () => {
    expect(workedExamplesAsPrompt([])).toBe("");
    const prompt = workedExamplesAsPrompt([
      { id: "dex_1", scope: "other_plans", kind: "gap_suggestion", lesson: "Reviewers keep a narrower population as its own gap." },
    ]);
    expect(prompt.startsWith(WORKED_EXAMPLES_FRAMING)).toBe(true);
    expect(prompt).toContain("examples, not rules");
    expect(prompt).toContain("narrower population");
    expect(prompt).not.toMatch(/Respect them/);
  });

  it("passes an eval run only when every targeted score clears its target", () => {
    expect(scoresPassed([{ name: "a", value: 0.9, target: 0.8 }])).toBe(true);
    expect(scoresPassed([{ name: "a", value: 0.7, target: 0.8 }])).toBe(false);
    expect(scoresPassed([{ name: "a", value: 0 }])).toBe(false);
  });
});

describe("roles", () => {
  it("keeps control-panel routing open to every role and save-final off viewers", () => {
    for (const role of ["medical_affairs", "contributor", "operator", "viewer"] as const) {
      expect(can(role, "configure_routing")).toBe(true);
    }
    expect(can("medical_affairs", "save_final")).toBe(true);
    expect(can("contributor", "save_final")).toBe(false);
    expect(can("viewer", "validate")).toBe(false);
    expect(capabilitiesOf("operator")).toContain("activate_module");
    expect(can("medical_affairs", "activate_module")).toBe(false);
  });

  it("maps Medical Affairs and evidence leads to the primary role", () => {
    expect(roleForFunction("medical_affairs")).toBe("medical_affairs");
    expect(roleForFunction("evidence_lead")).toBe("medical_affairs");
    expect(roleForFunction("heor")).toBe("contributor");
  });
});

describe("prioritization axes", () => {
  it("rejects a malformed axis configuration before it is stored", () => {
    expect(() => parseAxesConfig({ axes: [], x_axis: "a", y_axis: "b", bands: { high: 60, medium: 40 } })).toThrow(
      /malformed/i,
    );
    expect(() =>
      parseAxesConfig({
        ...DEFAULT_AXES,
        axes: [{ ...DEFAULT_AXES.axes[0]!, weight: 99 }, DEFAULT_AXES.axes[1]!],
      }),
    ).toThrow(/weight/i);
    expect(() =>
      parseAxesConfig({
        ...DEFAULT_AXES,
        axes: [{ ...DEFAULT_AXES.axes[0]!, id: "Decision Impact" }, DEFAULT_AXES.axes[1]!],
      }),
    ).toThrow(/lowercase/i);
    expect(parseAxesConfig(DEFAULT_AXES).axes.length).toBe(DEFAULT_AXES.axes.length);
  });

  it("rejects configurations the matrix cannot draw", () => {
    expect(() => validateAxes({ ...DEFAULT_AXES, axes: [DEFAULT_AXES.axes[0]!] })).toThrow(/two axes/i);
    expect(() => validateAxes({ ...DEFAULT_AXES, y_axis: DEFAULT_AXES.x_axis })).toThrow(/different axes/i);
    expect(() => validateAxes({ ...DEFAULT_AXES, x_axis: "nope" })).toThrow(/configured axes/i);
    expect(() => validateAxes({ ...DEFAULT_AXES, bands: { high: 30, medium: 40 } })).toThrow(/threshold/i);
    expect(validateAxes(DEFAULT_AXES)).toBe(DEFAULT_AXES);
  });
});

describe("timeline build", () => {
  it("walks months without drifting off the end of a month", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2026-03-15", 9)).toBe("2026-12-15");
    expect(monthsBetween("2026-01-10", "2026-03-10")).toBe(3);
  });

  const validated = (gapId: string, band: "high" | "medium" | "low", isValidated = true) => ({
    gap_id: gapId,
    version: "fixture",
    axis_scores: { decision_impact: 80 },
    suggested_band: band,
    suggested_rationale: "seeded",
    band,
    validated: isValidated,
    rationale: isValidated ? "seeded" : null,
    actor_name: "Test",
    at: "2026-01-01T00:00:00.000Z",
  });

  /** Every forecastable candidate is estimated in full, so the layout is exercised on supplied values only. */
  const estimateAll = (state: ReturnType<typeof buildSeed>, placements: ReturnType<typeof validated>[]) =>
    new Map(
      timelineCandidates({ state, placements }).filter((candidate) => candidate.tactic.status !== "completed").map((candidate) => [
        candidate.id,
        { start_offset_months: 2, duration_months: 6, readout_lag_months: 1, rationale: "estimated" },
      ]),
    );

  it("lays out only the values it is given and never dates a tactic on its own", () => {
    const state = buildSeed();
    const bare = buildTimeline({ state, placements: [], anchor: "2026-01-01" });
    // Seed tactics carry a start date but no designed duration: nothing is invented.
    expect(bare.activities).toHaveLength(0);
    expect(bare.pending.length).toBeGreaterThan(0);
    for (const row of bare.pending) expect(row.missing).toContain("duration");

    const model = buildTimeline({
      state,
      placements: [],
      estimates: estimateAll(state, []),
      anchor: "2026-01-01",
    });
    const historicalPending = bare.pending.filter((row) =>
      state.tactics.find((tactic) => tactic.id === row.tactic_id)?.status === "completed");
    expect(model.pending).toEqual(historicalPending);
    expect(model.activities.length).toBe(bare.pending.length - historicalPending.length);
    for (const activity of model.activities) {
      const tactic = state.tactics.find((row) => row.id === activity.tactic_id)!;
      expect(activity.start_date).toBe(tactic.start_date ?? "2026-03-01");
      expect(activity.end_date).toBe(addMonths(activity.start_date, 6));
      expect(activity.readout_date).toBe(tactic.evidence_available ?? addMonths(activity.end_date, 1));
      expect(activity.meta.schedule_basis.end).toBe("model");
      expect(activity.depends_on).toEqual([]);
    }
    expect(model.lanes.map((lane) => lane.id)).toEqual(["high", "medium", "low", "unprioritized", "addressed"]);
    expect(model.window.months).toBeGreaterThan(0);
  });

  it("lanes an activity only by a validated band", () => {
    const state = buildSeed();
    const probe = timelineCandidates({ state, placements: [] }).find((candidate) => candidate.band !== "addressed")!;
    const gapId = probe.gap_ids.find((id) => {
      const gap = state.gaps.find((row) => row.id === id);
      return gap && displayedGapStatus(gap) !== "validated_addressed";
    })!;
    const others = probe.gap_ids.filter((id) => id !== gapId);
    const suggestedOnly = [validated(gapId, "high", false), ...others.map((id) => validated(id, "high", false))];
    const unvalidated = timelineCandidates({ state, placements: suggestedOnly }).find((row) => row.id === probe.id)!;
    expect(unvalidated.band).toBe("unprioritized");

    const placed = [validated(gapId, "medium"), ...others.map((id) => validated(id, "low", false))];
    const model = buildTimeline({ state, placements: placed, estimates: estimateAll(state, placed), anchor: "2026-01-01" });
    const activity = model.activities.find((row) => row.id === probe.id)!;
    expect(activity.band).toBe("medium");
    expect(activity.lane).toBe("medium");
  });

  it("gates a model-dated start on the readouts the model proposed it depends on, without accepting the dependency", () => {
    const state = buildSeed();
    const [upstream, downstream] = timelineCandidates({ state, placements: [] });
    // The downstream tactic has no start of its own, so its start is the model's to set.
    const tactic = state.tactics.find((row) => row.id === downstream!.tactic.id)!;
    tactic.start_date = null;
    tactic.evidence_available = null;
    const model = buildTimeline({
      state,
      placements: [],
      estimates: estimateAll(state, []),
      dependencies: new Map([
        [downstream!.id, { upstream: [{ id: upstream!.id, reason: "reports its results" }] }],
      ]),
      anchor: "2020-01-01",
    });
    const before = model.activities.find((row) => row.id === upstream!.id)!;
    const after = model.activities.find((row) => row.id === downstream!.id)!;
    // The dependency is a proposal (KAN-85): it gates the estimate's layout, never a saved schedule.
    expect(after.depends_on).toEqual([]);
    expect(after.meta.proposed_dependencies).toEqual([{ id: upstream!.id, reason: "reports its results" }]);
    expect(after.start_date).toBe(before.readout_date);
    expect(after.end_date).toBe(addMonths(after.start_date, 6));
  });

  it("keeps a user's saved dates when it rebuilds", () => {
    const state = buildSeed();
    const first = buildTimeline({ state, placements: [], estimates: estimateAll(state, []), anchor: "2026-01-01" });
    const target = first.activities[0]!;
    const second = buildTimeline({
      state,
      placements: [],
      anchor: "2026-01-01",
      overrides: [
        {
          id: target.id,
          start_date: "2027-05-01",
          end_date: "2027-11-01",
          readout_date: "2027-12-01",
          lane: target.lane,
          depends_on: [],
        },
      ],
    });
    const moved = second.activities.find((activity) => activity.id === target.id)!;
    expect(moved.start_date).toBe("2027-05-01");
    expect(moved.end_date).toBe("2027-11-01");
    expect(moved.readout_date).toBe("2027-12-01");
    expect(moved.meta.schedule_basis.start).toBe("saved");
  });
});
