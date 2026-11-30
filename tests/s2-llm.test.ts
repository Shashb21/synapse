import * as tables from "@/lib/iegp/schema";
import { eq } from "drizzle-orm";
import { db } from "@/modules/kernel/db";
import { sourceFiles } from "@/modules/stages/s0-upload/schema";
import { parsedDocuments } from "@/modules/stages/s1-parse/schema";
import { gapCandidates } from "@/modules/stages/s2-gap-extract/schema";
import { acceptGapMergeSuggestion, acceptGapSplitSuggestion, rejectGapSuggestionKeepingCandidate } from "@/modules/stages/s2-gap-extract/suggestions";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/iegp/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/iegp/store")>();
  return { ...actual, commitExtractedRecords: vi.fn(actual.commitExtractedRecords) };
});

import "@/modules";
import { runStage } from "@/modules/kernel/run";
import { wipePlatform } from "@/modules/kernel/db";
import type { ModuleContext, ResolvedRoute } from "@/modules/kernel/contracts";
import { NoRouteError } from "@/modules/llm/provider";
import { promoteGapCandidate } from "@/app/api/iegp/promote-candidates";
import { isLiveGap } from "@/lib/iegp/engine";
import { editSourceBlock, mergeSourceBlocks, reparseSourceBlocks } from "@/lib/iegp/source-blocks";
import { commitExtractedRecords, createGap, loadState, persistSourceAndBlocks, resetDemoSetup } from "@/lib/iegp/store";
import { listParsedDocuments } from "@/modules/stages/s1-parse/module";
import { gapExtractModule } from "@/modules/stages/s2-gap-extract/module";

/**
 * The model path of S2, with a scripted model in place of a provider: a model
 * proposer that is re-asked for incomplete rows, a model critic whose failure
 * fails the run, and a model judge that decides acceptance and duplicates.
 */

const ACTOR = { name: "S2 LLM Test", function: "medical_affairs" as const };

type Call = { purpose: string; body: Record<string, unknown> | null; system: string };
type Script = (call: Call) => unknown;

function route(connected: boolean): ResolvedRoute {
  return {
    stage: "S2",
    provider_id: "anthropic-claude",
    provider_label: "Claude",
    model: "claude-test",
    auth: connected ? "api_key" : "none",
    connected,
    params: { temperature: 0, max_tokens: 4096 },
    fallbacks: [],
    degraded: false,
    reason: connected ? null : "No LLM provider has an API key. Set one in the server environment (status in /admin/control).",
  };
}

function context(script: Script, connected = true): { ctx: ModuleContext; calls: Call[] } {
  const calls: Call[] = [];
  const ctx: ModuleContext = {
    ai: true,
    workspace_id: "default",
    actor: ACTOR,
    role: "medical_affairs",
    route: route(connected),
    run: { id: "test", step: async (_name, fn) => fn(), note: () => {}, steps: () => [] },
    complete: async ({ purpose, user, system }) => {
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(user) as Record<string, unknown>;
      } catch {
        // The first proposal prompt is prose, not JSON.
      }
      const call = { purpose, body, system };
      calls.push(call);
      return script(call);
    },
  };
  return { ctx, calls };
}

const QUOTE_A = "Payers asked for comparative effectiveness data versus standard of care.";
const QUOTE_B = "Clinicians do not know how long patients stay on therapy in routine practice.";

const gapA = {
  name: "Comparative effectiveness vs SoC",
  statement: "How does the asset compare with standard of care on effectiveness?",
  domain: "comparative_effectiveness",
  source_quote: QUOTE_A,
};
const gapB = {
  name: "Real-world persistence",
  statement: "How long do patients persist on therapy in routine practice?",
  domain: "treatment_patterns",
  source_quote: QUOTE_B,
};

const subjectsOf = (call: Call, key: "candidates") =>
  ((call.body?.[key] as { subject?: string; id?: string; decide?: boolean }[]) ?? [])
    .filter((row) => row.decide !== false)
    .map((row) => (row.subject ?? row.id)!);
const keepAll = (call: Call) => ({
  critiques: subjectsOf(call, "candidates").map((subject) => ({
    subject,
    verdict: "keep",
    confidence: 81,
    note: `holds: ${subject}`,
  })),
});

