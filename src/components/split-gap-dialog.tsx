"use client";

import { useMemo, useRef, useState } from "react";
import { usePageRefresh } from "@/components/platform/use-page-refresh";
import { Button } from "@/components/ui/button";
import { useAiEnabled } from "@/components/platform/ai-status";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { DIMENSION_LABELS, type CoverageDimension } from "@/lib/iegp/enums";
import type { PlanTactic } from "@/lib/iegp/engine";
import { postJson, requestErrorMessage } from "@/lib/post-json";


function toggleId(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((row) => row !== id) : [...list, id];
}

function TacticChecklist({
  tactics,
  selected,
  onToggle,
  empty,
}: {
  tactics: PlanTactic[];
  selected: string[];
  onToggle: (id: string) => void;
  empty: string;
}) {
  if (tactics.length === 0) {
    return <p className="mt-2 text-caption text-muted-foreground">{empty}</p>;
  }
  return (
    <ul className="mt-2 grid gap-1.5">
      {tactics.map((tactic) => (
        <li key={tactic.expansion_id ?? tactic.id}>
          <label className="flex items-start gap-2 text-callout text-foreground">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={selected.includes(tactic.expansion_id ?? tactic.id)}
              onChange={() => onToggle(tactic.expansion_id ?? tactic.id)}
            />
            <span className="min-w-0 whitespace-normal">
              {tactic.name}{" "}
              <span className="text-muted-foreground">
                ({tactic.status}
                {tactic.overall ? ` · ${tactic.overall.replaceAll("_", " ")}` : ""})
              </span>
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/**
 * The split request the dialog sends to /api/iegp. Both statements go with it
 * so a statement the person wrote (or the S6 proposal filled in) is kept; an
 * empty statement is left out and the API falls back to the title.
 */
export function splitPayload(args: {
  gapId: string;
  addressedName: string;
  addressedStatement: string;
  openName: string;
  openStatement: string;
  addressedTacticIds: string[];
  openTacticIds: string[];
  originatingRunId?: string | null;
  expectedResolution?: string;
}) {
  return {
    action: "split_partial_gap",
    expected_resolution: args.expectedResolution,
    ...(args.originatingRunId ? { originating_run_id: args.originatingRunId } : {}),
    parent_gap_id: args.gapId,
    addressed_name: args.addressedName,
    open_name: args.openName,
    ...(args.addressedStatement.trim() ? { addressed_statement: args.addressedStatement.trim() } : {}),
    ...(args.openStatement.trim() ? { open_statement: args.openStatement.trim() } : {}),
    tactic_ids: args.addressedTacticIds.join(","),
    open_tactic_ids: args.openTacticIds.join(","),
  };
}

/** Why the two split titles can't be saved, or null. Identical titles make two indistinguishable gaps (KAN-68). */
export function splitTitlesError(addressedName: string, openName: string): string | null {
  const addressed = addressedName.trim();
  const open = openName.trim();
  if (!addressed && !open) return "Fill in the Addressed title and the Open title.";
  if (!addressed) return "Fill in the Addressed title.";
  if (!open) return "Fill in the Open title.";
  if (addressed.toLowerCase() === open.toLowerCase()) {
    return "The Addressed title and the Open title are the same. Give each slice its own title.";
  }
  return null;
}

/** A leftover statement that differs from the gap's own title is a suggested split; otherwise it is filled in by hand. */
export function hasSuggestedSplit(gapName: string, residualName: string): boolean {
  return residualName.trim().toLowerCase() !== gapName.trim().toLowerCase();
}

export function SplitGapDialog({
  gapId,
  gapName,
  residualName,
  resolutionVersion,
  tactics: suppliedTactics,
}: {
  gapId: string;
  gapName: string;
  residualName: string;
  tactics: PlanTactic[];
  resolutionVersion?: string;
}) {
  const { refreshing, refresh } = usePageRefresh();
  const [open, setOpen] = useState(false);
  const opening = useRef(resolutionVersion);
  const [reviewedTactics, setReviewedTactics] = useState(suppliedTactics);
  const tactics = open ? reviewedTactics : suppliedTactics;
  const [mode, setMode] = useState<"split" | "rewrite">("split");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [addressedName, setAddressedName] = useState(gapName);
  const [openName, setOpenName] = useState(residualName);
  /** Empty means "same as the title" — the API falls back to it. */
  const [addressedStatement, setAddressedStatement] = useState("");
  const [openStatement, setOpenStatement] = useState("");
  const [uncoveredDimensions, setUncoveredDimensions] = useState<string[]>([]);
  const [rewriteName, setRewriteName] = useState(gapName);
  const [rewriteStatus, setRewriteStatus] = useState<"validated_open" | "validated_addressed">(
    "validated_open",
  );
  const countingIds = tactics.filter((t) => t.counts_toward_addressing).map((t) => t.expansion_id ?? t.id);
  const defaultAddressed = countingIds;
  const [addressedTacticIds, setAddressedTacticIds] = useState<string[]>(defaultAddressed);
  const defaultOpen = tactics.filter(t => t.overall !== null && t.status !== "cancelled" && !defaultAddressed.includes(t.expansion_id ?? t.id)).map(t => t.expansion_id ?? t.id);
  const [openTacticIds, setOpenTacticIds] = useState<string[]>(defaultOpen);
  const [rationale, setRationale] = useState("");
  const [proposing, setProposing] = useState(false);
  const ai = useAiEnabled("partial_split");
  const [originatingRunId, setOriginatingRunId] = useState<string | null>(null);
  const [proposalNote, setProposalNote] = useState<string | null>(null);
  /** A residual or an S6 proposal filled the split in; without one the person writes it. */
  const [suggested, setSuggested] = useState(() => hasSuggestedSplit(gapName, residualName));
  /**
   * Tracks whether the user edited the split themselves, as opposed to just
   * accepting the suggested (default or proposed) split. Every saved change
   * still requires the person’s reason for the new relationships.
   */
  const [touched, setTouched] = useState(false);
  const leftoverTactics = useMemo(
    () => tactics.filter((t) => !addressedTacticIds.includes(t.expansion_id ?? t.id)),
    [tactics, addressedTacticIds],
  );
  const rationaleRequired = true;

  function reset() {
    setOriginatingRunId(null);
    setError(null);
    setPending(false);
    setMode("split");
    setAddressedName(gapName);
    setOpenName(residualName);
    setAddressedStatement("");
    setOpenStatement("");
    setUncoveredDimensions([]);
    setRewriteName(gapName);
    setRewriteStatus("validated_open");
    setAddressedTacticIds(defaultAddressed);
    setOpenTacticIds(defaultOpen);
    setRationale("");
    setProposalNote(null);
    setProposing(false);
    setTouched(false);
    setSuggested(hasSuggestedSplit(gapName, residualName));
  }

  /** S6 proposes the split; the user still validates every field before it applies. */
  /** Explicit rejection observes the AI proposal and leaves the parent gap intact. */
  async function rejectProposal() {
    if (!originatingRunId) return;
    if (rationale.trim().length < 3) { setError("Give a short reason for rejecting the proposal."); return; }
    setPending(true);
    setError(null);
    try {
      const res = await postJson("/api/iegp", { action: "reject_split_proposal", parent_gap_id: gapId, originating_run_id: originatingRunId, note: rationale.trim() });
      const json = res.json;
      if (!res.ok) { setError(json.error ?? "Could not reject the proposal."); return; }
      reset();
      setProposalNote("Proposal rejected. Fill the split in yourself or request another suggestion.");
    } catch (error) {
      setError(requestErrorMessage(error, "Could not reject the proposal. Check the current state before trying again. If this continues, contact your Synapse administrator."));
    } finally {
      setPending(false);
    }
  }

  async function proposeSplit() {
    setProposing(true);
    setError(null);
    setProposalNote(null);
    const res = await postJson("/api/modules", {
        stage: "S6",
        input: { gap_id: gapId },
      });
    const json = res.json as {
      error?: string;
      run_id?: string;
      summary?: string;
      execution_source?: "demo_replay";
      output?: {
        mode: "llm" | "deterministic";
        proposal: {
          expected_resolution?: string;
          addressed_name: string;
          addressed_statement?: string;
          open_name: string;
          open_statement?: string;
          uncovered_dimensions?: string[];
          addressed_tactic_ids: string[];
          open_tactic_ids?: string[];
          confidence: number;
          rationale: string[];
        } | null;
      };
    };
    setProposing(false);
    if (!res.ok) {
      setError(json.error ?? "Could not propose a split.");
      return;
    }
    const proposal = json.output?.proposal;
    const source = json.execution_source === "demo_replay" ? "Recorded Velmara demo. " : "";
    if (!proposal) {
      // The S6 judge's reason is in the run summary; show it rather than a generic line.
      setProposalNote(source + (json.summary ?? "The model proposed no split. Fill the split in yourself."));
      return;
    }
    // Only model runs are learning evidence; deterministic suggestions remain manual splits.
    setOriginatingRunId(json.output?.mode === "llm" ? json.run_id ?? null : null);
    opening.current = proposal.expected_resolution;
    setMode("split");
    setAddressedName(proposal.addressed_name);
    setOpenName(proposal.open_name);
    setAddressedStatement(proposal.addressed_statement ?? "");
    setOpenStatement(proposal.open_statement ?? "");
    setUncoveredDimensions(proposal.uncovered_dimensions ?? []);
    if (proposal.addressed_tactic_ids.length > 0) {
      setAddressedTacticIds(proposal.addressed_tactic_ids);
      setOpenTacticIds(proposal.open_tactic_ids ?? []);
    }
    // A suggestion, not a user edit — accepting it as-is still needs no rationale.
    setTouched(false);
    setSuggested(true);
    setProposalNote(
      `${source}Proposed with confidence ${proposal.confidence}. ${proposal.rationale.slice(0, 2).join(" ")}`,
    );
  }

  async function onSubmit() {
    if (mode === "split") {
      const titlesError = splitTitlesError(addressedName, openName);
      if (titlesError) {
        setError(titlesError);
        return;
      }
      if (addressedTacticIds.length === 0) {
        setError("The Addressed slice needs at least one tactic.");
        return;
      }
    } else {
      if (!rewriteName.trim()) {
        setError("Title is required.");
        return;
      }
      if (rewriteStatus === "validated_addressed" && addressedTacticIds.length === 0) {
        setError("Addressed gaps need at least one accompanying tactic.");
        return;
      }
    }
    if (rationaleRequired && rationale.trim().length < 3) {
      setError(
        mode === "split" && suggested
          ? "You changed the suggested split — a short rationale is required."
          : "A short rationale is required. It is stored with the edit.",
      );
      return;
    }
    setPending(true);
    setError(null);
    const payload =
      mode === "split"
        ? {
            ...splitPayload({
              gapId,
              originatingRunId,
              expectedResolution: opening.current,
              addressedName,
              addressedStatement,
              openName,
              openStatement,
              addressedTacticIds,
              openTacticIds: openTacticIds.filter((id) => leftoverTactics.some((t) => (t.expansion_id ?? t.id) === id)),
            }),
            note: rationale.trim(),
          }
        : {
            action: "rewrite_partial_gap",
            expected_resolution: opening.current,
            gap_id: gapId,
            name: rewriteName,
            status: rewriteStatus,
            tactic_ids: rewriteStatus === "validated_addressed" ? addressedTacticIds.join(",") : "",
            note: rationale.trim(),
          };
    const res = await postJson("/api/iegp", payload);
    const json = res.json as { error?: string };
    setPending(false);
    if (!res.ok) {
      setError(json.error ?? "Could not resolve this gap.");
      return;
    }
    // Closes as the refreshed list arrives: the retired gap and its counts go in the same frame.
    refresh(() => setOpen(false));
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          opening.current = resolutionVersion;
          setReviewedTactics(suppliedTactics);
          reset();
        }
      }}
    >
      <DialogTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="default"
            aria-label="Resolve this Partially Addressed gap by splitting or rewriting"
          />
        }
      >
        Resolve — split or rewrite
      </DialogTrigger>
      <DialogContent className="z-[60] max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Resolve Partially Addressed gap</DialogTitle>
          <DialogDescription>
            Split into an Addressed slice (left, with chosen tactics) and an Open leftover (right),
            or rewrite the original as Open or Addressed. The original is retired into version
            history. Partial cannot stay.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant={mode === "split" ? "default" : "outline"}
            onClick={() => setMode("split")}
          >
            Split
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === "rewrite" ? "default" : "outline"}
            onClick={() => setMode("rewrite")}
          >
            Rewrite original
          </Button>
          {ai ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={proposing}
              onClick={() => void proposeSplit()}
            >
              {proposing ? "Proposing…" : "Suggest a split"}
            </Button>
          ) : (
            <span className="self-center text-caption text-muted-foreground">
              Fill the split in yourself.
            </span>
          )}
        </div>
        {originatingRunId ? (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => void rejectProposal()}>Reject suggestion</Button>
        ) : null}
        {proposalNote ? (
          <p className="text-caption text-muted-foreground">{proposalNote}</p>
        ) : null}
        {mode === "split" ? (
          <div className="grid gap-4 md:grid-cols-2">
            <section className="border border-border bg-card p-3 rounded-lg">
              <h3 className="text-callout font-semibold">Addressed</h3>
              <p className="mt-1 text-caption text-muted-foreground">
                Covered slice plus the mapped tactics that close it. At least one tactic is required.
              </p>
              <label className="mt-3 grid gap-1 text-callout text-muted-foreground">
                Title
                <Textarea
                  value={addressedName}
                  rows={2}
                  className="min-h-16 whitespace-normal"
                  onChange={(e) => {
                    setAddressedName(e.target.value);
                    setTouched(true);
                  }}
                />
              </label>
              <label className="mt-3 grid gap-1 text-callout text-muted-foreground">
                Statement
                <Textarea
                  value={addressedStatement}
                  rows={3}
                  placeholder="What the chosen tactics close. Empty uses the title."
                  className="min-h-20 whitespace-normal"
                  onChange={(e) => {
                    setAddressedStatement(e.target.value);
                    setTouched(true);
                  }}
                />
              </label>
              <p className="mt-3 text-callout text-muted-foreground">Mapped tactics</p>
              <TacticChecklist
                tactics={tactics.filter(t => t.counts_toward_addressing)}
                selected={addressedTacticIds}
                onToggle={(id) => {
                  const wasAddressed = addressedTacticIds.includes(id);
                  setAddressedTacticIds((prev) => toggleId(prev, id));
                  setOpenTacticIds(prev => wasAddressed ? [...new Set([...prev, id])] : prev.filter(scope => scope !== id));
                  setTouched(true);
                }}
                empty="No mapped tactics on this gap."
              />
            </section>
            <section className="border border-border bg-card p-3 rounded-lg">
              <h3 className="text-callout font-semibold">Open</h3>
              <p className="mt-1 text-caption text-muted-foreground">
                Select the remaining mapped scopes to review against the open question.
              </p>
              <label className="mt-3 grid gap-1 text-callout text-muted-foreground">
                Title
                <Textarea
                  value={openName}
                  rows={2}
                  className="min-h-16 whitespace-normal"
                  onChange={(e) => {
                    setOpenName(e.target.value);
                    setTouched(true);
                  }}
                />
              </label>
              <label className="mt-3 grid gap-1 text-callout text-muted-foreground">
                Statement
                <Textarea
                  value={openStatement}
                  rows={3}
                  placeholder="The evidence question still unanswered. Empty uses the title."
                  className="min-h-20 whitespace-normal"
                  onChange={(e) => {
                    setOpenStatement(e.target.value);
                    setTouched(true);
                  }}
                />
              </label>
              {uncoveredDimensions.length > 0 ? (
                <p className="mt-2 text-caption leading-4 text-muted-foreground">
                  Suggested as uncovered:{" "}
                  {uncoveredDimensions
                    .map((dimension) => DIMENSION_LABELS[dimension as CoverageDimension] ?? dimension)
                    .join(", ")}
                  . Say so in the statement if it matters; the split records the statement, not this list.
                </p>
              ) : null}
              <p className="mt-3 text-callout text-muted-foreground">Remaining tactics (optional)</p>
              <TacticChecklist
                tactics={leftoverTactics}
                selected={openTacticIds}
                onToggle={(id) => {
                  setOpenTacticIds((prev) => toggleId(prev, id));
                  setTouched(true);
                }}
                empty="No leftover tactics — usually none until Tactics."
              />
            </section>
          </div>
        ) : (
          <div className="grid gap-3">
            <label className="grid gap-1 text-callout text-muted-foreground">
              Rewritten title
              <Textarea
                value={rewriteName}
                rows={2}
                className="min-h-16 whitespace-normal"
                onChange={(e) => setRewriteName(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-callout text-muted-foreground">
              Status
              <select
                className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm"
                value={rewriteStatus}
                onChange={(e) =>
                  setRewriteStatus(e.target.value as "validated_open" | "validated_addressed")
                }
              >
                <option value="validated_open">Open</option>
                <option value="validated_addressed">Addressed</option>
              </select>
            </label>
            {rewriteStatus === "validated_addressed" ? (
              <div>
                <p className="text-callout text-muted-foreground">
                  Accompanying tactics (at least one)
                </p>
                <TacticChecklist
                  tactics={tactics.filter(t => t.counts_toward_addressing)}
                  selected={addressedTacticIds}
                  onToggle={(id) => setAddressedTacticIds((prev) => toggleId(prev, id))}
                  empty="Map an existing tactic or record a missed one on Gaps first."
                />
              </div>
            ) : null}
          </div>
        )}
        <div className="grid gap-2">
          <label className="grid gap-1 text-callout text-muted-foreground">
            {rationaleRequired
              ? "Rationale (required)"
              : suggested
                ? "Rationale (optional — accepting the suggested split as-is)"
                : "Rationale (optional)"}
            <Textarea
              value={rationale}
              rows={2}
              placeholder={rationaleRequired ? "Why this split or rewrite, in one line" : "Optional — add a note if you'd like"}
              onChange={(e) => setRationale(e.target.value)}
            />
            <span className="text-caption text-muted-foreground/80">
              {mode === "split" && suggested
                ? touched
                  ? "Required because you changed the suggested split. Stored on the edit record."
                  : "Required for the saved split and its gap–tactic relationships."
                : "Stored on the edit record."}
            </span>
          </label>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <DialogClose render={<Button type="button" size="sm" variant="outline" />}>
            Cancel
          </DialogClose>
          <Button type="button" size="sm" disabled={pending || refreshing} onClick={() => void onSubmit()}>
            {pending || refreshing ? "Saving…" : mode === "split" ? (suggested ? "Accept split" : "Split gap") : "Rewrite and retire original"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
