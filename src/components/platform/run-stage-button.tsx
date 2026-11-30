"use client";

import { useState, type ReactNode } from "react";
import { Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ActionIdentity } from "@/components/platform/action-dialog";
import { sectionOfStage } from "@/modules/kernel/ai-sections";
import { useAiEnabled } from "@/components/platform/ai-status";
import { stageNeedsAi } from "@/modules/kernel/stage-ai";
import { usePageRefresh } from "@/components/platform/use-page-refresh";
import { postJson } from "@/lib/post-json";

export type StageRunResponse = {
  ok?: boolean;
  code?: string;
  error?: string;
  /** Owner only: where to connect a model when the run failed with no_llm. */
  admin_href?: string;
  run_id?: string;
  summary?: string;
  mode?: "llm" | "deterministic";
  execution_source?: "demo_replay";
};

/**
 * Where a stage run goes. Customers use /api/modules in their selected
 * workspace; the owner console uses /api/admin/modules and names the
 * workspace its page showed (KAN-62).
 */
export type StageTarget = { endpoint: string; workspace_id?: string };
const TASK_NAMES: Record<string, string> = { S0: "Upload sources", S1: "Read sources", S2: "Extract gaps", S3: "Extract tactics", S4: "Map evidence", S5: "Validate evidence", S6: "Propose gap splits", S7: "Review coverage", S8: "Prioritize gaps", S9: "Generate ideas", S10: "Build timeline" };

export const CUSTOMER_STAGE_TARGET: StageTarget = { endpoint: "/api/modules" };

/** Runs one stage through the kernel and reports what came back, inline. */
export function RunStageButton({
  stage,
  input,
  label,
  identity,
  variant = "outline",
  onDone,
  aiOffFallback = null,
  target = CUSTOMER_STAGE_TARGET,
}: {
  stage: string;
  input?: Record<string, unknown>;
  label?: string;
  identity: ActionIdentity;
  variant?: "default" | "outline" | "ghost" | "secondary";
  onDone?: (result: StageRunResponse) => void;
  /** Shown instead of the button when AI is off and this stage needs AI. */
  aiOffFallback?: ReactNode;
  target?: StageTarget;
}) {
  // A stage's button follows its section's admin switch (KAN-53).
  const ai = useAiEnabled(sectionOfStage(stage) ?? undefined);
  if (!ai && stageNeedsAi(stage)) return <>{aiOffFallback}</>;
  return (
    <StageButton
      stage={stage}
      input={input}
      label={label}
      identity={identity}
      variant={variant}
      onDone={onDone}
      target={target}
    />
  );
}

function StageButton({
  stage,
  input,
  label,
  identity,
  variant,
  onDone,
  target,
}: {
  stage: string;
  input?: Record<string, unknown>;
  label?: string;
  identity: ActionIdentity;
  variant: "default" | "outline" | "ghost" | "secondary";
  onDone?: (result: StageRunResponse) => void;
  target: StageTarget;
}) {
  const { refreshing, refresh } = usePageRefresh();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<StageRunResponse | null>(null);

  async function run() {
    setPending(true);
    setResult(null);
    const res = await postJson(target.endpoint, {
        stage,
        input: input ?? {},
        actor_name: identity.actor_name,
        actor_function: identity.actor_function,
        ...(target.workspace_id ? { workspace_id: target.workspace_id } : {}),
      });
    const json = res.json as StageRunResponse;
    if (!res.ok && !json.error) json.error = "We couldn’t confirm this action. Check the current state before repeating it.";
    const show = () => {
      setPending(false);
      setResult(
        res.ok ? json : { code: json.code, error: json.error ?? "We couldn’t complete this task. Check current results before running it again.", admin_href: json.admin_href },
      );
    };
    // A good run keeps the spinner until the page has its new data, then shows both at once.
    if (res.ok) refresh(show);
    else show();
    onDone?.(json);
  }

  return (
    <div className="grid gap-1">
      <Button size="sm" variant={variant} disabled={pending || refreshing} onClick={() => void run()}>
        {pending || refreshing ? (
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
        ) : (
          <Play className="size-3.5" aria-hidden />
        )}
        {label ?? TASK_NAMES[stage] ?? "Run task"}
      </Button>
      {result?.error ? (
        <p role="alert" className="text-sm text-destructive">
          {result.error}
          {result.admin_href ? (
            <>
              {" "}
              <a href={result.admin_href} className="underline">
                Open the control panel
              </a>
            </>
          ) : null}
        </p>
      ) : result?.summary ? (
        <p className="text-caption text-muted-foreground">
          {result.summary}
          {result.execution_source === "demo_replay" ? " · Recorded Velmara demo" : result.mode ? ` · ${result.mode === "llm" ? "LLM route" : "no model call"}` : ""}
        </p>
      ) : null}
    </div>
  );
}
