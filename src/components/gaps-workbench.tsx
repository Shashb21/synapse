"use client";

import { Fragment, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import styles from "./gaps-workbench.module.css";
import { NewSourceNote } from "@/components/gap-suggestions";
import { GapBadge } from "@/components/iegp-badges";
import { LockForm } from "@/components/lock-form";
import { GapFormFields } from "@/components/gap-form-fields";
import { SettingChips } from "@/components/gap-settings-editor";
import { compareGapNumbers, gapNumberLabel } from "@/lib/iegp/gap-number";
import { GapSuggestions, NewSourcePill } from "@/components/gap-suggestions";
import { InventoryReadiness } from "@/components/inventory-readiness";
import type { GapSuggestionCard } from "@/lib/iegp/gap-suggestion-cards";

const STATUS_BAND: Record<string, string> = {
  validated_open: "border-l-rose-500",
  validated_partial: "border-l-amber-500",
  validated_addressed: "border-l-emerald-500",
};
import { customTypesInUse } from "@/lib/iegp/custom-tactic-type";
import {
  GAPS_TACTIC_HELPER,
  RecordMissedFields,
} from "@/components/gap-tactic-actions";
import {
  DOMAIN_LABELS,
  GAP_STATUS_LABELS,
} from "@/lib/iegp/enums";
import {
  filterReviewGapCards,
  reviewGapFilterCounts,
  reviewGapTasks,
  sortReviewGapCards,
  type ReviewGapCard,
  type ReviewGapFilter,
  type TacticLibraryItem,
} from "@/lib/iegp/engine";
import { Button } from "@/components/ui/button";
import { AddTacticsButton } from "@/components/plan-cards";
import { cn } from "@/lib/utils";
import { useAiEnabled } from "@/components/platform/ai-status";
import { GapRecordLink } from "@/components/gap-panel";

const FILTER_CHIPS: { id: ReviewGapFilter; label: string }[] = [
  { id: "all", label: "All evidence statuses" },
  { id: "partial", label: "Partially Addressed" },
  { id: "open", label: "Open" },
  { id: "addressed", label: "Addressed" },
];

const REVIEW_REASONS: Record<string, string> = {
  "Resolve partial gap": "Coverage is partial; split or rewrite this gap to resolve it.",
  "Review tactic mappings": "Tactic mappings need review to check this gap’s coverage.",
  "Review new source": "New source evidence needs review against this gap.",
  "Confirm status": "The evidence status assessment needs human confirmation.",
};

/** Translate the legacy task identifier without changing engine or focus contracts. */
function reviewTaskLabel(task: string): string {
  return task === "Confirm status" ? "Confirm evidence assessment" : task;
}

function CreateOpenGap() {
  return (
    <LockForm
      label="Add open gap"
      action="create_gap"
      confirmLabel="Add open gap"
      size="lg"
      description="A gap no tactic answers yet. Everything here can be changed later on the gap."
    >
      <GapFormFields />
    </LockForm>
  );
}

function CreateAddressedGap({ tactics }: { tactics: TacticLibraryItem[] }) {
  return (
    <LockForm
      label="Add addressed gap"
      action="create_addressed_gap"
      note={{ label: "Reason (required)", required: true }}
      confirmLabel="Add addressed gap"
      size="lg"
      description="A gap an existing study already answers. Name the study below."
    >
      <GapFormFields />
      <label className="grid gap-1 text-callout text-muted-foreground">
        Accompanying library tactic
        <select name="tactic_id" className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm">
          <option value="">Record a missed tactic below</option>
          {tactics.map((tactic) => (
            <option key={tactic.id} value={tactic.id}>
              {tactic.name}
            </option>
          ))}
        </select>
      </label>
      <p className="text-caption text-muted-foreground">
        Pick a library tactic, or record a missed real study (completed, ongoing, or planned). At least
        one is required. Do not invent proposed tactics here.
      </p>
      <RecordMissedFields prefix />
    </LockForm>
  );
}

/** Focus the outstanding inventory review without duplicating the shared gap record. */
function InventoryReviewTasks({ card, focusTask }: {
  card: ReviewGapCard;
  focusTask: { label: string; sequence: number };
}) {
  const paneRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const target = Array.from(paneRef.current?.querySelectorAll<HTMLElement>("[data-review-task]") ?? [])
      .find(element => element.dataset.reviewTask === focusTask.label);
    (target?.querySelector<HTMLElement>("button, a") ?? target)?.focus();
  }, [focusTask]);
  const tasks = reviewGapTasks(card);
  const isPartial = card.gap_status === "validated_partial";
  return <section ref={paneRef} aria-label="Outstanding gap review">
      {tasks.includes("Review tactic mappings") ? <div className="mt-4" data-review-task="Review tactic mappings" tabIndex={-1}>
        <p className="text-callout text-muted-foreground">Review tactic mappings: check this gap’s coverage and confirm or edit each flagged mapping.</p>
        <Link href={`/gaps/${card.gap_id}#mapped-tactics`} className="text-callout text-foreground underline">Review coverage on gap page</Link>
      </div> : null}
      {tasks.length > 1 ? <p className="mt-3 text-callout text-muted-foreground">Additional tasks ({tasks.length - 1}): {tasks.slice(1).map(reviewTaskLabel).join(" · ")}</p> : null}
      {card.new_source ? <div data-review-task="Review new source"><NewSourceNote gapId={card.gap_id} newSource={card.new_source} /></div> : null}
      {/* Hero action first: Resolve (Partial) or Confirm (everything else still unconfirmed) stand apart from the secondary actions below. */}
      <div className="mt-4 flex flex-wrap items-center gap-2" data-review-task={isPartial ? "Resolve partial gap" : "Confirm status"}>
        {isPartial ? (
          <Link href={`/gaps/${card.gap_id}#gap-coverage-actions`} className="underline">Resolve — split or rewrite</Link>
        ) : !card.human_validated ? (
          <LockForm
            label="Confirm evidence assessment"
            action="validate_gap"
            extra={{ gap_id: card.gap_id }}
            note={{ label: "Reason (required)", required: true }}
            confirmLabel="Confirm evidence assessment"
            description={`Confirm the ${GAP_STATUS_LABELS[card.gap_status]} evidence assessment with your reason. This does not validate priority.`}
            variant="default"
          />
        ) : null}
      </div>
  </section>;
}

