import { extractText, getDocumentProxy } from "unpdf";
import type { ProviderRequestBudget } from "@/modules/llm/provider";
import type { JsonCompletion } from "@/modules/kernel/contracts";
import { TrustedApplicationError } from "@/modules/kernel/stage-errors";
import { completeAll } from "@/modules/kernel/llm";
import { STAKEHOLDER_FUNCTIONS, type ParsedBlock, type ParsedDocument, type StakeholderFunction } from "@/lib/schema";
import { hashId } from "@/lib/text";
import { mimeForFilename, parseLocalDocument } from "./local-parse";

/**
 * Parsing is split in two. Pulling raw text out of a file (slides, pages,
 * paragraphs, sheet rows) is mechanical. Deciding how that text is structured —
 * which lines are headings, what each block is, what is noise — is a judgement,
 * and the chosen LLM makes it. LlamaParse is not used.
 */

export type RawUnit = {
  location: ParsedBlock["location"];
  text: string;
  /** Mechanical structural context for the model; it is never source text. */
  heading?: string;
  /** Observed source omissions attached to the first available unit. */
  extraction_warnings?: string[];
  /** Internal marker for slices whose edge whitespace is part of source fidelity. */
  preserveBoundaryWhitespace?: boolean;
};

/** One pre-split raw unit occurrence, local to this parse. */
type SplitUnit = { index: number; text: string };
type ParseUnit = RawUnit & { split_unit?: SplitUnit };

type Ask = JsonCompletion;

const BLOCK_KINDS = [
  "title",
  "heading",
  "bullet",
  "paragraph",
  "table_cell",
  "cell",
  "chart",
  "figure",
] as const satisfies readonly ParsedBlock["kind"][];

/** Characters of source text per prompt; keeps each call well inside context. */
const CHUNK_CHARS = 12_000;

/** Largest serialized structure request, including mechanical location provenance. */
export const MAX_STRUCTURE_REQUEST_CHARS = CHUNK_CHARS + 4_096;

const STRUCTURE_RETRY_NOTE = "An earlier answer did not provide a valid parse for these units. For each unit, return verbatim blocks that cover its complete text in source order, using only the listed kinds. If the whole unit is noise, return no blocks and give a dropped_reason.";

/**
 * The most one document may cost to parse (KAN-20): raw units (paragraphs,
 * slides, sheet rows) and LLM calls. A file over either is refused before any
 * call is made, so one upload cannot run up hundreds of provider calls.
 * SYNAPSE_MAX_PARSE_UNITS and SYNAPSE_MAX_PARSE_CALLS override them.
 */
export const DEFAULT_MAX_PARSE_UNITS = 2_000;
export const DEFAULT_MAX_PARSE_CALLS = 50;

function positiveEnv(name: string, fallback: number, env: Record<string, string | undefined>): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function parseLimits(env: Record<string, string | undefined> = process.env) {
  return {
    units: positiveEnv("SYNAPSE_MAX_PARSE_UNITS", DEFAULT_MAX_PARSE_UNITS, env),
    calls: positiveEnv("SYNAPSE_MAX_PARSE_CALLS", DEFAULT_MAX_PARSE_CALLS, env),
  };
}

/** One allowance shared by every provider request for a single document upload. */
export function createParseRequestBudget(): ProviderRequestBudget {
  const limit = parseLimits().calls;
  let sent = 0;
  return {
    check(lastFailure) {
      if (sent < limit) return;
      const detail = lastFailure ? ` The last provider request returned HTTP ${lastFailure.status} (${lastFailure.kind}).` : "";
      throw new TrustedApplicationError(
        `This document reached its limit of ${limit} model calls before parsing finished.${detail} Split it into smaller files, or paste only the part you need.`,
        "parse_limit", 422,
      );
    },
    consume() {
      this.check();
      sent += 1;
    },
  };
}

/** Plain-English refusal for a document over the parse limits, or null when it fits. */
export function parseLimitError(filename: string, units: number, calls: number, limits = parseLimits()): string | null {
  if (units > limits.units) {
    return `${filename} is too long to parse in one go: it has ${units.toLocaleString("en-GB")} sections of text, and Synapse parses up to ${limits.units.toLocaleString("en-GB")} per document. Split it into smaller files, or paste only the part you need.`;
  }
  if (calls > limits.calls) {
    return `${filename} is too long to parse in one go: it would take ${calls} model calls, and Synapse allows up to ${limits.calls} per document. Split it into smaller files, or paste only the part you need.`;
  }
  return null;
}