describe("S2 on the model path", () => {
  let documentId = "";
  let sourceId = "";
  let planGapId = "";
  let savedStub: string | undefined;
  const L1 = () => `${documentId}-L001`;
  const L2 = () => `${documentId}-L002`;

  beforeAll(async () => {
    await resetDemoSetup();
    await wipePlatform(["source_files", "parsed_documents", "gap_candidates"]);
    const lead = { actor: ACTOR, role: "medical_affairs" as const };
    await runStage({ stage: "S0", input: { demo_ids: ["heor-interview"] }, ...lead });
    await runStage({ stage: "S1", input: {}, ...lead });
    documentId = (await listParsedDocuments())[0]!.id;
    sourceId = (await listParsedDocuments([documentId]))[0]!.source_id;
    const { listSourceBlocks } = await import("@/lib/iegp/source-blocks");
    const currentBlock = (await listSourceBlocks(sourceId))[0]!;
    await editSourceBlock({
      block_id: currentBlock.id,
      text: `${currentBlock.text}\n\n${QUOTE_A}\n\n${QUOTE_B}`,
      actor: ACTOR,
      rationale: "Include the scripted model citations in the editable source fixture.",
    });
    await createGap({
      statement: "No comparative effectiveness data versus standard of care for the payer dossier.",
      domain: "comparative_effectiveness",
      actor_name: ACTOR.name,
      actor_function: ACTOR.function,
    });
    planGapId = (await loadState()).gaps.filter(isLiveGap).at(-1)!.id;
  }, 60_000);

  beforeEach(() => {
    savedStub = process.env.SYNAPSE_TEST_STUB_LLM;
    delete process.env.SYNAPSE_TEST_STUB_LLM;
    vi.mocked(commitExtractedRecords).mockClear();
  });
  afterEach(() => {
    if (savedStub === undefined) delete process.env.SYNAPSE_TEST_STUB_LLM;
    else process.env.SYNAPSE_TEST_STUB_LLM = savedStub;
  });

  const input = (dry_run = true) =>
    gapExtractModule.inputSchema.parse({ document_ids: [documentId], dry_run });

  const includeCurrentEvidence = async (...quotes: string[]) => {
    const { listSourceBlocks } = await import("@/lib/iegp/source-blocks");
    const block = (await listSourceBlocks(sourceId))[0]!;
    const missing = quotes.filter(quote => !block.text.includes(quote));
    if (missing.length) {
      await editSourceBlock({
        block_id: block.id,
        text: `${block.text}\n\n${missing.join("\n\n")}`,
        actor: ACTOR,
        rationale: "Include the scripted model citations in the editable source fixture.",
      });
    }
  };

  it("retains an evidenced gap when its domain is not recorded", async () => {
    const { ctx } = context(call => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [{ ...gapB, domain: "not_recorded" }] };
      if (call.purpose === "gap-critic") return keepAll(call);
      return { decisions: [{ subject: L1(), verdict: "accept", confidence: 75, reason: "A question is documented", duplicate_of: null }] };
    });
    const { output } = await gapExtractModule.run(input(), ctx);
    expect(output.accepted[0]).toMatchObject({ domain: "not_recorded", source_quote: QUOTE_B });
  });

  it("throws before doing anything when no LLM is connected", async () => {
    const { ctx, calls } = context(() => ({}), false);
    await expect(gapExtractModule.run(input(), ctx)).rejects.toBeInstanceOf(NoRouteError);
    await expect(gapExtractModule.run(input(), ctx)).rejects.toThrow(/control/);
    expect(calls).toHaveLength(0);
  });

  it("re-asks for an invalid domain and a missing quote, and commits the judge's duplicate_of", async () => {
    vi.mocked(commitExtractedRecords).mockImplementationOnce(async () => ({
      need_ids: ["NEED-X"],
      gap_ids: ["G-NEW"],
      tactic_ids: [],
      merged_gap_ids: [],
      skipped_tactic_ids: [],
      gap_id_by_row: {},
      suggestion_id_by_row: {},
      flagged_gap_ids: [],
    }));
    const { ctx, calls } = context((call) => {
      if (call.purpose.startsWith("gap-proposer:")) {
        return { gaps: [gapA, { ...gapB, domain: "real_world_stuff", source_quote: "" }] };
      }
      if (call.purpose.startsWith("gap-reviser:")) return { gaps: [{ id: L2(), ...gapB }] };
      if (call.purpose === "gap-critic") return keepAll(call);
      return {
        decisions: [
          { subject: L1(), verdict: "accept", confidence: 77, reason: "adds payer provenance", duplicate_of: planGapId },
          { subject: L2(), verdict: "accept", confidence: 66, reason: "new decision question", duplicate_of: null },
        ],
      };
    });

    const { output } = await gapExtractModule.run(input(false), ctx);

    const reviser = calls.filter((call) => call.purpose.startsWith("gap-reviser:"));
    expect(reviser).toHaveLength(1);
    const asked = (reviser[0]!.body!.candidates as { id: string; problems: string[] }[])[0]!;
    expect(asked.id).toBe(L2());
    expect(asked.problems.join(" ")).toMatch(/domain "real_world_stuff"/);
    expect(asked.problems.join(" ")).toMatch(/source_quote is missing/);
    const critics = calls.filter((call) => call.purpose === "gap-critic");
    expect(critics.length).toBeGreaterThanOrEqual(1);
    expect(critics.length).toBeLessThanOrEqual(3);

    const judge = calls.filter((call) => call.purpose === "gap-judge");
    expect(judge).toHaveLength(1);
    expect(calls.indexOf(judge[0]!)).toBeGreaterThan(calls.indexOf(critics.at(-1)!));
    expect(judge[0]!.body!.plan_gaps).toContainEqual(expect.objectContaining({ id: planGapId }));

    expect(output.mode).toBe("llm");
    const byId = new Map(output.accepted.map((row) => [row.id, row]));
    expect(byId.get(L1())).toMatchObject({ score: 77, duplicate_of: planGapId, source_quote: QUOTE_A });
    expect(byId.get(L2())).toMatchObject({ score: 66, duplicate_of: null, domain: "treatment_patterns", source_quote: QUOTE_B });

    const commit = vi.mocked(commitExtractedRecords).mock.calls[0]![0];
    expect(commit.gaps.map((gap) => [gap.id, gap.duplicate_of])).toEqual([
      [L1(), planGapId],
      [L2(), null],
    ]);
    expect(output.committed_gap_ids).toEqual(["G-NEW"]);
  });

  it("keeps a reviewed overlap and a committed gap when the judge reverses their classifications", async () => {
    const { rejectGapSuggestion } = await import("@/lib/iegp/store");
    const firstQuote = "The fictional Oriole cohort needs comparative survival data.";
    const reviewQuote = "The fictional Oriole cohort also needs comparative hospitalization data.";
    const newQuote = "The fictional Oriole cohort needs adherence data.";
    const overlap = { match: "overlaps", match_gap_id: planGapId, shared_part: "Comparative data",
      new_part: "Hospitalization", merged_name: "Comparative outcomes", merged_statement: "Compare both outcomes",
      split_name: "Hospitalizations", split_statement: "How often do hospitalizations occur?" };
    const doc = (await listParsedDocuments([documentId]))[0]!;
    const { addSourceBlock, editSourceBlock } = await import("@/lib/iegp/source-blocks");
    const block = await addSourceBlock({ source_id: doc.source_id, text: firstQuote + " " + reviewQuote,
      actor: ACTOR, rationale: "Record both interview questions." });
    const execute = (rerun: boolean) => {
      const {ctx} = context(call => {
        if (call.purpose.startsWith("gap-proposer:")) return {gaps: [
          {...gapA, statement: rerun ? "What data are available on comparative survival?" : "What is the comparative survival?",
            domain: rerun ? "treatment_patterns" : gapA.domain, name: rerun ? "Survival comparison" : "Survival", source_quote: firstQuote},
          {...gapA, statement: rerun ? "What evidence is available on comparative hospitalization?" : "What is comparative hospitalization?",
            domain: rerun ? "treatment_patterns" : gapA.domain, name: rerun ? "Admissions" : "Hospitalization", source_quote: reviewQuote},
          ...(rerun ? [{...gapB, source_quote: newQuote}, {...gapA, statement: "What is comparative hospitalization?", source_quote: reviewQuote}] : []),
        ]};
        if (call.purpose === "gap-critic") return keepAll(call);
        return {decisions: subjectsOf(call, "candidates").map((subject, index) => ({
          subject, verdict: "accept", confidence: 90, reason: "Source evidence",
          ...(index === (rerun ? 0 : 1) ? overlap : { match: "new" }),
        }))};
      });
      ctx.run.id = rerun ? "repeat-gap-run" : "initial-gap-run";
      return gapExtractModule.run(input(false), ctx);
    };
    const first = await execute(false);
    expect(first.output.committed_gap_ids).toHaveLength(1);
    expect(first.output.suggestion_ids).toHaveLength(1);
    await rejectGapSuggestion({suggestion_id: first.output.suggestion_ids[0]!, rationale: "Reviewed by panel",
      actor_name: ACTOR.name, actor_function: ACTOR.function});
    process.env.SYNAPSE_TEST_STUB_LLM = "1";
    try {
      await runStage({ stage: "S1", input: { file_ids: [doc.file_id] }, actor: ACTOR, role: ACTOR.function });
    } finally { delete process.env.SYNAPSE_TEST_STUB_LLM; }
    const current = (await listParsedDocuments()).find(row => row.source_id === doc.source_id)!;
    expect(current.id).not.toBe(documentId);
    await editSourceBlock({ block_id: block.id, text: block.text + " " + newQuote, actor: ACTOR, rationale: "Add the panel's adherence question." });
    const before = await loadState();
    const repeats = await Promise.all([execute(true), execute(true)]);
    const after = await loadState();
    expect(repeats.flatMap(run => run.output.committed_gap_ids)).toHaveLength(1);
    expect(after.gaps.length).toBe(before.gaps.length + 1);
    expect(after.needs.length).toBe(before.needs.length + 1);
    expect(after.gap_suggestions).toEqual(before.gap_suggestions);
    expect(after.needs).toContainEqual(expect.objectContaining({source_quote: newQuote, block_id: block.id, run_id: "repeat-gap-run"}));
    expect(repeats[0]!.output.accepted.every(row => row.document_id === current.id)).toBe(true);
    documentId = current.id;
  });

  it("joins repeat evidence to a promoted gap after its overlap was rejected", async () => {
    const original = { ...gapA, source_quote: "The Finch panel requests comparative effectiveness data." };
    const repeat = { ...gapA, source_quote: "The Finch committee confirmed the same evidence need." };
    await includeCurrentEvidence(original.source_quote, repeat.source_quote);
    const run = (corroborate: boolean) => {
      const { ctx } = context(call => {
        if (call.purpose.startsWith("gap-proposer:")) return { gaps: corroborate ? [original, repeat] : [original] };
        if (call.purpose === "gap-critic") return keepAll(call);
        const subjects = subjectsOf(call, "candidates");
        return { decisions: subjects.map((subject, index) => ({
          subject, verdict: "accept", confidence: 90, reason: "Finch evidence",
          ...(corroborate
            ? index === 0 ? { match: "new" } : { match: "same", same_as_candidate: subjects[0] }
            : {
              match: "overlaps", match_gap_id: planGapId, shared_part: "Comparative data",
              new_part: "Finch cohort", merged_name: "Comparative outcomes", merged_statement: "Compare both cohorts",
              split_name: "Finch outcomes", split_statement: "What are the outcomes for the Finch cohort?",
            }),
        })) };
      });
      ctx.run.id = corroborate ? "finch-repeat" : "finch-overlap";
      return gapExtractModule.run(input(false), ctx);
    };

    const who = { actor_name: ACTOR.name, actor_function: ACTOR.function };
    const { output: initial } = await run(false);
    const suggestionId = initial.suggestion_ids[0]!;
    const candidateId = (await loadState()).gap_suggestions.find(row => row.id === suggestionId)!.candidate_row_id!;
    await rejectGapSuggestionKeepingCandidate({
      suggestion_id: suggestionId, rationale: "Keep the original plan gap as written.", ...who,
    });
    const promotedId = await promoteGapCandidate({
      candidate_id: candidateId, rationale: "Track the question in a separate gap.", ...who,
    });

    const { output } = await run(true);
    expect(output.committed_gap_ids).toEqual([]);
    expect(output.joined_gap_ids).toEqual([promotedId]);
    const state = await loadState();
    const corroboration = state.needs.find(need => need.source_quote === repeat.source_quote);
    expect(corroboration).toBeDefined();
    expect(state.need_gap_links).toContainEqual(expect.objectContaining({
      need_id: corroboration!.id, gap_id: promotedId,
    }));
    expect(state.gap_suggestions.find(row => row.id === suggestionId)?.status).toBe("rejected");
  });

  it("keeps a fresh overlap pending when all supporting blocks become stale", async () => {
    const { addSourceBlock } = await import("@/lib/iegp/source-blocks");
    const { acceptGapMerge, acceptGapSplit } = await import("@/lib/iegp/store");
    const doc = (await listParsedDocuments([documentId]))[0]!;
    const quote = "Both copies describe the Hazel cost study.";
    const blockInput = { source_id: doc.source_id, text: quote, actor: ACTOR, rationale: "Record the passage." };
    const blocks = [await addSourceBlock(blockInput), await addSourceBlock(blockInput)];
    const { ctx } = context(call => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [{...gapA, source_quote: quote, block_id: blocks[0]!.id}] };
      if (call.purpose === "gap-critic") return keepAll(call);
      return { decisions: subjectsOf(call, "candidates").map(subject => ({ subject, verdict: "accept", confidence: 90,
        reason: "Hazel study", match: "overlaps", match_gap_id: planGapId, shared_part: "Costs", new_part: "Admissions",
        merged_name: "Cost and admissions", merged_statement: "What are the costs and admissions?",
        split_name: "Admissions", split_statement: "What are the admissions?" })) };
    });
    const { output } = await gapExtractModule.run(input(false), ctx);
    const suggestion_id = output.suggestion_ids[0]!;
    expect((await loadState()).gap_suggestions.find(row => row.id === suggestion_id)).toMatchObject({block_id: blocks[0]!.id});
    // Source-block edits refuse to orphan an active citation. Bypass that edit
    // guard here to model a stale imported record and exercise the later human
    // acceptance guard that re-resolves the citation from current source text.
    for (const block of blocks) await db().delete(tables.sourceBlocks).where(eq(tables.sourceBlocks.id, block.id));
    const before = await loadState();
    for (const decide of [acceptGapMerge, acceptGapSplit]) {
      await expect(decide({suggestion_id, actor_name: ACTOR.name, actor_function: ACTOR.function, rationale: "Review current source."}))
        .rejects.toMatchObject({ code: "conflict", status: 409, message: expect.stringMatching(/source passage changed/i) });
    }
    expect(await loadState()).toEqual(before);
  });

  it("claims repeated findings within a batch and keeps distinct questions citing the same sentence on rerun", async () => {
    const quote = "The fictional Finch review requests comparative effectiveness and persistence.";
    await includeCurrentEvidence(quote);
    const run = (includePersistence: boolean) => {
      const { ctx } = context(call => {
        if (call.purpose.startsWith("gap-proposer:")) return { gaps: [
          { ...gapA, source_quote: quote }, { ...gapA, source_quote: quote },
          ...(includePersistence ? [{ ...gapB, source_quote: quote }] : []),
        ] };
        if (call.purpose === "gap-critic") return keepAll(call);
        return { decisions: subjectsOf(call, "candidates").map(subject => ({
          subject, verdict: "accept", match: "new", confidence: 90, reason: "Finch source",
        })) };
      });
      return gapExtractModule.run(input(false), ctx);
    };
    const first = await run(false);
    expect(first.output.committed_gap_ids).toHaveLength(1);
    const { editNeed } = await import("@/lib/iegp/store");
    await editNeed({ need_id: first.output.committed_need_ids[0]!, statement: "The panel refined this question.",
      actor_name: ACTOR.name, actor_function: ACTOR.function, rationale: "Record the reviewed wording." });
    expect((await run(true)).output.committed_gap_ids).toHaveLength(1);
    expect((await run(true)).output.committed_gap_ids).toEqual([]);
  });

  it("follows sibling links through aliases and stops at recorded evidence", async () => {
    const quote = (letter: string) => `Aster finding ${letter}.`;
    await includeCurrentEvidence(...["A", "B", "D", "E", "F"].map(quote));
    const run = (letters: string[], targets: (number | null)[]) => {
      const { ctx } = context(call => {
        if (call.purpose.startsWith("gap-proposer:")) return { gaps: letters.map(letter => ({...gapA, source_quote: quote(letter)})) };
        if (call.purpose === "gap-critic") return keepAll(call);
        const ids = subjectsOf(call, "candidates");
        return { decisions: ids.map((subject, i) => ({ subject, verdict: "accept", confidence: 90, reason: "Aster record",
          ...(targets[i] == null ? { match: "new" } : { match: "same", same_as_candidate: ids[targets[i]!] }) })) };
      });
      return gapExtractModule.run(input(false), ctx);
    };
    const first = await run(["A", "B", "A", "D"], [3, 2, null, null]);
    expect(first.output.committed_gap_ids).toHaveLength(1);
    expect(first.output.committed_need_ids).toHaveLength(3);
    const second = await run(["E", "D", "F"], [1, 2, null]);
    expect(second.output.committed_gap_ids).toHaveLength(1);
    const state = await loadState();
    const corroboration = state.needs.find(row => row.source_quote === quote("E"))!;
    expect(state.need_gap_links).toContainEqual(expect.objectContaining({need_id: corroboration.id, gap_id: first.output.committed_gap_ids[0]}));
  });

  it.each([false, true])("corroborates the live rewrite successor with accepted overlap history %s", async (mergeOverlap) => {
    const { db } = await import("@/lib/iegp/db");
    const { sql } = await import("drizzle-orm");
    const { gapResolutionVersion } = await import("@/lib/iegp/relationship-version");
    const { rewritePartialGap } = await import("@/lib/iegp/store");
    const subjectName = mergeOverlap ? "Rowan" : "Vale";
    const originalQuote = `The fictional ${subjectName} assessment requests comparative effectiveness.`;
    const newQuote = `The fictional ${subjectName} committee confirmed the same comparison is needed.`;
    const who = { actor_name: ACTOR.name, actor_function: ACTOR.function };
    await includeCurrentEvidence(originalQuote, newQuote);
    const targetId = mergeOverlap
      ? await createGap({ statement: "What is the comparative effectiveness in the Rowan cohort?", ...who })
      : null;
    const run = (corroborate: boolean) => {
      const { ctx } = context(call => {
        if (call.purpose.startsWith("gap-proposer:")) return { gaps: [
          { ...gapA, source_quote: originalQuote },
          ...(corroborate ? [{ ...gapA, source_quote: newQuote }] : []),
        ] };
        if (call.purpose === "gap-critic") return keepAll(call);
        const ids = subjectsOf(call, "candidates");
        return { decisions: ids.map((subject, index) => ({
          subject, verdict: "accept", confidence: 90, reason: `${subjectName} evidence`,
          ...(index ? { match: "same", same_as_candidate: ids[0] } : !corroborate && targetId ? {
            match: "overlaps", match_gap_id: targetId, shared_part: "Comparative data",
            new_part: "Panel outcomes", merged_name: "Comparative outcomes", merged_statement: "Compare both cohorts",
            split_name: "Panel outcomes", split_statement: "What are the panel outcomes?",
          } : { match: "new" }),
        })) };
      });
      return gapExtractModule.run(input(false), ctx);
    };
    const { output: initial } = await run(false);
    const originalId = targetId
      ? (await acceptGapMergeSuggestion({
        suggestion_id: initial.suggestion_ids[0]!, rationale: "Include the panel outcomes.", ...who,
      })).gap_id
      : initial.committed_gap_ids[0]!;
    const historicalNeedId = (await loadState()).needs.find(need => need.source_quote === originalQuote)!.id;
    await db().execute(sql`UPDATE gaps SET status = 'validated_partial', computed_status = 'validated_partial' WHERE id = ${originalId}`);
    const successorId = await rewritePartialGap({
      gap_id: originalId, expected_resolution: gapResolutionVersion(await loadState(), originalId),
      name: "Remaining Vale comparison", status: "validated_open", note: "Keep the unanswered comparison.",
      actor_name: ACTOR.name, actor_function: ACTOR.function,
    });
    const rewritten = await loadState();
    if (mergeOverlap) {
      expect(rewritten.gap_suggestions).toContainEqual(expect.objectContaining({
        id: initial.suggestion_ids[0], status: "merged", gap_id: originalId,
      }));
    }
    expect(rewritten.need_gap_links.filter(link => link.need_id === historicalNeedId).map(link => link.gap_id))
      .toEqual(expect.arrayContaining([originalId, successorId]));

    const { output } = await run(true);
    expect(output.committed_gap_ids).toEqual([]);
    expect(output.joined_gap_ids).toEqual([successorId]);
    expect((await loadState()).need_gap_links).toContainEqual(expect.objectContaining({
      need_id: output.committed_need_ids[0], gap_id: successorId,
    }));
  });

  it("discards a frozen run when a reviewer edits its source during the model call", async () => {
    const { editSourceBlock, listSourceBlocks } = await import("@/lib/iegp/source-blocks");
    const sourceId = (await listParsedDocuments([documentId]))[0]!.source_id;
    const block = (await listSourceBlocks(sourceId))[0]!;
    const { ctx } = context(async call => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [{ ...gapA, source_quote: block.text }] };
      if (call.purpose === "gap-critic") return keepAll(call);
      await editSourceBlock({ block_id: block.id, text: block.text + " Updated during extraction.", actor: ACTOR, rationale: "Correct source wording." });
      return { decisions: subjectsOf(call, "candidates").map(subject => ({
        subject, verdict: "accept", match: "new", confidence: 90, reason: "Source",
      })) };
    });
    const before = await loadState();
    await expect(gapExtractModule.run(input(false), ctx)).rejects.toThrow(/source.*changed/i);
    expect((await loadState()).gaps).toEqual(before.gaps);
  });

  it("fails the run when the model never supplies a source quote", async () => {
    const { ctx } = context((call) => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [{ ...gapA, source_quote: "" }] };
      if (call.purpose.startsWith("gap-reviser:")) return { gaps: [{ id: L1(), ...gapA, source_quote: "" }] };
      return {};
    });
    await expect(gapExtractModule.run(input(), ctx)).rejects.toThrow(/did not return a complete gap revision/);
  });

  it("rethrows when the model critic fails instead of scoring by rule", async () => {
    const { ctx } = context((call) => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [gapA] };
      if (call.purpose === "gap-critic") throw new Error("critic provider down");
      return {};
    });
    await expect(gapExtractModule.run(input(), ctx)).rejects.toThrow(/critic provider down/);
  });

  it("fails the run when the critic never reviews a candidate", async () => {
    const { ctx } = context((call) => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [gapA, gapB] };
      if (call.purpose === "gap-critic") return { critiques: [{ subject: L1(), verdict: "keep", confidence: 70, note: "ok" }] };
      return {};
    });
    await expect(gapExtractModule.run(input(), ctx)).rejects.toThrow(/did not return a complete review/);
  });

  it("retries a duplicated critic review without re-asking an accepted sibling", async () => {
    let first = true;
    const { ctx, calls } = context((call) => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [gapA, gapB] };
      if (call.purpose === "gap-critic") {
        const answer = keepAll(call);
        if (first) {
          first = false;
          answer.critiques.push(answer.critiques[1]!);
        }
        return answer;
      }
      return { decisions: subjectsOf(call, "candidates").map((subject) => ({
        subject, verdict: "accept", confidence: 90, reason: "Supported by the supplied quote", match: "new",
      })) };
    });

    await gapExtractModule.run(input(), ctx);

    const reviews = calls.filter((call) => call.purpose === "gap-critic");
    const firstCandidate = (reviews[0]!.body!.candidates as { review_criteria?: string; source_quote: string; source_block?: { text: string } }[])[0]!;
    expect(firstCandidate.review_criteria).toMatch(/atomic, decision-relevant evidence gaps/i);
    expect(firstCandidate.source_block?.text).toContain(firstCandidate.source_quote);
    expect(subjectsOf(reviews[1]!, "candidates")).toEqual([L2()]);
    expect((reviews[1]!.body!.candidates as { problem?: string }[])[0]!.problem).toMatch(/duplicate/i);
  });

  it("sends objections to the proposer and keeps a sibling duplicate as a repeat of the one it matches (KAN-74)", async () => {
    let critiques = 0;
    let judged = 0;
    const { ctx, calls } = context((call) => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [gapA, { ...gapA, name: "Same question again" }] };
      if (call.purpose.startsWith("gap-reviser:")) {
        return { gaps: [{ id: L2(), ...gapA, name: "Versus SoC, reworded", statement: "Is the asset more effective than standard of care?" }] };
      }
      if (call.purpose === "gap-critic") {
        critiques += 1;
        return {
          critiques: subjectsOf(call, "candidates").map((subject) => ({
            subject,
            verdict: critiques === 1 && subject === L2() ? "revise" : "keep",
            confidence: 60,
            note: subject === L2() ? `same question as ${L1()}` : "holds",
          })),
        };
      }
      judged += 1;
      // First answer points at a plan gap that does not exist: it must be re-asked.
      const bogus = judged === 1 ? "G-DOES-NOT-EXIST" : null;
      return {
        decisions: [
          { subject: L1(), verdict: "accept", confidence: 90, reason: "the stronger wording", duplicate_of: bogus },
          { subject: L2(), verdict: "accept", confidence: 85, reason: "repeats the first", match: "same", same_as_candidate: L1() },
        ],
      };
    });

    const { output } = await gapExtractModule.run(input(), ctx);

    const reviser = calls.filter((call) => call.purpose.startsWith("gap-reviser:"));
    expect(reviser).toHaveLength(1);
    const revising = (reviser[0]!.body!.candidates as { id: string; objection: string }[])[0]!;
    expect(revising).toMatchObject({ id: L2(), objection: `revise: same question as ${L1()}` });

    const judge = calls.filter((call) => call.purpose === "gap-judge");
    expect(judge).toHaveLength(2);
    const retry = (judge[1]!.body!.candidates as { subject: string; decide: boolean; problems?: string[] }[]);
    expect(retry.find((row) => row.subject === L1())).toMatchObject({ decide: true });
    expect(retry.find((row) => row.subject === L1())!.problems!.join(" ")).toMatch(/not a plan gap id/);
    expect(retry.find((row) => row.subject === L2())).toMatchObject({ decide: false });

    expect(output.accepted.map((row) => [row.id, row.score, row.duplicate_of])).toEqual([
      [L1(), 90, null],
      [L2(), 85, null],
    ]);
    expect(output.rejected).toHaveLength(0);
    const repeat = output.accepted.find((row) => row.id === L2())!;
    expect(repeat).toMatchObject({ match: "same", same_as_candidate: L1(), statement: "Is the asset more effective than standard of care?" });
    expect(repeat.critic_note).toMatch(/repeats the first/);
  });

  it("keeps no rule-based judgement in the production path", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../src/modules/stages/s2-gap-extract/module.ts"),
      "utf8",
    );
    for (const rule of ["similarRecord", "guessDomain", "gapNameFromStatement", "heuristicCritique", "TACTIC_SHAPED"]) {
      expect(source, rule).not.toContain(rule);
    }
  });
  it("keeps the cited block on stored gap candidates, suggestions and reviewed needs", async () => {
    const quote = "Fictional study asks about comparative safety.";
    const [document] = await db().select().from(parsedDocuments).where(eq(parsedDocuments.id, documentId));
    const blocks = ["overlap-first", "overlap-second"].map(id => ({
      id, text: quote, source_id: document.source_id, heading: id, location: id,
    }));
    await db().insert(tables.sourceBlocks).values(blocks);
    await db().update(parsedDocuments).set({ blocks }).where(eq(parsedDocuments.id, documentId));
    const { ctx } = context(call => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: blocks.map(block => ({ ...gapA, source_quote: quote, block_id: block.id })) };
      if (call.purpose === "gap-critic") return keepAll(call);
      return { decisions: subjectsOf(call, "candidates").map(subject => ({
        subject, verdict: "accept", match: "overlaps", match_gap_id: planGapId, confidence: 85, reason: "Partial overlap",
        shared_part: "Safety", new_part: "Comparison", merged_name: "Merged", merged_statement: "Merged comparison",
        split_name: "Separate", split_statement: "Distinct comparison",
      })) };
    });
    const { output } = await gapExtractModule.run(input(false), ctx);
    const persisted = await db().select().from(gapCandidates).where(eq(gapCandidates.source_quote, quote));
    expect(persisted.map(row => row.block_id).sort()).toEqual(["overlap-first", "overlap-second"]);
    const suggestions = (await loadState()).gap_suggestions.filter(row => output.suggestion_ids.includes(row.id));
    expect(suggestions.map(row => row.block_id).sort()).toEqual(["overlap-first", "overlap-second"]);
    const review = { rationale: "Checked cited passage", actor_name: ACTOR.name, actor_function: ACTOR.function };
    await acceptGapMergeSuggestion({ ...review, suggestion_id: suggestions.find(row => row.block_id === "overlap-first")!.id });
    await acceptGapSplitSuggestion({ ...review, suggestion_id: suggestions.find(row => row.block_id === "overlap-second")!.id });
    const needs = (await loadState()).needs.filter(row => row.source_quote === quote);
    expect(needs.map(row => row.block_id).sort()).toEqual(["overlap-first", "overlap-second", "overlap-second"]);
  });
  it("reconciles historical quote-only need rows on repeated extraction", async () => {
    const [document] = await db().select().from(parsedDocuments).where(eq(parsedDocuments.id, documentId));
    const reviewedStatement = gapA.statement;
    const unique = "One fictional source sentence.";
    const repeated = "Repeated fictional source sentence.";
    const block = (id: string, text: string) => ({ id, text, source_id: document.source_id, heading: id, location: id });
    const blocks = [block("unique", unique), block("first", repeated), block("second", repeated)];
    await db().insert(tables.sourceBlocks).values(blocks);
    await db().update(parsedDocuments).set({ blocks }).where(eq(parsedDocuments.id, documentId));
    const { need_ids } = await commitExtractedRecords({
      source_id: document.source_id, title: "Historical evidence", stakeholder_function: ACTOR.function,
      actor_name: ACTOR.name, actor_function: ACTOR.function, gaps: [], tactics: [],
      needs: [unique, repeated].map((quote, i) => ({ id: String(i), statement: reviewedStatement, source_quote: quote, gap_id: planGapId })),
    });
    await db().update(tables.gaps).set({ human_validated: true, new_source_at: null, new_source_need_id: null }).where(eq(tables.gaps.id, planGapId));
    let omitBlock = false;
    const { ctx } = context(call => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: blocks.map(b => ({ ...gapA, source_quote: b.text, block_id: omitBlock ? undefined : b.id })) };
      if (call.purpose === "gap-critic") return keepAll(call);
      return { decisions: subjectsOf(call, "candidates").map(subject => ({ subject, verdict: "accept", match: "same", match_gap_id: planGapId, confidence: 90, reason: "Same gap" })) };
    });
    const run = () => gapExtractModule.run(input(false), ctx);
    await reparseSourceBlocks({ source_id: document.source_id, sections: blocks });
    expect((await loadState()).needs.find(n => n.id === need_ids[1])).toMatchObject({ block_id: null });
    await run();
    await reparseSourceBlocks({ source_id: document.source_id, sections: blocks });
    await editSourceBlock({ block_id: "second", text: "Updated fictional passage.", rationale: "Revise passage", actor: ACTOR });
    expect((await loadState()).needs.find(n => n.id === need_ids[1])).toMatchObject({
      block_id: null, observed_block_ids: ["first", "second"],
    });
    await editSourceBlock({ block_id: "second", text: repeated, rationale: "Restore passage", actor: ACTOR });
    await run();
    await run();
    const state = await loadState();
    const needs = state.needs.filter(n => n.source_quote === unique || n.source_quote === repeated);
    expect(needs).toHaveLength(2);
    expect(needs.find(n => n.id === need_ids[0])).toMatchObject({ statement: reviewedStatement, block_id: "unique" });
    expect(needs.find(n => n.id === need_ids[1])).toMatchObject({ statement: reviewedStatement, block_id: null, observed_block_ids: ["first", "second"] });
    expect(state.gaps.find(g => g.id === planGapId)?.new_source_at).toBeNull();
    const later = block("later", unique);
    blocks.push(later);
    await db().insert(tables.sourceBlocks).values(later);
    await db().update(parsedDocuments).set({ blocks }).where(eq(parsedDocuments.id, documentId));
    await run();
    await run();
    omitBlock = true;
    await run();
    const after = await loadState();
    expect(after.needs.filter(n => n.source_quote === unique).map(n => n.block_id).sort()).toEqual(["later", "unique"]);
    expect(after.gaps.find(g => g.id === planGapId)?.new_source_need_id).toBe(after.needs.find(n => n.block_id === "later")?.id);
  });
  it("cites the surviving block when overlap extraction follows a source merge", async () => {
    const quote = "The fictional study lacks outpatient safety results.";
    const sections = [
      { heading: "Background", text: "Study background.", location: "1" },
      { heading: "Results", text: quote, location: "2" },
    ];
    const source = await persistSourceAndBlocks({
      title: "Fictional study", source_type: "advisory_board", stakeholder_function: ACTOR.function,
      text: sections.map(section => section.text).join("\n\n"), sections,
    });
    const [document] = await db().select().from(parsedDocuments).where(eq(parsedDocuments.id, documentId));
    const mergedDocumentId = "merged-document";
    const mergedFileId = "merged-source-file";
    const [file] = await db().select().from(sourceFiles).where(eq(sourceFiles.id, document.file_id));
    const parsedAt = new Date().toISOString();
    await db().insert(sourceFiles).values({ ...file, id: mergedFileId, source_id: source.source_id });
    await db().insert(parsedDocuments).values({
      ...document, id: mergedDocumentId, file_id: mergedFileId, source_id: source.source_id,
      parsed_at: parsedAt, blocks: source.blocks,
    });
    const merged = await mergeSourceBlocks({ block_id: source.blocks[0].id, rationale: "Join the study passage", actor: ACTOR });
    expect(merged.absorbed_id).toBe(source.blocks[1].id);
    const { ctx } = context(call => {
      if (call.purpose.startsWith("gap-proposer:")) return { gaps: [{ ...gapA, source_quote: quote }] };
      if (call.purpose === "gap-critic") return keepAll(call);
      return { decisions: subjectsOf(call, "candidates").map(subject => ({
        subject, verdict: "accept", match: "overlaps", match_gap_id: planGapId, confidence: 85, reason: "Partial overlap",
        shared_part: "Safety", new_part: "Outpatients", merged_name: "Merged", merged_statement: "Merged outpatient comparison",
        split_name: "Separate", split_statement: "Distinct outpatient comparison",
      })) };
    });
    const { output } = await gapExtractModule.run({ document_ids: [mergedDocumentId], dry_run: false }, ctx);
    expect(output.suggestion_ids).toHaveLength(1);
    const suggestionId = output.suggestion_ids[0]!;
    expect((await loadState()).gap_suggestions.find(row => row.id === suggestionId)?.block_id).toBe(merged.block_id);
    await acceptGapSplitSuggestion({
      suggestion_id: suggestionId, rationale: "Checked the merged passage",
      actor_name: ACTOR.name, actor_function: ACTOR.function,
    });
    const needs = (await loadState()).needs.filter(row => row.source_quote === quote);
    expect(needs.length).toBeGreaterThan(0);
    expect(needs.every(row => row.block_id === merged.block_id)).toBe(true);
  });
});
