import JSZip from "jszip";
import * as XLSX from "xlsx";
import type { ParsedBlock, ParsedDocument, StakeholderFunction } from "@/lib/schema";
import { hashId } from "@/lib/text";

const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Decode the XML entity references which can appear in Office text nodes once. */
function decodeXml(s: string): string {
  return s
    .replace(/&(amp|lt|gt|quot|apos);|&#(x[0-9a-f]+|\d+);/gi, (match, named?: string, numeric?: string) => {
      if (named) return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[named.toLowerCase()] ?? match;
      const radix = numeric?.startsWith("x") ? 16 : 10;
      const codePoint = Number.parseInt(numeric?.replace(/^x/i, "") ?? "", radix);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    });
}

function paragraphsIn(xml: string, namespace: "a" | "w"): string[] {
  const paragraph = new RegExp(`<${namespace}:p\\b[^>]*>([\\s\\S]*?)</${namespace}:p>`, "g");
  return [...xml.matchAll(paragraph)]
    .map((match) => paragraphText(match[1] ?? "", namespace).trim())
    .filter(Boolean);
}

/** Preserve XML text-run separators before dropping genuinely empty paragraphs. */
function paragraphText(xml: string, namespace: "a" | "w"): string {
  const token = new RegExp(
    `<${namespace}:t\\b[^>]*>([\\s\\S]*?)</${namespace}:t>|<${namespace}:(?:br|tab)\\b[^>]*/\\s*>`,
    "g",
  );
  return [...xml.matchAll(token)].map((match) => {
    if (match[1] !== undefined) return decodeXml(match[1]);
    return match[0].includes(":br") ? "\n" : "\t";
  }).join("");
}

/** Decode explicit byte-order marks rather than treating UTF-16 source text as UTF-8. */
export function decodeTextBuffer(buffer: Buffer): string {
  if (buffer.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0x00, 0x00])) || buffer.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0xfe, 0xff]))) {
    throw new Error("Text uses UTF-32 encoding, which is not supported. Re-save it as UTF-8 or UTF-16.");
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) return buffer.subarray(2).toString("utf16le");
  if (buffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    const bytes = Buffer.from(buffer.subarray(2));
    for (let index = 0; index + 1 < bytes.length; index += 2) {
      const first = bytes[index]!;
      bytes[index] = bytes[index + 1]!;
      bytes[index + 1] = first;
    }
    return bytes.toString("utf16le");
  }
  return buffer.toString("utf8");
}

function rowContext(headerCells: string[], rowCells: string[], rowIndex: number, cellIndex: number): string[] {
  if (rowIndex === 0) return [];
  return [
    headerCells[cellIndex] ? `column header: ${headerCells[cellIndex]}` : "",
    cellIndex > 0 && rowCells[0] ? `row header: ${rowCells[0]}` : "",
  ].filter(Boolean);
}

function officeBlock(
  text: string,
  location: ParsedBlock["location"],
  index: number,
  heading?: string,
): Omit<ParsedBlock, "id"> {
  return {
    location,
    heading,
    text,
    kind: index === 0 ? "title" : text.length > 140 ? "paragraph" : "bullet",
  };
}

function guessFunction(filename: string): StakeholderFunction {
  const n = filename.toLowerCase();
  if (n.includes("payer") || n.includes("access") || n.includes("amcp")) {
    return "market_access";
  }
  if (n.includes("kol") || n.includes("medical") || n.includes("medaff")) {
    return "medical_affairs";
  }
  if (n.includes("enroll") || n.includes("clin") || n.includes("protocol")) {
    return "clinops";
  }
  if (n.includes("campaign") || n.includes("unbranded") || n.includes("mkt")) {
    return "marketing";
  }
  if (n.includes("heor") || n.includes("icer")) return "heor";
  if (n.includes("label") || n.includes("regulat")) return "regulatory";
  return "commercial";
}

export function mimeForFilename(filename: string): string {
  const n = filename.toLowerCase();
  if (n.endsWith(".pptx")) return PPTX;
  if (n.endsWith(".docx")) return DOCX;
  if (n.endsWith(".xlsx") || n.endsWith(".xls")) return XLSX_MIME;
  if (n.endsWith(".ppt")) return "application/vnd.ms-powerpoint";
  if (n.endsWith(".doc")) return "application/msword";
  if (n.endsWith(".txt")) return "text/plain";
  if (n.endsWith(".md") || n.endsWith(".markdown")) return "text/markdown";
  return "application/octet-stream";
}

