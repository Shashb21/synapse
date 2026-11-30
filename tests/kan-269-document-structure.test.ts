import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { parseLocalDocument } from "@/lib/ingest/local-parse";
import { extractRawUnits } from "@/lib/ingest/llm-structure";

async function officeZip(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  Object.entries(files).forEach(([path, contents]) => zip.file(path, contents));
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("KAN-269 document structure extraction", () => {
  it("groups PowerPoint runs, excludes hidden slides, and keeps notes and table locations", async () => {
    const buffer = await officeZip({
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/><p:sldId r:id="rId2" show="0"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Joined </a:t></a:r><a:r><a:t>run &amp; &#x41;</a:t></a:r></a:p></p:txBody></p:sp><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell 1</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Do not ingest</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide1.xml": '<p:notes><p:sp><p:txBody><a:p><a:r><a:t>Explicit note</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide1.xml.rels": '<Relationships><Relationship Target="../../slides/slide1.xml"/></Relationships>',
    });

    const document = await parseLocalDocument({ filename: "fictional-deck.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Slide 1", "Joined run & A"],
      ["Slide 1 table 1, row 1, column 1", "Cell 1"],
      ["Slide 1 notes", "Explicit note"],
    ]);
    expect(document.fullText).not.toContain("Do not ingest");
  });

  it("preserves Word heading, paragraph, and table cell context", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Evidence plan</w:t></w:r></w:p><w:p><w:r><w:t>Readable body paragraph</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Landscape</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "fictional-report.docx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.kind, block.text])).toEqual([
      ["p.1", "title", "Evidence plan"],
      ["p.1", "bullet", "Readable body paragraph"],
      ["Table 1, row 1, column 1", "table_cell", "Landscape"],
    ]);
    expect(document.blocks[0]!.heading).toBe("Evidence plan");
  });

  it("accepts markdown aliases, removes one UTF-8 BOM, and retains valid multilingual text", async () => {
    const document = await parseLocalDocument({
      filename: "fictional-brief.markdown",
      buffer: Buffer.from("\uFEFF# Résumé\n\nمرحبا 世界 &amp; &#65;"),
    });

    expect(document.mime).toBe("text/markdown");
    expect(document.blocks.map((block) => block.text)).toEqual(["Résumé", "مرحبا 世界 &amp; &#65;"]);
  });

  it("keeps partially readable source and rejects documents with no readable source", async () => {
    const partiallyReadable = await officeZip({
      "ppt/presentation.xml": "<p:presentation/>",
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Available source</a:t></a:r></a:p></p:txBody></p:sp><p:pic/></p:sld>',
    });
    const empty = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:drawing/></w:r></w:p></w:body></w:document>',
    });

    await expect(extractRawUnits({ filename: "partial.pptx", buffer: partiallyReadable })).resolves.toEqual([
      { location: { kind: "slide", ref: "Slide 1" }, text: "Available source" },
    ]);
    await expect(parseLocalDocument({ filename: "images-only.docx", buffer: empty })).rejects.toThrow(/contains no readable text.*text-readable version/i);
  });
});
