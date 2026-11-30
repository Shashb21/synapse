"use client";

import { requestErrorMessage, RequestOutcomeError } from "@/lib/post-json";

import { useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { CheckCheck, Download, Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DemoBadge } from "./demo-badge";
import { sendJson, type WorkspaceTagModel } from "./model";
import { acceptDemoIdeation, acceptDemoStep, DEMO_STEP_LABELS, demoStepFor, loadDemoIdeationReview, type DemoIdeationReview } from "@/lib/demo/accept-steps";

/**
 * Shown on every page of a demo workspace (KAN-127): says it holds the Velmara
 * demo and, for its owner, resets it to the clean demo in one confirm, so a
 * client demo can start fresh. Same "load_demo" action as Workspace settings.
 */
export function DemoResetBar({ workspace }: { workspace: WorkspaceTagModel["current"] }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<typeof workspace | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checkRequired, setCheckRequired] = useState(false);
  const owner = (target ?? workspace).role === "owner";
  const pathname = usePathname() ?? "";
  const place = useSearchParams()?.get("place") ?? null;
  const step = workspace.demo_mode ? demoStepFor(pathname, place) : null;
  const [accepting, setAccepting] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [ideationReview, setIdeationReview] = useState<DemoIdeationReview | null>(null);

  // Client demo (KAN-138): the presenter can take this step's AI suggestions as they are, as the recording did.
  async function acceptAll() {
    if (!step) return;
    setAccepting("Starting…");
    setAcceptError(null);
    try {
      if (step === "ideation") {
        setIdeationReview(await loadDemoIdeationReview());
        setAccepting(null);
        return;
      }
      await acceptDemoStep(step, setAccepting);
      window.location.reload();
    } catch (err) {
      setAcceptError(requestErrorMessage(err, "Could not accept this step. Check the current state before trying again. If this continues, contact your Synapse administrator."));
      setAccepting(null);
    }
  }

  async function acceptIdeas(review: DemoIdeationReview) {
    setAccepting("Accepting ideas…");
    setAcceptError(null);
    try {
      await acceptDemoIdeation(review);
      window.location.reload();
    } catch (err) {
      setIdeationReview(null);
      setAcceptError(requestErrorMessage(err, "Could not accept the ideas. Check Ideation before trying again."));
      setAccepting(null);
    }
  }

  async function reset() {
    if (!target || pending || checkRequired) return;
    setPending(true);
    setError(null);
    try {
      const result = await sendJson<{ ok?: boolean }>("/api/iegp", { action: "load_demo", expected_workspace_id: target.id });
      if (result.ok !== true) throw new RequestOutcomeError("We couldn’t confirm the reset. Check workspace contents before resetting again.", "unknown", 200);
      // A full load from the home page, so nothing from before the reset stays on screen.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- A document navigation discards stale workspace state after contents replacement.
      window.location.assign("/");
    } catch (err) {
      setCheckRequired(!(err instanceof RequestOutcomeError) || err.outcome === "unknown");
      setError(requestErrorMessage(err, "The demo could not be reset. Check the current state before trying again. If this continues, contact your Synapse administrator."));
      setPending(false);
    }
  }

  return (
    <div
      data-app-chrome
      data-testid="demo-reset-bar"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-500/30 bg-amber-500/5 px-4 py-1 text-caption text-muted-foreground sm:px-6"
    >
      <DemoBadge testId="demo-bar-badge" />
      <span>
        {workspace.demo_mode
          ? "Client demo mode: AI steps replay a recorded run, so no model is called."
          : "Demo workspace with the Velmara sample plan."}
      </span>
      {step ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={accepting !== null}
          title={`Accept all as in demo: ${DEMO_STEP_LABELS[step]}`}
          onClick={() => void acceptAll()}
        >
          {accepting ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <CheckCheck className="size-3" aria-hidden />}
          {accepting ?? "Accept all as in demo"}
        </Button>
      ) : null}
      {ideationReview && step === "ideation" && ideationReview.workspace_id === workspace.id ? (
        <Dialog open onOpenChange={(next) => { if (!next && !accepting) setIdeationReview(null); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Accept demo ideas?</DialogTitle>
              <DialogDescription>
                {ideationReview.proposals.length ? "Choose Accept ideas to accept every proposal shown below." : "There are no proposals awaiting a decision."}
              </DialogDescription>
            </DialogHeader>
            {ideationReview.proposals.length ? (
              <ul className="max-h-64 list-disc space-y-1 overflow-y-auto pl-5 text-sm">
                {ideationReview.proposals.map(proposal => <li key={proposal.id}>{proposal.name}</li>)}
              </ul>
            ) : null}
            <DialogFooter>
              <DialogClose render={<Button type="button" size="sm" variant="outline" disabled={Boolean(accepting)} />}>
                {ideationReview.proposals.length ? "Cancel" : "Close"}
              </DialogClose>
              {ideationReview.proposals.length ? (
                <Button type="button" size="sm" disabled={Boolean(accepting)} onClick={() => void acceptIdeas(ideationReview)}>
                  {accepting ?? "Accept ideas"}
                </Button>
              ) : null}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {acceptError ? (
        <span role="alert" className="text-destructive">
          {acceptError}
        </span>
      ) : null}
      {/* The seven input documents, to upload during the demo or hand to the client (KAN-139). */}
      <a
        href="/api/demo/files"
        download
        className="ml-auto inline-flex items-center gap-1 text-caption font-medium text-foreground underline-offset-2 hover:underline"
      >
        <Download className="size-3" aria-hidden />
        Download demo files
      </a>
      {owner ? (
        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (pending || checkRequired) return;
            setOpen(next);
            setTarget(next ? { ...workspace } : null);
            if (!next) setError(null);
          }}
        >
          <Button type="button" size="xs" variant="outline" disabled={pending || checkRequired} onClick={() => { setTarget({ ...workspace }); setOpen(true); }}>
            <RotateCcw className="size-3" aria-hidden />
            Reset demo
          </Button>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Reset the demo?</DialogTitle>
              <DialogDescription>
                {(target ?? workspace).demo_mode
                  ? `Everything in ${(target ?? workspace).name} is deleted, including uploads and saved plan versions, and the demo restarts at upload with setup done. Use it before each client demo.`
                  : `Everything changed in ${(target ?? workspace).name} since the demo was loaded is deleted, including saved plan versions, and the clean Velmara demo is put back. Use it before each client demo.`}
              </DialogDescription>
            </DialogHeader>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              {checkRequired ? <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Check workspace contents</Button> : null}
              <DialogClose render={<Button type="button" size="sm" variant="outline" disabled={pending || checkRequired} />}>Cancel</DialogClose>
              <Button type="button" size="sm" onClick={() => void reset()} disabled={pending || checkRequired}>
                {pending ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
                {pending ? "Resetting…" : "Reset demo"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
