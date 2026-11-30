"use client";

import type { JudgementReference } from "@/lib/iegp/judgement-references";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Loader2 } from "lucide-react";
import { ActionDialog, type ActionIdentity } from "@/components/platform/action-dialog";
import { usePageRefresh } from "@/components/platform/use-page-refresh";
import { priorityNextAction, type PriorityObjective } from "@/components/prioritize/priority-context";
import { BAND_LABELS, BAND_TOKENS, BANDS, QUADRANT_NAMES, type Band } from "@/components/matrix/bands";
import { cn } from "@/lib/utils";
import { useAiEnabled } from "@/components/platform/ai-status";
import {
  favourability,
  favourableLabel,
  quadrantBand,
  scoreFromFavourability,
  unfavourableLabel,
  type PriorityAxis,
} from "@/modules/stages/s8-prioritization/axis-math";
import { GapPanel } from "@/components/gap-panel";
import { postJson } from "@/lib/post-json";
import { isPresenting } from "@/lib/room/presenting";

export type PrioritizeGap = {
  gap_id: string;
  run_id?: string | null;
  version?: string | null;
  context_version?: string | null;
  gap_name: string;
  statement: string;
  objective?: PriorityObjective | null;
  domain_label: string;
  settings: string[];
  tactic_count: number;
  /** Raw axis scores keyed by axis id; missing until S8 places the gap. */
  axis_scores: Record<string, number> | null;
  band: Band | null;
  validated: boolean;
  needs_review?: boolean;
  review_reason?: string | null;
  suggested_band: Band | null;
  suggested_rationale: string | null;
  suggested_references?: JudgementReference[];
  support_status?: "supported" | "unsupported";
  /** Axis ids a person set; a model re-run keeps their scores. */
  human_axes?: string[];
  /** The band is a person's; a model re-run keeps it. */
  human_band?: boolean;
  rationale: string | null;
  actor_name: string | null;
  at: string | null;
};

type Point = { x: number; y: number };

/** Optional quadrant guidance shared by the first axis choice and the active matrix. */
function MatrixPlacementHelp() {
  return (
    <details className="mt-2 min-w-0 text-sm text-muted-foreground">
      <summary className="w-fit max-w-full cursor-pointer break-words rounded-sm text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">How matrix placement works</summary>
      <p className="mt-2 max-w-2xl break-words leading-5">Changing axes changes the plotted view. Top-right is Prioritize (High), top-left Plan (Medium), bottom-right Monitor (Low) and bottom-left Defer. The quadrant only suggests a priority: you validate it with a rationale.</p>
    </details>
  );
}

/** Favourable-scale point (100 = priority end) → CSS offsets: the priority corner is top-right, as in the design. */
function toOffsets(point: Point) {
  return { left: point.x, top: 100 - point.y };
}

function pointOf(gap: PrioritizeGap, xAxis: PriorityAxis, yAxis: PriorityAxis): Point | null {
  const x = gap.axis_scores?.[xAxis.id];
  const y = gap.axis_scores?.[yAxis.id];
  if (typeof x !== "number" || typeof y !== "number") return null;
  return { x: favourability(xAxis, x), y: favourability(yAxis, y) };
}

function bandAt(point: Point, xAxis: PriorityAxis, yAxis: PriorityAxis): Band {
  return quadrantBand({
    xAxis,
    yAxis,
    scores: {
      [xAxis.id]: scoreFromFavourability(xAxis, point.x),
      [yAxis.id]: scoreFromFavourability(yAxis, point.y),
    },
  });
}

async function runPrioritization(args: {
  identity: ActionIdentity;
  gapIds: string[];
  xAxis: string;
  yAxis: string;
  setting: string;
  onlyMissing: boolean;
}): Promise<{ ok: boolean; error?: string; summary?: string; replayed?: boolean }> {
  const res = await postJson<{ summary?: string; execution_source?: "demo_replay" }>("/api/modules", {
      stage: "S8",
      input: {
        gap_ids: args.gapIds,
        x_axis: args.xAxis,
        y_axis: args.yAxis,
        setting: args.setting === "all" ? undefined : args.setting,
        only_missing: args.onlyMissing,
      },
      actor_name: args.identity.actor_name,
      actor_function: args.identity.actor_function,
    });
  const { json } = res;
  return res.ok
    ? { ok: true, summary: json.summary, replayed: json.execution_source === "demo_replay" }
    : { ok: false, error: json.error ?? "Prioritization failed" };
}