export type GapPriority = { band: "high" | "medium" | "low" | "defer"; validated: boolean };

type SortKey = "id" | "name" | "domain" | "status" | "priority" | "tactics";

const PRIORITY_ORDER: Record<string, number> = { high: 0, medium: 1, low: 2, defer: 3 };
const PRIORITY_LABELS: Record<GapPriority["band"], string> = { high: "High", medium: "Medium", low: "Low", defer: "Defer" };

function PriorityChip({ priority }: { priority?: GapPriority }) {
  if (!priority) return <span className="text-caption text-muted-foreground">—</span>;
  const tone =
    priority.band === "high"
      ? "border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300"
      : priority.band === "medium"
        ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
        : priority.band === "low"
          ? "border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300"
          : "border-stone-200 bg-stone-100 text-stone-600 dark:border-stone-500/30 dark:bg-stone-500/10 dark:text-stone-300";
  return (
    <span
      className={cn("inline-flex items-center rounded border px-1.5 py-0.5 text-[10.5px] font-medium", tone)}
      title={priority.validated ? "Validated on the Prioritization Matrix" : "Draft — not validated yet"}
    >
      {PRIORITY_LABELS[priority.band]}
      {priority.validated ? null : <span className="ml-1 font-normal opacity-70">draft</span>}
    </span>
  );
}

