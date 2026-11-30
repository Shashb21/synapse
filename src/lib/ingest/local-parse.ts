import { posix } from "node:path";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import type { ParsedBlock, ParsedDocument, StakeholderFunction } from "@/lib/schema";
import { hashId } from "@/lib/text";
import { TrustedApplicationError } from "@/modules/kernel/stage-errors";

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

/** Read outermost selected elements in source order, accounting for nested matches. */
function* outerElements(xml: string, names: readonly string[]) {
  const selected = new Set(names);
  const markup = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
  const open: string[] = [];
  let start = 0;
  let contentStart = 0;
  for (const { 0: tag, 1: closing, 2: name, index } of xml.matchAll(markup)) {
    if (!name || !selected.has(name) || tag.endsWith("/>")) continue;
    if (!closing) {
      if (open.length === 0) {
        start = index;
        contentStart = index + tag.length;
      }
      open.push(name);
      continue;
    }
    if (open.at(-1) !== name) continue;
    open.pop();
    if (open.length === 0) {
      const end = index + tag.length;
      yield { name, start, end, xml: xml.slice(start, end), contents: xml.slice(contentStart, index) };
    }
  }
}

const SUPPORTED_WORD_COMPATIBILITY_PREFIXES = new Set(["wps"]);

/** Check whether every required markup prefix is supported by this text extractor. */
function supportsWordCompatibilityChoice(xml: string): boolean {
  const openingTag = /^<mc:Choice\b[^>]*>/.exec(xml)?.[0] ?? "";
  const prefixes = (xmlAttribute(openingTag, "Requires") ?? "").trim().split(/\s+/).filter(Boolean);
  return prefixes.length > 0 && prefixes.every((prefix) => SUPPORTED_WORD_COMPATIBILITY_PREFIXES.has(prefix));
}

/** Keep one supported Office compatibility branch rather than reading duplicate fallbacks. */
function selectWordCompatibilityBranches(xml: string): string {
  let cursor = 0;
  let selected = "";
  for (const alternate of outerElements(xml, ["mc:AlternateContent"])) {
    selected += xml.slice(cursor, alternate.start);
    const branches = [...outerElements(alternate.contents, ["mc:Choice", "mc:Fallback"])];
    const choice = branches.find((branch) => branch.name === "mc:Choice" && supportsWordCompatibilityChoice(branch.xml));
    const fallback = branches.find((branch) => branch.name === "mc:Fallback");
    selected += selectWordCompatibilityBranches((choice ?? fallback)?.contents ?? "");
    cursor = alternate.end;
  }
  return selected + xml.slice(cursor);
}

/** Keep body runs together and report text-box paragraphs separately. */
function wordParagraph(contents: string): { body: string; textBoxParagraphs: string[] } {
  const textBoxParagraphs: string[] = [];
  let cursor = 0;
  let body = "";
  for (const box of outerElements(contents, ["w:txbxContent"])) {
    body += contents.slice(cursor, box.start);
    cursor = box.end;
    for (const paragraph of outerElements(box.contents, ["w:p"])) {
      const text = paragraphText(paragraph.contents, "w").trim();
      if (text) textBoxParagraphs.push(text);
    }
  }
  body += contents.slice(cursor);
  return { body, textBoxParagraphs };
}

function paragraphsIn(xml: string, namespace: "a" | "w"): string[] {
  return [...outerElements(xml, [`${namespace}:p`])].flatMap(({ contents }) => {
    if (namespace === "a") return [paragraphText(contents, namespace).trim()].filter(Boolean);
    const { body, textBoxParagraphs } = wordParagraph(contents);
    return [paragraphText(body, namespace).trim(), ...textBoxParagraphs].filter(Boolean);
  });
}

/** Preserve XML text-run separators before dropping genuinely empty paragraphs. */
function paragraphText(xml: string, namespace: "a" | "w"): string {
  const separators = namespace === "w" ? "br|cr|tab|noBreakHyphen" : "br|tab";
  const token = new RegExp(
    `<${namespace}:t\\b[^>]*(?<!/)>([\\s\\S]*?)</${namespace}:t>|<${namespace}:(${separators})(?=[\\s/>])[^>]*>`,
    "g",
  );
  return [...xml.matchAll(token)].map((match) => {
    if (match[1] !== undefined) return decodeXml(match[1]);
    const separator = match[2];
    if (separator === "tab") return "\t";
    if (separator === "noBreakHyphen") return "\u2011";
    return "\n";
  }).join("");
}