function priorityRunSummary(result: { summary?: string; replayed?: boolean }) {
  if (result.replayed) return result.summary ? `${result.summary} · Recorded Velmara demo` : "Recorded Velmara demo";
  return result.summary;
}

async function saveAxes(scope: string, xAxis: string, yAxis: string): Promise<string | null> {
  const res = await postJson("/api/plan", { action: "save_scope_axes", scope, x_axis: xAxis, y_axis: yAxis });
  if (res.ok) return null;
  const json = res.json as { error?: string };
  return json.error ?? "Could not save the axes.";
}

function AxisSelect({
  label,
  value,
  onChange,
  axes,
  exclude,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  axes: PriorityAxis[];
  exclude: string;
}) {
  const selected = axes.find((axis) => axis.id === value);
  return (
    <label className="grid gap-1 text-callout text-muted-foreground">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm text-foreground"
      >
        <option value="" disabled>
          Choose an axis
        </option>
        {axes.map((axis) => (
          <option key={axis.id} value={axis.id} disabled={axis.id === exclude}>
            {axis.label}
          </option>
        ))}
      </select>
      {selected ? <span className="text-caption leading-4">{selected.description}</span> : null}
    </label>
  );
}

/**
 * Picks the two matrix axes for a scope, saves them, and asks S8 for a first
 * placement of every Open gap in the scope.
 */