function SortHeader({
  label,
  column,
  sort,
  onSort,
  className,
}: {
  label: string;
  column: SortKey;
  sort: { key: SortKey; dir: "asc" | "desc" } | null;
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = sort?.key === column;
  return (
    <th
      scope="col"
      aria-sort={active ? (sort!.dir === "asc" ? "ascending" : "descending") : "none"}
      className={cn("px-3 py-2 text-left font-semibold", className)}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        aria-label={`Sort by ${label}`}
        className="inline-flex items-center gap-1 text-caption uppercase tracking-[0.08em] text-muted-foreground hover:text-foreground"
      >
        {label}
        <span aria-hidden className={cn("text-[9px]", active ? "text-foreground" : "opacity-40")}>
          {active && sort!.dir === "desc" ? "▼" : "▲"}
        </span>
      </button>
    </th>
  );
}

const selectClass =
  "h-8 rounded-md border border-input bg-card px-2 text-[11.5px] text-foreground focus-visible:outline-2 focus-visible:outline-ring";

/**
 * Evidence Inventory (KAN-8, the owner's Figma design): a Jira-style list of every
 * gap. Search and filters narrow it, column headers sort it, and each gap opens in the shared detail panel.
 */
export function GapsWorkbench({
  cards,
  availableTactics,
  readyForPrioritize,
  readiness,
  initialFilter,
  initialAttention = false,
  settingOptions = [],
  priorities = {},
  suggestions = [],
}: {
  cards: ReviewGapCard[];
  availableTactics: TacticLibraryItem[];
  readyForPrioritize: boolean;
  readiness?: Parameters<typeof InventoryReadiness>[0]["readiness"];
  initialFilter?: ReviewGapFilter;
  initialAttention?: boolean;
  settingOptions?: string[];
  /** Each gap's band on the Prioritization Matrix, when it has one. */
  priorities?: Record<string, GapPriority>;
  /** Overlaps waiting on a person: merge, split or reject (KAN-75). */
  suggestions?: GapSuggestionCard[];
}) {
  const [filter, setFilterState] = useState<ReviewGapFilter>(initialFilter === "needs_attention" ? "all" : initialFilter ?? "all");
  const [attention, setAttention] = useState(initialAttention || initialFilter === "needs_attention");
  const [seenAttention, setSeenAttention] = useState(initialAttention);
  if (seenAttention !== initialAttention) {
    setSeenAttention(initialAttention);
    setAttention(initialAttention);
  }
  // A link to another `gap_filter` (the readiness strip) keeps this component mounted:
  // follow the URL when it changes (KAN-18).
  const [seenFilter, setSeenFilter] = useState(initialFilter);
  if (seenFilter !== initialFilter) {
    setSeenFilter(initialFilter);
    setFilterState(initialFilter === "needs_attention" ? "all" : initialFilter ?? "all");
    setAttention(initialAttention || initialFilter === "needs_attention");
  }
  // A chip writes its filter into the URL, so a reload or a shared link keeps it.
  const setFilter = (next: ReviewGapFilter, nextAttention = attention) => {
    setAttention(nextAttention);
    setFilterState(next);
    try {
      const url = new URL(window.location.href);
      if (next === "all") url.searchParams.delete("gap_filter");
      else url.searchParams.set("gap_filter", next);
      if (nextAttention) url.searchParams.set("gap_attention", "needs_attention");
      else url.searchParams.delete("gap_attention");
      window.history.replaceState(window.history.state, "", url);
    } catch {
      // No URL to update (tests, sandboxed frames): the chip still filters.
    }
  };
  const [query, setQuery] = useState("");
  const [domain, setDomain] = useState("");
  const [setting, setSetting] = useState("");
  const [priority, setPriority] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" } | null>(null);
  const ai = useAiEnabled("ingestion");
  const counts = reviewGapFilterCounts(cards);
  const domains = useMemo(() => [...new Set(cards.map((card) => card.domain))].sort(), [cards]);
  const settings = useMemo(
    () => [...new Set([...settingOptions, ...cards.flatMap((card) => card.settings)])].sort(),
    [cards, settingOptions],
  );
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = sortReviewGapCards(filterReviewGapCards(attention ? filterReviewGapCards(cards, "needs_attention") : cards, filter)).filter((card) => {
      if (q && ![card.gap_id, gapNumberLabel(card.number), card.gap_name, card.statement, DOMAIN_LABELS[card.domain]].some((v) => v.toLowerCase().includes(q))) {
        return false;
      }
      if (domain && card.domain !== domain) return false;
      if (setting && !card.settings.includes(setting)) return false;
      const band: string = priorities[card.gap_id]?.band ?? "";
      if (priority === "none" ? band !== "" : priority && band !== priority) return false;
      return true;
    });
    if (!sort) return rows;
    if (sort.key === "id") return [...rows].sort((a, b) => compareGapNumbers(a, b, sort.dir));
    const sortKey = sort.key;
    const value = (card: ReviewGapCard): string | number => {
      switch (sortKey) {
        case "name":
          return card.gap_name.toLowerCase();
        case "domain":
          return DOMAIN_LABELS[card.domain];
        case "status":
          return GAP_STATUS_LABELS[card.gap_status];
        case "priority":
          return PRIORITY_ORDER[priorities[card.gap_id]?.band ?? ""] ?? 9;
        case "tactics":
          return card.tactics.length;
      }
    };
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
    });
  }, [cards, filter, attention, query, domain, setting, priority, sort, priorities]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [focusTask, setFocusTask] = useState<{ label: string; sequence: number } | null>(null);
  const secondaryFilters = [
    domain ? DOMAIN_LABELS[domain as ReviewGapCard["domain"]] : "",
    priority ? (priority === "none" ? "Not prioritized" : PRIORITY_LABELS[priority as GapPriority["band"]]) : "",
    setting,
    filter === "all" ? "" : FILTER_CHIPS.find(chip => chip.id === filter)?.label ?? "Unconfirmed or partial",
  ].filter(Boolean);

  function resetFilters() {
    setFilter("all", false);
    setQuery("");
    setDomain("");
    setSetting("");
    setPriority("");
  }

  function onSort(key: SortKey) {
    setSort((current) => (current?.key === key ? { key, dir: current.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  }

  return (
    <div className="grid gap-4">
      {suggestions.length === 0 ? <p className="text-caption text-muted-foreground">Pending source suggestions: 0</p> : null}
      <GapSuggestions suggestions={suggestions} />
      {cards.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border bg-card px-4 py-6 text-center text-callout text-muted-foreground">
          {ai
            ? "No gaps yet. Ingest a source on Upload, or add an Open or Addressed gap here."
            : "No gaps yet. Add an Open or Addressed gap here."}
        </p>
      ) : (
        <>
          <div className="grid gap-2 rounded-lg border border-border bg-card p-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search gaps…"
                aria-label="Search gaps"
                className="h-8 w-56 rounded-md border border-input bg-muted/50 px-2.5 text-[11.5px] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
              />
              <span className="ml-auto text-caption text-muted-foreground" aria-live="polite">
                Showing {visible.length} of {cards.length} gaps · counts below cover all gaps
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Review state">
              <Button type="button" size="sm" variant={!attention ? "default" : "outline"} aria-pressed={!attention} onClick={() => setFilter(filter, false)}>All gaps ({counts.all})</Button>
              <Button type="button" size="sm" variant={attention ? "default" : "outline"} aria-pressed={attention} onClick={() => setFilter(filter, !attention)}>Needs attention ({counts.needs_attention})</Button>
              <Button type="button" size="sm" variant="ghost" onClick={resetFilters}>Reset filters</Button>
            </div>
            <details data-inventory-filters className="text-callout">
              <summary className="w-fit cursor-pointer rounded-sm px-1 py-1 font-medium focus-visible:outline-2 focus-visible:outline-ring">Filters ({secondaryFilters.length})</summary>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select aria-label="Filter by domain" value={domain} onChange={(e) => setDomain(e.target.value)} className={selectClass}>
                  <option value="">Domain</option>
                  {domains.map((d) => (
                    <option key={d} value={d}>
                      {DOMAIN_LABELS[d]}
                    </option>
                  ))}
                </select>
                <select aria-label="Filter by priority" value={priority} onChange={(e) => setPriority(e.target.value)} className={selectClass}>
                  <option value="">Priority</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                  <option value="defer">Defer</option>
                  <option value="none">Not prioritized</option>
                </select>
                <select aria-label="Filter by setting" value={setting} onChange={(e) => setSetting(e.target.value)} className={selectClass}>
                  <option value="">Setting</option>
                  {settings.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Evidence status">
                {filter === "needs_validation" ? <span className="text-caption">Legacy filter: unconfirmed or partial</span> : null}
                {FILTER_CHIPS.map((chip) => (
                  <Button
                    key={chip.id}
                    type="button"
                    size="sm"
                    variant={filter === chip.id ? "default" : "outline"}
                    aria-pressed={filter === chip.id}
                    onClick={() => setFilter(chip.id)}
                  >
                    {chip.label} ({counts[chip.id]})
                  </Button>
                ))}
              </div>
            </details>
            {secondaryFilters.length ? <div className="flex flex-wrap items-center gap-2 text-callout" aria-label="Active secondary filters">
              <span>Active filters: {secondaryFilters.join(" · ")}</span>
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                setDomain("");
                setPriority("");
                setSetting("");
                setFilter("all");
              }}>Clear secondary filters</Button>
            </div> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2 md:hidden">
            <label className="flex items-center gap-2 text-callout">Sort
              <select aria-label="Sort gaps" className="min-h-10 rounded-md border border-input bg-background px-2" value={sort?.key ?? ""} onChange={(event) => setSort(event.target.value ? { key: event.target.value as SortKey, dir: sort?.dir ?? "asc" } : null)}>
                <option value="">Review order</option>
                <option value="id">ID</option><option value="name">Gap</option><option value="domain">Domain</option><option value="status">Evidence status</option><option value="priority">Priority</option><option value="tactics">Tactics</option>
              </select>
            </label>
            <Button variant="outline" size="sm" disabled={!sort} aria-label="Reverse gap sort direction" onClick={() => setSort(current => current ? {...current, dir: current.dir === "asc" ? "desc" : "asc"} : null)}>{sort?.dir === "desc" ? "Descending" : "Ascending"}</Button>
          </div>
          <div className="min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
            <table className={cn(styles.inventory, "w-full md:min-w-[820px] border-collapse text-callout")} data-testid="evidence-inventory">
              <thead className="border-b border-border bg-muted/60">
                <tr>
                  <SortHeader label="ID" column="id" sort={sort} onSort={onSort} className="w-[132px]" />
                  <SortHeader label="Gap" column="name" sort={sort} onSort={onSort} />
                  <SortHeader label="Domain" column="domain" sort={sort} onSort={onSort} className="w-[150px]" />
                  <SortHeader label="Evidence status" column="status" sort={sort} onSort={onSort} className="w-[160px]" />
                  <th scope="col" className="px-3 py-2 text-left text-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground">Review state and next action</th>
                  <SortHeader label="Priority" column="priority" sort={sort} onSort={onSort} className="w-[110px]" />
                  <th scope="col" className="w-[130px] px-3 py-2 text-left text-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                    Setting
                  </th>
                  <SortHeader label="Tactics" column="tactics" sort={sort} onSort={onSort} className="w-[84px]" />
                </tr>
              </thead>
              <tbody>
                {visible.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-callout text-muted-foreground">
                      No gaps match these filters.
                    </td>
                  </tr>
                ) : null}
                {visible.map((card) => {
                  const tasks = reviewGapTasks(card);
                  const open = openId === card.gap_id;
                  return (
                    <Fragment key={card.gap_id}>
                    <tr
                        data-gap-id={card.gap_id}
                        className={cn(
                          "border-b border-border/70 transition-colors",
                          "hover:bg-muted/50",
                        )}
                      >
                        {/* Every row carries its status colour (KAN-56): open, partial or addressed. */}
                        <td
                          className={cn("border-l-[3px] px-3 py-2 align-top font-mono text-caption text-primary", STATUS_BAND[card.gap_status] ?? "border-l-border")}
                          title={card.gap_id}
                        >
                          {gapNumberLabel(card.number)}
                        </td>
                        <td className="px-3 py-2 align-top">
                          <GapRecordLink
                            gapId={card.gap_id}
                            data-testid="gap-row-toggle"
                            className="flex w-full items-start gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <span aria-hidden className="mt-0.5 text-caption text-muted-foreground">▸</span>
                            <span className="min-w-0">
                              <span className="block md:min-w-[16rem] break-words text-sm font-semibold leading-snug text-foreground">{card.gap_name}</span>
                              {card.new_source ? <NewSourcePill /> : null}
                            </span>
                          </GapRecordLink>
                          {suggestions.some((suggestion) => suggestion.gap_id === card.gap_id) ? (
                            <button type="button" className="mt-1 text-caption text-primary underline focus-visible:outline-2 focus-visible:outline-ring" onClick={() => {
                              const panel = document.getElementById("source-suggestions") as HTMLDetailsElement | null;
                              const suggestion = suggestions.find((item) => item.gap_id === card.gap_id);
                              if (panel && suggestion) {
                                panel.open = true;
                                document.getElementById(`source-suggestion-${suggestion.id}`)?.focus();
                              }
                            }}>Source suggestions ({suggestions.filter((suggestion) => suggestion.gap_id === card.gap_id).length})</button>
                          ) : null}
                        </td>
                        <td data-label="Domain" className="px-3 py-2 align-top text-caption text-muted-foreground">{DOMAIN_LABELS[card.domain]}</td>
                        <td className="px-3 py-2 align-top">
                          <span className="mb-1 block text-caption text-muted-foreground md:hidden">Evidence status</span><GapBadge status={card.gap_status} />
                        </td>
                        <td className="px-3 py-2 align-top text-caption">
                          <span className="block text-muted-foreground">{card.human_validated ? "Assessment confirmed" : "Assessment unconfirmed"}</span>
                          <div data-next-action>
                            {tasks[0] ? <>
                              <p className="mb-2 mt-1 text-callout text-foreground">{REVIEW_REASONS[tasks[0]]}</p>
                              <Button type="button" size="sm" variant="default" className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left" aria-expanded={open} onClick={(event) => {
                                if (open) {
                                  setOpenId(null);
                                  event.currentTarget.focus();
                                  return;
                                }
                                setOpenId(card.gap_id);
                                setFocusTask((previous) => ({ label: tasks[0], sequence: (previous?.sequence ?? 0) + 1 }));
                              }}>{reviewTaskLabel(tasks[0])}</Button>
                              {tasks.length > 1 ? <span className="mt-1 block text-caption text-muted-foreground">Additional tasks ({tasks.length - 1}): {tasks.slice(1).map(reviewTaskLabel).join(" · ")}</span> : null}
                            </> : <span className="text-caption text-muted-foreground">No outstanding review</span>}
                          </div>
                        </td>
                        <td className="px-3 py-2 align-top">
                          <span className="mb-1 block text-caption text-muted-foreground md:hidden">Priority</span><PriorityChip priority={priorities[card.gap_id]} />
                        </td>
                        <td className="px-3 py-2 align-top">
                          <span className="mb-1 block text-caption text-muted-foreground md:hidden">Setting</span>{card.settings.length ? <SettingChips settings={card.settings} /> : <span className="text-caption text-muted-foreground">—</span>}
                        </td>
                        <td className="px-3 py-2 align-top text-caption text-muted-foreground">
                          <span className="mb-1 block text-caption text-muted-foreground md:hidden">Tactics</span>{card.tactics.length}
                          {card.needs_review ? <span className="ml-1 text-amber-700 dark:text-amber-300">· review</span> : null}
                        </td>
                      </tr>
                      {open && focusTask ? <tr><td colSpan={8} className="bg-muted/30 px-3 py-3">
                        <InventoryReviewTasks card={card} focusTask={focusTask} />
                      </td></tr> : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <CreateOpenGap />
        <CreateAddressedGap tactics={availableTactics} />
        <AddTacticsButton variant="outline" inUse={customTypesInUse(availableTactics)} />
      </div>
      <p className="-mt-2 text-caption text-muted-foreground">{GAPS_TACTIC_HELPER}</p>
      <InventoryReadiness cards={cards} readyForPrioritize={readyForPrioritize} readiness={readiness} />
      <div className="rounded-lg border border-border bg-card p-4">
        {readyForPrioritize ? (
          <>
            <h2 className="text-body font-semibold">Continue to prioritize</h2>
            <p className="mt-1 mb-3 text-callout text-muted-foreground">
              Every live gap has a confirmed evidence assessment. Check outstanding review work above. Open gaps go to the Prioritization Matrix, then Tactic Ideation.
            </p>
            <LockForm
              label="Continue to prioritize"
              action="complete_wizard"
              confirmLabel="Go to prioritize"
              href="/?place=plan"
            />
          </>
        ) : cards.length === 0 && !readiness?.liveCount ? (
          // No gaps: there is nothing to confirm yet, so name the first step, not "0 unconfirmed" (KAN-68).
          <>
            <h2 className="text-body font-semibold">Add gaps first</h2>
            <p className="mt-1 text-callout text-muted-foreground">
              There are no gaps yet. Add them{ai ? " from an uploaded source or" : ""} by hand, confirm each one here,
              then continue to prioritize.
            </p>
          </>
        ) : (
          <>
            <h2 className="text-body font-semibold">Review outstanding gap assessments</h2>
            <p className="mt-1 text-callout text-muted-foreground">
              You can view saved placements in the Prioritization Matrix. Resolve the blockers above before scoring, placing or validating gaps.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
