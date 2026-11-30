import { describe, expect, it, vi } from "vitest";

const getDocumentProxy = vi.hoisted(() => vi.fn());
const extractText = vi.hoisted(() => vi.fn());

vi.mock("unpdf", () => ({ getDocumentProxy, extractText }));

import { extractRawUnits } from "@/lib/ingest/llm-structure";

describe("KAN-269 PDF source coverage", () => {
  it("keeps readable pages and warns truthfully about empty pages", async () => {
    getDocumentProxy.mockResolvedValue({});
    extractText.mockResolvedValue({ text: ["First readable page\n\nSecond paragraph", "", "Third readable page"] });

    await expect(extractRawUnits({ filename: "fictional-mixed.pdf", buffer: Buffer.from("fictional PDF") })).resolves.toEqual([
      {
        location: { kind: "page", ref: "p.1" },
        text: "First readable page",
        extraction_warnings: ["p.2 has no extractable text; it may be scanned or image-only and was not included"],
      },
      { location: { kind: "page", ref: "p.1" }, text: "Second paragraph" },
      { location: { kind: "page", ref: "p.3" }, text: "Third readable page" },
    ]);
  });

  it("fails actionably when no page has readable text", async () => {
    getDocumentProxy.mockResolvedValue({});
    extractText.mockResolvedValue({ text: ["", "  "] });

    await expect(extractRawUnits({ filename: "fictional-scan.pdf", buffer: Buffer.from("fictional PDF") }))
      .rejects.toThrow(/no extractable text.*OCR.*not available/i);
  });

  it("retains the extractor's genuine format or encoding diagnostic", async () => {
    getDocumentProxy.mockRejectedValue(new Error("unsupported character encoding"));

    await expect(extractRawUnits({ filename: "fictional-encoding.pdf", buffer: Buffer.from("fictional PDF") }))
      .rejects.toThrow(/could not be read as a text PDF: unsupported character encoding/i);
  });
});
