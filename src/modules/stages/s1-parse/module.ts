import { stageWrite, staleStage } from "@/modules/kernel/stage-publication";
import { customerErrorMessage, DemoRecordingWriteError, TrustedApplicationError } from "@/modules/kernel/stage-errors";
import { DemoReplayMissError } from "@/lib/demo/replay";
import { queueSourceComparison } from "@/lib/ingest/compare-source";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db, ensurePlatformSchema } from "@/modules/kernel/db";
import { inEvaluationIsolation } from "@/modules/kernel/evaluation-isolation";
import { newId, nowIso } from "@/modules/kernel/ids";
import { curatedS1Cases } from "@/modules/eval-gold";
import { registerModule } from "@/modules/kernel/registry";
import type { EvalScore, ModuleContext, SynapseModule } from "@/modules/kernel/contracts";
import { persistSourceAndBlocks } from "@/lib/iegp/store";
import {
  listCurrentSourceBlocks,
  listSourceBlocks,
  persistDroppedSourceUnits,
  recordLlmSourceStakeholder,
  reparseSourceBlocks,
} from "@/lib/iegp/source-blocks";
import * as iegp from "@/lib/iegp/schema";
import {
  extractCandidateGaps,
  extractCandidateTactics,
  splitSourceIntoBlocks,
} from "@/lib/iegp/engine";
import { decodeTextBuffer, parseLocalDocument } from "@/lib/ingest/local-parse";
import { parseWithLlm } from "@/lib/ingest/llm-structure";
import { isTestStub, requireLlm } from "@/modules/kernel/llm";
import type { ActorFunction, SourceType } from "@/lib/iegp/enums";
import {
  listSourceFiles,
  markFileFailed,
  markFileParsed,
  sourceFileContent,
  sourceFileVersions,
  type SourceFileRecord,
  unparsedFileIds,
} from "@/modules/stages/s0-upload/module";
import { SOURCE_FILES_DDL, sourceFiles } from "@/modules/stages/s0-upload/schema";
import { currentModelRun, ModelRunStop } from "@/modules/kernel/model-run";
import { ModelAnswerError, ProviderError } from "@/modules/llm/provider-error";
import {
  PARSED_DOCUMENTS_DDL,
  parsedDocuments,
  type ParseQuality,
  type ParsedDocumentBlock,
} from "./schema";
import { plural } from "@/lib/plural";

const inputSchema = z.object({
  /** Defaults to every uploaded file that has not been parsed yet. */
  file_ids: z.array(z.string()).optional(),
  /** Ingestion may reuse the newest successful parse of each requested file. */
  reuse_existing: z.boolean().optional(),
  /** Parse and score quality without writing the domain source. Used by evals. */
  dry_run: z.boolean().default(false),
});

const outputSchema = z.object({
  documents: z.array(
    z.object({
      id: z.string(),
      file_id: z.string(),
      source_id: z.string(),
      parser: z.string(),
      blocks: z.number(),
      quality: z.object({
        blocks: z.number(),
        characters: z.number(),
        avg_block_chars: z.number(),
        empty_blocks: z.number(),
        need_cue_blocks: z.number(),
        tactic_cue_blocks: z.number(),
        warnings: z.array(z.string()),
      }),
    }),
  ),
  failures: z.array(z.object({ file_id: z.string(), reason: z.string() })),
});

export type ParseInput = z.infer<typeof inputSchema>;
export type ParseOutput = z.infer<typeof outputSchema>;

const PARSER_VERSION = "2.0.0";

function qualityOf(blocks: ParsedDocumentBlock[], extractionWarnings: string[] = []): ParseQuality {
  const characters = blocks.reduce((sum, block) => sum + block.text.length, 0);
  const cueBlocks = extractCandidateGaps(blocks).map((gap) => gap.source_id);
  const tacticBlocks = extractCandidateTactics(blocks).map((tactic) => tactic.source_id);
  const warnings = [...new Set(extractionWarnings)];
  if (blocks.length === 0) warnings.push("no blocks recovered");
  if (characters < 200) warnings.push("very little text recovered");
  if (cueBlocks.length === 0) warnings.push("no evidence-need language detected");
  return {
    blocks: blocks.length,
    characters,
    avg_block_chars: blocks.length === 0 ? 0 : Math.round(characters / blocks.length),
    empty_blocks: blocks.filter((block) => block.text.trim().length === 0).length,
    need_cue_blocks: cueBlocks.length,
    tactic_cue_blocks: tacticBlocks.length,
    warnings,
  };
}

