import { requireOwnerPage } from "@/modules/auth/owner";
import Link from "next/link";
import { notFound } from "next/navigation";
import "@/modules";
import { AdminMain, AdminWorkspaceBar, PageIntro } from "@/components/admin/admin-page";
import { Badge } from "@/components/ui/badge";
import { STAGES, type StageId } from "@/modules/kernel/contracts";
import { getRun, recoverInterruptedRuns } from "@/modules/kernel/observability";
import { listLlmCalls } from "@/modules/kernel/llm-calls";
import { LlmCallList, LlmTotalsLine } from "@/components/admin/llm-calls";
import type { AgenticRound } from "@/modules/kernel/agentic";
import { UnknownWorkspaceError, withAdminWorkspace } from "@/modules/workspaces/admin-context";

export const dynamic = "force-dynamic";

function Json({ value }: { value: unknown }) {
  return (
    <pre className="max-h-80 overflow-auto border border-border bg-card p-2 text-caption leading-4 text-muted-foreground rounded-lg">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

/** The model call a trace step names (KAN-91), if any. */
function llmCallIdOf(data: unknown): string | null {
  const id = data && typeof data === "object" ? (data as { llm_call_id?: unknown }).llm_call_id : null;
  return typeof id === "string" ? id : null;
}

export default async function RunDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ workspace?: string | string[] }>;
}) {
  await requireOwnerPage();
  const [{ id }, query] = await Promise.all([params, searchParams]);
  // A trace link names the workspace its run lives in (the AI harness runs in its
  // sandbox); without one, the console's workspace. Owner only (KAN-62).
  const named = typeof query.workspace === "string" ? query.workspace : null;
  const found = await withAdminWorkspace(
    async (workspace) => {
      await recoverInterruptedRuns(id);
      return { workspace, run: await getRun(id) };
    },
    named,
  ).catch((error: unknown) => {
    if (error instanceof UnknownWorkspaceError) return null;
    throw error;
  });
  if (!found?.run) notFound();
  const { workspace, run } = found;
  const calls = await listLlmCalls(run.id);
  const exchanges =
    (run.steps.find((step) => step.name === "exchanges")?.data as AgenticRound[] | undefined) ?? [];

  return (
    <AdminMain>
      <PageIntro
        kicker={`${run.stage} · ${STAGES[run.stage as StageId]?.title ?? ""}`}
        title={run.module_id}
      >
        {run.status === "error" ? "This run could not finish. Review the workspace before running this task again." : run.summary ?? "No summary recorded."}
      </PageIntro>

      <AdminWorkspaceBar workspace={workspace} path="/admin/runs" />

      <Link href="/admin/runs" className="text-callout text-muted-foreground no-underline hover:text-foreground">
        ← All runs
      </Link>

      <section className="mt-4 grid gap-3 md:grid-cols-2">
        <article className="border border-border bg-card p-3 rounded-lg">
          <h2 className="text-callout font-semibold text-foreground">Run</h2>
          <dl className="mt-2 grid gap-1 text-caption text-muted-foreground">
            <div className="flex justify-between gap-2">
              <dt>Status</dt>
              <dd className={run.status === "error" ? "text-destructive" : "text-foreground"}>{run.status}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt>Module version</dt>
              <dd className="text-foreground">v{run.module_version}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt>Started</dt>
              <dd className="text-foreground">{run.started_at.replace("T", " ").slice(0, 19)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt>Duration</dt>
              <dd className="text-foreground">{run.duration_ms === null ? "—" : `${run.duration_ms} ms`}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt>Actor</dt>
              <dd className="text-foreground">
                {run.actor.name} · {run.actor.function.replaceAll("_", " ")}
              </dd>
            </div>
          </dl>
          {run.error ? <p role="alert" className="mt-2 text-sm text-destructive">{"This run could not finish. Review the workspace and AI settings before running this task again."}</p> : null}
        </article>

        <article className="border border-border bg-card p-3 rounded-lg md:col-span-2" data-testid="run-llm-totals">
          <h2 className="text-callout font-semibold text-foreground">Model calls</h2>
          <LlmTotalsLine calls={calls} />
        </article>

        <article className="border border-border bg-card p-3 rounded-lg">
          <h2 className="text-callout font-semibold text-foreground">Route</h2>
          {run.route ? (
            <dl className="mt-2 grid gap-1 text-caption text-muted-foreground">
              <div className="flex justify-between gap-2">
                <dt>Provider</dt>
                <dd className="text-foreground">{run.route.provider_label}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Model</dt>
                <dd className="text-foreground">{run.route.model}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Auth</dt>
                <dd className="text-foreground">
                  {run.route.auth === "api_key"
                    ? run.route.connected
                      ? "Server API key"
                      : "Server API key, not set"
                    : // Runs recorded before KAN-65 may still say "oauth".
                      (run.route.auth as string) === "oauth"
                      ? "OAuth (retired)"
                      : "none"}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Temperature</dt>
                <dd className="text-foreground">{run.route.params.temperature}</dd>
              </div>
              {run.route.degraded ? (
                <p className="mt-1 text-caption text-[var(--unknown-foreground)]">{run.route.reason}</p>
              ) : null}
            </dl>
          ) : (
            <p className="mt-2 text-caption text-muted-foreground">No route recorded.</p>
          )}
          {run.evals.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1 border-t border-border pt-2">
              {run.evals.map((score) => (
                <Badge key={score.name} variant="secondary" className="text-caption">
                  {score.name} {score.value}
                  {score.target === undefined ? "" : ` / ${score.target}`}
                </Badge>
              ))}
            </div>
          ) : null}
        </article>
      </section>

      {exchanges.length > 0 ? (
        <section className="mt-6 grid gap-2">
          <h2 className="text-body font-semibold text-foreground">
            Proposer ↔ critic exchanges
          </h2>
          <p className="text-caption text-muted-foreground">
            Locked: three exchanges before the judge sees anything. Each row is one critic response and
            the revision the proposer made in answer to it.
          </p>
          <div className="overflow-x-auto border border-border bg-card rounded-lg">
            <table className="w-full text-caption">
              <thead className="text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="px-2 py-1.5 text-left font-normal">Exchange</th>
                  <th className="px-2 py-1.5 text-left font-normal">Proposer</th>
                  <th className="px-2 py-1.5 text-right font-normal">In</th>
                  <th className="px-2 py-1.5 text-right font-normal">Keep</th>
                  <th className="px-2 py-1.5 text-right font-normal">Revise</th>
                  <th className="px-2 py-1.5 text-right font-normal">Drop</th>
                  <th className="px-2 py-1.5 text-right font-normal">Out</th>
                  <th className="px-2 py-1.5 text-right font-normal">Avg critic score</th>
                </tr>
              </thead>
              <tbody className="text-foreground">
                {exchanges.map((round) => (
                  <tr key={round.round} className="border-b border-border/60 last:border-0">
                    <td className="px-2 py-1.5">Round {round.round}</td>
                    <td className="px-2 py-1.5 text-muted-foreground">
                      {round.proposer === "llm" ? "model" : "test stub"}
                    </td>
                    <td className="px-2 py-1.5 text-right">{round.in}</td>
                    <td className="px-2 py-1.5 text-right">{round.kept}</td>
                    <td className="px-2 py-1.5 text-right">{round.to_revise}</td>
                    <td className="px-2 py-1.5 text-right">{round.dropped}</td>
                    <td className="px-2 py-1.5 text-right">{round.out}</td>
                    <td className="px-2 py-1.5 text-right">{round.avg_score}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <LlmCallList calls={calls} />

      <section className="mt-6 grid gap-2">
        <h2 className="text-body font-semibold text-foreground">Steps</h2>
        {run.steps.length === 0 ? (
          <p className="text-callout text-muted-foreground">No steps recorded.</p>
        ) : (
          <ol className="grid gap-2">
            {run.steps.map((step, index) => (
              <li key={`${step.name}-${index}`} className="border border-border bg-card p-3 rounded-lg">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-body text-foreground">{step.name}</h3>
                  <span className="text-caption text-muted-foreground">
                    {step.duration_ms === null ? step.at.slice(11, 19) : `${step.duration_ms} ms`}
                  </span>
                </div>
                {step.detail ? <p className="mt-1 text-caption text-muted-foreground">{step.detail}</p> : null}
                {llmCallIdOf(step.data) ? (
                  <a href={`#${llmCallIdOf(step.data)}`} className="mt-1 inline-block text-caption text-muted-foreground">
                    Model call {llmCallIdOf(step.data)}
                  </a>
                ) : null}
                <details className="mt-2">
                  <summary className="cursor-pointer text-caption text-muted-foreground">Payload</summary>
                  <div className="mt-2">
                    <Json value={step.data} />
                  </div>
                </details>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="mt-6 grid gap-3 md:grid-cols-2">
        <div>
          <h2 className="mb-2 text-body font-semibold text-foreground">Input</h2>
          <Json value={run.input} />
        </div>
        <div>
          <h2 className="mb-2 text-body font-semibold text-foreground">Output</h2>
          <Json value={run.output} />
        </div>
      </section>
    </AdminMain>
  );
}