async function parsePptx(buffer: Buffer): Promise<Omit<ParsedBlock, "id">[]> {
  const zip = await JSZip.loadAsync(buffer);
  const slides = await pptxSlides(zip);
  const blocks: Omit<ParsedBlock, "id">[] = [];
  for (const { file, position, hidden } of slides) {
    const xml = await zip.files[file]!.async("string");
    if (hidden) continue;
    const location = { kind: "slide" as const, ref: `Slide ${position}` };
    // Remove tables before handling shapes, so each cell is emitted once with its context.
    const tables = [...xml.matchAll(/<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g)];
    const withoutTables = xml.replace(/<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>/g, "");
    let paragraphIndex = 0;
    for (const shape of withoutTables.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
      for (const text of paragraphsIn(shape[1] ?? "", "a")) {
        blocks.push(officeBlock(text, location, paragraphIndex, paragraphIndex === 0 ? "Title" : undefined));
        paragraphIndex += 1;
      }
    }
    tables.forEach((table, tableIndex) => {
      const rows = [...(table[1] ?? "").matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)];
      const headerCells = [...(rows[0]?.[1] ?? "").matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)]
        .map((cell) => paragraphsIn(cell[1] ?? "", "a").join(" ").trim());
      rows.forEach((row, rowIndex) => {
        const cells = [...(row[1] ?? "").matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)];
        const rowCells = cells.map((cell) => paragraphsIn(cell[1] ?? "", "a").join(" ").trim());
        cells.forEach((cell, cellIndex) => {
          const text = paragraphsIn(cell[1] ?? "", "a").join("\n").trim();
          if (!text) return;
          const context = rowContext(headerCells, rowCells, rowIndex, cellIndex);
          blocks.push({
            location: { kind: "slide", ref: `Slide ${position} table ${tableIndex + 1}, row ${rowIndex + 1}, column ${cellIndex + 1}${context.length ? ` (${context.join("; ")})` : ""}` },
            heading: `Table ${tableIndex + 1}`,
            text,
            kind: "table_cell",
          });
        });
      });
    });
  }
  await appendPptxNotes(zip, blocks, slides);
  return blocks;
}

type PptxSlide = { file: string; position: number; hidden: boolean };