/** Capture reusable parse metadata and file versions without retaining raw uploads. */
async function captureParseFiles(input: ParseInput) {
  const requested = input.file_ids?.length ? [...new Set(input.file_ids)]
    : input.dry_run ? undefined : await unparsedFileIds();
  const versions = new Map((await sourceFileVersions(requested)).map(row => [row.id, row.version]));
  const ids = requested ?? [...versions.keys()];
  let documents: ParseOutput["documents"] = [];
  if (input.reuse_existing && ids.length) {
    const { headers } = await currentSourceParses({ file_ids: ids });
    documents = await db().select({
      id: parsedDocuments.id, file_id: parsedDocuments.file_id, source_id: parsedDocuments.source_id,
      parser: parsedDocuments.parser, blocks: sql<number>`jsonb_array_length(${parsedDocuments.blocks})`,
      quality: sql<ParseQuality>`${parsedDocuments.quality}`,
    }).from(parsedDocuments).where(inArray(parsedDocuments.id, headers.map(header => header.id)));
  }
  const reused = new Set(documents.map(doc => doc.file_id));
  const files = ids.filter(id => !reused.has(id)).map(file_id => ({ file_id, version: versions.get(file_id) }));
  return { files, documents };
}

/** Keep the raw buffer outside the closures retained for atomic publication. */
async function parsePayload(ctx: ModuleContext, file_id: string, record: SourceFileRecord, buffer: Buffer) {
  // The model decides the structure; only the test stub splits text by rule.
  return ctx.run.step(
    `parse:${file_id}`,
    async () => {
      if (isTestStub()) {
        const local = record.mime.startsWith("text/") || record.filename.endsWith(".txt")
          ? undefined
          : await parseLocalDocument({ filename: record.filename, buffer, mime: record.mime });
        const text = local ? local.blocks.map((block) => block.text).join("\n\n") : decodeTextBuffer(buffer);
        return {
          text,
          sections: local?.blocks.map((block) => ({
            heading: block.heading ?? block.location.ref,
            text: block.text,
            location: block.location.ref,
          })),
          parser: "local" as const,
          dropped_units: [],
          stakeholder: null,
          extraction_warnings: local?.extraction_warnings ?? [],
        };
      }
      const { document, dropped, dropped_units, split_units, stakeholder_rationale, extraction_warnings } = await parseWithLlm({
        filename: record.filename,
        buffer,
        mime: record.mime,
        ask: ctx.complete,
      });
      currentModelRun()?.check();
      if (dropped.length > 0) ctx.run.note(`parse:dropped:${file_id}`, dropped);
      return {
        text: document.blocks.map((block) => block.text).join("\n\n"),
        sections: document.blocks.map((block, index) => ({
          heading: block.heading ?? block.location.ref,
          text: block.text,
          location: block.location.ref,
          split_unit: split_units[index],
        })),
        parser: "llm" as const,
        dropped_units,
        stakeholder: { stakeholder_function: document.stakeholder_function as string, rationale: stakeholder_rationale },
        extraction_warnings,
      };
    },
    record.mime,
  );
}