const STRUCTURE_SYSTEM = `You structure text extracted from a pharma evidence-planning document (slides, a report, interview notes, a spreadsheet) into blocks.

You get numbered units of raw extracted text, each with its location (slide, page or sheet). For every unit, return the blocks it contains, in order:
- text: a verbatim span of the unit's text. Copy it exactly; never paraphrase, summarize, translate or fix it. A unit may split into several blocks, or be one block. Together the blocks must cover the entire unit in source order without gaps, overlaps or repetition beyond what appears in the source. Only whitespace may be skipped between blocks.
- kind: one of ${BLOCK_KINDS.join(", ")}.
- heading: the section heading this block sits under, copied verbatim from the document, or null when there is none.

A unit that is only noise (page number, footer, slide chrome, legal boilerplate) may return no blocks; then give a one-line "dropped_reason".

Return every unit you are given. Return JSON only: {"units":[{"unit":"u1","blocks":[{"text":"","kind":"paragraph","heading":null}],"dropped_reason":null}]}`;

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

type SourceRange = { start: number; end: number };

/** Build normalized text while retaining the original range of each character. */
function normalizedSourceRanges(text: string): { text: string; ranges: SourceRange[] } {
  let normalized = "";
  const ranges: SourceRange[] = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index]!)) {
      const start = index;
      while (index < text.length && /\s/.test(text[index]!)) index += 1;
      if (normalized && index < text.length) {
        normalized += " ";
        ranges.push({ start, end: index });
      }
      continue;
    }
    normalized += text[index];
    ranges.push({ start: index, end: index + 1 });
    index += 1;
  }
  return { text: normalized, ranges };
}

/** Recover exact source slices for split-unit blocks after normalized validation. */
function materializeSplitBlocks(unit: RawUnit, blocks: UnitAnswer["blocks"]): string[] | undefined {
  const source = normalizedSourceRanges(unit.text);
  let cursor = 0;
  const matches: { start: number; end: number; normalizedStart: number; normalizedEnd: number }[] = [];
  for (const block of blocks) {
    const normalizedBlock = squash(block.text);
    const normalizedStart = source.text.indexOf(normalizedBlock, cursor);
    if (normalizedStart < 0) return undefined;
    const normalizedEnd = normalizedStart + normalizedBlock.length;
    const first = source.ranges[normalizedStart];
    const last = source.ranges[normalizedEnd - 1];
    if (!first || !last) return undefined;
    matches.push({ start: first.start, end: last.end, normalizedStart, normalizedEnd });
    cursor = normalizedEnd;
  }
  return matches.map((match, index) => {
    const start = index === 0 && match.normalizedStart === 0 ? 0 : match.start;
    const next = matches[index + 1];
    const gap = next ? unit.text.slice(match.end, next.start) : "";
    const end = next && /^\s*$/.test(gap)
      ? next.start
      : index === matches.length - 1 && match.normalizedEnd === source.text.length
        ? unit.text.length
        : match.end;
    return unit.text.slice(start, end);
  });
}

/** Split oversized extracted units without changing their source text or location. */
function splitOversizedUnits(units: RawUnit[], envelopeChars: number): ParseUnit[] {
  return units.flatMap((unit, index) => {
    // Reserve the longest possible generated id before assigning ids to the pieces.
    const metadataChars = JSON.stringify(promptUnit({ id: "u9007199254740991", unit: { ...unit, text: "" } })).length;
    const available = MAX_STRUCTURE_REQUEST_CHARS - envelopeChars - metadataChars;
    const encodedLength = (text: string) => JSON.stringify(text).length - 2;
    if (unit.text.length <= CHUNK_CHARS && encodedLength(unit.text) <= available) return [unit];
    if (available < 6) {
      throw new TrustedApplicationError("A source location is too long to fit in a parse request. Shorten the heading or filename and upload again.", "parse_limit", 422);
    }

    const parts: ParseUnit[] = [];
    const split_unit = { index, text: unit.text };
    let start = 0;
    while (start < unit.text.length) {
      let end = Math.min(start + CHUNK_CHARS, unit.text.length);
      if (encodedLength(unit.text.slice(start, end)) > available) {
        let low = start;
        let high = end;
        while (low + 1 < high) {
          const middle = low + Math.floor((high - low) / 2);
          if (encodedLength(unit.text.slice(start, middle)) <= available) low = middle;
          else high = middle;
        }
        end = low;
      }
      // String indexes are UTF-16 code-unit offsets. Move the boundary back
      // when it would leave a surrogate pair split across two prompts.
      if (
        end < unit.text.length &&
        end > start &&
        unit.text.charCodeAt(end - 1) >= 0xd800 &&
        unit.text.charCodeAt(end - 1) <= 0xdbff &&
        unit.text.charCodeAt(end) >= 0xdc00 &&
        unit.text.charCodeAt(end) <= 0xdfff
      ) {
        end -= 1;
      }
      parts.push({
        ...unit,
        text: unit.text.slice(start, end),
        preserveBoundaryWhitespace: true,
        split_unit,
      });
      start = end;
    }
    return parts;
  });
}

