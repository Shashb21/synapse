import { describe, expect, it } from "vitest";
import { applyEvidenceDeadline } from "@/modules/stages/s9-ideation/deadline";
import type { IdeationRecommendation } from "@/modules/stages/s9-ideation/recommendation-contract";

const recommendation: IdeationRecommendation = {
  remaining_need: "A needed comparison remains unconfirmed.",
  incremental_contribution: "This contributes a comparably scoped study.",
  alternatives_rationale: "Alternatives do not provide the same evidence.",
  feasibility: { status: "conditional", required_checks: ["Confirm operational feasibility."] },
  coverage_discrepancy: null,
  deadline: { status: "unknown", explanation: "Model supplied status." },
};

describe("S9 evidence deadline assessment", () => {
  it("assesses a finite fractional duration and lag using the projected readout", () => {
    const assessed = applyEvidenceDeadline(recommendation, {
      deadline: "2026-03-01",
      recordedReadout: null,
      projectedReadout: null,
      projectedStart: "2026-01-01",
      duration: 1.5,
      lag: 0.5,
    });

    expect(assessed.deadline).toEqual({
      status: "conditional",
      explanation: "Projected readout 2026-03-01 is on or before the deadline 2026-03-01. Confirm the proposed start, duration and readout lag.",
    });
    expect(assessed.feasibility.required_checks).toContain("Confirm the proposed start, duration and readout lag.");
  });
});