export const parseModule: SynapseModule<ParseInput, ParseOutput> = {
  manifest: {
    id: "s1-parse.llm",
    stage: "S1",
    version: "2.0.0",
    title: "LLM document parser",
    summary:
      "Extracts the text of PDF, PPTX, DOCX, XLSX and text files, then the chosen LLM decides the blocks, their kinds and headings. LlamaParse is disabled.",
    contract: 1,
    agentic: true,
    capabilities: ["pdf", "text", "docx", "pptx", "xlsx", "llm-structure"],
  },
  inputSchema,
  outputSchema,
  migrations: [SOURCE_FILES_DDL, PARSED_DOCUMENTS_DDL],
  captureForRun: captureParseFiles,
  async run(input, ctx) {
    requireLlm(ctx, "Parsing");
    const facts = (ctx.replay?.facts as Awaited<ReturnType<typeof captureParseFiles>> | undefined) ?? await captureParseFiles(input);
    const documents: ParseOutput["documents"] = [...facts.documents];
    const requestedCount = documents.length + facts.files.length;
    const failures: ParseOutput["failures"] = [];

    for (const { file_id, version } of facts.files) {
      currentModelRun()?.check();
      if (version === undefined) {
        failures.push({ file_id, reason: "file not found" });
        continue;
      }
      const loaded = await sourceFileContent(file_id, version);
      if (!loaded) throw staleStage();
      const began = Date.now();
      try {
        const { record, buffer } = loaded;
        const parsed = await parsePayload(ctx, file_id, record, buffer);
        const sectionsFor = () =>
          parsed.sections ??
          splitSourceIntoBlocks(parsed.text, record.title).map((section) => ({ ...section, location: section.heading }));
        if (input.dry_run) {
          // Score the parse without touching the domain store.
          const sections = sectionsFor();
          const quality = qualityOf(
            sections.map((section, index) => ({
              id: `dry-${index}`,
              source_id: "dry-run",
              heading: section.heading,
              text: section.text,
              location: section.location,
            })),
            parsed.extraction_warnings,
          );
          documents.push({
            id: `dry-${file_id}`,
            file_id,
            source_id: "dry-run",
            parser: parsed.parser,
            blocks: sections.length,
            quality,
          });
          ctx.run.note(`dry-parsed:${file_id}`, quality, `${sections.length} block(s), not persisted`);
          continue;
        }
        await stageWrite(ctx, async () => {
          // Re-parsing a file that already has a source updates that source in
          // place: human-made and human-edited blocks survive, only model blocks
          // are replaced. A first parse creates the source.
          const existingSource = record.source_id
            ? (await db().select({ id: iegp.sources.id }).from(iegp.sources).where(eq(iegp.sources.id, record.source_id)))[0]
            : undefined;
          const { source_id, blocks } = existingSource
            ? await reparseSourceBlocks({ source_id: existingSource.id, sections: sectionsFor() }).then((result) => {
                if (result.kept_human > 0 || result.kept_cited > 0) {
                  ctx.run.note(`parse:kept:${file_id}`, {
                    kept_human: result.kept_human,
                    kept_cited: result.kept_cited,
                    skipped_duplicates: result.skipped_duplicates,
                  });
                }
                return result;
              })
            : await persistSourceAndBlocks({
                title: record.title,
                source_type: record.source_type as SourceType,
                stakeholder_function: record.stakeholder_function as ActorFunction,
                text: parsed.text,
                filename: record.filename,
                sections: parsed.sections,
              });
          await persistDroppedSourceUnits(source_id, parsed.dropped_units);
          if (parsed.stakeholder) {
            // Kept beside the source's function (chosen at upload or by a human override), never over it.
            await recordLlmSourceStakeholder({ source_id, ...parsed.stakeholder });
          }
          const quality = qualityOf(blocks, parsed.extraction_warnings);
          const id = newId("DOC");
          await db().insert(parsedDocuments).values({
            id,
            file_id,
            source_id,
            parser: parsed.parser,
            parser_version: PARSER_VERSION,
            blocks,
            quality,
            parsed_at: nowIso(),
            duration_ms: Date.now() - began,
          });
          await markFileParsed({ id: file_id, source_id, note: `${blocks.length} block(s)` });
          if (!ctx.route.demo) await queueSourceComparison(source_id);
          documents.push({ id, file_id, source_id, parser: parsed.parser, blocks: blocks.length, quality });
          ctx.run.note(`parsed:${file_id}`, quality, `${blocks.length} block(s) → ${source_id}`);
        });
      } catch (error) {
        // Provider and demo infrastructure failures stop the entire stage.
        if (error instanceof ProviderError || error instanceof ModelAnswerError || error instanceof ModelRunStop ||
            error instanceof DemoReplayMissError || error instanceof DemoRecordingWriteError) throw error;
        const reason = customerErrorMessage(error);
        if (!input.dry_run) await stageWrite(ctx, async () => { await markFileFailed({ id: file_id, note: reason }); });
        failures.push({ file_id, reason });
        ctx.run.note(`parse-failed:${file_id}`, { reason });
      }
    }

    const cueRatio = () =>
      documents.length === 0
        ? 0
        : documents.filter((doc) => doc.quality.need_cue_blocks > 0).length / documents.length;

    return {
      output: { documents, failures },
      get summary() { return `${plural(documents.length, "document")} parsed, ${failures.length} failed`; },
      get evals(): EvalScore[] { return [
        { name: "documents_parsed", value: documents.length, unit: "count" },
        { name: "with_need_language", value: Number(cueRatio().toFixed(3)), unit: "ratio", target: 0.5 },
        {
          name: "parse_success_rate",
          value: requestedCount === 0 ? 0 : Number((documents.length / requestedCount).toFixed(3)),
          unit: "ratio",
          target: 1,
        },
      ]; },
      get signals() { return documents.slice(facts.documents.length)
        .filter((doc) => doc.quality.warnings.length > 0)
        .map((doc) => ({
          stage: "S1" as const,
          kind: "parse_quality" as const,
          subject: `document:${doc.id}`,
          rationale: doc.quality.warnings.join("; "),
          payload: doc.quality,
        })); },
    };
  },
  evals: {
    async cases() {
      const curated = await curatedS1Cases();
      if (curated.length > 0) return curated;
      const files = await listSourceFiles();
      return files.slice(0, 4).map((file) => ({
        name: file.filename,
        input: { file_ids: [file.id], dry_run: true },
      }));
    },
    score({ case: testCase, output }) {
      const documents = output.documents;
      const recovered = documents.filter((doc) => doc.quality.blocks > 0 && doc.quality.characters > 200);
      const withNeeds = documents.filter((doc) => doc.quality.need_cue_blocks > 0);
      const clean = documents.filter((doc) => doc.quality.warnings.length === 0);
      const doc = documents[0];
      const blocksOk =
        testCase.gold?.parse_min_blocks
          ? !!doc && doc.quality.blocks >= testCase.gold.parse_min_blocks
          : true;
      const cuesOk =
        testCase.gold?.parse_min_need_cues
          ? !!doc && doc.quality.need_cue_blocks >= testCase.gold.parse_min_need_cues
          : true;
      return [
        {
          name: "curated_parse_quality",
          value: blocksOk && cuesOk ? 1 : 0,
          unit: "ratio",
          target: testCase.gold?.parse_min_blocks ? 1 : undefined,
          detail: testCase.gold?.source_id ?? "workspace",
        },
        {
          name: "text_recovered",
          value: documents.length === 0 ? 0 : Number((recovered.length / documents.length).toFixed(3)),
          unit: "ratio",
          target: 1,
        },
        {
          name: "need_language_found",
          value: documents.length === 0 ? 0 : Number((withNeeds.length / documents.length).toFixed(3)),
          unit: "ratio",
          target: 1,
        },
        {
          name: "warning_free",
          value: documents.length === 0 ? 0 : Number((clean.length / documents.length).toFixed(3)),
          unit: "ratio",
          target: 1,
        },
      ];
    },
  },
};