/** Presentation relationships define displayed slide order, not part filenames. */
async function pptxSlides(zip: JSZip): Promise<PptxSlide[]> {
  const presentation = zip.file("ppt/presentation.xml");
  const relationships = zip.file("ppt/_rels/presentation.xml.rels");
  const fallback = Object.keys(zip.files)
    .filter((file) => /^ppt\/slides\/slide\d+\.xml$/i.test(file))
    .sort((a, b) => Number(a.match(/slide(\d+)/i)?.[1]) - Number(b.match(/slide(\d+)/i)?.[1]));
  if (!presentation || !relationships) return Promise.all(fallback.map(async (file, index) => ({
    file,
    position: index + 1,
    hidden: /<p:sld\b[^>]*\bshow=["'](?:0|false)["']/i.test(await zip.files[file]!.async("string")),
  })));
  const [presentationXml, relationshipXml] = await Promise.all([presentation.async("string"), relationships.async("string")]);
  const attribute = (text: string, name: string) => new RegExp(`\\b${name}=["']([^"']+)["']`, "i").exec(text)?.[1];
  const targets = new Map([...relationshipXml.matchAll(/<Relationship\b([^>]*)\/?>(?:<\/Relationship>)?/g)]
    .map((match) => [attribute(match[1] ?? "", "Id"), attribute(match[1] ?? "", "Target")] as const)
    .filter((row): row is readonly [string, string] => Boolean(row[0] && row[1]))
    .map(([id, target]) => [id, `ppt/${target.replace(/^\.\.\//, "")}`]));
  const ordered = [...presentationXml.matchAll(/<p:sldId\b([^>]*)\/?>(?:<\/p:sldId>)?/g)]
    .map((match) => attribute(match[1] ?? "", "r:id"))
    .map((id) => id ? targets.get(id) : undefined)
    .filter((file): file is string => Boolean(file && zip.file(file)));
  const files = ordered.length ? ordered : fallback;
  return Promise.all(files.map(async (file, index) => ({
    file,
    position: index + 1,
    hidden: /<p:sld\b[^>]*\bshow=["'](?:0|false)["']/i.test(await zip.files[file]!.async("string")),
  })));
}

async function appendPptxNotes(
  zip: JSZip,
  blocks: Omit<ParsedBlock, "id">[],
  slides: PptxSlide[],
): Promise<void> {
  const noteFiles = Object.keys(zip.files).filter((file) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(file));
  for (const file of noteFiles) {
    const noteNumber = Number(file.match(/notesSlide(\d+)/i)?.[1] ?? 0);
    const rels = zip.file(`ppt/notesSlides/_rels/notesSlide${noteNumber}.xml.rels`);
    const relXml = rels ? await rels.async("string") : "";
    const target = /<Relationship\b[^>]*\bTarget=["']([^"']*slides\/slide\d+\.xml)["']/i.exec(relXml)?.[1];
    if (!target) continue;
    const sourceFile = `ppt/${target.replace(/^(?:\.\.\/)+/, "")}`;
    const slide = slides.find((candidate) => candidate.file === sourceFile);
    if (!slide || slide.hidden) continue;
    const xml = await zip.files[file]!.async("string");
    const body = [...xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)]
      .find((shape) => /<p:ph\b[^>]*\btype=["']body["']/i.test(shape[1] ?? ""))?.[1];
    if (!body) continue;
    paragraphsIn(body, "a").forEach((text, index) => blocks.push(officeBlock(
      text,
      { kind: "slide", ref: `Slide ${slide.position} notes` },
      index,
      "Speaker notes",
    )));
  }
}

async function parseDocx(buffer: Buffer): Promise<Omit<ParsedBlock, "id">[]> {
  const zip = await JSZip.loadAsync(buffer);
  const file = zip.file("word/document.xml");
  if (!file) throw new Error("The DOCX is missing word/document.xml and cannot be read.");
  const xml = await file.async("string");
  const body = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml)?.[1] ?? xml;
  const blocks: Omit<ParsedBlock, "id">[] = [];
  let paragraphIndex = 0;
  let tableIndex = 0;
  const contents = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  for (const match of body.matchAll(contents)) {
    const value = match[0];
    if (value.startsWith("<w:tbl")) {
      tableIndex += 1;
      const rows = [...value.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)];
      const headerCells = [...(rows[0]?.[1] ?? "").matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)]
          .map((cell) => paragraphsIn(cell[1] ?? "", "w").join(" ").trim());
      rows.forEach((row, rowIndex) => {
        const cells = [...(row[1] ?? "").matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)];
        const rowCells = cells.map((cell) => paragraphsIn(cell[1] ?? "", "w").join(" ").trim());
        cells.forEach((cell, cellIndex) => {
          const text = paragraphsIn(cell[1] ?? "", "w").join("\n").trim();
          const context = rowContext(headerCells, rowCells, rowIndex, cellIndex);
          if (text) blocks.push({
            location: { kind: "section", ref: `Table ${tableIndex}, row ${rowIndex + 1}, column ${cellIndex + 1}${context.length ? ` (${context.join("; ")})` : ""}` },
            heading: `Table ${tableIndex}`,
            text,
            kind: "table_cell",
          });
        });
      });
      continue;
    }
    const text = paragraphsIn(value, "w")[0];
    if (!text) continue;
    const style = /<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/.exec(value)?.[1] ?? "";
    const heading = /^heading\d*$/i.test(style.replace(/\s/g, "")) ? text : undefined;
    blocks.push({
      ...officeBlock(text, { kind: "section", ref: `Paragraph ${paragraphIndex + 1}` }, paragraphIndex, heading),
      kind: heading && paragraphIndex !== 0 ? "heading" : paragraphIndex === 0 ? "title" : text.length > 140 ? "paragraph" : "bullet",
    });
    paragraphIndex += 1;
  }
  return blocks;
}

/** Report observed non-text Office content without turning metadata into source text. */
async function officeExtractionWarnings(buffer: Buffer, format: "pptx" | "docx"): Promise<string[]> {
  const zip = await JSZip.loadAsync(buffer);
  if (format === "docx") {
    const xml = await zip.file("word/document.xml")?.async("string");
    return xml && /<w:(?:drawing|object|pict|altChunk)\b/i.test(xml)
      ? ["non-text Word objects were not extracted; review drawings, embedded objects, or image-only content"]
      : [];
  }
  const slides = await pptxSlides(zip);
  const warnings: string[] = [];
  for (const slide of slides) {
    if (slide.hidden) continue;
    const xml = await zip.files[slide.file]!.async("string");
    const tableFramesContainOmittedContent = [...xml.matchAll(/<p:graphicFrame\b[^>]*>([\s\S]*?)<\/p:graphicFrame>/g)]
      .some((frame) => /<a:tbl\b/i.test(frame[1] ?? "") && /<(?:p:pic|c:chart|p:graphicFrame)\b/i.test(frame[1] ?? ""));
    const withoutTables = xml.replace(/<p:graphicFrame\b[^>]*>[\s\S]*?<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>[\s\S]*?<\/p:graphicFrame>/g, "");
    if (tableFramesContainOmittedContent || /<p:pic\b|<c:chart\b|<p:graphicFrame\b/i.test(withoutTables)) {
      warnings.push(`Slide ${slide.position} contains image, chart, or unsupported object content that was not extracted`);
    }
  }
  return warnings;
}