/** Mechanical extraction: raw text with its location, no structure decided. */
export async function extractRawUnits(args: {
  filename: string;
  buffer: Buffer;
  mime?: string;
}): Promise<RawUnit[]> {
  const lower = args.filename.toLowerCase();
  const mime = args.mime || mimeForFilename(args.filename);
  if (lower.endsWith(".pdf") || mime === "application/pdf") {
    let text: string | string[];
    try {
      const pdf = await getDocumentProxy(new Uint8Array(args.buffer));
      ({ text } = await extractText(pdf, { mergePages: false }));
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ".";
      throw new Error(`${args.filename} could not be read as a text PDF${detail} Upload a text-readable PDF.`);
    }
    const pages = Array.isArray(text) ? text : [text];
    const pageUnits = pages.map((page, index) =>
      String(page ?? "")
        .split(/\n\s*\n/)
        .map((chunk) => chunk.trim())
        .filter(Boolean)
        .map((chunk) => ({ location: { kind: "page" as const, ref: `p.${index + 1}` }, text: chunk })),
    );
    const warnings = pageUnits.flatMap((units, index) => units.length
      ? []
      : [`p.${index + 1} has no extractable text; it may be scanned or image-only and was not included`]);
    const units = pageUnits.flat();
    if (units.length === 0) {
      throw new Error(`${args.filename} has no extractable text (a scanned PDF needs OCR, which is not available).`);
    }
    return units.map((unit, index) => index === 0 && warnings.length
      ? { ...unit, extraction_warnings: warnings }
      : unit);
  }
  // PowerPoint slides and Word sections provide mechanical heading context.
  // Plain text and spreadsheets use the existing text-and-location payload.
  const local = await parseLocalDocument(args);
  return local.blocks.map((block, index) => ({
    location: block.location,
    text: block.text,
    ...(block.heading !== undefined && (block.location.kind === "slide" || block.location.kind === "section")
      ? { heading: block.heading }
      : {}),
    ...(index === 0 && local.extraction_warnings.length ? { extraction_warnings: local.extraction_warnings } : {}),
  }));
}

/** A unit the model judged to be noise, kept verbatim so a human can restore it. */
export type DroppedUnit = { location: string; reason: string; text: string; occurrence_id?: string };

type UnitAnswer = { blocks: Omit<ParsedBlock, "id" | "location">[]; dropped_reason: string | null };

function readAnswer(unit: RawUnit, row: unknown): UnitAnswer | undefined {
  if (!row || typeof row !== "object") return undefined;
  const { blocks, dropped_reason } = row as { blocks?: unknown; dropped_reason?: unknown };
  if (!Array.isArray(blocks)) return undefined;
  const source = squash(unit.text);
  const out: UnitAnswer["blocks"] = [];
  let offset = 0;
  for (const block of blocks) {
    const { text, kind, heading } = (block ?? {}) as { text?: unknown; kind?: unknown; heading?: unknown };
    if (typeof text !== "string") return undefined;
    const span = squash(text);
    if (!span || !source.startsWith(span, offset)) return undefined;
    offset += span.length;
    // Skip a normalized space between blocks. Adjacent spans can also meet within a word.
    if (source[offset] === " ") offset += 1;
    if (typeof kind !== "string" || !(BLOCK_KINDS as readonly string[]).includes(kind)) return undefined;
    if (heading !== null && heading !== undefined && typeof heading !== "string") return undefined;
    out.push({
      // Ordinary units retain their historical trimmed materialization. Split
      // units need their source edge whitespace for exact reconstruction.
      text: unit.preserveBoundaryWhitespace ? text : text.trim(),
      kind: kind as ParsedBlock["kind"],
      heading: typeof heading === "string" && heading.trim() ? heading.trim() : undefined,
    });
  }
  const reason = typeof dropped_reason === "string" ? dropped_reason.trim() : "";
  // An omission reason is only sufficient when the entire unit is dropped.
  if (out.length === 0 ? !reason : offset !== source.length) return undefined;
  if (unit.preserveBoundaryWhitespace) {
    const materialized = materializeSplitBlocks(unit, out);
    if (!materialized) return undefined;
    return {
      blocks: out.map((block, index) => ({ ...block, text: materialized[index]! })),
      dropped_reason: reason || null,
    };
  }
  return { blocks: out, dropped_reason: reason || null };
}

