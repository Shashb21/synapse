"use client";

import { AcceptedIdeationContext, type AcceptedContext } from "@/components/ideation/evidence-context";
import { useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ActionDialog, type ActionIdentity } from "@/components/platform/action-dialog";
import { RunStageButton } from "@/components/platform/run-stage-button";
import { useAiEnabled } from "@/components/platform/ai-status";
import { ExportImageButton } from "@/components/timeline/export-image-button";
import { AlertTriangle } from "lucide-react";
import { DependencyDialog } from "@/components/timeline/dependency-dialog";
import { TimelineActivityList } from "./timeline-activity-list";
import { GapGantt, type TimelinePriorityFilter } from "@/components/timeline/gap-gantt";
import { cn } from "@/lib/utils";
import { tacticTypeLabel } from "@/lib/iegp/tactic-type-colors";
import {
  ConflictList,
  DragRescheduleDialog,
  ActivitySheetEditor,
  ManualDatesDialog,
  CreateActivityDialog,
  type DragChange,
} from "@/components/timeline/timeline-dialogs";
import {
  DOMAIN_LABELS,
  FUNCTION_LABELS,
  TACTIC_STATUS_HELPERS,
  type ActorFunction,
  type EvidenceDomain,
  type TacticStatus,
} from "@/lib/iegp/enums";
import {
  estimatedFields,
  INCLUSION_LABELS,
  LANE_LABELS,
  type ScheduleSource,
  type TimelineModel,
} from "@/modules/stages/s10-timeline/build";
import type { PlanIssue } from "@/modules/stages/s10-timeline/plan-checks";
import type { PackageBlocker } from "@/modules/stages/s10-timeline/final-package";
import type { GapTimelineView } from "@/modules/stages/s10-timeline/gap-view";
import { plural } from "@/lib/plural";
import { fingerprintCode, planFingerprint } from "@/modules/stages/s10-timeline/plan-fingerprint";

export type PlanView = {
  version: number;
  status: "draft" | "final";
  note: string | null;
  saved_by: string;
  saved_at: string;
  activities: number;
  /** planFingerprint of the saved activities: what "changed since the last save" compares. */
  fingerprint: string;
};

/** Short code stamped on an exported chart, so an image can be matched to what it shows (KAN-85). */
export function exportStamp(args: { version: number | null; status?: string; activities: Parameters<typeof planFingerprint>[0] }) {
  const code = fingerprintCode(planFingerprint(args.activities));
  const label = args.version === null ? "Current plan (not saved)" : `Saved v${args.version}${args.status ? ` ${args.status}` : ""}`;
  return {
    code,
    text: `Synapse IEGP · ${label} · fingerprint ${code}`,
    fileName: `synapse-iegp-${args.version === null ? "current" : `v${args.version}`}-${code}.png`,
  };
}

/**
 * What a pending activity still needs. With AI off nothing will estimate it,
 * so the build's "or rebuild to have the model estimate" remedy is replaced.
 */
export function pendingReason(reason: string, ai: boolean): string {
  if (ai) return reason;
  const missing = reason.split(". ")[0]?.trim() ?? "";
  return /^No .+ yet$/.test(missing) ? `${missing}. Date it by hand or remove it.` : "Date it by hand or remove it.";
}

/** S10 lays out dates with or without AI; only the label and copy change. */
export function layoutLabel(ai: boolean, empty: boolean): string {
  if (!ai) return "Lay out dates";
  return empty ? "Rebuild timeline" : "Rebuild from validated state";
}

/**
 * Rebuild / lay out with the plan's start date in view. Model start offsets
 * count from this date; it is prefilled with today and the person can change
 * it before running (KAN-16: nothing is assumed out of sight).
 */
export function AnchoredLayoutButton({ label, identity, demoAnchor }: { label: string; identity: ActionIdentity; demoAnchor?: string }) {
  const [editableAnchor, setAnchor] = useState(() => new Date().toISOString().slice(0, 10));
  const anchor = demoAnchor ?? editableAnchor;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <label className="inline-flex items-center gap-1 text-caption text-muted-foreground">
        {demoAnchor ? "Velmara demo starts" : "Plan starts"}
        <input
          type="date"
          value={anchor}
          readOnly={Boolean(demoAnchor)}
          onChange={(event) => setAnchor(event.target.value)}
          title="Model start estimates count from this date"
          data-testid="timeline-anchor"
          className="h-7 rounded-md border border-input bg-transparent px-1.5 text-caption text-foreground"
        />
      </label>
      <RunStageButton
        stage="S10"
        input={anchor ? { persist: true, anchor } : { persist: true }}
        label={label}
        identity={identity}
      />
    </span>
  );
}

