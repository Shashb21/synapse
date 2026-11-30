/** Source windows shared by the production gap and tactic extractors. */
import type { ModuleContext, RunHandle } from "../kernel/contracts";
import type { ParsedDocumentRecord } from "./s1-parse/module";

// Preserve the previous per-call source budget. Overlap carries sentences across hard cuts.
export const EXTRACTION_SOURCE_LIMIT = 40_000;
const OVERLAP = 1_000;

export type ExtractionSection = {
  document: ParsedDocumentRecord;
  number: number;
  total: number;
  body: string;
  blocks: { id: string; text: string; handle?: string }[];
};

/** The kernel resolves this demo route after verifying the customer workspace. */
export function usesExtractionHandles(ctx: ModuleContext): boolean {
  return !!ctx.route.demo && ctx.route.demo.workspace_id === ctx.workspace_id && !ctx.replay?.evaluation &&
    ctx.execution_scope !== "development";
}

/** Keep blocks intact when possible and carry context across both block and hard text cuts. */
export function extractionSections(document: ParsedDocumentRecord, stableHandles = false): ExtractionSection[] {
  const parts: string[] = [];
  const blocks: { id: string; handle?: string; textStart: number; start: number; end: number }[] = [];
  let offset = 0;
  for (const [index, block] of document.blocks.entries()) {
    const handle = stableHandles ? `block-${index + 1}` : undefined;
    const header = `## ${block.heading} [block_id=${handle ?? block.id}]\n`;
    const body = header + block.text;
    blocks.push({ id: block.id, handle, start: offset, textStart: offset + header.length, end: offset + body.length });
    parts.push(body);
    offset += body.length + 2;
  }
  const source = parts.join("\n\n");
  if (!blocks.length) throw new Error(`Incomplete extraction: document ${document.id} has no parsed blocks.`);
  const sections: ExtractionSection[] = [];
  let first = 0;
  let start = 0;
  while (start < source.length) {
    const limit = Math.min(source.length, start + EXTRACTION_SOURCE_LIMIT);
    while (first < blocks.length && blocks[first].end <= start) first++;
    let end = limit;
    // Prefer a complete block. A boundary within the carried overlap cannot advance coverage.
    if (limit < source.length) {
      for (let i = first; i < blocks.length && blocks[i].end <= limit; i++) {
        if (blocks[i].end > start + OVERLAP) end = blocks[i].end;
      }
    }
    const fragments: ExtractionSection["blocks"] = [];
    for (let i = first; i < blocks.length && blocks[i].start < end; i++) {
      const block = blocks[i];
      fragments.push({
        id: block.id,
        text: source.slice(Math.max(start, block.textStart), Math.min(end, block.end)),
        ...(block.handle ? { handle: block.handle } : {}),
      });
    }
    sections.push({ document, number: sections.length + 1, body: source.slice(start, end), blocks: fragments, total: 0 });
    if (end === source.length) break;
    start = end - OVERLAP;
  }
  for (const section of sections) section.total = sections.length;
  return sections;
}

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

/** Resolve a full quotation to one block. A matching reported ID can disambiguate repeated text. */
export function quotedBlock(blocks: Readonly<ExtractionSection["blocks"]>, quote: string, reportedId?: unknown): string | null {
  const needle = normalize(quote);
  if (!needle) return null;
  const matches = blocks.filter(block => normalize(block.text).includes(needle));
  if (matches.length === 1) return matches[0].id;
  return matches.find(block => (block.handle ?? block.id) === reportedId)?.id ?? null;
}

/**
 * Replace a displayed demo block handle with its workspace ID before validating a citation.
 * Preserve unknown values so citation validation can reject them.
 */
export function sourceBlockId(section: ExtractionSection | undefined, reportedId: string | null): string | null {
  return section?.blocks.find(block => block.handle === reportedId)?.id ?? reportedId;
}

/** Project only the block field of an already resolved candidate. */
export function promptBlockId(section: ExtractionSection | undefined, id: string | null | undefined): string | null | undefined {
  return id ? section?.blocks.find(block => block.id === id)?.handle ?? id : id;
}