function parseXlsx(buffer: Buffer): Omit<ParsedBlock, "id">[] {
  // Values only: formulas, cell HTML and styles are never parsed (KAN-20). The file is
  // already size-limited (MAX_UPLOAD_BYTES), and SheetJS comes from its own CDN at
  // 0.20.3, the release that fixes the npm build's prototype-pollution and ReDoS advisories.
  const wb = XLSX.read(buffer, { type: "buffer", cellFormula: false, cellHTML: false, cellStyles: false });
  const blocks: Omit<ParsedBlock, "id">[] = [];
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const rows = XLSX.utils.sheet_to_json<(string | number)[]>(sheet, {
      header: 1,
      raw: false,
    });
    const header = (rows[0] ?? []).map((c) => String(c ?? "").trim());
    rows.forEach((row, rIdx) => {
      if (rIdx === 0) return;
      const cells = (row ?? []).map((c) => String(c ?? "").trim());
      if (cells.every((c) => !c)) return;
      const heading = cells[0] || header[0] || name;
      const text = header.length
        ? header
            .map((h, i) => (cells[i] ? `${h}: ${cells[i]}` : null))
            .filter(Boolean)
            .join(". ")
        : cells.filter(Boolean).join(". ");
      if (!text) return;
      blocks.push({
        location: { kind: "sheet", ref: `${name}!R${rIdx + 1}` },
        heading: String(heading),
        text,
        kind: "cell",
      });
    });
  }
  return blocks;
}

export async function parseLocalDocument(args: {
  filename: string;
  buffer: Buffer;
  mime?: string;
}): Promise<ParsedDocument> {
  const mime = args.mime || mimeForFilename(args.filename);
  const lower = args.filename.toLowerCase();
  let blocks: Omit<ParsedBlock, "id">[] = [];
  let extractionWarnings: string[] = [];
  if (lower.endsWith(".pptx") || mime === PPTX) {
    blocks = await parsePptx(args.buffer);
    extractionWarnings = await officeExtractionWarnings(args.buffer, "pptx");
  } else if (lower.endsWith(".docx") || mime === DOCX) {
    blocks = await parseDocx(args.buffer);
    extractionWarnings = await officeExtractionWarnings(args.buffer, "docx");
  } else if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || mime === XLSX_MIME) {
    blocks = parseXlsx(args.buffer);
  } else if (
    lower.endsWith(".txt") ||
    lower.endsWith(".md") ||
    lower.endsWith(".markdown") ||
    mime === "text/plain" ||
    mime === "text/markdown"
  ) {
    const paragraphs = decodeTextBuffer(args.buffer)
      .replace(/^\uFEFF/, "")
      .split(/\n+/)
      .map((p) => p.replace(/^#+\s*/, "").trim())
      .filter(Boolean);
    blocks = paragraphs.map((text, i) => ({
      location: { kind: "page" as const, ref: `p.${Math.floor(i / 4) + 1}` },
      heading: i === 0 ? "Title" : undefined,
      text,
      kind: i === 0 ? ("title" as const) : text.length > 140 ? ("paragraph" as const) : ("bullet" as const),
    }));
  } else if (lower.endsWith(".pdf")) {
    throw new Error(
      "This local parser does not read PDF. PDFs are read by the connected model on upload.",
    );
  } else {
    throw new Error(
      `Unsupported file type: ${args.filename}. Upload PPTX, DOCX, XLSX, or PDF.`,
    );
  }

  if (blocks.length === 0 && (lower.endsWith(".pptx") || lower.endsWith(".docx") || mime === PPTX || mime === DOCX)) {
    throw new Error(
      `${args.filename} contains no readable text. It may contain only images, charts, or scanned pages; upload a text-readable version.`,
    );
  }

  const id = hashId("DOC", `${args.filename}:${args.buffer.length}`);
  const numbered = blocks.map((b, i) => ({
    ...b,
    id: `${id}-B${String(i + 1).padStart(2, "0")}`,
  }));
  return {
    id,
    filename: args.filename,
    title: numbered[0]?.text ?? args.filename,
    stakeholder_function: guessFunction(args.filename),
    mime,
    parser: "local",
    ingested_at: new Date().toISOString(),
    blocks: numbered,
    fullText: numbered.map((b) => `[${b.location.ref}] ${b.text}`).join("\n"),
    extraction_warnings: extractionWarnings,
  };
}