/**
 * The saved-final IEGP: the Gantt, one activity's full record on click, and the
 * two actions that make it the truth artifact — save as final, export as an image.
 */
export function TimelineBoard({
  model,
  view,
  today,
  demoAnchor,
  identity,
  plan,
  history,
  canSaveFinal: canSaveFinalProp,
  canReschedule: canRescheduleProp,
  canRun: canRunProp = canRescheduleProp,
  canCreate: canCreateProp = canRescheduleProp,
  canEditDetails: canEditDetailsProp = canCreateProp,
  gapDomains,
  addable = [],
  issues = [],
  gapBlockers = [],
  viewingVersion = null, acceptedContexts = [],
}: {
  model: TimelineModel;
  acceptedContexts?: AcceptedContext[];
  /** The gap-grouped view the chart draws (KAN-25). */
  view: GapTimelineView;
  today: string;
  demoAnchor?: string;
  identity: ActionIdentity;
  plan: PlanView | null;
  history: PlanView[];
  canSaveFinal: boolean;
  /** Dates, dependencies and removals may be edited; false for a viewer. */
  canReschedule: boolean;
  /** May run S10 (lay out or rebuild). */
  canRun?: boolean;
  /** May create a new activity under a gap. */
  canCreate?: boolean;
  /** May edit the tactic behind an activity. */
  canEditDetails?: boolean;
  gapDomains: Record<string, string>;
  /** Tactics not on the timeline in any form, which a user can add by hand. */
  addable?: { tactic_id: string; name: string }[];
  /** What must be resolved before a final save (KAN-85). */
  issues?: PlanIssue[];
  /** What the gap inventory must resolve before a complete final (KAN-86). */
  gapBlockers?: PackageBlocker[];
  /** Set when the board shows a saved version read-only, for export (KAN-85). */
  viewingVersion?: { version: number; status: string } | null;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const activityReturnFocusRef = useRef<HTMLElement | SVGElement | null>(null);
  // A saved version is shown read-only (KAN-85).
  const readOnly = Boolean(viewingVersion);
  const canSaveFinal = canSaveFinalProp && !readOnly;
  const canReschedule = canRescheduleProp && !readOnly;
  const canRun = canRunProp && !readOnly;
  const canCreate = canCreateProp && !readOnly;
  const canEditDetails = canEditDetailsProp && !readOnly;
  const ai = useAiEnabled();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Keep the current HTML or SVG trigger, including when switching views.
  function selectActivity(id: string) {
    const trigger = document.activeElement;
    activityReturnFocusRef.current = trigger instanceof HTMLElement || trigger instanceof SVGElement ? trigger : null;
    setSelectedId(id);
  }
  // Read from the live model, so an edit shows as soon as the page refreshes.
  const datedSelection = selectedId ? (model.activities.find((row) => row.id === selectedId) ?? null) : null;
  const pendingSelection = selectedId ? (model.pending.find((row) => row.activity_id === selectedId) ?? null) : null;
  const selected = datedSelection ?? (pendingSelection ? {...pendingSelection, id: pendingSelection.activity_id} : null);
  // Editing happens inside the side panel (KAN-56); choosing another bar leaves edit mode.
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = datedSelection !== null && editingId === datedSelection.id;
  const nameOf = new Map(model.activities.map((row) => [row.id, row.tactic_name]));
  const stale = plan ? plan.fingerprint !== planFingerprint(model.activities) : false;
  const [dragChange, setDragChange] = useState<DragChange | null>(null);
  const selectedConflicts = selected
    ? view.conflicts.filter((row) => row.successor_id === selected.id || row.predecessor_id === selected.id)
    : [];
  const [display, setDisplay] = useState<"responsive" | "list" | "chart">("responsive");
  const [priorityFilter, setPriorityFilter] = useState<TimelinePriorityFilter>("all");
  const [setting, setSetting] = useState<string | null>(null);
  const [showDependencies, setShowDependencies] = useState(true);
  const settingTags = useMemo(() => {
    const seen = new Map<string, string>();
    for (const group of [...view.prioritized, ...view.not_prioritized, ...view.deferred]) {
      for (const tag of group.settings) {
        const key = tag.trim().toLowerCase();
        if (key && !seen.has(key)) seen.set(key, tag.trim());
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }, [view]);
  const hasRows = view.prioritized.length + view.not_prioritized.length + view.deferred.length + view.other.length > 0;
  const stamp = exportStamp({
    version: viewingVersion ? viewingVersion.version : stale || !plan ? null : plan.version,
    status: viewingVersion?.status ?? plan?.status,
    activities: model.activities,
  });
  const estimates = model.activities.filter((row) => estimatedFields(row.meta.schedule_basis).length > 0);

  return (
    <div className="grid gap-4">
      <section className="flex flex-wrap items-start justify-between gap-3 border border-border bg-card p-3 rounded-lg">
        <div className="min-w-0">
          <p className="text-callout text-foreground">
            {plan ? (
              <>
                Saved v{plan.version} · <span className="uppercase">{plan.status}</span> by {plan.saved_by} ·{" "}
                {plan.saved_at.slice(0, 16).replace("T", " ")}
              </>
            ) : (
              "Not saved yet. Save the plan as final when the bands, tactics and dates are the ones you stand behind."
            )}
          </p>
          {plan?.note ? <p className="mt-1 text-caption text-muted-foreground">“{plan.note}”</p> : null}
          <p className="mt-1 text-caption text-muted-foreground">
            {plural(model.activities.length, "activity", "activities")} · {model.window.start} → {model.window.end} ·{" "}
            {plural(model.window.months, "month")}
            {stale ? " · the live plan has changed since the last save" : ""}
          </p>
          {history.length > 1 ? (
            <p className="mt-1 text-caption text-muted-foreground">
              History: {history.map((entry) => `v${entry.version} ${entry.status}`).join(", ")}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canRun ? (
            <AnchoredLayoutButton label={layoutLabel(ai, false)} identity={identity} demoAnchor={demoAnchor} />
          ) : null}
          {canReschedule && addable.length > 0 ? (
            <ManualDatesDialog
              identity={identity}
              tactics={addable}
              label="Add activity"
              title="Add an activity by hand"
            />
          ) : null}
          <ExportImageButton
            svgRef={svgRef}
            fileName={stamp.fileName}
            stamp={stamp.text}
            disabledReason={model.activities.length === 0 ? "Nothing to export yet." : undefined}
          />
          {!viewingVersion && history.length > 0 ? (
            <label className="inline-flex items-center gap-1 text-caption text-muted-foreground">
              Show
              <select
                aria-label="Show a saved version"
                className="h-7 rounded-md border border-input bg-transparent px-1.5 text-caption text-foreground"
                defaultValue=""
                onChange={(event) => {
                  if (event.target.value) window.location.assign(`/timeline?version=${event.target.value}`);
                }}
              >
                <option value="">Current plan</option>
                {history.map((entry) => (
                  <option key={entry.version} value={entry.version}>
                    Saved v{entry.version} {entry.status}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {canReschedule && estimates.length > 0 && !viewingVersion ? (
            <ActionDialog
              endpoint="/api/plan"
              payload={{ action: "accept_estimates" }}
              label={`Accept ${plural(estimates.length, "estimate")}`}
              title="Accept the model's date estimates"
              description={`The dates stay as they are and become yours: ${estimates.map((row) => row.tactic_name).join(", ")}. Check them first.`}
              confirmLabel="Accept"
              identity={identity}
            />
          ) : null}
          {canSaveFinal && model.pending.length > 0 ? (
            <p className="max-w-56 text-caption text-muted-foreground">
              {plural(model.pending.length, "activity", "activities")} not dated yet.{" "}
              {ai
                ? "Date them by hand or rebuild before saving as final."
                : "Date them by hand or remove them before saving as final."}
            </p>
          ) : null}
          {canSaveFinal && model.activities.length === 0 ? (
            <Button size="sm" variant="default" disabled title="Date at least one activity first.">
              Save as final
            </Button>
          ) : null}
          {canSaveFinal && model.activities.length === 0 ? (
            <p className="max-w-56 text-caption text-muted-foreground">
              Nothing to save yet: date at least one activity first.
            </p>
          ) : canSaveFinal ? (
            <ActionDialog
              endpoint="/api/plan"
              payload={{ action: "save_plan" }}
              label="Save as final"
              title="Save this IEGP as final"
              description="Freezes a versioned snapshot of every activity, lane and dependency as it stands now."
              confirmLabel="Save"
              rationaleLabel="What is being signed off (required)"
              identity={identity}
              variant="default"
              fields={[
                {
                  name: "status",
                  label: "Status",
                  type: "select",
                  defaultValue: "final",
                  options: [
                    { value: "final", label: "Final — the plan I stand behind" },
                    { value: "draft", label: "Draft snapshot" },
                  ],
                },
              ]}
            />
          ) : (
            <p className="text-caption text-muted-foreground">
              {canReschedule
                ? "Your role may export but not save the plan as final."
                : "Read-only: your role may view and export the timeline, not edit it."}
            </p>
          )}
        </div>
      </section>

      {viewingVersion ? (
        <section role="status" className="border border-primary/40 bg-primary/5 p-3 rounded-lg text-callout text-foreground">
          Viewing saved v{viewingVersion.version} ({viewingVersion.status}), read-only. Export stamps this version and its
          fingerprint {stamp.code}.{" "}
          <a href="/timeline" className="underline">Back to the current plan</a>
        </section>
      ) : null}

      {!viewingVersion && issues.length + gapBlockers.length > 0 ? (
        <details className="grid gap-1 border border-amber-500/50 bg-amber-50 p-3 rounded-lg dark:bg-amber-950/30" data-testid="final-save-checklist">
          <summary className="cursor-pointer text-callout font-semibold text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            <AlertTriangle className="inline size-4 text-amber-600" aria-hidden /> Before this can be saved as final (
            {plural(issues.length + gapBlockers.length, "item")})
            <span className="ml-2 font-normal">A draft can still be saved. Expand to review blockers.</span>
          </summary>
          <ul className="mt-2 grid gap-0.5 text-caption text-muted-foreground">
            {gapBlockers.map((blocker, index) => (
              <li key={`${blocker.issue}:${blocker.gap_id ?? index}`} data-testid="final-gap-blocker">
                {blocker.gap_id && blocker.issue !== "foreign_reference" ? (
                  <a href={`/gaps/${blocker.gap_id}`} className="hover:underline">
                    {blocker.message}
                  </a>
                ) : (
                  blocker.message
                )}
              </li>
            ))}
            {issues.map((issue, index) => (
              <li key={`${issue.kind}:${issue.activity_id}:${index}`}>
                <button type="button" className="text-left hover:underline" onClick={() => selectActivity(issue.activity_id)}>
                  {issue.message}
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {model.cancelled?.length ? (
        <p className="text-caption text-muted-foreground" data-testid="cancelled-count">
          {plural(model.cancelled.length, "cancelled tactic")} not in the plan:{" "}
          {model.cancelled.map((row) => row.tactic_name).join(", ")}.
        </p>
      ) : null}

      {view.conflicts.length > 0 ? (
        <section role="alert" className="grid gap-1 border border-destructive/50 bg-destructive/10 p-3">
          <h2 className="flex items-center gap-1 text-callout font-semibold text-destructive">
            <AlertTriangle className="size-4" /> {view.conflicts.length} broken dependenc
            {view.conflicts.length === 1 ? "y" : "ies"}
          </h2>
          <ConflictList conflicts={view.conflicts} />
          <p className="text-caption text-muted-foreground">
            A successor starts before the activity it waits on ends. Nothing is shifted automatically: move a bar or
            edit its dependencies.
          </p>
        </section>
      ) : null}

      {!hasRows ? (
        <EmptyTimeline identity={identity} unscheduled={model.unscheduled} ai={ai} canRun={canRun} demoAnchor={demoAnchor} />
      ) : (
        <>
        <div
          role="toolbar"
          aria-label="Timeline filters"
          className="-mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5"
        >
          <div className={cn("items-center gap-2", display === "list" ? "hidden" : display === "responsive" ? "hidden md:flex" : "flex")}>
          <button
            type="button"
            aria-pressed={showDependencies}
            onClick={() => setShowDependencies((on) => !on)}
            className={cn(
              "rounded-md border px-2.5 py-1 text-caption font-medium",
              showDependencies
                ? "border-primary/40 bg-primary/10 text-indigo-800 dark:text-indigo-300"
                : "border-border bg-background text-muted-foreground",
            )}
          >
            ⤳ Dependencies
          </button>
          <span className="h-5 w-px bg-border" aria-hidden />
          </div>
          <div role="group" aria-label="Priority" className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: "All gaps" },
                { id: "high", label: "High priority" },
                { id: "high_medium", label: "High + Medium" },
              ] as const
            ).map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={priorityFilter === option.id}
                onClick={() => setPriorityFilter(option.id)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-caption font-medium",
                  priorityFilter === option.id
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
          {settingTags.length > 0 ? (
            <>
              <span className="h-5 w-px bg-border" aria-hidden />
              <div role="group" aria-label="Setting" className="flex flex-wrap items-center gap-1">
                <span className="text-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground">Setting</span>
                {[null, ...settingTags].map((tag) => (
                  <button
                    key={tag ?? "all"}
                    type="button"
                    aria-pressed={setting === tag}
                    onClick={() => setSetting(tag === setting ? null : tag)}
                    className={cn(
                      "rounded-md border px-2 py-1 text-caption font-medium",
                      setting === tag
                        ? tag === null
                          ? "border-foreground bg-foreground text-background"
                          : "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tag ?? "All"}
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </div>
        <label className="flex items-center gap-2 text-xs">Timeline view
          <select aria-label="Timeline view" value={display} onChange={event => setDisplay(event.target.value as typeof display)} className="min-h-10 rounded-md border border-input bg-background px-2">
            <option value="responsive">Automatic (list on mobile)</option><option value="list">Activity list</option><option value="chart">Gantt chart</option>
          </select>
        </label>
        <div className={cn("min-w-0", display === "chart" ? "hidden" : display === "responsive" ? "md:hidden" : "")}>
          <TimelineActivityList view={view} filter={priorityFilter} setting={setting} onSelect={selectActivity} pendingReason={reason => pendingReason(reason, ai)} gapAction={canCreate ? group => <CreateActivityDialog identity={identity} gap={group} label="Add activity" /> : undefined} />
        </div>
        <div className={cn("min-w-0 overflow-x-auto border border-border bg-background", display === "list" ? "hidden" : display === "responsive" ? "hidden md:block" : "")}>
          <GapGantt
            filter={priorityFilter}
            setting={setting}
            showDependencies={showDependencies}
            view={view}
            activities={model.activities}
            today={today}
            selectedId={selected?.id ?? null}
            onSelect={selectActivity}
            svgRef={svgRef}
            editable={canReschedule}
            canCreate={canCreate}
            identity={identity}
            onDragCommit={setDragChange}
          />
        </div>
        </>
      )}
      {canReschedule && hasRows ? (
        <p className="-mt-2 text-caption text-muted-foreground">
          Open an activity to review its dates, then use Edit. In the chart, drag a bar to move it or either end to resize it; from the keyboard, focus a bar and press Enter.
        </p>
      ) : null}

      {dragChange ? (
        <DragRescheduleDialog
          key={`${dragChange.activity.id}:${dragChange.start_date}:${dragChange.end_date}`}
          change={dragChange}
          activities={model.activities}
          identity={identity}
          onClose={() => setDragChange(null)}
        />
      ) : null}

      {model.removed.length > 0 ? (
        <section className="border border-border bg-card p-3 rounded-lg">
          <h2 className="text-callout font-semibold text-foreground">Removed by hand</h2>
          <ul className="mt-2 grid gap-2">
            {model.removed.map((row) => (
              <li key={row.activity_id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 text-caption text-muted-foreground">
                  <span className="text-foreground">{row.tactic_name}</span> — “{row.reason}”
                </span>
                {canReschedule ? (
                  <ManualDatesDialog
                    identity={identity}
                    tacticId={row.tactic_id}
                    expansionId={row.expansion_id}
                    label="Add back"
                    title={`Add ${row.tactic_name} back to the timeline`}
                    hint="Leave the dates empty to keep the ones it had, if it had any."
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Sheet open={selected !== null} onOpenChange={(open) => (open ? null : setSelectedId(null))}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-md" finalFocus={() => {
          const trigger = activityReturnFocusRef.current;
          if (!trigger?.isConnected) return true;
          trigger.focus();
          return false;
        }}>
          {selected ? (
            <>
              <SheetHeader>
                <SheetTitle className="text-[15px]">{selected.tactic_name}</SheetTitle>
                <SheetDescription className="text-callout">
                  {tacticTypeLabel({ type: selected.tactic_type, custom_type: selected.tactic_custom_type })} ·{" "}
                  {selected.tactic_status.replaceAll("_", " ")}
                  {selected.expansion_id ? ` · Expansion of ${selected.parent_tactic_name}` : ""}
                </SheetDescription>
              </SheetHeader>
              {editing && datedSelection ? (
                <div className="px-4 pb-6">
                  <ActivitySheetEditor
                    identity={identity}
                    activity={datedSelection}
                    expectedTactic={model.tactic_versions?.[datedSelection.tactic_id] ?? ""}
                    canEditDetails={canEditDetails && !selected.expansion_id}
                    onDone={() => setEditingId(null)}
                  />
                </div>
              ) : (
              <div className="grid gap-4 px-4 pb-6">
                <div className="flex flex-wrap gap-1">
                  <Badge variant="outline" className="text-caption">
                    {selected.band === "addressed"
                      ? "Addressed evidence"
                      : selected.band === "unprioritized"
                        ? "not yet prioritized"
                        : `${selected.band} priority`}
                  </Badge>
                  {selected.meta.inclusion && selected.meta.inclusion !== "committed" ? (
                    <Badge variant="outline" className="text-caption" data-testid="inclusion-badge">
                      {INCLUSION_LABELS[selected.meta.inclusion]}
                    </Badge>
                  ) : null}
                  {datedSelection && estimatedFields(datedSelection.meta.schedule_basis).length > 0 ? (
                    <Badge variant="outline" className="border-amber-500 text-caption text-amber-700" data-testid="estimate-badge">
                      {datedSelection.meta.estimate_stale ? "Estimate — out of date" : "Estimate"}
                    </Badge>
                  ) : null}
                  {selected.meta.counts_toward_addressing ? (
                    <Badge variant="secondary" className="text-caption">
                      counts toward addressing
                    </Badge>
                  ) : selected.expansion_id ? <span className="text-xs text-muted-foreground">Not counting toward addressing</span> : null}
                </div>
                {selected.expansion_id && selected.expansion_version && canEditDetails ? <ActionDialog endpoint="/api/plan" payload={{action: "set_expansion_status", expansion_id: selected.expansion_id, expected_version: selected.expansion_version}} label="Change expansion status" title={`Status for ${selected.tactic_name}`} description="Change only this expansion. Coverage still needs its own review." confirmLabel="Save status" identity={identity} fields={[{name: "status", label: "Status", type: "select", defaultValue: selected.tactic_status, options: ["proposed", "planned", "ongoing", "completed", "cancelled"].map(value => ({value, label: value}))}]} /> : null}

                <section>
                  <dl className="grid gap-1 text-callout text-muted-foreground">
                    <Row label="Objective" value={selected.meta.objective || "Not recorded"} />
                    <Row label="Outputs" value={selected.meta.outputs || "Not recorded"} />
                    <Row label="Owner" value={selected.meta.owner || "Not recorded"} />
                  </dl>
                </section>

                <section>
                  <h3 className="text-callout font-medium text-foreground">Evidence gaps it answers</h3>
                  <ul className="mt-1 grid gap-1">
                    {selected.gap_ids.map((gapId, index) => (
                      <li key={gapId} className="text-callout text-muted-foreground">
                        <span className="text-foreground">{selected.gap_names[index] ?? gapId}</span>
                        {gapDomains[gapId]
                          ? ` · ${DOMAIN_LABELS[gapDomains[gapId] as EvidenceDomain] ?? gapDomains[gapId]}`
                          : ""}{" "}
                        <span className="text-muted-foreground/70">{gapId}</span>
                      </li>
                    ))}
                  </ul>
                </section>

                {datedSelection ? (
                <section>
                  <h3 className="text-callout font-medium text-foreground">Timing</h3>
                  <dl className="mt-1 grid gap-1 text-callout text-muted-foreground">
                    <Row label="Start" value={`${datedSelection.start_date} · ${BASIS_LABELS[datedSelection.meta.schedule_basis.start]}`} />
                    <Row label="End" value={`${datedSelection.end_date} · ${BASIS_LABELS[datedSelection.meta.schedule_basis.end]}`} />
                    <Row
                      label="Readout"
                      value={
                        datedSelection.readout_date
                          ? `${datedSelection.readout_date} · ${BASIS_LABELS[datedSelection.meta.schedule_basis.readout ?? "saved"]}`
                          : "—"
                      }
                    />
                    <Row
                      label="Lane"
                      value={`${LANE_LABELS[datedSelection.lane]} · ${datedSelection.meta.lane_locked ? "set by hand" : "follows the validated band"}`}
                    />
                    <Row
                      label="Depends on"
                      value={`${
                        datedSelection.depends_on.length > 0
                          ? datedSelection.depends_on.map((id) => nameOf.get(id) ?? id).join(", ")
                          : "nothing"
                      } · ${datedSelection.meta.depends_locked ? "set or accepted by hand" : datedSelection.depends_on.length > 0 ? "saved" : "none accepted"}`}
                    />
                    {datedSelection.meta.manual ? <Row label="Added" value="by hand" /> : null}
                  </dl>
                  {estimatedFields(datedSelection.meta.schedule_basis).length > 0 ? (
                    <div className="mt-2 grid gap-1 border border-amber-500/50 bg-amber-50 p-2 dark:bg-amber-950/30">
                      <p className="text-caption text-foreground">
                        {datedSelection.meta.estimate_stale
                          ? "These dates were estimated by the model before the tactic or its design changed. Check them."
                          : "The model estimated these dates. They are not from a source or a person until you accept or edit them."}
                      </p>
                      {canReschedule && !viewingVersion ? (
                        <ActionDialog
                          endpoint="/api/plan"
                          payload={{ action: "accept_estimates", id: datedSelection.id }}
                          label="Accept estimate"
                          title={`Accept the estimated dates for ${datedSelection.tactic_name}`}
                          description="The dates stay as they are and are marked as set by you."
                          confirmLabel="Accept"
                          identity={identity}
                        />
                      ) : null}
                    </div>
                  ) : null}
                  {(datedSelection.meta.proposed_dependencies ?? []).length > 0 ? (
                    <div className="mt-2 grid gap-1 border border-border p-2" data-testid="proposed-dependencies">
                      <p className="text-caption font-medium text-foreground">Proposed by the model — not yet a dependency</p>
                      <ul className="grid gap-1">
                        {datedSelection.meta.proposed_dependencies.map((proposal) => (
                          <li key={proposal.id} className="grid gap-1 text-caption text-muted-foreground">
                            <span>
                              Waits on <span className="text-foreground">{nameOf.get(proposal.id) ?? proposal.id}</span>: {proposal.reason}
                            </span>
                            {canReschedule && !viewingVersion ? (
                              <span className="flex flex-wrap gap-1">
                                {(["accept", "reject"] as const).map((decision) => (
                                  <ActionDialog
                                    key={decision}
                                    endpoint="/api/plan"
                                    payload={{ action: "review_dependency", id: datedSelection.id, upstream_id: proposal.id, decision }}
                                    label={decision === "accept" ? "Accept" : "Reject"}
                                    title={`${decision === "accept" ? "Accept" : "Reject"}: ${datedSelection.tactic_name} waits on ${nameOf.get(proposal.id) ?? proposal.id}`}
                                    description={
                                      decision === "accept"
                                        ? "It then gates this activity's start, and a rebuild keeps it."
                                        : "It is not proposed again for this activity."
                                    }
                                    confirmLabel={decision === "accept" ? "Accept" : "Reject"}
                                    identity={identity}
                                  />
                                ))}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {selectedConflicts.length > 0 ? (
                    <div role="alert" className="mt-2 grid gap-1 border border-destructive/50 bg-destructive/10 p-2">
                      <p className="flex items-center gap-1 text-caption font-medium text-destructive">
                        <AlertTriangle className="size-3.5" /> Broken dependency
                      </p>
                      <ConflictList conflicts={selectedConflicts} />
                    </div>
                  ) : null}
                  {datedSelection.meta.dependency_note ? (
                    <p className="mt-1 text-caption text-[var(--opportunity)]">{datedSelection.meta.dependency_note}</p>
                  ) : null}
                  {datedSelection.meta.schedule_rationale ? (
                    <p className="mt-1 text-caption text-muted-foreground">
                      Why these dates ({datedSelection.meta.rationale_locked ? "written by hand" : "model or design"}):{" "}
                      {datedSelection.meta.schedule_rationale}
                    </p>
                  ) : null}
                </section>

                ) : <p className="text-callout text-muted-foreground">Unscheduled. {pendingReason(pendingSelection!.reason, ai)}</p>}

                <section>
                  <h3 className="text-callout font-medium text-foreground">Design</h3>
                  <AcceptedIdeationContext contexts={acceptedContexts} tacticId={selected.tactic_id} expansionId={selected.expansion_id} />
                  <dl className="mt-1 grid gap-1 text-callout text-muted-foreground">
                    <Row label="Evidence question" value={selected.meta.evidence_question} />
                    <Row label="Population" value={selected.meta.population} />
                    {selected.expansion_scope ? <>
                      <Row label="Analysis" value={selected.expansion_scope.analysis} />
                      <Row label="Data cut" value={selected.expansion_scope.data_cut} />
                      <Row label="Geography" value={selected.expansion_scope.geography} />
                      <Row label="Feasibility risks" value={selected.expansion_scope.feasibility_risks} />
                    </> : null}
                    <Row label="Comparator" value={selected.meta.comparator} />
                    <Row label="Outcomes" value={selected.meta.outcomes} />
                    <Row label="Data source" value={selected.meta.data_source} />
                    <Row label="Design" value={selected.meta.study_design} />
                    <Row label="Budget" value={selected.meta.budget || "—"} />
                    <Row label="Owner" value={`${selected.meta.owner} · ${FUNCTION_LABELS[selected.meta.function as ActorFunction] ?? selected.meta.function}`} />
                  </dl>
                  <p className="mt-2 text-caption text-muted-foreground">
                    {TACTIC_STATUS_HELPERS[selected.tactic_status as TacticStatus]}
                  </p>
                </section>

                {selected.meta.priority_rationale ? (
                  <section>
                    <h3 className="text-callout font-medium text-foreground">Why this priority</h3>
                    <p className="mt-1 text-callout text-muted-foreground">
                      “{selected.meta.priority_rationale}”
                    </p>
                  </section>
                ) : null}

                {canReschedule ? (
                  <div className="flex flex-wrap gap-2">
                    {datedSelection ? <>
                      <Button size="sm" onClick={() => setEditingId(selected.id)}>Edit</Button>
                      <DependencyDialog activity={datedSelection} activities={model.activities} identity={identity} />
                    </> : <ManualDatesDialog identity={identity} tacticId={selected.tactic_id} expansionId={selected.expansion_id} label="Set dates" title={`Set dates for ${selected.tactic_name}`} /> }
                    <ActionDialog
                      endpoint="/api/plan"
                      payload={{ action: "remove_activity", id: selected.id }}
                      label="Remove from timeline"
                      title={`Remove ${selected.tactic_name} from the timeline`}
                      description="It stays off on every rebuild until someone adds it back. The tactic itself is not changed."
                      confirmLabel="Remove"
                      identity={identity}
                    />
                  </div>
                ) : null}
              </div>
              )}
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}

const BASIS_LABELS: Record<ScheduleSource, string> = {
  human: "set by hand",
  // Saved before the source of a date was recorded: never presented as a fact.
  saved: "unknown source",
  tactic: "from the tactic",
  design: "from the study design",
  model: "model estimate",
};

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[104px_minmax(0,1fr)] gap-2">
      <dt className="text-muted-foreground/80">{label}</dt>
      <dd className="min-w-0 text-foreground">{value}</dd>
    </div>
  );
}

function EmptyTimeline({
  identity,
  unscheduled,
  ai,
  canRun,
  demoAnchor,
}: {
  identity: ActionIdentity;
  unscheduled: TimelineModel["unscheduled"];
  ai: boolean;
  canRun: boolean;
  demoAnchor?: string;
}) {
  return (
    <section className="border border-border bg-card p-4 rounded-lg">
      <h2 className="text-callout font-semibold text-foreground">No activities to plot yet</h2>
      <p className="mt-1 text-callout text-muted-foreground">
        {ai
          ? "The timeline is built from validated state: gaps mapped to tactics, with priority bands. Upload sources, confirm evidence assessments and review tactic mappings in Evidence Inventory, then validate priorities in the Prioritization Matrix before building the Gantt Timeline."
          : "The timeline is built from validated state: gaps mapped to tactics, with validated priority bands. Add gaps and tactics by hand, review their mappings in Evidence Inventory, validate priorities in the Prioritization Matrix, then lay out dates here or add an activity by hand."}
      </p>
      {unscheduled.length > 0 ? (
        <p className="mt-2 text-callout text-muted-foreground">
          {unscheduled.length === 1 ? "1 open gap has" : `${unscheduled.length} open gaps have`} no tactic yet, so there is nothing to schedule for{" "}
          {unscheduled.length === 1 ? "it" : "them"}.
        </p>
      ) : null}
      {canRun ? (
        <div className="mt-3">
          <AnchoredLayoutButton label={layoutLabel(ai, true)} identity={identity} demoAnchor={demoAnchor} />
        </div>
      ) : null}
    </section>
  );
}