/** Map citation-normalized offsets back to the original source characters. */
function quotationRange(source: string, quote: string): [number, number] | undefined {
  const trimmedQuote = quote.trim();
  if (!trimmedQuote) return undefined;
  const exact = source.indexOf(trimmedQuote);
  if (exact >= 0) return [exact, exact + trimmedQuote.length];

  // Live citation validation preserves case when collapsing whitespace.
  // Development also accepts citations that match case-insensitively.
  const collapsedSource = source.replace(/\s+/g, " ");
  const collapsedQuote = trimmedQuote.replace(/\s+/g, " ");
  const caseSensitiveMatch = collapsedSource.indexOf(collapsedQuote);
  const foldCase = caseSensitiveMatch < 0;
  const needle = foldCase ? collapsedQuote.toLowerCase() : collapsedQuote;
  const match = foldCase ? collapsedSource.toLowerCase().indexOf(needle) : caseSensitiveMatch;
  if (match < 0) return undefined;

  // Walk the original spans to account for collapsed whitespace and Unicode
  // characters whose length changes when lowercased.
  let offset = 0;
  let start = 0;
  for (const span of source.matchAll(/\s+|\S/gu)) {
    const value = span[0];
    const width = /^\s/.test(value) ? 1 : (foldCase ? value.toLowerCase() : value).length;
    const next = offset + width;
    if (offset <= match && match < next) start = span.index;
    if (next >= match + needle.length) return [start, span.index + value.length];
    offset = next;
  }
  return undefined;
}

/** Give a critic the cited passage and nearby qualifiers from the supplied source text. */
export function quotedSourceExcerpt(source: string, quote: string, limit: number): string {
  if (limit <= 0) return "";
  if (source.length <= limit) return source;
  const range = quotationRange(source, quote);
  if (!range) return source.slice(0, limit);
  const [start, end] = range;
  const before = Math.max(0, Math.floor((limit - (end - start)) / 2));
  const windowStart = Math.max(0, Math.min(start - before, source.length - limit));
  return source.slice(windowStart, windowStart + limit);
}

type Proposal = { document_id: string; source_section?: number; block_id?: string | null; source_quote: string };

/** Use the block fragment where the proposal was grounded, with original block metadata. */
export function extractionCriticEvidence(
  document: ParsedDocumentRecord | undefined, section: ExtractionSection | undefined, candidate: Proposal, limit: number,
) {
  const block = document?.blocks.find(row => row.id === candidate.block_id);
  if (!block) return undefined;
  const text = candidate.source_section === undefined
    ? block.text
    : section?.blocks.find(fragment => fragment.id === block.id)?.text;
  if (text === undefined) return undefined;
  return { id: block.id, heading: block.heading, location: block.location, text: quotedSourceExcerpt(text, candidate.source_quote, limit) };
}

/** Remove the same sourced proposal repeated across windows, preserving distinct findings and sources. */
export function reconcileSections<T extends Proposal>(rows: T[], fields: (row: T) => string[]): T[] {
  const firstSection = new Map<string, number>();
  return rows.filter(row => {
    if (!row.source_section || !row.block_id) return true;
    const key = JSON.stringify([row.document_id, row.block_id, ...[row.source_quote, ...fields(row)].map(normalize)]);
    const previous = firstSection.get(key);
    if (previous !== undefined) return previous === row.source_section;
    firstSection.set(key, row.source_section);
    return true;
  });
}

/** Complete each source window before returning any proposals. Preserve provider and replay errors. */
export async function proposeSections<T>(
  run: RunHandle, sections: ExtractionSection[], propose: (section: ExtractionSection) => Promise<T[]>,
): Promise<T[]> {
  const proposals: T[] = [];
  for (const [index, section] of sections.entries()) {
    const label = `${section.document.id} section ${section.number}/${section.total}`;
    try {
      const rows = await run.step(`extract:${label}`, () => propose(section));
      proposals.push(...rows);
    } catch (error) {
      run.note("extraction:incomplete", {
        document_id: section.document.id, section: section.number, document_sections: section.total,
        completed_sections: index, total_sections: sections.length,
      });
      throw error;
    }
  }
  return proposals;
}

/** Identify which source a critic-requested revision could not finish. */
export async function reviseSection<T>(run: RunHandle, section: ExtractionSection, round: number, revise: () => Promise<T>): Promise<T> {
  const { document, number, total } = section;
  try {
    return await run.step(`revise:${document.id} section ${number}/${total} round ${round}`, revise);
  } catch (error) {
    run.note("extraction:incomplete", { document_id: document.id, section: number, document_sections: total, phase: "revision", round });
    throw error;
  }
}