type PromptUnit = { id: string; unit: RawUnit };

/** Project a source unit into the wire format used by both sizing and the actual request. */
function promptUnit({ id, unit }: PromptUnit) {
  return { unit: id, location: unit.location.ref, heading: unit.heading, text: unit.text };
}

function structureRequestUser(filename: string, units: PromptUnit[], note?: string): string {
  return JSON.stringify({ filename, note, units: units.map(promptUnit) });
}

/** Preserve historical source chunk boundaries unless serialized JSON needs an earlier break. */
function chunk(units: PromptUnit[], envelopeChars: number): PromptUnit[][] {
  const chunks: PromptUnit[][] = [];
  let current: PromptUnit[] = [];
  let sourceChars = 0;
  let requestChars = envelopeChars;
  for (const entry of units) {
    const unitChars = JSON.stringify(promptUnit(entry)).length;
    if (current.length && (
      sourceChars + entry.unit.text.length > CHUNK_CHARS ||
      requestChars + 1 + unitChars > MAX_STRUCTURE_REQUEST_CHARS
    )) {
      chunks.push(current);
      current = [];
      sourceChars = 0;
      requestChars = envelopeChars;
    }
    requestChars += (current.length ? 1 : 0) + unitChars;
    sourceChars += entry.unit.text.length;
    current.push(entry);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The chosen LLM decides every block's boundaries, kind and heading. */
export async function structureWithLlm(args: {
  filename: string;
  units: RawUnit[];
  /** Full document parsing also needs one classification request after structuring. */
  includeStakeholder?: boolean;
  ask: Ask;
}): Promise<{
  blocks: Omit<ParsedBlock, "id">[];
  dropped: { location: string; reason: string }[];
  /** The same dropped units with their raw text, so a human can restore one as a block. */
  dropped_units: DroppedUnit[];
  split_units: Partial<Record<number, SplitUnit>>;
}> {
  const envelopeChars = structureRequestUser(args.filename, [], STRUCTURE_RETRY_NOTE).length;
  const entries = splitOversizedUnits(args.units, envelopeChars).map((unit, index) => ({ id: `u${index + 1}`, unit }));
  const groups = chunk(entries, envelopeChars);
  const requiredCalls = groups.length + (args.includeStakeholder ? 1 : 0);
  const label = args.includeStakeholder ? "This document" : args.filename;
  const tooLong = parseLimitError(label, entries.length, requiredCalls);
  if (tooLong) {
    // Only fixed copy and counts are suitable for customer-facing stage errors.
    if (args.includeStakeholder) throw new TrustedApplicationError(tooLong, "parse_limit", 422);
    throw new Error(tooLong);
  }
  const answers = new Map<string, UnitAnswer>();
  for (const [index, group] of groups.entries()) {
    const byId = new Map(group.map((entry) => [entry.id, entry.unit]));
    const done = await completeAll({
      ids: group.map((entry) => entry.id),
      what: "parse",
      describe: (id) => `${byId.get(id)!.location.ref} (${id})`,
      remedy: "upload the file again or switch the parse route in /admin/control.",
      ask: async (missing, attempt) => {
        const units = missing.map((id) => ({ id, unit: byId.get(id)! }));
        const payload = (await args.ask({
          system: STRUCTURE_SYSTEM,
          user: structureRequestUser(args.filename, units, attempt > 1 ? STRUCTURE_RETRY_NOTE : undefined),
          purpose: `parse-structure:${index + 1}`,
        })) as { units?: { unit?: string }[] } | null;
        const map = new Map<string, UnitAnswer>();
        for (const row of payload?.units ?? []) {
          const unit = row?.unit ? byId.get(row.unit) : undefined;
          if (!unit || !missing.includes(row.unit!)) continue;
          const answer = readAnswer(unit, row);
          if (answer) map.set(row.unit!, answer);
        }
        return map;
      },
    });
    for (const [id, answer] of done) answers.set(id, answer);
  }
  const blocks: Omit<ParsedBlock, "id">[] = [];
  const dropped: { location: string; reason: string }[] = [];
  const dropped_units: DroppedUnit[] = [];
  const split_units: Partial<Record<number, SplitUnit>> = {};
  for (const entry of entries) {
    const answer = answers.get(entry.id)!;
    if (answer.dropped_reason && answer.blocks.length === 0) {
      dropped.push({ location: entry.unit.location.ref, reason: answer.dropped_reason });
      dropped_units.push({
        location: entry.unit.location.ref,
        reason: answer.dropped_reason,
        text: entry.unit.text,
        ...(entry.unit.preserveBoundaryWhitespace ? { occurrence_id: entry.id } : {}),
      });
    }
    for (const block of answer.blocks) {
      if (entry.unit.split_unit) split_units[blocks.length] = entry.unit.split_unit;
      blocks.push({ ...block, location: entry.unit.location });
    }
  }
  if (blocks.length === 0) throw new Error(`The model found no content blocks in ${args.filename}.`);
  return { blocks, dropped, dropped_units, split_units };
}

const STAKEHOLDER_SYSTEM = `You read the opening of a pharma evidence-planning document and say which stakeholder function it comes from or speaks for.

Pick exactly one of: ${STAKEHOLDER_FUNCTIONS.join(", ")}. Give a one-sentence rationale.

Return JSON only: {"stakeholder_function":"","rationale":""}`;

/** The model, not the filename, says whose document this is. */
async function classifyStakeholder(args: {
  filename: string;
  blocks: Omit<ParsedBlock, "id">[];
  ask: Ask;
}): Promise<{ stakeholder_function: StakeholderFunction; rationale: string }> {
  const opening = args.blocks.slice(0, 40).map((block) => ({ kind: block.kind, text: block.text }));
  const done = await completeAll({
    ids: ["document"],
    what: "stakeholder classification",
    describe: () => args.filename,
    remedy: "upload the file again or switch the parse route in /admin/control.",
    ask: async (_missing, attempt) => {
      const payload = (await args.ask({
        system: STAKEHOLDER_SYSTEM,
        user: JSON.stringify({
          filename: args.filename,
          note: attempt > 1 ? "The earlier answer was not one of the listed functions." : undefined,
          opening,
        }),
        purpose: "parse-stakeholder",
      })) as { stakeholder_function?: unknown; rationale?: unknown } | null;
      const value = payload?.stakeholder_function;
      const rationale = typeof payload?.rationale === "string" ? payload.rationale.trim() : "";
      const map = new Map<string, { stakeholder_function: StakeholderFunction; rationale: string }>();
      if (typeof value === "string" && (STAKEHOLDER_FUNCTIONS as readonly string[]).includes(value) && rationale) {
        map.set("document", { stakeholder_function: value as StakeholderFunction, rationale });
      }
      return map;
    },
  });
  return done.get("document")!;
}

/** Extract, then have the LLM structure: the one parse path for every file type. */
export async function parseWithLlm(args: {
  filename: string;
  buffer: Buffer;
  mime?: string;
  requestBudget?: ProviderRequestBudget;
  ask: Ask;
}): Promise<{
  document: ParsedDocument;
  dropped: { location: string; reason: string }[];
  dropped_units: DroppedUnit[];
  split_units: Partial<Record<number, SplitUnit>>;
  stakeholder_rationale: string;
  extraction_warnings: string[];
}> {
  const mime = args.mime || mimeForFilename(args.filename);
  const units = await extractRawUnits({ filename: args.filename, buffer: args.buffer, mime });
  const extraction_warnings = units.flatMap((unit) => unit.extraction_warnings ?? []);
  const requestBudget = args.requestBudget ?? createParseRequestBudget();
  const ask: Ask = (request) => args.ask({ ...request, requestBudget });
  const { blocks, dropped, dropped_units, split_units } = await structureWithLlm({ filename: args.filename, units, includeStakeholder: true, ask });
  const stakeholder = await classifyStakeholder({ filename: args.filename, blocks, ask });
  const id = hashId("DOC", `${args.filename}:${args.buffer.length}`);
  const numbered = blocks.map((block, index) => ({ ...block, id: `${id}-B${String(index + 1).padStart(2, "0")}` }));
  return {
    document: {
      id,
      filename: args.filename,
      title: numbered.find((block) => block.kind === "title")?.text ?? args.filename,
      stakeholder_function: stakeholder.stakeholder_function,
      mime,
      parser: "llm",
      ingested_at: new Date().toISOString(),
      blocks: numbered,
      fullText: numbered.map((block) => `[${block.location.ref}] ${block.text}`).join("\n"),
      extraction_warnings,
    },
    dropped,
    dropped_units,
    split_units,
    stakeholder_rationale: stakeholder.rationale,
    extraction_warnings,
  };
}
