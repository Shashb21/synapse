/** Offline production-stage regressions for complete source coverage and window-local revisions. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalParsedJson, sha256 } from "@/modules/development/documents";
import type { DevelopmentDocument } from "@/modules/development/schema";
import { executeDevelopmentSection } from "@/modules/development/stage-execution";
import type { JsonCompletion, RunHandle } from "@/modules/kernel/contracts";
import * as llm from "@/modules/kernel/llm";
import { EXTRACTION_SOURCE_LIMIT, extractionSections, quotedSourceExcerpt } from "@/modules/stages/extraction-sections";
import type { ParsedDocumentRecord } from "@/modules/stages/s1-parse/module";

const early = "The fictional North study tracks an unanswered safety question.";
const overlap = "The fictional East study tracks an unanswered persistence question.";
const boundary = "The fictional South study tracks an unanswered duration question.";
const late = "The fictional West study tracks an unanswered comparison question.";
const quotes = [early, overlap, boundary, late];
const filler = "x".repeat(100);
const recorder: RunHandle = { id: "trace", step: async (_name, fn) => fn(), note: () => {}, steps: () => [] };

function source() {
  const header = "## Fiction [block_id=long]\n";
  const text = early.padEnd(39_500 - header.length, "x") + overlap;
  const blocks = [
    { id: "long", heading: "Fiction", text: text.padEnd(39_980 - header.length, "x") + boundary + filler.repeat(430) + late, location: "1" },
    { id: "appendix", heading: "Appendix", text: early, location: "2" },
  ];
  const parsed = { blocks };
  return { id: "fiction", role: "source", compatibility: "compatible", filename: "fiction.txt", sha256: "fiction", parsed_at: "2026-01-01", parser: { name: "fiction", version: "1" }, parsed, parsed_sha256: sha256(canonicalParsedJson(parsed)) } as DevelopmentDocument;
}

type Section = "gap_extraction" | "tactic_extraction";

function finding(section: Section, quote: string) {
  const name = quote.split(" ")[2]!;
  return section === "gap_extraction"
    ? { name, statement: `How does the ${name} result inform the plan?`, domain: "comparative_effectiveness", source_quote: quote }
    : { name, type: "registry", status: "ongoing", evidence_question: `What is the ${name} result?`, source_quote: quote };
}

beforeEach(() => vi.spyOn(llm, "isTestStub").mockReturnValue(false));
afterEach(() => vi.restoreAllMocks());

describe("complete gap and tactic extraction", () => {
  it.each(["the Study [A] met its endpoint", "THE STUDY [A]   MET ITS ENDPOINT"])(
    "keeps source context around a late quotation, including normalized matches: %s", quote => {
      const passage = "It is false that the Study [A] met its endpoint in this cohort.";
      const source = "x".repeat(2_000) + passage + "y".repeat(2_000);
      const excerpt = quotedSourceExcerpt(source, quote, 100);
      expect(excerpt).toContain(passage);
      expect(source).toContain(excerpt);
      expect(excerpt.length).toBeLessThanOrEqual(100);
    },
  );

  it.each([
    ["Earlier context: RESPONSE RATE is pending.", "Later context: Response\nrate was reported.", "Response rate"],
    ["Earlier context: Response\nrate is pending.", "Later context: Response rate was reported.", "  Response rate  "],
  ])("prefers the live citation match over weaker occurrences near %s", (earlier, later, quote) => {
    const source = `${earlier}\n${"x".repeat(2_000)}\n${later}`;
    const excerpt = quotedSourceExcerpt(source, quote, 1_600);
    expect(excerpt).toContain(later);
    expect(excerpt).not.toContain(earlier);
    expect(excerpt.length).toBe(1_600);
  });

  it("starts an oversized quotation at its source and bounds a missing quotation's fallback", () => {
    const quote = "Late finding: " + "y".repeat(2_000);
    expect(quotedSourceExcerpt("x".repeat(2_000) + quote, quote, 100)).toBe(quote.slice(0, 100));
    expect(quotedSourceExcerpt("abcdef", "a quote that is not present", 3)).toBe("abc");
  });

  it("covers every character of oversized blocks and headings with bounded sections", () => {
    const blocks = [
      { id: "b1", heading: "h".repeat(42_000), text: "a".repeat(83_000) },
      { id: "b2", heading: "End", text: "last" },
    ];
    const windows = extractionSections({ id: "doc", blocks } as ParsedDocumentRecord);
    const expected = blocks.map(b => `## ${b.heading} [block_id=${b.id}]\n${b.text}`).join("\n\n");
    let covered = 0;
    for (const section of windows) {
      expect(section.body.length).toBeLessThanOrEqual(EXTRACTION_SOURCE_LIMIT);
      const start = covered === 0 ? 0 : covered - 1_000;
      expect(section.body).toBe(expected.slice(start, start + section.body.length));
      covered = start + section.body.length;
    }
    expect(covered).toBe(expected.length);
  });

  it("advances after a block ends one character beyond the carried context", () => {
    const heading = "## A [block_id=b1]\n";
    const blocks = [
      { id: "b1", heading: "A", text: "a".repeat(1_001 - heading.length) },
      { id: "b2", heading: "B", text: "b".repeat(80_000) + late },
    ];
    const windows = extractionSections({ id: "doc", blocks } as ParsedDocumentRecord);
    expect(windows[0].body).toHaveLength(1_001);
    expect(windows[1].body.startsWith(windows[0].body.slice(1))).toBe(true);
    expect(windows).toHaveLength(4);
    expect(windows.at(-1)?.body).toContain(late);
  });

  it.each(["gap_extraction", "tactic_extraction"] as const)("preserves Development block resolution for existing %s stub rows without block IDs", async section => {
    vi.mocked(llm.isTestStub).mockReturnValue(true);
    const snapshot = source();
    snapshot.parsed = { blocks: [{ id: "legacy", heading: "Evidence gap", text: section === "gap_extraction" ? "There is no evidence of comparative effectiveness in the fictional population." : "A prospective patient registry measures comparative effectiveness in the fictional population.", location: "1" }] };
    snapshot.parsed_sha256 = sha256(canonicalParsedJson(snapshot.parsed));
    const complete = vi.fn<JsonCompletion>();
    const result = await executeDevelopmentSection({ section, mode: "single_pass", sources: [snapshot], prerequisites: {}, recorder, complete });
    expect(complete).not.toHaveBeenCalled();
    expect(result.candidates[0]).not.toHaveProperty("block_id");
    const projected = section === "gap_extraction" ? result.local_state.needs : result.local_state.tactics;
    expect(projected[0].block_id).toBe("fiction:legacy");
    expect(projected[0].block_id).toBe(result.local_state.blocks[0].id);
  });

  for (const section of ["gap_extraction", "tactic_extraction"] as const) {
    const isGap = section === "gap_extraction";
    const list = isGap ? "gaps" : "tactics";
    it.each(["single_pass", "standard"] as const)(`${section} preserves late evidence and source identities in %s`, async mode => {
      const revisionBlocks = new Set<string>();
      const complete = vi.fn<JsonCompletion>(async request => {
        if (request.role === "proposer") {
          return { [list]: quotes.filter(quote => request.user.includes(quote)).map(quote => finding(section, quote)) };
        }
        const body = JSON.parse(request.user);
        if (request.role === "reviser") {
          const rows: { id: string; source_quote?: string; previous?: { source_quote: string } }[] = isGap ? body.candidates : body.rows;
          expect(body.document.length).toBeLessThanOrEqual(EXTRACTION_SOURCE_LIMIT);
          return { [list]: rows.map(row => {
            const quote = (row.source_quote ?? row.previous?.source_quote)!;
            expect(body.document).toContain(quote);
            revisionBlocks.add(row.id);
            return { id: row.id, ...finding(section, quote) };
          }) };
        }
        if (request.role === "critic") {
          for (const row of body.candidates) {
            expect(row.source_block.text.length).toBeLessThanOrEqual(1_600);
            expect(row.source_block.text).toContain(row.source_quote);
          }
          return { [isGap ? "critiques" : "reviews"]: body.candidates.map((row: { subject?: string; id?: string }) =>
            ({ ...row, confidence: 80, note: "Check the source wording.", verdict: "revise" })) };
        }
        expect(request.user).not.toContain(filler);
        const decisions: { subject?: string; id?: string; decide?: boolean }[] = isGap ? body.candidates : body.decide;
        return { decisions: decisions.filter(row => row.decide !== false).map(row =>
          ({ ...row, match: "new", target_tactic_id: null, verdict: "accept", confidence: 82, reason: "Supported by this fictional source." })) };
      });
      const result = await executeDevelopmentSection({ section, mode, sources: [source()], prerequisites: {}, recorder, complete });
      expect(result.candidates.map(row => [row.source_quote, row.block_id])).toEqual([
        [early, "long"], [overlap, "long"], [boundary, "long"], [early, "appendix"], [late, "long"],
      ]);
      const ids = result.candidates.map(row => row.id as string);
      expect(new Set(ids).size).toBe(5);
      expect(result.review_status).toBe("unreviewed");
      expect(result.candidates.every(row => row.source_id === "fiction" && row.document_id === "fiction")).toBe(true);
      const projected = isGap ? result.local_state.needs : result.local_state.tactics;
      expect(projected.map(row => row.block_id)).toEqual(result.candidates.map(row => `fiction:${row.block_id}`));
      expect(projected.every(row => result.local_state.blocks.some(block => block.id === row.block_id))).toBe(true);
      if (mode === "standard") expect(revisionBlocks).toEqual(new Set(ids));
      else expect(complete.mock.calls.every(([request]) => request.role === "proposer")).toBe(true);
    });

    it(`${section} leaves unresolved repeated quotations unattributed in Development`, async () => {
      const snapshot = source();
      snapshot.parsed = { blocks: ["one", "two"].map(id => ({ id, text: early, heading: id, location: id })) };
      snapshot.parsed_sha256 = sha256(canonicalParsedJson(snapshot.parsed));
      const complete: JsonCompletion = async () => ({ [list]: [
        { ...finding(section, early), block_id: "two" },
        { ...finding(section, early), block_id: "unsupported" },
      ] });
      const result = await executeDevelopmentSection({ section, mode: "single_pass", sources: [snapshot], prerequisites: {}, recorder, complete });
      expect(result.candidates.map(row => row.block_id)).toEqual(["two", null]);
      const projected = isGap ? result.local_state.needs : result.local_state.tactics;
      expect(projected.map(row => row.block_id)).toEqual(["fiction:two", null]);
    });

    it(`${section} reviews the cited occurrence from the grounded section`, async () => {
      const snapshot = source();
      const earlierContext = "An earlier site reported:";
      const laterContext = "A later site independently reported:";
      snapshot.parsed = { blocks: [{
        id: "repeated", heading: "Regional reports", location: "1",
        text: `${earlierContext} ${early}\n${"x".repeat(EXTRACTION_SOURCE_LIMIT + 100)}\n${laterContext} ${early}`,
      }] };
      snapshot.parsed_sha256 = sha256(canonicalParsedJson(snapshot.parsed));
      let reviewed = false;
      const complete: JsonCompletion = async request => {
        if (request.role === "proposer") {
          return { [list]: request.user.includes(laterContext) ? [finding(section, early)] : [] };
        }
        const body = JSON.parse(request.user);
        if (request.role === "critic") {
          const [row] = body.candidates;
          expect(row.source_block.text).toContain(`${laterContext} ${early}`);
          expect(row.source_block.text).not.toContain(earlierContext);
          expect(row.source_block.text.length).toBeLessThanOrEqual(1_600);
          reviewed = true;
          return { [isGap ? "critiques" : "reviews"]: [{ ...row, confidence: 80, note: "Supported.", verdict: "keep" }] };
        }
        expect(request.role).toBe("internal_judge");
        return { decisions: (isGap ? body.candidates : body.decide).map((row: object) =>
          ({ ...row, match: "new", target_tactic_id: null, verdict: "accept", confidence: 82, reason: "Supported by the regional report." })) };
      };
      const result = await executeDevelopmentSection({ section, mode: "standard", sources: [snapshot], prerequisites: {}, recorder, complete });
      expect(reviewed).toBe(true);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({ source_quote: early, block_id: "repeated" });
    });

    it(`${section} repairs an incomplete late proposal using its own section during single pass`, async () => {
      let repaired = false;
      const complete: JsonCompletion = async request => {
        expect(request.role).toBe("proposer");
        if (!request.user.startsWith("{")) {
          const rows = request.user.includes(late) ? [{ ...finding(section, late), source_quote: "" }] : [];
          return { [list]: rows };
        }
        const body = JSON.parse(request.user);
        expect(body.document).toContain(late);
        expect(body.document).not.toContain(boundary);
        expect(body.document.length).toBeLessThanOrEqual(EXTRACTION_SOURCE_LIMIT);
        const [{ id }] = isGap ? body.candidates : body.rows;
        repaired = true;
        return { [list]: [{ ...finding(section, late), id }] };
      };
      const result = await executeDevelopmentSection({ section, mode: "single_pass", sources: [source()], prerequisites: {}, recorder, complete });
      expect(repaired).toBe(true);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({ source_quote: late, block_id: "long" });
    });

    it(`${section} records the section and rethrows a failed critic-driven revision`, async () => {
      const interrupted = new Error("fictional revision interruption");
      const note = vi.fn<RunHandle["note"]>();
      const steps: string[] = [];
      const run: RunHandle = { ...recorder, note, step: async (name, fn) => { steps.push(name); return fn(); } };
      const complete: JsonCompletion = async request => {
        if (request.role === "proposer") return { [list]: request.user.includes(late) ? [finding(section, late)] : [] };
        if (request.role === "critic") {
          const body = JSON.parse(request.user);
          return { [isGap ? "critiques" : "reviews"]: body.candidates.map((row: object) => ({ ...row, confidence: 80, note: "Verify source.", verdict: "revise" })) };
        }
        expect(request.role).toBe("reviser");
        expect(JSON.parse(request.user).document).toContain(late);
        throw interrupted;
      };
      await expect(executeDevelopmentSection({ section, mode: "standard", sources: [source()], prerequisites: {}, recorder: run, complete })).rejects.toBe(interrupted);
      expect(steps).toContain("revise:fiction section 3/3 round 1");
      expect(note).toHaveBeenCalledWith("extraction:incomplete", { document_id: "fiction", section: 3, document_sections: 3, phase: "revision", round: 1 });
    });

    it(`${section} propagates a late coverage failure instead of returning the earlier findings`, async () => {
      const interrupted = new Error("fictional provider interruption");
      const steps: string[] = [];
      const note = vi.fn<RunHandle["note"]>();
      const run: RunHandle = { ...recorder, note, step: async (name, fn) => { steps.push(name); return fn(); } };
      const complete: JsonCompletion = async request => {
        if (request.user.includes(late)) throw interrupted;
        return { [list]: [] };
      };
      await expect(executeDevelopmentSection({ section, mode: "single_pass", sources: [source()], prerequisites: {}, recorder: run, complete })).rejects.toBe(interrupted);
      expect(steps.at(-1)).toMatch(/fiction section 3\/3/);
      expect(note).toHaveBeenCalledWith("extraction:incomplete", { document_id: "fiction", section: 3, document_sections: 3, completed_sections: 2, total_sections: 3 });
    });
  }
});
