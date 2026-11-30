"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { relationshipVersion } from "@/lib/iegp/relationship-version";
import type { MappingTableViewRow } from "@/lib/iegp/mapping-table";
import type { TacticLibraryItem } from "@/lib/iegp/engine";
import { LockForm } from "@/components/lock-form";
import { Button } from "@/components/ui/button";
import { useAiEnabled } from "@/components/platform/ai-status";
import { RerunMappingButton } from "@/components/platform/rerun-mapping-button";

const STATUS_OPTIONS = [
  { value: "open", label: "Open" },
  { value: "partially_addressed", label: "Partially addressed" },
  { value: "addressed", label: "Addressed" },
] as const;

const STATUS_LABEL: Record<MappingTableViewRow["gap_status"], string> = {
  open: "Open",
  partially_addressed: "Partially addressed",
  addressed: "Addressed",
};

const STATUS_RANK: Record<MappingTableViewRow["gap_status"], number> = { open: 0, partially_addressed: 1, addressed: 2 };

/**
 * The row's status is the gap's, as the engine computes it; the AI's (or the
 * saved row's) view is shown beside it only when it differs (KAN-68).
 */
function StatusSummary({ row }: { row: MappingTableViewRow }) {
  const view = row.mapping_status;
  return (
    <div className="mb-2 grid gap-0.5" data-testid="mapping-gap-status">
      <p className="text-callout text-foreground">{STATUS_LABEL[row.gap_status]}</p>
      {view && view !== row.gap_status ? (
        <p className="text-caption text-muted-foreground">
          {row.source === "human" ? "Saved row" : "AI view"}: {STATUS_LABEL[view].toLowerCase()}
          {STATUS_RANK[view] > STATUS_RANK[row.gap_status] ? " (coverage depends on eligible tactics and reviewed assessments)" : ""}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A row editor starts from the row it was given. Keyed on what it shows, it
 * starts over when a save or a re-run changes the row, instead of keeping the
 * old tactics and status (KAN-18).
 */
export function mappingRowKey(row: Pick<MappingTableViewRow, "gap_id" | "source" | "mapping_status" | "tactic_ids">): string {
  return [row.gap_id, row.source, row.mapping_status ?? "", [...row.tactic_ids].sort().join(",")].join("|");
}

export function MappingTableWorkbench({
  rows,
  tactics,
}: {
  rows: MappingTableViewRow[];
  tactics: TacticLibraryItem[];
}) {
  const [filter, setFilter] = useState<"all" | "proposal" | "human" | "open">("all");
  const ai = useAiEnabled("mapping");
  const filtered = useMemo(() => {
    if (filter === "proposal") return rows.filter((row) => row.source === "proposal");
    if (filter === "human") return rows.filter((row) => row.source === "human");
    // The gap's own status, not the AI's view of it (KAN-68).
    if (filter === "open") return rows.filter((row) => row.gap_status === "open");
    return rows;
  }, [filter, rows]);

  if (rows.length === 0) {
    if (!ai) {
      return (
        <section className="border border-border bg-card p-4 text-body text-muted-foreground rounded-lg">
          No gaps to map yet. Add gaps and tactics on{" "}
          <Link href="/?place=upload" className="text-foreground underline-offset-2 hover:underline">
            Start
          </Link>
          , then map them here or on Gaps.
        </section>
      );
    }
    return (
      <section className="border border-border bg-card p-4 text-body text-muted-foreground rounded-lg">
        Upload and ingest sources on{" "}
        <Link href="/sources" className="text-foreground underline-offset-2 hover:underline">
          Sources
        </Link>{" "}
        to propose rows, or map each gap to its tactics by hand from the gap page.
      </section>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { id: "all", label: "All gaps" },
            { id: "proposal", label: "Latest AI proposal" },
            { id: "human", label: "Saved by a person" },
            { id: "open", label: "Open rows" },
          ] as const
        ).map((chip) => (
          <Button
            key={chip.id}
            type="button"
            size="sm"
            variant={filter === chip.id ? "default" : "outline"}
            onClick={() => setFilter(chip.id)}
          >
            {chip.label}
          </Button>
        ))}
        <span className="text-caption text-muted-foreground">
          {ai
            ? "Accept, reject or edit any row — a saved row wins over later AI mapping runs, and a removed or rejected tactic is never mapped to that gap again."
            : "Pick the tactics and a status for each row and save it with a rationale."}
        </span>
        <div className="ml-auto">
          <RerunMappingButton />
        </div>
      </div>

      <div className="overflow-x-auto border border-border bg-card rounded-lg">
        <table className="w-full min-w-[720px] border-collapse text-left text-callout">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-caption uppercase tracking-wide text-muted-foreground">
              <th className="px-3 py-2 font-medium">Gap</th>
              <th className="px-3 py-2 font-medium">Tactic(s)</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Rationale</th>
              <th className="px-3 py-2 font-medium">Action</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((row) => (
              <MappingRowEditor key={mappingRowKey(row)} row={row} tactics={tactics} ai={ai} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function tacticLabel(id: string, tactics: TacticLibraryItem[]) {
  return tactics.find((tactic) => tactic.id === id)?.name ?? id;
}

function RationaleField({ placeholder }: { placeholder: string }) {
  return (
    <label className="grid gap-1 text-callout text-muted-foreground">
      Rationale (required)
      <textarea
        name="rationale"
        required
        minLength={3}
        placeholder={placeholder}
        className="min-h-16 rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm"
      />
    </label>
  );
}

/** Show S4 assessments with the review action available for each relationship. */
function MappingAssessments({ row }: { row: MappingTableViewRow }) {
  const visible = row.mappings.filter(mapping => mapping.review_only || mapping.coverage !== "not_relevant");
  if (visible.length === 0) return null;
  return (
    <ul className="mt-2 grid gap-2">
      {visible.map((mapping) => {
        if (!mapping.review_only && mapping.expansion_id && mapping.parent_tactic_id) return <li key={mapping.expansion_id} className="border border-border/70 p-2">
          <p className="text-caption">Expansion: {mapping.tactic_name} · AI coverage {mapping.coverage.replaceAll("_", " ")}</p>
          <p className="text-caption text-muted-foreground">{mapping.rationale}</p>
          <Link href={`/tactics/${mapping.parent_tactic_id}`} className="text-callout underline">Review expansion scope and coverage</Link>
        </li>;
        const references = row.supporting_references?.[mapping.tactic_id] ?? [];
        const decision = row.decisions[mapping.tactic_id];
        const pair = { gap_id: row.gap_id, tactic_id: mapping.tactic_id, expected_relationship: row.relationship_versions?.[mapping.tactic_id] ?? "" };
        return (
          <li key={mapping.tactic_id} className="border border-border/70 p-2">
            <p className="text-caption text-foreground">
              {mapping.tactic_name} · {mapping.review_only ? "AI reassessment of stale coverage" : "AI coverage"}{" "}
              {mapping.coverage.replaceAll("_", " ")} ({mapping.confidence})
            </p>
            <p className="text-caption text-muted-foreground">{mapping.rationale}</p>
            {references.length ? <details className="mt-1 text-caption"><summary>Inspect supporting references</summary><ul>{references.map((reference, index) => <li key={index}>
              <Link href={reference.href}>{reference.title}</Link><p className="whitespace-pre-wrap">{reference.excerpt}</p><p>Supports: {reference.reason}</p>
            </li>)}</ul></details> : <p className="text-caption text-muted-foreground">{mapping.references?.length ? "Supporting references unavailable for this suggestion" : "Supporting references not recorded for this suggestion"}. Make a manual judgement with a reason on the gap record.</p>}
            {mapping.review_only ? (
              <Link
                href={mapping.expansion_id && mapping.parent_tactic_id
                  ? `/tactics/${encodeURIComponent(mapping.parent_tactic_id)}`
                  : `/gaps/${encodeURIComponent(row.gap_id)}#gap-coverage-actions`}
                className="mt-1 inline-block text-callout underline"
              >
                {mapping.expansion_id ? "Review expansion scope and coverage" : "Review existing coverage"}
              </Link>
            ) : (
              <>
                {decision ? (
                  <p className="mt-1 text-caption text-[var(--chart-3)]">
                    {decision.status === "accepted" ? "Accepted" : "Rejected"} by {decision.actor_name ?? "a person"}
                    {decision.note ? `: ${decision.note}` : ""}
                  </p>
                ) : null}
                <div className="mt-1 flex flex-wrap gap-1">
                  {decision?.status === "accepted" ? null : (
                    <LockForm
                      label="Accept"
                      action="accept_mapping"
                      extra={{
                        ...pair,
                        judgement_origin: "model",
                        expected_suggestion: relationshipVersion(mapping),
                        overall: mapping.coverage,
                        dimensions: JSON.stringify(mapping.dimensions ?? {}),
                      }}
                      confirmLabel="Accept mapping"
                      description="Requires inspectable supporting records. Maps this tactic to the gap with the AI's coverage verdict (or marks an already committed pair as accepted). You can still edit coverage on the gap page."
                    >
                      <RationaleField placeholder="Why this tactic bears on the gap" />
                    </LockForm>
                  )}
                  {decision?.status === "rejected" ? null : (
                    <LockForm
                      label="Reject"
                      action="reject_mapping"
                      extra={pair}
                      confirmLabel="Reject mapping"
                      description="Records the pair as rejected (and removes it if the AI already mapped it). The AI will not map it again."
                    >
                      <RationaleField placeholder="Why this tactic does not bear on the gap" />
                    </LockForm>
                  )}
                </div>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function MappingRowEditor({
  row,
  tactics,
  ai,
}: {
  row: MappingTableViewRow;
  tactics: TacticLibraryItem[];
  ai: boolean;
}) {
  const [tacticIds, setTacticIds] = useState(row.tactic_ids.filter(id => tactics.some(t => t.id === id)).join(","));
  const [status, setStatus] = useState(row.mapping_status);
  const [rationale, setRationale] = useState("");

  return (
    <tr className="border-b border-border/70 align-top">
      <td className="px-3 py-3">
        <Link href={`/gaps/${row.gap_id}`} className="font-medium text-foreground no-underline hover:underline">
          {row.gap_name}
        </Link>
        <p className="mt-1 text-caption text-muted-foreground">{row.gap_id}</p>
        {row.source === "proposal" ? (
          <span className="mt-1 inline-block text-caption text-[var(--chart-3)]">AI proposal</span>
        ) : null}
        {row.source === "human" ? (
          <span className="mt-1 inline-block text-caption text-[var(--chart-3)]">
            Saved by {row.human_lock?.actor_name ?? "a person"}
          </span>
        ) : null}
        {row.source === "human" && row.unreviewed_tactic_ids.length > 0 ? (
          <p className="mt-1 text-caption text-amber-700 dark:text-amber-300" role="status">
            Mapped after your save, not yet reviewed:{" "}
            {row.unreviewed_tactic_ids.map((id) => tacticLabel(id, tactics)).join(", ")}
          </p>
        ) : null}
      </td>
      <td className="px-3 py-3">
        <select
          multiple
          className="min-h-[4.5rem] w-full max-w-xs rounded-md border border-input bg-transparent px-2 py-1 text-callout"
          value={tacticIds.split(",").filter(Boolean)}
          onChange={(event) => {
            const selected = [...event.target.selectedOptions].map((option) => option.value);
            setTacticIds(selected.join(","));
          }}
        >
          {tactics.map((tactic) => (
            <option key={tactic.id} value={tactic.id}>
              {tactic.name}
            </option>
          ))}
        </select>
        <p className="mt-1 text-caption text-muted-foreground">
          Hold Ctrl/Cmd to pick several. Deselecting a mapped tactic removes it and records it as rejected.
        </p>
      </td>
      <td className="px-3 py-3">
        <StatusSummary row={row} />
        <select
          aria-label="Row status to save"
          className="h-8 w-full min-w-[9.5rem] max-w-[12rem] rounded-md border border-input bg-card px-2 text-callout"
          value={status ?? ""}
          onChange={(event) => setStatus(event.target.value as MappingTableViewRow["mapping_status"])}
        >
          {/* S4 has not given this gap a verdict; a person must pick one to save. */}
          {status ? null : (
            <option value="" disabled>
              Not mapped yet
            </option>
          )}
          {STATUS_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </td>
      <td className="px-3 py-3 text-caption text-muted-foreground">
        <ul className="list-disc pl-4">
          {row.rationale.slice(0, 2).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <MappingAssessments row={row} />
        <Link href={`/gaps/${row.gap_id}`} className="mt-2 inline-block text-caption underline-offset-2 hover:underline">
          Set coverage and dimensions on the gap page
        </Link>
      </td>
      <td className="px-3 py-3">
        {status ? null : (
          <p className="mb-2 text-caption text-muted-foreground">
            {ai ? "Pick a status, or choose Re-run mapping, before saving." : "Pick a status before saving."}
          </p>
        )}
        <LockForm label="Save row" action="save_mapping_row" extra={{ expected_relationship: row.relationships_version ?? "" }} confirmLabel="Save mapping row">
          <input type="hidden" name="gap_id" value={row.gap_id} />
          <input type="hidden" name="tactic_ids" value={tacticIds} />
          <input type="hidden" name="mapping_status" value={status ?? ""} />
          <input type="hidden" name="before" value={JSON.stringify({ tactic_ids: row.tactic_ids, status: row.mapping_status })} />
          <label className="grid gap-1 text-caption text-muted-foreground">
            Rationale (required)
            <textarea
              name="rationale"
              required
              minLength={3}
              value={rationale}
              onChange={(event) => setRationale(event.target.value)}
              placeholder="Why you accept or change this row"
              className="min-h-14 w-full max-w-xs rounded-md border border-input bg-transparent px-2 py-1 text-callout"
            />
          </label>
        </LockForm>
      </td>
    </tr>
  );
}