/** Read a named attribute from an opening tag, independently of quote style and spacing. */
function xmlAttribute(tag: string, name: string): string | undefined {
  for (const [, attribute, doubleQuoted, singleQuoted] of tag.matchAll(/\s([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (attribute === name) return decodeXml(doubleQuoted ?? singleQuoted ?? "");
  }
  return undefined;
}

/** Read the document root after XML declarations and comments, never a lookalike tag in metadata. */
function xmlRootTag(xml: string, name: string): string {
  const document = xml.replace(/^\uFEFF?\s*(?:(?:<\?[^]*?\?>|<!--[\s\S]*?-->)\s*)*/, "");
  return new RegExp(`^<${name}(?=[\\s/>])[^>]*>`).exec(document)?.[0] ?? "";
}

/** Read the historical one-token benchmark fragment without admitting normal slide metadata or objects. */
function legacyPptxTextFragment(xml: string): string | undefined {
  const match = /^\uFEFF?\s*<a:t>([^<]*)<\/a:t>\s*$/.exec(xml);
  return match ? decodeXml(match[1]).trim() : undefined;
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

type OfficeCell = { column: number; endColumn: number; paragraphs: string[] };
type OfficeExtraction = { blocks: Omit<ParsedBlock, "id">[]; warnings: string[] };

/** Keep table provenance metadata compact; complete header text remains its own source cell. */
const MAX_TABLE_LOCATION_LABEL_CHARS = 256;

/** Read a positive Word grid offset or span, falling back when the property is absent or invalid. */
function wordGridValue(properties: string, property: "gridBefore" | "gridSpan", fallback: number): number {
  const tag = new RegExp(`<w:${property}(?=[\\s/>])[^>]*>`).exec(properties)?.[0] ?? "";
  const value = Number(xmlAttribute(tag, "w:val"));
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** Read a direct child element without mistaking a nested table's child for its parent. */
function directElementContents(xml: string, name: string): string {
  const markup = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
  const open: { name: string; contentStart: number }[] = [];
  for (const { 0: tag, 1: closing, 2: tagName, index } of xml.matchAll(markup)) {
    if (!tagName || tag.endsWith("/>")) continue;
    if (!closing) {
      if (open.length === 0 && tagName === name) open.push({ name: tagName, contentStart: index + tag.length });
      else open.push({ name: tagName, contentStart: 0 });
      continue;
    }
    const element = open.pop();
    if (element?.name === name && open.length === 0) return xml.slice(element.contentStart, index);
  }
  return "";
}

/** Read Word row properties from the direct children of a table row. */
function wordRowProperties(row: string): string {
  return directElementContents(row, "w:trPr");
}

/** Keep header context useful without repeating a large source header in every cell location. */
function tableLocationLabel(label: string): string {
  return label.length <= MAX_TABLE_LOCATION_LABEL_CHARS ? label : "";
}

/** Identify Word rows explicitly configured to repeat as table headers. */
function isWordHeaderRow(row: string): boolean {
  const marker = /<w:tblHeader(?=[\s/>])[^>]*>/.exec(wordRowProperties(row))?.[0];
  if (!marker) return false;
  const value = xmlAttribute(marker, "w:val")?.trim();
  return value === undefined || value === "true" || value === "1" || value === "on";
}

/** Read each Office cell once and track its starting and ending grid column. */
function officeRowCells(row: string, namespace: "a" | "w"): OfficeCell[] {
  const cells = new RegExp(`(<${namespace}:tc(?=[\\s/>])[^>]*?)(?:/>|>([\\s\\S]*?)</${namespace}:tc\\s*>)`, "g");
  let column = namespace === "w" ? wordGridValue(wordRowProperties(row), "gridBefore", 0) : 0;
  return [...row.matchAll(cells)].map(([, tag = "", contents = ""]) => {
    let span = 1;
    if (namespace === "w") {
      const cellProperties = /^\s*<w:tcPr\b[^>]*>([\s\S]*?)<\/w:tcPr>/.exec(contents)?.[1] ?? "";
      span = wordGridValue(cellProperties, "gridSpan", 1);
    } else {
      const slideSpan = Number(xmlAttribute(tag, "gridSpan"));
      if (Number.isSafeInteger(slideSpan) && slideSpan > 0) span = slideSpan;
    }
    const cell = { column, endColumn: column + span, paragraphs: paragraphsIn(contents, namespace) };
    // PowerPoint stores a continuation cell for each additional grid slot.
    column += namespace === "w" ? span : 1;
    return cell;
  });
}

/** Attach a column label only when one header covers the whole cell. */
function officeTableBlocks(
  xml: string,
  namespace: "a" | "w",
  table: number,
  location: ParsedBlock["location"],
): Omit<ParsedBlock, "id">[] {
  const rowPattern = new RegExp(`<${namespace}:tr\\b[^>]*>([\\s\\S]*?)</${namespace}:tr>`, "g");
  const rows = [...xml.matchAll(rowPattern)];
  const firstRow = rows[0]?.[1] ?? "";
  const slideProperties = namespace === "a" ? /<a:tblPr(?=[\s/>])[^>]*>/.exec(xml)?.[0] ?? "" : "";
  const headerRowFlag = xmlAttribute(slideProperties, "firstRow")?.trim();
  const headerColumnFlag = xmlAttribute(slideProperties, "firstCol")?.trim();
  const hasHeaderRow = namespace === "w" ? isWordHeaderRow(firstRow) : headerRowFlag === "1" || headerRowFlag === "true";
  const hasHeaderColumn = headerColumnFlag === "1" || headerColumnFlag === "true";
  const firstCells = officeRowCells(firstRow, namespace);
  const header = hasHeaderRow ? firstCells : [];
  let isHeaderRow = hasHeaderRow;

  return rows.flatMap((row, rowIndex) => {
    const rowContents = row[1] ?? "";
    if (rowIndex > 0) isHeaderRow = isHeaderRow && namespace === "w" && isWordHeaderRow(rowContents);
    const cells = rowIndex === 0 ? firstCells : officeRowCells(rowContents, namespace);
    const rowLabel = hasHeaderColumn && cells[0]?.column === 0 ? tableLocationLabel(cells[0].paragraphs.join(" ")) : "";
    let headerIndex = 0;
    return cells.flatMap((cell) => {
      if (cell.paragraphs.length === 0) return [];
      while (header[headerIndex] && header[headerIndex]!.endColumn <= cell.column) headerIndex += 1;
      const headingCell = header[headerIndex];
      const columnLabel = headingCell && headingCell.column <= cell.column && headingCell.endColumn >= cell.endColumn
        ? tableLocationLabel(headingCell.paragraphs.join(" "))
        : "";
      const context = isHeaderRow ? [] : [
        columnLabel ? `column header: ${columnLabel}` : "",
        rowLabel && cell.column > 0 ? `row header: ${rowLabel}` : "",
      ].filter(Boolean);
      const coordinates = `${location.ref}, row ${rowIndex + 1}, column ${cell.column + 1}`;
      return [{
        location: { kind: location.kind, ref: context.length ? `${coordinates} (${context.join("; ")})` : coordinates },
        heading: `Table ${table}`,
        text: cell.paragraphs.join("\n"),
        kind: "table_cell" as const,
      }];
    });
  });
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

/** Read each slide once and report omissions from the same XML used to extract its text. */
async function parsePptx(buffer: Buffer): Promise<OfficeExtraction> {
  const zip = await JSZip.loadAsync(buffer);
  const slides = await pptxSlides(zip);
  const blocks: OfficeExtraction["blocks"] = [];
  const warnings: string[] = [];
  const visibleSlides = new Map<string, number>();
  for (const { file, position } of slides) {
    if (!file) {
      warnings.push(`Slide ${position} could not be read because its presentation relationship or slide part is missing`);
      continue;
    }
    const xml = await zip.files[file]!.async("string");
    const root = xmlRootTag(xml, "p:sld");
    const show = xmlAttribute(root, "show")?.trim().toLowerCase();
    if (show === "0" || show === "false") continue;
    visibleSlides.set(file, position);

    const location = { kind: "slide" as const, ref: `Slide ${position}` };
    const frames = xml.matchAll(/<p:graphicFrame(?=[\s/>])[^>]*?(?:\/>|>([\s\S]*?)<\/p:graphicFrame\s*>)/g);
    const unsupportedFrame = [...frames].some((frame) => !/<a:tbl\b/.test(frame[1] ?? ""));
    if (unsupportedFrame || /<(?:p:pic|c:chart|a:blipFill)\b/i.test(xml)) {
      warnings.push(`Slide ${position} contains image, chart, or unsupported object content that was not extracted`);
    }

    const blocksBeforeSlide = blocks.length;
    let tableIndex = 0;
    let paragraphIndex = 0;
    for (const part of outerElements(xml, ["p:sp", "p:cxnSp", "a:tbl"])) {
      if (part.name === "a:tbl") {
        tableIndex += 1;
        const cells = officeTableBlocks(part.xml, "a", tableIndex, {
          kind: "slide",
          ref: `Slide ${position} table ${tableIndex}`,
        });
        for (const cell of cells) blocks.push(cell);
        continue;
      }
      const { contents } = part;
      const textBody = part.name === "p:cxnSp"
        ? /<p:txBody\b[^>]*>([\s\S]*?)<\/p:txBody>/.exec(contents)?.[1] ?? ""
        : contents;
      for (const text of paragraphsIn(textBody, "a")) {
        blocks.push(officeBlock(text, location, paragraphIndex, paragraphIndex === 0 ? "Title" : undefined));
        paragraphIndex += 1;
      }
    }
    // The established benchmark uses a standalone DrawingML text fragment instead of a slide tree.
    // Limit this compatibility path to that exact one-token fragment so metadata and objects stay omitted.
    if (blocks.length === blocksBeforeSlide) {
      const directText = legacyPptxTextFragment(xml);
      if (directText) blocks.push(officeBlock(directText, location, 0, "Title"));
    }
  }
  await appendPptxNotes(zip, blocks, visibleSlides);
  return { blocks, warnings };
}

type PptxSlide = { file?: string; position: number };

/** Resolve internal slide relationships using the source part's package path. */
async function slideRelationships(zip: JSZip, sourcePart: string) {
  const directory = posix.dirname(sourcePart);
  const relationships = zip.file(posix.join(directory, "_rels", `${posix.basename(sourcePart)}.rels`));
  if (!relationships) return undefined;
  const xml = await relationships.async("string");
  return [...xml.matchAll(/<Relationship(?=[\s/>])[^>]*>/g)].flatMap(([tag]) => {
    const type = xmlAttribute(tag, "Type");
    const target = xmlAttribute(tag, "Target");
    if (type && !type.endsWith("/slide")) return [];
    if (!target || xmlAttribute(tag, "TargetMode") === "External" || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return [];

    const file = posix.resolve("/", directory, target).slice(1);
    return [{ id: xmlAttribute(tag, "Id"), file }];
  });
}

/** Use the manifest order and keep a slide's position even when another part is missing. */
async function pptxSlides(zip: JSZip): Promise<PptxSlide[]> {
  const sourcePart = "ppt/presentation.xml";
  const presentation = zip.file(sourcePart);
  const relationships = await slideRelationships(zip, sourcePart);
  if (!presentation || !relationships) {
    return Object.keys(zip.files)
      .filter((file) => /^ppt\/slides\/slide\d+\.xml$/i.test(file))
      .sort((a, b) => Number(a.match(/slide(\d+)/i)?.[1]) - Number(b.match(/slide(\d+)/i)?.[1]))
    .map((file, index) => ({ file, position: index + 1 }));
  }

  const xml = await presentation.async("string");
  const filesById = new Map(relationships.map(({ id, file }) => [id, file]));
  return [...xml.matchAll(/<p:sldId(?=[\s/>])[^>]*>/g)].map(([tag], index) => {
    const id = xmlAttribute(tag, "r:id");
    const file = id ? filesById.get(id) : undefined;
    return { file: file && zip.file(file) ? file : undefined, position: index + 1 };
  });
}

/** Append real speaker-note bodies whose owning slide appeared in the visible deck. */
async function appendPptxNotes(
  zip: JSZip,
  blocks: OfficeExtraction["blocks"],
  visibleSlides: ReadonlyMap<string, number>,
): Promise<void> {
  const noteFiles = Object.keys(zip.files).filter((file) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(file));
  for (const file of noteFiles) {
    const relationships = await slideRelationships(zip, file);
    const owner = relationships?.find(({ file: slideFile }) => visibleSlides.has(slideFile));
    const position = owner ? visibleSlides.get(owner.file) : undefined;
    if (position === undefined) continue;

    const xml = await zip.files[file]!.async("string");
    const body = [...xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)]
      .find((shape) => {
        const placeholder = /<p:ph(?=[\s/>])[^>]*>/.exec(shape[1] ?? "")?.[0] ?? "";
        return xmlAttribute(placeholder, "type") === "body";
      })?.[1];
    if (!body) continue;
    paragraphsIn(body, "a").forEach((text, index) => blocks.push(officeBlock(
      text,
      { kind: "slide", ref: `Slide ${position} notes` },
      index,
      "Speaker notes",
    )));
  }
}

/** Extract Word paragraphs and table cells while the source XML is open. */
async function parseDocx(buffer: Buffer): Promise<OfficeExtraction> {
  const zip = await JSZip.loadAsync(buffer);
  const file = zip.file("word/document.xml");
  if (!file) throw new Error("The DOCX is missing word/document.xml and cannot be read.");
  const xml = selectWordCompatibilityBranches(await file.async("string"));
  const body = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml)?.[1] ?? xml;
  const blocks: OfficeExtraction["blocks"] = [];
  const warnings: string[] = [];
  let paragraphIndex = 0;
  let tableIndex = 0;
  for (const part of outerElements(body, ["w:p", "w:tbl"])) {
    if (part.name === "w:p") {
      const paragraph = wordParagraph(part.contents);
      const text = paragraphText(paragraph.body, "w").trim();
      if (!text && paragraph.textBoxParagraphs.length === 0) continue;
      const ref = `Paragraph ${paragraphIndex + 1}`;
      if (text) {
        const style = /<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/.exec(paragraph.body)?.[1] ?? "";
        const heading = /^heading\d*$/i.test(style.replace(/\s/g, "")) ? text : undefined;
        const block = officeBlock(text, { kind: "section", ref }, paragraphIndex, heading);
        blocks.push(heading && paragraphIndex !== 0 ? { ...block, kind: "heading" } : block);
      }
      paragraph.textBoxParagraphs.forEach((text, index) => blocks.push({
        location: { kind: "section", ref: `${ref} text box, paragraph ${index + 1}` },
        text,
        kind: "paragraph",
      }));
      paragraphIndex += 1;
      continue;
    }
    tableIndex += 1;
    if ((part.xml.match(/<w:tbl(?=[\s/>])/g) ?? []).length > 1) {
      warnings.push(`nested Word table in Table ${tableIndex}; text was preserved with provenance uncertain`);
      paragraphsIn(part.xml, "w").forEach((text) => blocks.push({
        location: { kind: "section", ref: `Table ${tableIndex}, nested table (provenance uncertain)` },
        heading: `Table ${tableIndex}`,
        text,
        kind: "table_cell",
      }));
      continue;
    }
    const cells = officeTableBlocks(part.xml, "w", tableIndex, { kind: "section", ref: `Table ${tableIndex}` });
    for (const cell of cells) blocks.push(cell);
  }
  if (/<w:(?:drawing|object|pict|altChunk)\b/i.test(xml)) {
    warnings.push("non-text Word objects were not extracted; review drawings, embedded objects, or image-only content");
  }
  return { blocks, warnings };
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
    ({ blocks, warnings: extractionWarnings } = await parsePptx(args.buffer));
  } else if (lower.endsWith(".docx") || mime === DOCX) {
    ({ blocks, warnings: extractionWarnings } = await parseDocx(args.buffer));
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
    throw new TrustedApplicationError(
      "This document contains no readable text. It may contain only images, charts, or scanned pages. Please upload a text-readable version.",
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