registerModule(parseModule);

export type ParsedDocumentRecord = {
  id: string;
  file_id: string;
  source_id: string;
  parser: string;
  parser_version: string;
  blocks: ParsedDocumentBlock[];
  quality: ParseQuality;
  parsed_at: string;
  duration_ms: number;
};

function toRecord(row: typeof parsedDocuments.$inferSelect): ParsedDocumentRecord {
  return {
    id: row.id,
    file_id: row.file_id,
    source_id: row.source_id,
    parser: row.parser,
    parser_version: row.parser_version,
    blocks: row.blocks as ParsedDocumentBlock[],
    quality: row.quality as ParseQuality,
    parsed_at: row.parsed_at,
    duration_ms: row.duration_ms,
  };
}

export async function listParsedDocuments(ids?: string[]): Promise<ParsedDocumentRecord[]> {
  await ensurePlatformSchema([PARSED_DOCUMENTS_DDL]);
  if (ids?.length) {
    const rows = await db().select().from(parsedDocuments).where(inArray(parsedDocuments.id, ids));
    return rows.map(toRecord);
  }
  const rows = await db().select().from(parsedDocuments).orderBy(desc(parsedDocuments.parsed_at));
  return rows.map(toRecord);
}

/** Load current editor blocks for extraction while retaining the selected parse IDs. */
export async function listExtractionDocuments(ids?: string[]): Promise<ParsedDocumentRecord[]> {
  const documents: ParsedDocumentRecord[] = [];
  const listBlocks = inEvaluationIsolation() ? listCurrentSourceBlocks : listSourceBlocks;
  for (const document of await listParsedDocuments(ids)) {
    const blocks = (await listBlocks(document.source_id)).map(({ id, source_id, heading, text, location }) =>
      ({ id, source_id, heading, text, location }));
    if (blocks.length) documents.push({ ...document, blocks });
  }
  return documents;
}

