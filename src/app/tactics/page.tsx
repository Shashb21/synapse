import Link from "next/link";
import {TacticSourceReviews} from "@/components/tactic-source-reviews";
import {listTacticSuggestions} from "@/modules/stages/s3-tactic-extract/suggestions";
import {can} from "@/modules/auth/roles";
import { AppShell, PageIntro } from "@/components/app-shell";
import { TacticsPlace } from "@/components/tactics-place";
import { loadTacticIdeation } from "@/components/tactic-ideation/data";
import { RejectedTactics } from "@/components/restore-actions";
import { ActionDialog, type ActionIdentity } from "@/components/platform/action-dialog";
import { buildPlanWorkspace, planGates } from "@/lib/iegp/engine";
import { CATCH_UP_TACTIC_STATUSES, TACTIC_TYPE_LABELS, TACTIC_TYPES, CREATE_TACTIC_STATUS_LABELS } from "@/lib/iegp/enums";
import { loadState } from "@/lib/iegp/store";
import { sessionContext } from "@/modules/auth/session";
import { listRejectedTacticCandidates } from "@/app/api/iegp/promote-candidates";
import { aiSectionEnabled } from "@/modules/kernel/ai-switch";

export const dynamic = "force-dynamic";

export default async function TacticsPage() {
  const [state, session, rejected, ai, suggestions] = await Promise.all([
    loadState(),
    sessionContext(),
    listRejectedTacticCandidates(),
    aiSectionEnabled("tactic_extraction"),
    listTacticSuggestions(),
  ]);
  const workspace = buildPlanWorkspace(state);
  const gates = planGates(state);
  const identity: ActionIdentity = {
    signed_in: session.signed_in,
    actor_name: session.actor.name,
    actor_function: session.actor.function,
  };
  const gapOptions = [
    { value: "", label: "Do not map yet" },
    ...state.gaps
      .filter((g) => !g.retired && g.status !== "excluded" && !g.parked_at)
      .map((g) => ({ value: g.id, label: `${g.id} · ${g.name}` })),
  ];
  const ideation = await loadTacticIdeation(workspace.openGaps);
  const pending = rejected.filter((row) => !row.promoted_tactic_id);
  return (
    <AppShell active="tactics">
      <PageIntro kicker="Gap tactics" title="Tactic Ideation">
        The High-priority Open gaps with their linked tactics. Assign a library tactic or write a custom
        one. Proposed tactics do not change a gap&apos;s status until they are planned, ongoing or completed.
      </PageIntro>
      <TacticsPlace ready={gates.tacticsUnlocked} availableTactics={workspace.availableTactics} {...ideation} />
      <RejectedTactics tactics={state.tactics} />
      <TacticSourceReviews suggestions={suggestions} state={state} identity={identity} canReview={can(session.role, "validate")} />
      {/* With AI off nothing new is rejected; the list shows only if earlier runs left some. */}
      {ai || rejected.length > 0 ? (
      <section className="mt-8">
        <h2 className="mb-2 text-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground">Rejected by the AI ({pending.length})</h2>
        <p className="mb-3 text-callout leading-5 text-muted-foreground">
          Tactic candidates the AI rejected while extracting tactics. If a real study was dropped, promote it: it is
          recorded by hand with its source quote, and can be mapped onto a gap at once.
        </p>
        {pending.length === 0 ? (
          <p className="text-callout text-muted-foreground">None.</p>
        ) : (
          <div className="grid gap-3">
            {pending.map((row) => {
              const source = state.sources.find((s) => s.id === row.source_id);
              return (
                <article key={row.id} className="border border-border bg-card p-4 rounded-lg">
                  <p className="text-body text-foreground">{row.name}</p>
                  <p className="mt-1 text-callout text-foreground">{row.evidence_question}</p>
                  <p className="mt-1 text-callout text-muted-foreground">
                    {row.source_quote ? <>“{row.source_quote}” · </> : null}
                    {source?.title ?? row.source_id}
                    {row.source_context ? <> · {row.source_context.heading ? `${row.source_context.heading} · ` : ""}{row.source_context.location}</> : null}
                  </p>
                  <p className="mt-1 text-caption text-muted-foreground">
                    {row.citation_error ?? <>AI reason: {row.critic_note} · score {row.score}</>}
                  </p>
                  {!row.citation_error ? <div className="mt-2">
                    <ActionDialog
                      endpoint="/api/iegp"
                      payload={{ action: "promote_tactic_candidate", candidate_id: row.id }}
                      identity={identity}
                      label="Promote to tactic"
                      description="Records this candidate as a real tactic by hand, overriding the AI's rejection."
                      confirmLabel="Record tactic"
                      fields={[
                        { name: "name", label: "Name", defaultValue: row.name, required: true },
                        {
                          name: "type",
                          label: "Type",
                          type: "select",
                          defaultValue: row.type,
                          options: TACTIC_TYPES.map((type) => ({ value: type, label: TACTIC_TYPE_LABELS[type] })),
                        },
                        {
                          name: "status",
                          label: "Status",
                          type: "select",
                          // The candidate's own status when it has one; otherwise the person picks.
                          defaultValue: (CATCH_UP_TACTIC_STATUSES as readonly string[]).includes(row.status)
                            ? row.status
                            : undefined,
                          placeholder: "Choose a status",
                          required: true,
                          options: CATCH_UP_TACTIC_STATUSES.map((status) => ({ value: status, label: CREATE_TACTIC_STATUS_LABELS[status] })),
                        },
                        {
                          name: "evidence_question",
                          label: "Evidence question",
                          type: "textarea",
                          defaultValue: row.evidence_question,
                          required: true,
                        },
                        { name: "gap_id", label: "Map onto gap", type: "select", defaultValue: "", options: gapOptions },
                      ]}
                    />
                  </div> : null}
                </article>
              );
            })}
          </div>
        )}
        {rejected.length > pending.length ? (
          <p className="mt-3 text-callout text-muted-foreground">
            Promoted by hand:{" "}
            {rejected
              .filter((row) => row.promoted_tactic_id)
              .map((row, index) => (
                <span key={row.id}>
                  {index > 0 ? " · " : ""}
                  <Link href={`/tactics/${row.promoted_tactic_id}`} className="text-foreground">
                    {row.name}
                  </Link>
                </span>
              ))}
          </p>
        ) : null}
      </section>
      ) : null}
    </AppShell>
  );
}
