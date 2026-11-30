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
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="rId2"/><p:sldId r:id="rId1"/><p:sldId r:id="rId3"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/><Relationship Id="rId3" Target="slides/slide3.xml"/></Relationships>',
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Joined</a:t></a:r><a:r><a:t> </a:t></a:r><a:r><a:t>run &amp; &#x41;</a:t></a:r><a:br/><a:r><a:t>next line</a:t></a:r></a:p></p:txBody></p:sp><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>North</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>34%</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Visible first</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/slides/slide3.xml": '<p:sld show="0"><p:sp><p:txBody><a:p><a:r><a:t>Do not ingest</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide1.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Explicit note</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide1.xml.rels": '<Relationships><Relationship Target="../../slides/slide1.xml"/></Relationships>',
    });

    const document = await parseLocalDocument({ filename: "fictional-deck.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Slide 1", "Visible first"],
      ["Slide 2", "Joined run & A\nnext line"],
      ["Slide 2 table 1, row 1, column 1", "Region"],
      ["Slide 2 table 1, row 1, column 2", "Metric"],
      ["Slide 2 table 1, row 2, column 1 (column header: Region)", "North"],
      ["Slide 2 table 1, row 2, column 2 (column header: Metric; row header: North)", "34%"],
      ["Slide 2 notes", "Explicit note"],
    ]);
    expect(document.fullText).not.toContain("Do not ingest");
  });

  it("preserves Word heading, paragraph, and table cell context", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Evidence plan</w:t></w:r></w:p><w:p><w:r><w:t>Readable body paragraph</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Coverage</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>34%</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "fictional-report.docx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.kind, block.text])).toEqual([
      ["Paragraph 1", "title", "Evidence plan"],
      ["Paragraph 2", "bullet", "Readable body paragraph"],
      ["Table 1, row 1, column 1", "table_cell", "Region"],
      ["Table 1, row 1, column 2", "table_cell", "Coverage"],
      ["Table 1, row 2, column 1 (column header: Region)", "table_cell", "North"],
      ["Table 1, row 2, column 2 (column header: Coverage; row header: North)", "table_cell", "34%"],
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

  it("decodes UTF-16 text and preserves Word tabs and line breaks", async () => {
    const utf16 = await parseLocalDocument({
      filename: "international.txt",
      buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Résumé 世界", "utf16le")]),
    });
    const docx = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:t>North</w:t></w:r><w:tab/><w:r><w:t>America</w:t></w:r><w:br/><w:r><w:t>Coverage</w:t></w:r></w:p></w:body></w:document>',
    });

    expect(utf16.blocks.map((block) => block.text)).toEqual(["Résumé 世界"]);
    await expect(parseLocalDocument({ filename: "separators.docx", buffer: docx })).resolves.toMatchObject({
      blocks: [expect.objectContaining({ text: "North\tAmerica\nCoverage" })],
    });
    await expect(parseLocalDocument({
      filename: "utf32.txt",
      buffer: Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]),
    })).rejects.toThrow(/UTF-32.*not supported/i);
  });

  it("ignores false-hidden and unlisted-slide notes while retaining speaker-note bodies only", async () => {
    const buffer = await officeZip({
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>',
      "ppt/slides/slide1.xml": '<p:sld show="false"><p:sp><p:txBody><a:p><a:r><a:t>Hidden</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide1.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Not evidence</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide1.xml.rels": '<Relationships><Relationship Target="../../slides/slide1.xml"/></Relationships>',
      "ppt/notesSlides/notesSlide9.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Unlisted note</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide9.xml.rels": '<Relationships><Relationship Target="../../slides/slide9.xml"/></Relationships>',
    });

    await expect(parseLocalDocument({ filename: "notes-only.pptx", buffer })).rejects.toThrow(/contains no readable text/i);
  });

  it("does not warn for an extracted table frame but warns for an omitted picture", async () => {
    const buffer = await officeZip({
      "ppt/presentation.xml": "<p:presentation/>",
      "ppt/slides/slide1.xml": '<p:sld><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:sld>',
    });
    const tableOnly = await parseLocalDocument({ filename: "table-only.pptx", buffer });
    const pictured = await officeZip({
      "ppt/presentation.xml": "<p:presentation/>",
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Text</a:t></a:r></a:p></p:txBody></p:sp><p:pic/></p:sld>',
    });

    expect(tableOnly.extraction_warnings).toEqual([]);
    const tableWithPicture = await officeZip({
      "ppt/presentation.xml": "<p:presentation/>",
      "ppt/slides/slide1.xml": '<p:sld><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody><p:pic/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:sld>',
    });
    await expect(parseLocalDocument({ filename: "table-picture.pptx", buffer: tableWithPicture })).resolves.toMatchObject({
      extraction_warnings: [expect.stringMatching(/not extracted/i)],
    });
    await expect(parseLocalDocument({ filename: "pictured.pptx", buffer: pictured })).resolves.toMatchObject({
      extraction_warnings: [expect.stringMatching(/not extracted/i)],
    });
  });

  it("keeps partially readable source and rejects documents with no readable source", async () => {
    const partiallyReadable = await officeZip({
      "ppt/presentation.xml": "<p:presentation/>",
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Available source</a:t></a:r></a:p></p:txBody></p:sp><p:pic/></p:sld>',
    });
    const empty = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:drawing/></w:r></w:p></w:body></w:document>',
    });

    await expect(extractRawUnits({ filename: "partial.pptx", buffer: partiallyReadable })).resolves.toMatchObject([
      {
        location: { kind: "slide", ref: "Slide 1" },
        text: "Available source",
        extraction_warnings: [expect.stringMatching(/not extracted/i)],
      },
    ]);
    await expect(parseLocalDocument({ filename: "images-only.docx", buffer: empty })).rejects.toThrow(/contains no readable text.*text-readable version/i);
  });
});
