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
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Joined</a:t></a:r><a:r><a:t> </a:t></a:r><a:r><a:t>run &amp; &#x41;</a:t></a:r><a:br/><a:r><a:t>next line</a:t></a:r></a:p></p:txBody></p:sp><a:tbl><a:tblPr firstRow="1" firstCol="true"/><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>North</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>34%</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Visible first</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/slides/slide3.xml": '<p:sld show="0"><p:sp><p:txBody><a:p><a:r><a:t>Do not ingest</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide1.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Explicit note</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide1.xml.rels": '<Relationships><Relationship Target="../slides/slide1.xml"/></Relationships>',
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
    await expect(extractRawUnits({ filename: "fictional-deck.pptx", buffer })).resolves.toContainEqual({
      location: { kind: "slide", ref: "Slide 2 notes" },
      heading: "Speaker notes",
      text: "Explicit note",
    });
  });

  it("preserves Word heading, paragraph, and table cell context", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Evidence plan</w:t></w:r></w:p><w:p><w:r><w:t>Readable body paragraph</w:t></w:r></w:p><w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Coverage</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>34%</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "fictional-report.docx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.kind, block.text])).toEqual([
      ["Paragraph 1", "title", "Evidence plan"],
      ["Paragraph 2", "bullet", "Readable body paragraph"],
      ["Table 1, row 1, column 1", "table_cell", "Region"],
      ["Table 1, row 1, column 2", "table_cell", "Coverage"],
      ["Table 1, row 2, column 1 (column header: Region)", "table_cell", "North"],
      ["Table 1, row 2, column 2 (column header: Coverage)", "table_cell", "34%"],
    ]);
    expect(document.blocks[0]!.heading).toBe("Evidence plan");
    await expect(extractRawUnits({ filename: "fictional-report.docx", buffer })).resolves.toContainEqual({
      location: { kind: "section", ref: "Paragraph 1" },
      heading: "Evidence plan",
      text: "Evidence plan",
    });
  });

  it("uses a Word row's direct properties after table exception properties", async () => {
    const cell = (text: string) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const buffer = await officeZip({
      "word/document.xml": `<w:document><w:body><w:tbl>
        <w:tr><w:tblPrEx><w:tblW w:w="123" w:type="dxa"/></w:tblPrEx><w:trPr><w:tblHeader/><w:gridBefore w:val="2"/></w:trPr>${cell("Region")}${cell("Coverage")}</w:tr>
        <w:tr><w:trPr><w:gridBefore w:val="2"/></w:trPr>${cell("North")}${cell("34%")}</w:tr>
      </w:tbl></w:body></w:document>`,
    });

    const document = await parseLocalDocument({ filename: "table-exceptions.docx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Table 1, row 1, column 3", "Region"],
      ["Table 1, row 1, column 4", "Coverage"],
      ["Table 1, row 2, column 3 (column header: Region)", "North"],
      ["Table 1, row 2, column 4 (column header: Coverage)", "34%"],
    ]);
  });

  it("keeps an oversized Word table header once as source rather than repeating it in every cell location", async () => {
    const header = "H".repeat(10_800);
    const cell = (text: string) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const dataRows = Array.from({ length: 500 }, (_, index) => `<w:tr>${cell(`v${index}`)}</w:tr>`).join("");
    const buffer = await officeZip({
      "word/document.xml": `<w:document><w:body><w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr>${cell(header)}</w:tr>${dataRows}</w:tbl></w:body></w:document>`,
    });

    const units = await extractRawUnits({ filename: "wide-header.docx", buffer });

    expect(units).toHaveLength(501);
    expect(units[0]).toMatchObject({ text: header, location: { ref: "Table 1, row 1, column 1" } });
    expect(units.slice(1).every((unit) => unit.location.ref.length < 100)).toBe(true);
    expect(units.slice(1).every((unit) => !unit.location.ref.includes(header))).toBe(true);
  });

  it("accepts markdown aliases, removes one UTF-8 BOM, and retains valid multilingual text", async () => {
    const document = await parseLocalDocument({
      filename: "fictional-brief.markdown",
      buffer: Buffer.from("\uFEFF# Résumé\n\nمرحبا 世界 &amp; &#65;"),
    });

    expect(document.mime).toBe("text/markdown");
    expect(document.blocks.map((block) => block.text)).toEqual(["Résumé", "مرحبا 世界 &amp; &#65;"]);
  });

  it.each([false, true])("keeps table coordinates when header metadata is absent or disabled (explicit: %s)", async (explicit) => {
    const slideCell = (text: string) => `<a:tc><a:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody></a:tc>`;
    const wordCell = (text: string) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const slideProperties = explicit ? '<a:tblPr firstRow="false" firstCol="0"/>' : "";
    const wordProperties = explicit ? '<w:trPr><w:tblHeader w:val="off"/></w:trPr>' : "";
    const slide = `<p:sld><a:tbl>${slideProperties}<a:tr>${slideCell("North")}${slideCell("34%")}</a:tr><a:tr>${slideCell("South")}${slideCell("58%")}</a:tr></a:tbl></p:sld>`;
    const word = `<w:document><w:body><w:tbl><w:tr>${wordProperties}${wordCell("North")}${wordCell("34%")}</w:tr><w:tr>${wordCell("South")}${wordCell("58%")}</w:tr></w:tbl></w:body></w:document>`;

    const pptx = await parseLocalDocument({ filename: "measurements.pptx", buffer: await officeZip({ "ppt/slides/slide1.xml": slide }) });
    const docx = await parseLocalDocument({ filename: "measurements.docx", buffer: await officeZip({ "word/document.xml": word }) });

    const cells = [
      ["row 1, column 1", "North"], ["row 1, column 2", "34%"],
      ["row 2, column 1", "South"], ["row 2, column 2", "58%"],
    ];
    expect(pptx.blocks.map((block) => [block.location.ref, block.text])).toEqual(
      cells.map(([location, value]) => [`Slide 1 table 1, ${location}`, value]),
    );
    expect(docx.blocks.map((block) => [block.location.ref, block.text])).toEqual(
      cells.map(([location, value]) => [`Table 1, ${location}`, value]),
    );
  });

  it("includes a PowerPoint connector label in slide shape order", async () => {
    const paragraph = (text: string) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`;
    const shape = (tag: string, text: string) => `<p:${tag}><p:txBody>${paragraph(text)}</p:txBody></p:${tag}>`;
    const slide = `<p:sld><p:cSld><p:spTree>${shape("sp", "Before")}${shape("cxnSp", "Transfer")}${shape("sp", "After")}</p:spTree></p:cSld></p:sld>`;
    const buffer = await officeZip({ "ppt/slides/slide1.xml": slide });

    const document = await parseLocalDocument({ filename: "connector.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Slide 1", "Before"], ["Slide 1", "Transfer"], ["Slide 1", "After"],
    ]);
  });

  it("retains the legacy standalone DrawingML text slide fragment", async () => {
    const buffer = await officeZip({
      "ppt/slides/slide1.xml": "<a:t>Synthetic slide text</a:t>",
    });

    const document = await parseLocalDocument({ filename: "minimal.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Slide 1", "Synthetic slide text"],
    ]);
  });

  it("does not treat a comment inside an ordinary PowerPoint slide as readable source", async () => {
    const buffer = await officeZip({
      "ppt/slides/slide1.xml": "<p:sld><!-- <a:t>Comment only</a:t> --><p:pic/></p:sld>",
    });

    await expect(parseLocalDocument({ filename: "comment-only.pptx", buffer })).rejects.toThrow(/contains no readable text/i);
  });

  it("keeps tables between their surrounding PowerPoint shapes", async () => {
    const shape = (text: string) => `<p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const table = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>34%</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
    const slide = `<p:sld><p:cSld><p:spTree>${shape("Regional coverage")}<p:grpSp>${table}${shape("Next topic")}</p:grpSp></p:spTree></p:cSld></p:sld>`;
    const buffer = await officeZip({ "ppt/slides/slide1.xml": slide });

    const document = await parseLocalDocument({ filename: "interleaved.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Slide 1", "Regional coverage"],
      ["Slide 1 table 1, row 1, column 1", "34%"],
      ["Slide 1", "Next topic"],
    ]);
    expect(document.extraction_warnings).toEqual([]);
  });

  it("preserves text on both sides of a Word drawing with nested paragraphs", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r><w:r><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t>Text box</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></w:r><w:r><w:t>after</w:t></w:r></w:p><w:p><w:r><w:t>Next paragraph</w:t></w:r></w:p></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "text-box.docx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Before after", "Text box", "Next paragraph"]);
    expect(document.extraction_warnings).toEqual([expect.stringMatching(/non-text Word objects/i)]);
  });

  it("extracts one text box from Word compatibility alternatives", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:t>Before </w:t></w:r><w:r><w:drawing><mc:AlternateContent><mc:Choice Requires="wps"><wps:txbx><w:txbxContent><w:p><w:r><w:t>Coverage 34%</w:t></w:r></w:p></w:txbxContent></wps:txbx></mc:Choice><mc:Fallback><v:shape><w:txbxContent><w:p><w:r><w:t>Coverage 34%</w:t></w:r></w:p></w:txbxContent></v:shape></mc:Fallback></mc:AlternateContent></w:drawing></w:r><w:r><w:t>after</w:t></w:r></w:p></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "alternate-text-box.docx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Before after", "Coverage 34%"]);
  });

  it("selects the first fully supported Word compatibility choice", async () => {
    const textBox = (text: string) => `<wps:txbx><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx>`;
    const buffer = await officeZip({
      "word/document.xml": `<w:document><w:body><w:p><w:r><w:drawing><mc:AlternateContent><mc:Choice Requires="wps unsupported">${textBox("Partial choice")}</mc:Choice><mc:Choice Requires="wps">${textBox("Supported choice")}</mc:Choice><mc:Fallback>${textBox("Fallback")}</mc:Fallback></mc:AlternateContent></w:drawing></w:r></w:p></w:body></w:document>`,
    });

    const document = await parseLocalDocument({ filename: "supported-choice.docx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Supported choice"]);
  });

  it("selects one Word body branch around entire paragraphs and tables", async () => {
    const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const table = (text: string) => `<w:tbl><w:tr><w:tc>${paragraph(text)}</w:tc></w:tr></w:tbl>`;
    const choice = `${paragraph("Coverage 34%")}${table("Selected cell")}`;
    const fallback = `${paragraph("Coverage 34%")}${table("Duplicate fallback")}`;
    const buffer = await officeZip({
      "word/document.xml": `<w:document><w:body>${paragraph("Before")}<mc:AlternateContent><mc:Choice Requires="wps">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>${paragraph("After")}</w:body></w:document>`,
    });

    const document = await parseLocalDocument({ filename: "body-alternatives.docx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Paragraph 1", "Before"],
      ["Paragraph 2", "Coverage 34%"],
      ["Table 1, row 1, column 1", "Selected cell"],
      ["Paragraph 3", "After"],
    ]);
  });

  it("uses the fallback when Word compatibility choices are unsupported", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:drawing><mc:AlternateContent><mc:Choice Requires="unsupported"><wps:txbx><w:txbxContent><w:p><w:r><w:t>Unsupported choice</w:t></w:r></w:p></w:txbxContent></wps:txbx></mc:Choice><mc:Fallback><v:shape><w:txbxContent><w:p><w:r><w:t>Fallback text</w:t></w:r></w:p></w:txbxContent></v:shape></mc:Fallback></mc:AlternateContent></w:drawing></w:r></w:p></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "fallback-choice.docx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Fallback text"]);
  });

  it("normalizes nested Word compatibility alternatives before extracting text", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:drawing><mc:AlternateContent><mc:Choice Requires="wps"><wps:txbx><w:txbxContent><w:p><w:r><w:t>Outer </w:t></w:r><mc:AlternateContent><mc:Choice Requires="unsupported"><w:r><w:t>wrong</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>fallback</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p></w:txbxContent></wps:txbx></mc:Choice><mc:Fallback><v:shape><w:txbxContent><w:p><w:r><w:t>Outer fallback</w:t></w:r></w:p></w:txbxContent></v:shape></mc:Fallback></mc:AlternateContent></w:drawing></w:r></w:p></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "nested-choice.docx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Outer fallback"]);
  });

  it("decodes UTF-16 text and preserves Word tabs and line breaks", async () => {
    const utf16 = await parseLocalDocument({
      filename: "international.txt",
      buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Résumé 世界", "utf16le")]),
    });
    const docx = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:t>North</w:t></w:r><w:tab/><w:r><w:t>America</w:t></w:r><w:cr/><w:r><w:t>Coverage</w:t></w:r><w:br/><w:r><w:t>non</w:t><w:noBreakHyphen/><w:t>inferiority</w:t></w:r></w:p></w:body></w:document>',
    });

    expect(utf16.blocks.map((block) => block.text)).toEqual(["Résumé 世界"]);
    await expect(parseLocalDocument({ filename: "separators.docx", buffer: docx })).resolves.toMatchObject({
      blocks: [expect.objectContaining({ text: "North\tAmerica\nCoverage\nnon\u2011inferiority" })],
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
      "ppt/notesSlides/_rels/notesSlide1.xml.rels": '<Relationships><Relationship Target="../slides/slide1.xml"/></Relationships>',
      "ppt/notesSlides/notesSlide9.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Unlisted note</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide9.xml.rels": '<Relationships><Relationship Target="../slides/slide9.xml"/></Relationships>',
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

  it("preserves a PowerPoint line break that contains run properties", async () => {
    const buffer = await officeZip({
      "ppt/slides/slide1.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>North</a:t></a:r><a:br><a:rPr lang="en-US"/></a:br><a:r><a:t>America</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
    });

    const document = await parseLocalDocument({ filename: "formatted-break.pptx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["North\nAmerica"]);
  });

  it("excludes a hidden slide when its show attribute contains XML whitespace", async () => {
    const buffer = await officeZip({
      "ppt/slides/slide1.xml": '<p:sld show = "false"><p:sp><a:p><a:r><a:t>Hidden slide</a:t></a:r></a:p></p:sp><p:pic/></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><a:p><a:r><a:t>Visible slide</a:t></a:r></a:p></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide7.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Hidden note</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide7.xml.rels": '<Relationships><Relationship Target="/ppt/slides/slide1.xml"/></Relationships>',
    });

    const document = await parseLocalDocument({ filename: "hidden-slide.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([["Slide 2", "Visible slide"]]);
    expect(document.extraction_warnings).toEqual([]);
  });

  it("uses the PowerPoint root rather than lookalike slide tags in comments", async () => {
    const buffer = await officeZip({
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/><p:sldId r:id="rId2"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": '<!-- legal comment: <p:sld show="true"> --><p:sld show="0"><p:sp><p:txBody><a:p><a:r><a:t>Hidden text</a:t></a:r></a:p></p:txBody></p:sp><p:pic/></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Visible text</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide1.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Hidden note</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide1.xml.rels": '<Relationships><Relationship Target="../slides/slide1.xml"/></Relationships>',
    });

    const document = await parseLocalDocument({ filename: "commented-hidden.pptx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Visible text"]);
    expect(document.fullText).not.toMatch(/Hidden (text|note)/);
    expect(document.extraction_warnings).toEqual([]);
  });

  it("keeps manifest positions and warns when a listed PowerPoint slide part is missing", async () => {
    const buffer = await officeZip({
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/><p:sldId r:id="rId2"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/missing.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Second position</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
    });

    const document = await parseLocalDocument({ filename: "missing-slide.pptx", buffer });

    expect(document.blocks.map((block) => block.location.ref)).toEqual(["Slide 2"]);
    expect(document.extraction_warnings).toEqual([expect.stringMatching(/Slide 1.*missing|Slide 1.*could not be read/i)]);
  });

  it("preserves a Word paragraph after a table with an empty final cell", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:p><w:r><w:t>Before the table</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table value</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl><w:p/><w:p><w:r><w:t>After the table</w:t></w:r></w:p></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "empty-cell.docx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Paragraph 1", "Before the table"],
      ["Table 1, row 1, column 1", "Table value"],
      ["Paragraph 2", "After the table"],
    ]);
  });

  it("preserves nested Word table text without assigning outer-table headers", async () => {
    const buffer = await officeZip({
      "word/document.xml": '<w:document><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Outer header</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Outer before</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Inner value</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>Outer after</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    });

    const document = await parseLocalDocument({ filename: "nested-table.docx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Outer header", "Outer before", "Inner value", "Outer after"]);
    expect(document.blocks.every((block) => !block.location.ref.includes("column header:"))).toBe(true);
    expect(document.extraction_warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/nested Word table.*provenance uncertain/i),
    ]));
  });

  it("resolves package-absolute slide relationships in the presentation and notes", async () => {
    const buffer = await officeZip({
      "ppt/presentation.xml": '<p:presentation><p:sldIdLst><p:sldId r:id="rId2"/><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="/ppt/slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": '<p:sld><p:sp><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sp></p:sld>',
      "ppt/slides/slide2.xml": '<p:sld><p:sp><a:p><a:r><a:t>First slide</a:t></a:r></a:p></p:sp></p:sld>',
      "ppt/notesSlides/notesSlide7.xml": '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Visible note</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
      "ppt/notesSlides/_rels/notesSlide7.xml.rels": '<Relationships><Relationship TargetMode="External" Target="/ppt/slides/slide1.xml"/><Relationship Target="/ppt/slides/slide2.xml"/></Relationships>',
    });

    const document = await parseLocalDocument({ filename: "absolute-targets.pptx", buffer });

    expect(document.blocks.map((block) => [block.location.ref, block.text])).toEqual([
      ["Slide 1", "First slide"],
      ["Slide 2", "Second slide"],
      ["Slide 1 notes", "Visible note"],
    ]);
  });

  it.each(["chart first", "table first", "diagram first"])("warns for an omitted graphic beside an extracted table (%s)", async (order) => {
    const chart = '<p:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId4"/></a:graphicData></a:graphic></p:graphicFrame>';
    const diagram = '<p:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds r:dm="rId5"/></a:graphicData></a:graphic></p:graphicFrame>';
    const table = '<p:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
    const frames = { "chart first": chart + table, "table first": table + chart, "diagram first": diagram + table }[order];
    const buffer = await officeZip({ "ppt/slides/slide1.xml": `<p:sld><p:cSld><p:spTree>${frames}</p:spTree></p:cSld></p:sld>` });

    const document = await parseLocalDocument({ filename: "chart-with-table.pptx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Cell"]);
    expect(document.extraction_warnings).toEqual([expect.stringMatching(/Slide 1.*not extracted/i)]);
  });

  it("warns for a native image fill in a PowerPoint table cell", async () => {
    const buffer = await officeZip({
      "ppt/slides/slide1.xml": '<p:sld><p:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody><a:tcPr><a:blipFill><a:blip r:embed="rIdImage"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></a:tcPr></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:sld>',
    });

    const document = await parseLocalDocument({ filename: "cell-image-fill.pptx", buffer });

    expect(document.blocks.map((block) => block.text)).toEqual(["Cell"]);
    expect(document.extraction_warnings).toEqual([expect.stringMatching(/Slide 1.*not extracted/i)]);
  });

  it("aligns Word table context with the grid when a header spans columns", async () => {
    const cell = (text: string, properties = "") =>
      `<w:tc><w:tcPr>${properties}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const header = cell("Region", '<w:gridSpan w:val="2"/>') + cell("Coverage");
    const north = cell("North") + cell("East") + cell("34%");
    const south = cell("South") + cell("58%", '<w:gridSpan w:val="2"/>');
    const withoutRowLabel = '<w:trPr><w:gridBefore w:val="1"/></w:trPr>' + cell("West") + cell("12%");
    const table = `<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:trPr><w:tblHeader w:val="on"/></w:trPr>${header}</w:tr><w:tr>${north}</w:tr><w:tr>${south}</w:tr><w:tr>${withoutRowLabel}</w:tr></w:tbl>`;
    const buffer = await officeZip({ "word/document.xml": `<w:document><w:body>${table}</w:body></w:document>` });

    const document = await parseLocalDocument({ filename: "merged-header.docx", buffer });

    expect(document.blocks.map((block) => [block.text, block.location.ref])).toEqual([
      ["Region", "Table 1, row 1, column 1"],
      ["Coverage", "Table 1, row 1, column 3"],
      ["North", "Table 1, row 2, column 1 (column header: Region)"],
      ["East", "Table 1, row 2, column 2 (column header: Region)"],
      ["34%", "Table 1, row 2, column 3 (column header: Coverage)"],
      ["South", "Table 1, row 3, column 1 (column header: Region)"],
      ["58%", "Table 1, row 3, column 2"],
      ["West", "Table 1, row 4, column 2 (column header: Region)"],
      ["12%", "Table 1, row 4, column 3 (column header: Coverage)"],
    ]);
  });

  it("aligns PowerPoint column headers with the grid when a header spans two cells", async () => {
    const cell = (text: string, attributes = "") =>
      `<a:tc${attributes}><a:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody></a:tc>`;
    const header = cell("Region", ' gridSpan="2"') + '<a:tc hMerge="1"/>' + cell("Coverage");
    const row = cell("North") + cell("East") + cell("34%");
    const slide = `<p:sld><a:tbl><a:tblPr firstRow="true"/><a:tr>${header}</a:tr><a:tr>${row}</a:tr></a:tbl></p:sld>`;
    const buffer = await officeZip({ "ppt/slides/slide1.xml": slide });

    const document = await parseLocalDocument({ filename: "merged-header.pptx", buffer });

    expect(document.blocks.slice(-3).map((block) => [block.text, block.location.ref])).toEqual([
      ["North", "Slide 1 table 1, row 2, column 1 (column header: Region)"],
      ["East", "Slide 1 table 1, row 2, column 2 (column header: Region)"],
      ["34%", "Slide 1 table 1, row 2, column 3 (column header: Coverage)"],
    ]);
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
