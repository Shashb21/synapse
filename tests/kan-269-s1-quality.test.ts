import { randomBytes } from "node:crypto";
import postgres from "postgres";
import JSZip from "jszip";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import "@/modules";
import { currentSchemaName } from "@/lib/iegp/db";
import { runInWorkspace } from "@/modules/workspaces/context";
import { runStage } from "@/modules/kernel/run";
import { listSourceFiles } from "@/modules/stages/s0-upload/module";
import { listParsedDocuments } from "@/modules/stages/s1-parse/module";
import type { ParseOutput } from "@/modules/stages/s1-parse/module";

const actor = { name: "KAN-269 test", function: "medical_affairs" } as const;

async function pptxWithPictureAndText(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("ppt/presentation.xml", '<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>');
  zip.file("ppt/_rels/presentation.xml.rels", '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>');
  zip.file("ppt/slides/slide1.xml", '<p:sld><p:sp><p:txBody><a:p><a:r><a:t>Readable evidence need</a:t></a:r></a:p></p:txBody></p:sp><p:pic/></p:sld>');
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("KAN-269 S1 extraction quality", () => {
  afterAll(() => vi.unstubAllEnvs());

  it("persists observed partial-object omissions in parse quality", async () => {
    const pg = postgres(process.env.DATABASE_URL!, { max: 1, connection: { client_min_messages: "warning" } });
    const schema = `ws_kan269_${randomBytes(8).toString("hex")}`;
    try {
      await runInWorkspace({ workspace_id: schema, schema }, async () => {
        await currentSchemaName();
        const content_base64 = (await pptxWithPictureAndText()).toString("base64");
        await runStage({
          stage: "S0",
          input: { files: [{ filename: "partial.pptx", title: "Partial source", source_type: "advisory_board", stakeholder_function: "medical_affairs", content_base64 }] },
          actor,
          role: "medical_affairs",
        });
        await runStage({ stage: "S1", input: {}, actor, role: "medical_affairs" });
        const [document] = await listParsedDocuments();
        expect(document!.quality.warnings).toContain("Slide 1 contains image, chart, or unsupported object content that was not extracted");
        expect(document!.blocks).toMatchObject([{ heading: "Title", location: "Slide 1", text: "Readable evidence need" }]);
      });
    } finally {
      await pg.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pg.end();
    }
  });

  it("returns and persists recovery guidance for an image-only Office upload", async () => {
    const pg = postgres(process.env.DATABASE_URL!, { max: 1, connection: { client_min_messages: "warning" } });
    const schema = `ws_kan269_${randomBytes(8).toString("hex")}`;
    try {
      await runInWorkspace({ workspace_id: schema, schema }, async () => {
        await currentSchemaName();
        const zip = new JSZip();
        zip.file("word/document.xml", "<w:document><w:body><w:p><w:r><w:drawing/></w:r></w:p></w:body></w:document>");
        const content_base64 = await zip.generateAsync({ type: "base64" });
        await runStage({
          stage: "S0",
          input: { files: [{ filename: "image-only.docx", title: "Scanned source", source_type: "advisory_board", stakeholder_function: "medical_affairs", content_base64 }] },
          actor,
          role: "medical_affairs",
        });

        const result = await runStage<ParseOutput>({ stage: "S1", input: {}, actor, role: "medical_affairs" });
        const [file] = await listSourceFiles();

        expect(result.output.documents).toEqual([]);
        expect(result.output.failures).toEqual([{
          file_id: file!.id,
          reason: expect.stringMatching(/contains no readable text.*upload a text-readable version/i),
        }]);
        expect(file).toMatchObject({ status: "error", note: result.output.failures[0]!.reason });
      });
    } finally {
      await pg.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pg.end();
    }
  });
});
