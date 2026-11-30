/** Validate a generated extraction against the exact passages offered to its model. */
import { validateQuoteAgainstBlock } from '@/lib/ingest/quote-validator';

export function hasExtractionCitation(blocks: { id: string; text: string }[], quote: string, blockId?: unknown): boolean {
  return blocks.some(block => (blockId == null || block.id === blockId) && validateQuoteAgainstBlock({ block, quote }).ok);
}