export function AxisChooser({
  scope,
  scopeLabel,
  axes,
  initialX = "",
  initialY = "",
  gapIds,
  identity,
  mayPrioritize,
  submitLabel,
  onCancel,
}: {
  scope: string;
  scopeLabel: string;
  axes: PriorityAxis[];
  initialX?: string;
  initialY?: string;
  gapIds: string[];
  identity: ActionIdentity;
  mayPrioritize: boolean;
  submitLabel: string;
  onCancel?: () => void;
}) {
  const { refresh } = usePageRefresh();
  const ai = useAiEnabled("prioritization");
  const [xAxis, setXAxis] = useState(initialX);
  const [yAxis, setYAxis] = useState(initialY);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!xAxis || !yAxis) {
      setError("Choose both axes.");
      return;
    }
    setPending(true);
    setError(null);
    const saveError = await saveAxes(scope, xAxis, yAxis);
    if (saveError) {
      setPending(false);
      setError(saveError);
      return;
    }
    // With AI off the axes are saved and every gap is placed by hand.
    if (ai && gapIds.length > 0) {
      const result = await runPrioritization({
        identity,
        gapIds,
        xAxis,
        yAxis,
        setting: scope,
        onlyMissing: true,
      });
      if (!result.ok) {
        setPending(false);
        setError(`Axes saved, but gap suggestions could not finish. Review the matrix and continue with manual placement. ${result.error ?? "Check current placements before running suggestions again."}`);
        refresh();
        return;
      }
    }
    // The chooser gives way to the matrix once the placements have arrived.
    refresh(() => {
      setPending(false);
      onCancel?.();
    });
  }

  const x = axes.find((axis) => axis.id === xAxis);
  const y = axes.find((axis) => axis.id === yAxis);

  return (
    <section className="grid gap-4 border border-border bg-card/40 p-4" aria-labelledby="axis-chooser">
      <div>
        <h2 id="axis-chooser" className="text-headline font-medium text-foreground">
          1. Choose axes for {scopeLabel}
        </h2>
        <p className="mt-1 max-w-2xl text-sm leading-5 text-muted-foreground">
          {ai
            ? "Pick the two axes for the matrix. The model places each Open gap as a first draft; you then drag gaps to change their priority and validate each one."
            : "Pick the two axes for the matrix. You place each Open gap yourself: type its scores or band, or drop it on the matrix, then validate it."} Saved priorities apply across all settings. Review placement, then validate priority with your reason.
        </p>
        <MatrixPlacementHelp />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <AxisSelect label="Vertical axis (Y)" value={yAxis} onChange={setYAxis} axes={axes} exclude={xAxis} />
        <AxisSelect label="Horizontal axis (X)" value={xAxis} onChange={setXAxis} axes={axes} exclude={yAxis} />
      </div>
      {x && y ? (
        <p className="text-caption leading-4 text-muted-foreground">
          Prioritize = <span className="text-foreground">{favourableLabel(y)}</span> and{" "}
          <span className="text-foreground">{favourableLabel(x)}</span>. Defer ={" "}
          {unfavourableLabel(y)} and {unfavourableLabel(x)}.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={pending || !mayPrioritize}
          onClick={() => void submit()}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-body font-medium text-primary-foreground disabled:opacity-50"
        >
          {pending ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
          {pending ? (ai ? "Placing gaps…" : "Saving axes…") : ai ? submitLabel : "Save axes"}
        </button>
        {onCancel ? (
          <button
            type="button"
            disabled={pending}
            onClick={onCancel}
            className="h-8 rounded-lg px-3 text-body text-muted-foreground hover:text-foreground"
          >
            Cancel
          </button>
        ) : null}
        {!mayPrioritize ? (
          <span className="text-caption text-muted-foreground">Priority editing is unavailable.</span>
        ) : (
          <span className="text-caption text-muted-foreground">
            {gapIds.length} Open gap{gapIds.length === 1 ? "" : "s"} in {scopeLabel}
          </span>
        )}
      </div>
    </section>
  );
}

function QuadrantBackdrop() {
  const cells: { band: Band; className: string }[] = [
    { band: "medium", className: "left-0 top-0" },
    { band: "high", className: "right-0 top-0" },
    { band: "defer", className: "left-0 bottom-0" },
    { band: "low", className: "right-0 bottom-0" },
  ];
  return (
    <>
      {cells.map((cell) => (
        <div
          key={cell.className}
          aria-hidden
          className={cn("pointer-events-none absolute h-1/2 w-1/2", cell.className)}
          style={{
            backgroundColor: `color-mix(in oklab, ${BAND_TOKENS[cell.band]} ${cell.band === "high" ? 11 : 6}%, transparent)`,
          }}
        >
          <span
            className={cn(
              "absolute text-caption font-medium uppercase tracking-wide",
              cell.className.includes("top") ? "top-1.5" : "bottom-1.5",
              cell.className.includes("left") ? "left-2" : "right-2",
            )}
            style={{ color: BAND_TOKENS[cell.band] }}
          >
            {QUADRANT_NAMES[cell.band]}
          </span>
        </div>
      ))}
      <div aria-hidden className="pointer-events-none absolute inset-y-0 left-1/2 border-l border-dashed border-border" />
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border" />
    </>
  );
}


/**
 * The Prioritize matrix. Gaps sit where their two axis scores put them; drag
 * one (or focus it and use the arrow keys) to move it. The quadrant it lands
 * in is its band — top-left High, bottom-right Low, the rest Medium.
 */
export function PrioritizeMatrix({
  scope,
  gaps,
  axes,
  xAxis,
  yAxis,
  identity,
  mayPrioritize,
  mayRevalidatePriority = false,
  tacticsUnlocked = false,
}: {
  scope: string;
  gaps: PrioritizeGap[];
  axes: PriorityAxis[];
  xAxis: PriorityAxis;
  yAxis: PriorityAxis;
  identity: ActionIdentity;
  mayPrioritize: boolean;
  mayRevalidatePriority?: boolean;
  tacticsUnlocked?: boolean;
}) {
  const { refresh } = usePageRefresh();
  const ai = useAiEnabled("prioritization");
  const plotRef = useRef<HTMLDivElement>(null);
  const matrixRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    gapId: string;
    startX: number;
    startY: number;
    moved: boolean;
    /** Dragged in from the "Not placed yet" list: a drop outside the matrix places nothing. */
    fromList: boolean;
  } | null>(null);
  const [pendingMove, setPendingMove] = useState<{ gapId: string; point: Point; version: string | null; contextVersion: string | null } | null>(null);
  const autoPlaced = useRef(false);
  const suppressGapClick = useRef(false);
  const gapTriggerRef = useRef<HTMLElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [positions, setPositions] = useState<Record<string, Point>>({});
  const [busy, setBusy] = useState<string | null>(null);
  // Errors interrupt as alerts; saved results use a polite live status.
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const showError = (text: string) => setMessage({ text, error: true });

  // Server data is the truth once it refreshes; drop local drag overrides then.
  const [seenGaps, setSeenGaps] = useState(gaps);
  if (seenGaps !== gaps) {
    setSeenGaps(gaps);
    setPositions({});
  }

  // A gap dropped on the matrix leaves this list at once, not after the refresh.
  const unplaced = gaps.filter((gap) => !positions[gap.gap_id] && !pointOf(gap, xAxis, yAxis));

  // Gaps new to this scope (or to these axes) get a first placement automatically.
  useEffect(() => {
    // With AI off nothing is placed for you: unplaced gaps wait for a person. A Room
    // slide shows the matrix; it never starts an S8 run of its own (KAN-18).
    if (!ai || autoPlaced.current || unplaced.length === 0 || !mayPrioritize || isPresenting()) return;
    autoPlaced.current = true;
    setBusy("Placing new gaps on the matrix…");
    void runPrioritization({
      identity,
      gapIds: unplaced.map((gap) => gap.gap_id),
      xAxis: xAxis.id,
      yAxis: yAxis.id,
      setting: scope,
      onlyMissing: true,
    }).then((result) => {
      // "Placing…" stays up until the placed gaps are on the matrix, not just saved.
      refresh(() => {
        setBusy(null);
        if (!result.ok) setMessage({ text: result.error ?? "Could not place the new gaps.", error: true });
        else if (result.replayed) setMessage({ text: priorityRunSummary(result)!, error: false });
      });
    });
  }, [ai, unplaced, mayPrioritize, identity, xAxis.id, yAxis.id, scope, refresh]);

  const view = gaps.map((gap) => {
    const point = positions[gap.gap_id] ?? pointOf(gap, xAxis, yAxis);
    const band = gap.band ?? gap.suggested_band;
    return { gap, point, band, validated: gap.validated };
  });
  const placed = view.filter((row) => row.point);
  const validatedCount = view.filter((row) => row.validated).length;
  // The design's priority chips: each counts its gaps and highlights them on the canvas.
  const [highlight, setHighlight] = useState<Band | null>(null);
  const bandCounts = Object.fromEntries(BANDS.map((b) => [b, view.filter((row) => row.band === b).length])) as Record<Band, number>;

  function pointFromEvent(event: PointerEvent): Point | null {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return null;
    const left = ((event.clientX - rect.left) / rect.width) * 100;
    const top = ((event.clientY - rect.top) / rect.height) * 100;
    return {
      x: Math.max(0, Math.min(100, left)),
      y: Math.max(0, Math.min(100, 100 - top)),
    };
  }

  function requestMove(gapId: string, point: Point) {
    const gap = gaps.find((candidate) => candidate.gap_id === gapId);
    if (!gap) return;
    const rounded = { x: Math.round(point.x), y: Math.round(point.y) };
    const saved = pointOf(gap, xAxis, yAxis);
    if (saved && Math.round(saved.x) === rounded.x && Math.round(saved.y) === rounded.y) {
      dropPosition(gapId);
      return;
    }
    setMessage(null);
    // Preview only. Nothing is sent on cancellation, navigation or pagehide.
    setPendingMove({ gapId, point: rounded, version: gap.version ?? null, contextVersion: gap.context_version ?? null });
  }

  function onPointerDown(event: PointerEvent<HTMLButtonElement>, gapId: string) {
    if (!mayPrioritize || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { gapId, startX: event.clientX, startY: event.clientY, moved: false, fromList: false };
  }

  /**
   * A drag from the "Not placed yet" list onto the matrix (owner feedback, KAN-52). The pointer
   * leaves the list, so it is followed on the window rather than captured by the list item.
   */
  function onListPointerDown(event: PointerEvent<HTMLButtonElement>, gapId: string) {
    if (!mayPrioritize || event.button !== 0) return;
    event.preventDefault(); // no text selection while dragging
    dragRef.current = { gapId, startX: event.clientX, startY: event.clientY, moved: false, fromList: true };
    const move = (e: globalThis.PointerEvent) => onPointerMove(e as unknown as PointerEvent<HTMLButtonElement>);
    const up = (e: globalThis.PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      onPointerUp(e as unknown as PointerEvent<HTMLButtonElement>);
    };
    const cancel = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      dragRef.current = null;
      dropPosition(gapId);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  }

  function overPlot(event: PointerEvent) {
    const rect = plotRef.current?.getBoundingClientRect();
    return Boolean(
      rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom,
    );
  }

  function dropPosition(gapId: string) {
    setPositions((current) => {
      const next = { ...current };
      delete next[gapId];
      return next;
    });
  }

  function onPointerMove(event: PointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    drag.moved = true;
    // From the list, the gap appears on the matrix only while the pointer is over it.
    if (drag.fromList && !overPlot(event)) {
      dropPosition(drag.gapId);
      return;
    }
    const point = pointFromEvent(event);
    if (point) setPositions((current) => ({ ...current, [drag.gapId]: point }));
  }

  function onPointerUp(event: PointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    if (!drag.moved) {
      return;
    }
    suppressGapClick.current = true;
    // Dropped back outside the matrix: nothing is placed and nothing is selected.
    if (drag.fromList && !overPlot(event)) {
      dropPosition(drag.gapId);
      return;
    }
    const point = pointFromEvent(event);
    if (point) requestMove(drag.gapId, point);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, gapId: string, point: Point) {
    const step = event.shiftKey ? 10 : 2;
    // Arrow keys move on screen: right is the favourable end of X, up of Y.
    const delta: Record<string, Point> = {
      ArrowLeft: { x: -step, y: 0 },
      ArrowRight: { x: step, y: 0 },
      ArrowUp: { x: 0, y: step },
      ArrowDown: { x: 0, y: -step },
    };
    const move = delta[event.key];
    if (!move || !mayPrioritize) return;
    event.preventDefault();
    const next = {
      x: Math.max(0, Math.min(100, point.x + move.x)),
      y: Math.max(0, Math.min(100, point.y + move.y)),
    };
    setPositions((current) => ({ ...current, [gapId]: next }));
    requestMove(gapId, next);
  }

  async function resuggest() {
    const targets = view.filter((row) => !row.validated).map((row) => row.gap.gap_id);
    if (targets.length === 0) return;
    setBusy("Re-suggesting unvalidated gaps…");
    setMessage(null);
    const result = await runPrioritization({
      identity,
      gapIds: targets,
      xAxis: xAxis.id,
      yAxis: yAxis.id,
      setting: scope,
      onlyMissing: false,
    });
    refresh(() => {
      setBusy(null);
      if (!result.ok) showError(result.error ?? "Re-suggest failed");
      else {
        const text = priorityRunSummary(result);
        setMessage(text ? { text, error: false } : null);
      }
    });
  }

  /** Axes change in place (owner feedback, KAN-56): save them, then place any gap missing scores on them. */
  async function changeAxes(nextX: string, nextY: string) {
    if (!mayPrioritize || nextX === nextY) return;
    setBusy("Saving axes…");
    setMessage(null);
    const saveError = await saveAxes(scope, nextX, nextY);
    if (saveError) {
      setBusy(null);
      showError(saveError);
      return;
    }
    if (ai && gaps.length > 0) {
      setBusy("Placing gaps on the new axes…");
      const result = await runPrioritization({
        identity,
        gapIds: gaps.map((gap) => gap.gap_id),
        xAxis: nextX,
        yAxis: nextY,
        setting: scope,
        onlyMissing: true,
      });
      if (!result.ok) showError(`Axes saved, but gap suggestions could not finish. Review the matrix and continue with manual placement. ${result.error ?? "Check current placements before running suggestions again."}`);
      else if (result.replayed) setMessage({ text: priorityRunSummary(result)!, error: false });
    }
    refresh(() => setBusy(null));
  }

  return (
    <div ref={matrixRef} className="grid gap-4">
      <div>
        <h2 className="text-headline font-medium text-foreground">1. Choose axes</h2>
        <p className="mt-1 text-callout leading-5 text-muted-foreground">Changing axes changes the plotted view for this setting and saves immediately. Priority applies across all settings.</p>
        <MatrixPlacementHelp />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-callout text-muted-foreground" data-testid="matrix-axes">
          <label className="inline-flex items-center gap-1.5">
            <span className="text-caption font-semibold uppercase tracking-[0.08em]">Vertical</span>
            <select
              aria-label="Vertical axis (Y)"
              value={yAxis.id}
              disabled={!mayPrioritize || Boolean(busy)}
              onChange={(event) => void changeAxes(xAxis.id, event.target.value)}
              className="h-7 rounded-md border border-input bg-card px-2 text-callout text-foreground"
            >
              {axes.map((axis) => (
                <option key={axis.id} value={axis.id} disabled={axis.id === xAxis.id}>
                  {axis.label}
                </option>
              ))}
            </select>
          </label>
          <span aria-hidden>×</span>
          <label className="inline-flex items-center gap-1.5">
            <span className="text-caption font-semibold uppercase tracking-[0.08em]">Horizontal</span>
            <select
              aria-label="Horizontal axis (X)"
              value={xAxis.id}
              disabled={!mayPrioritize || Boolean(busy)}
              onChange={(event) => void changeAxes(event.target.value, yAxis.id)}
              className="h-7 rounded-md border border-input bg-card px-2 text-callout text-foreground"
            >
              {axes.map((axis) => (
                <option key={axis.id} value={axis.id} disabled={axis.id === yAxis.id}>
                  {axis.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {busy ? (
            <span role="status" className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden />
              {busy}
            </span>
          ) : null}
          {ai ? (
            <button
              type="button"
              onClick={() => void resuggest()}
              disabled={!mayPrioritize || Boolean(busy) || validatedCount === gaps.length}
              className="h-7 rounded-md border border-border px-2.5 text-callout text-foreground hover:bg-muted disabled:opacity-50"
              title="Ask the model again for every gap you have not validated yet"
            >
              Re-suggest unvalidated
            </button>
          ) : null}
        </div>
      </div>
      <div>
        <h2 className="text-headline font-medium text-foreground">2. Review placement</h2>
        <p className="mt-1 text-callout leading-5 text-muted-foreground">
          Select a gap to review its context and scores.
          {mayPrioritize ? " Save a draft placement, then validate priority with your own reason in the gap details." : null}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Highlight a priority">
        {BANDS.map((b) => {
          const on = highlight === b;
          return (
            <button
              key={b}
              type="button"
              aria-pressed={on}
              onClick={() => setHighlight(on ? null : b)}
              className={cn(
                "inline-flex items-center gap-2 rounded-lg border bg-card px-3 py-1.5 text-caption transition-colors",
                on ? "border-current" : "border-border hover:bg-muted",
              )}
              style={on ? { color: BAND_TOKENS[b] } : undefined}
            >
              <span className="size-2 rounded-full" style={{ backgroundColor: BAND_TOKENS[b] }} aria-hidden />
              <span className="font-medium text-foreground">{QUADRANT_NAMES[b]}</span>
              <span className="font-bold" style={{ color: BAND_TOKENS[b] }}>{bandCounts[b]}</span>
            </button>
          );
        })}
      </div>
      {message?.error ? (
        <p role="alert" className="text-sm text-destructive">
          {message.text}
        </p>
      ) : null}
      <p role="status" aria-atomic="true" className="text-callout text-foreground">{message && !message.error ? message.text : ""}</p>

      {pendingMove ? (
        <ActionDialog protectUnsavedChanges
          key={pendingMove.gapId}
          endpoint="/api/plan"
          payload={{ action: "move_placement", gap_id: pendingMove.gapId,
            x_axis: xAxis.id, y_axis: yAxis.id, x: pendingMove.point.x, y: pendingMove.point.y,
            expected_version: pendingMove.version, expected_context_version: pendingMove.contextVersion }}
          open
          onOpenChange={(open) => {
            if (!open) {
              dropPosition(pendingMove.gapId);
              setPendingMove(null);
              requestAnimationFrame(() => matrixRef.current?.querySelector<HTMLButtonElement>(`button[data-gap-id="${pendingMove.gapId}"]`)?.focus());
            }
          }}
          trigger={null}
          onSuccess={(result) => setMessage({ text: (result.placement as { validated?: boolean } | undefined)?.validated
            ? "Matrix placement saved. Priority remains validated across all settings."
            : "Matrix placement saved as a draft. Validate priority when you are ready.", error: false })}
          label="Save matrix move"
          title={`Review matrix move for ${gaps.find((gap) => gap.gap_id === pendingMove.gapId)?.gap_name ?? pendingMove.gapId}`}
          description={`${xAxis.label}: ${scoreFromFavourability(xAxis, pendingMove.point.x)}; ${yAxis.label}: ${scoreFromFavourability(yAxis, pendingMove.point.y)}. Proposed band: ${BAND_LABELS[bandAt(pendingMove.point, xAxis, yAxis)]}. Give a reason to save this move. Closing cancels it.`}
          confirmLabel="Save matrix move"
          rationaleFieldName="reason"
          rationaleLabel="Reason for change (required)"
          identity={identity}
        />
      ) : null}

      {/* The matrix and its side panel share one screen (KAN-56): the matrix shrinks to the
          window height, so a gap in "Not placed yet" can be dragged on without scrolling. */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,auto)_minmax(280px,1fr)] lg:items-start">
        <div className="grid w-full min-w-0 max-w-[min(748px,calc(100dvh-140px))] gap-2 max-lg:max-w-[748px]">
          <div className="flex items-stretch gap-2">
            <div className="flex w-5 shrink-0 flex-col items-center justify-between py-1 text-caption text-muted-foreground">
              <span className="[writing-mode:vertical-rl] rotate-180 whitespace-nowrap">{favourableLabel(yAxis)}</span>
              <span className="[writing-mode:vertical-rl] rotate-180 whitespace-nowrap text-foreground">{yAxis.label}</span>
              <span className="[writing-mode:vertical-rl] rotate-180 whitespace-nowrap">{unfavourableLabel(yAxis)}</span>
            </div>
            <div
              ref={plotRef}
              className="relative aspect-square w-full touch-none select-none overflow-hidden rounded-md border border-border bg-card/40"
              role="group"
              aria-label={`Prioritization matrix: ${yAxis.label} by ${xAxis.label}`}
            >
              <QuadrantBackdrop />
              {placed.map(({ gap, point, band, validated }) => {
                const offsets = toOffsets(point!);
                const isSelected = gap.gap_id === selectedId;
                return (
                  <button
                    key={gap.gap_id}
                    data-gap-id={gap.gap_id}
                    type="button"
                    onPointerDown={(event) => onPointerDown(event, gap.gap_id)}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={() => { dragRef.current = null; dropPosition(gap.gap_id); }}
                    onKeyDown={(event) => onKeyDown(event, gap.gap_id, point!)}
                    onClick={(event) => { if (suppressGapClick.current) { suppressGapClick.current = false; return; } gapTriggerRef.current = event.currentTarget; setSelectedId(gap.gap_id); }}
                    aria-label={`${gap.gap_name}: ${band ? BAND_LABELS[band] : "unplaced"}${validated ? ", priority validated" : ", priority not validated"}. Arrow keys move it.`}
                    aria-pressed={isSelected}
                    className={cn(
                      "absolute flex max-w-[42%] -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full border bg-card/95 px-2 py-0.5 text-caption leading-4 text-foreground shadow-sm transition-opacity",
                      highlight && band !== highlight && !isSelected && "opacity-15",
                      mayPrioritize ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
                      isSelected ? "z-30 ring-2 ring-foreground/60" : "z-10 hover:z-20",
                    )}
                    style={{
                      left: `${offsets.left}%`,
                      top: `${offsets.top}%`,
                      borderColor: band ? BAND_TOKENS[band] : "var(--border)",
                      borderStyle: validated ? "solid" : "dashed",
                    }}
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: band ? BAND_TOKENS[band] : "var(--muted-foreground)" }}
                      aria-hidden
                    />
                    <span className="truncate">{gap.gap_name}</span>
                    {validated ? <span className="shrink-0 text-caption text-muted-foreground">✓</span> : null}
                  </button>
                );
              })}
              {placed.length === 0 ? (
                <p className="absolute inset-0 grid place-items-center p-6 text-center text-callout text-muted-foreground">
                  {busy ??
                    (ai
                      ? "No gap is placed yet."
                      : "No gap is placed yet. Drag one from Not placed yet onto the matrix.")}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex items-center justify-between pl-7 text-caption text-muted-foreground">
            <span>{unfavourableLabel(xAxis)}</span>
            <span className="text-foreground">{xAxis.label}</span>
            <span>{favourableLabel(xAxis)}</span>
          </div>
          <p className="pl-7 text-caption leading-4 text-muted-foreground">
            Drag a gap to change its priority, or select it and use the arrow keys (Shift for bigger
            steps). Every saved move needs a reason. A dashed edge means the priority is not validated yet.
          </p>
        </div>

        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 lg:sticky lg:top-5">
          <GapPanel gapId={selectedId} onClose={() => setSelectedId(null)}
            returnFocusRef={gapTriggerRef}
            refreshVersion={JSON.stringify([gaps.find(gap => gap.gap_id === selectedId)?.version, gaps.find(gap => gap.gap_id === selectedId)?.context_version, tacticsUnlocked])}
            priorityEditor={{ xAxis, yAxis, setting: scope === "all" ? undefined : scope, identity, mayPrioritize, mayRevalidatePriority }} />
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
            {unplaced.length > 0 && !busy ? (
              <section aria-label="Gaps not placed yet">
                <h3 className="mb-1 text-callout font-medium text-foreground">
                  Not placed yet <span className="font-normal text-muted-foreground">{unplaced.length}</span>
                </h3>
                <p className="mb-1 text-caption leading-4 text-muted-foreground">
                  {mayPrioritize
                    ? "Drag a gap onto the matrix: where you drop it sets its two scores. Or select it to type them."
                    : "Select a gap to review its details."}
                </p>
                <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
                  {unplaced.map((gap) => (
                    <li key={gap.gap_id}>
                      <button
                        type="button"
                        data-testid="unplaced-gap"
                        data-gap-id={gap.gap_id}
                        onPointerDown={(event) => onListPointerDown(event, gap.gap_id)}
                        onClick={(event) => { if (suppressGapClick.current) { suppressGapClick.current = false; return; } gapTriggerRef.current = event.currentTarget; setSelectedId(gap.gap_id); }}
                        aria-label={`${gap.gap_name}: not placed. ${mayPrioritize ? "Drag onto the matrix, or select to type its scores." : "Select to review details."}`}
                        className={cn(
                          "flex w-full touch-none select-none items-center gap-1.5 rounded px-1.5 py-1 text-left text-callout hover:bg-muted",
                          mayPrioritize && "cursor-grab active:cursor-grabbing",
                          gap.gap_id === selectedId && "bg-muted",
                        )}
                      >
                        <span aria-hidden className="text-muted-foreground">
                          ⠿
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-foreground">{gap.gap_name}</span>
                          <span className="block text-caption text-muted-foreground">
                            {gap.band ? BAND_LABELS[gap.band] : "No band yet"} · Evidence needed by: {gap.objective?.evidence_needed_by || "Unknown"}
                          </span>
                          <span className="block text-caption text-muted-foreground">
                            {priorityNextAction({ band: gap.band ?? gap.suggested_band, validated: gap.validated, needs_review: gap.needs_review, tacticsUnlocked })}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {BANDS.map((band) => {
              const rows = view.filter((row) => row.point && row.band === band);
              return (
                <section key={band} aria-label={`${BAND_LABELS[band]} gaps`}>
                  <h3 className="mb-1 flex items-center gap-1.5 text-callout font-medium text-foreground">
                    <span className="size-2 rounded-full" style={{ backgroundColor: BAND_TOKENS[band] }} aria-hidden />
                    {BAND_LABELS[band]}
                    <span className="font-normal text-muted-foreground">{rows.length}</span>
                  </h3>
                  {rows.length === 0 ? (
                    <p className="text-caption text-muted-foreground">None</p>
                  ) : (
                    <ul className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
                      {rows.map(({ gap, validated }) => (
                        <li key={gap.gap_id}>
                          <button
                            type="button"
                            onClick={(event) => { if (suppressGapClick.current) { suppressGapClick.current = false; return; } gapTriggerRef.current = event.currentTarget; setSelectedId(gap.gap_id); }}
                            className={cn(
                              "flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-callout hover:bg-muted",
                              gap.gap_id === selectedId && "bg-muted",
                            )}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block break-words text-foreground">{gap.gap_name}</span>
                              <span className="block text-caption text-muted-foreground">
                                {BAND_LABELS[band]} · Evidence needed by: {gap.objective?.evidence_needed_by || "Unknown"}
                              </span>
                              <span className="block text-caption text-muted-foreground">
                                {priorityNextAction({ band, validated, needs_review: gap.needs_review, tacticsUnlocked })}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
