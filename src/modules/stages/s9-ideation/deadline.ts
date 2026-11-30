/** Derive timing against an evidence deadline from explicit scheduling inputs. */
import { isTacticDate } from "@/lib/iegp/tactic-dates";
import { addMonths } from "@/modules/stages/s10-timeline/build";
import type { IdeationRecommendation } from "./recommendation-contract";

function isDay(date: string | null | undefined): date is string {
  return Boolean(date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= "1000-01-01" && isTacticDate(date));
}

/** Reuse uses its recorded readout; expansion dates are projections pending confirmation. */
export function applyEvidenceDeadline(
  recommendation: IdeationRecommendation,
  schedule: {
    deadline: string | null | undefined;
    recordedReadout: string | null | undefined;
    projectedReadout: string | null | undefined;
    projectedStart: string | null | undefined;
    duration: number;
    lag: number;
  },
): IdeationRecommendation {
  const { deadline, recordedReadout, projectedReadout, projectedStart, duration, lag } = schedule;
  if (!isDay(deadline)) {
    return { ...recommendation, deadline: { status: "unknown", explanation: "No precise evidence deadline is recorded." } };
  }
  if (isDay(recordedReadout)) {
    const late = recordedReadout > deadline;
    return {
      ...recommendation,
      deadline: {
        status: late ? "late" : "timely",
        explanation: `Recorded evidence availability ${recordedReadout} is ${late ? "after" : "on or before"} the deadline ${deadline}.`,
      },
    };
  }
  function assessProjection(readout: string, check: string): IdeationRecommendation {
    const late = readout > deadline!;
    return {
      ...recommendation,
      feasibility: {
        ...recommendation.feasibility,
        required_checks: [...new Set([...recommendation.feasibility.required_checks, check])],
      },
      deadline: {
        status: late ? "late" : "conditional",
        explanation: `Projected readout ${readout} is ${late ? "after" : "on or before"} the deadline ${deadline}. ${check}`,
      },
    };
  }
  if (isDay(projectedReadout)) {
    return assessProjection(projectedReadout, "Confirm the proposed evidence availability date.");
  }
  if (isDay(projectedStart) && Number.isSafeInteger(duration) && Number.isSafeInteger(lag) && duration > 0 && lag >= 0) {
    const latestMonth = (9999 - Number(projectedStart.slice(0, 4))) * 12 + 12 - Number(projectedStart.slice(5, 7));
    if (duration + lag <= latestMonth) {
      const readout = addMonths(addMonths(projectedStart, duration), lag);
      return assessProjection(readout, "Confirm the proposed start, duration and readout lag.");
    }
  }
  return {
    ...recommendation,
    deadline: { status: "unknown", explanation: `The evidence deadline is ${deadline}. A recorded readout or a dated start and usable duration and lag are needed to assess it.` },
  };
}