export async function parsedDocument(id: string): Promise<ParsedDocumentRecord | null> {
  await ensurePlatformSchema([PARSED_DOCUMENTS_DDL]);
  const rows = await db().select().from(parsedDocuments).where(eq(parsedDocuments.id, id)).limit(1);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** Find the latest parse for each live source, resolving selected historical IDs to their current source. */
export async function currentSourceParses(scope: { file_ids?: string[]; document_ids?: string[] } = {}) {
  await ensurePlatformSchema([SOURCE_FILES_DDL, PARSED_DOCUMENTS_DDL]);
  const { id, file_id, source_id, parsed_at, parser, parser_version, duration_ms } = parsedDocuments;
  const missingOrCurrentFile = or(isNull(sourceFiles.id), eq(sourceFiles.source_id, source_id));
  // A reset or import can reuse a source ID. Ignore history from before this source was created.
  const currentSource = and(eq(iegp.sources.id, source_id), gte(parsed_at, iegp.sources.ingested_at));
  const selected = scope.document_ids
    ? await db().select({ id, source_id }).from(parsedDocuments)
        .leftJoin(sourceFiles, eq(sourceFiles.id, file_id)).innerJoin(iegp.sources, currentSource)
        .where(and(inArray(id, scope.document_ids), missingOrCurrentFile))
    : undefined;
  const headers = await db()
    .selectDistinctOn([source_id], { id, file_id, source_id, parsed_at, parser, parser_version, duration_ms })
    .from(parsedDocuments).leftJoin(sourceFiles, eq(sourceFiles.id, file_id)).innerJoin(iegp.sources, currentSource)
    .where(and(
      missingOrCurrentFile,
      selected && inArray(source_id, selected.map(row => row.source_id)),
      scope.file_ids && inArray(file_id, scope.file_ids),
    ))
    .orderBy(source_id, desc(parsed_at), desc(id));
  const source_by_document: Record<string, string> = Object.fromEntries((selected ?? []).map(row => [row.id, row.source_id]));
  return { headers, source_by_document };
}

/** Freeze current block text and provenance in the source editor's reading order. */
export async function currentExtractionDocuments(document_ids?: string[]) {
  const { headers, source_by_document } = await currentSourceParses({ document_ids });
  const documents: ParsedDocumentRecord[] = [];
  const listBlocks = inEvaluationIsolation() ? listCurrentSourceBlocks : listSourceBlocks;
  for (const header of headers) {
    const blocks = (await listBlocks(header.source_id)).map(({ id, source_id, heading, text, location }) =>
      ({ id, source_id, heading, text, location }));
    if (blocks.length) documents.push({ ...header, blocks, quality: qualityOf(blocks) });
  }
  return { documents, source_by_document };
}

/** Hold the same row locks as the source editor and recheck the exact documents supplied to the model. */
export async function lockCurrentExtractionDocuments(documents: ParsedDocumentRecord[]): Promise<void> {
  if (!documents.length) return;
  await db().select({ id: iegp.sources.id }).from(iegp.sources)
    .where(inArray(iegp.sources.id, documents.map(doc => doc.source_id)))
    .orderBy(iegp.sources.id).for("update");
  const current = await currentExtractionDocuments(documents.map(doc => doc.id));
  const byId = new Map(current.documents.map(doc => [doc.id, doc]));
  for (const frozen of documents) {
    const live = byId.get(frozen.id);
    if (!live || live.blocks.length !== frozen.blocks.length || live.blocks.some((block, index) => {
      const before = frozen.blocks[index]!;
      return block.id !== before.id || block.text !== before.text || block.heading !== before.heading || block.location !== before.location;
    })) {
      throw new TrustedApplicationError("The source changed during extraction. Rerun extraction using the current document.");
    }
  }
}

/** Scope a frozen evaluation case using only its snapshot, including older snapshots with no aliases. */
export function selectedExtractionDocuments(
  facts: { documents: ParsedDocumentRecord[]; source_by_document?: Record<string, string> },
  ids?: string[],
) {
  if (!ids) return facts.documents;
  const documentIds = new Set(ids);
  const sourceIds = new Set(ids.map(id => facts.source_by_document?.[id]));
  return facts.documents.filter(doc => documentIds.has(doc.id) || sourceIds.has(doc.source_id));
}
