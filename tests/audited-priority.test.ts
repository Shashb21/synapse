import { gapRecord } from "@/lib/iegp/gap-record";
import { sources } from "@/lib/iegp/schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => jar.has(name) ? { value: jar.get(name) } : undefined,
    set: (name: string, value: string) => jar.set(name, value), delete: (name: string) => jar.delete(name) }),
  headers: async () => new Headers(),
}));

import "@/modules";
import { POST } from "@/app/api/plan/route";
import { GET as referenceGET } from "@/app/api/plan/references/route";
import { createGap, loadState, resetDemoSetup, validateGap } from "@/lib/iegp/store";
import { db, sharedDb } from "@/modules/kernel/db";
import { sql } from "drizzle-orm";
import { WORKSPACE_COOKIE, workspaceCookieValue } from "@/modules/workspaces/context";
import { createWorkspace, inviteMember, withWorkspace, type Workspace } from "@/modules/workspaces/store";
import { createSession } from "@/modules/auth/session";
import type { Role } from "@/modules/auth/roles";
import * as kernel from "@/modules/kernel/schema";
import { listAuditEvents } from "@/modules/kernel/audit";
import { listPlacements } from "@/modules/stages/s8-prioritization/module";
import { entityHistory } from "@/lib/iegp/entity-history";
import { RunRecorder, closeRun, openRun } from "@/modules/kernel/observability";

const owner = `kan129-${Date.now()}@example.com`;
let workspace: Workspace;
const scoped = <T>(fn: () => PromiseLike<T>): Promise<T> => withWorkspace(workspace.id, async () => await fn());
async function signIn(role: Role = "medical_affairs", email = owner) {
  jar.clear();
  const session = await createSession({ provider_id: "demo", subject: email, email, actor_name: "Priority Reviewer", actor_function: "medical_affairs", role });
  jar.set(WORKSPACE_COOKIE, workspaceCookieValue(workspace.id, session.id));
  return session;
}
/** Creates and confirms an Open gap before testing changes to its priority. */
async function createReviewedGap(input: Pick<Parameters<typeof createGap>[0], "statement" | "source_id" | "source_quote">) {
  const reviewer = { actor_name: "Priority Reviewer", actor_function: "medical_affairs" as const };
  const id = await createGap({ ...input, ...reviewer });
  await validateGap({ gap_id: id, note: "Reviewed evidence before deciding priority", ...reviewer });
  return id;
}

let gapId: string;
const post = (body: Record<string, unknown>) => scoped(async () => {
  const response = await POST(new Request("http://localhost/api/plan", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ actor_name: "Priority Reviewer", actor_function: "medical_affairs", gap_id: gapId, ...body }),
  }));
  return { status: response.status, body: await response.json() };
});

beforeAll(async () => {
  vi.stubEnv("SYNAPSE_TEST_ANON_API", "0");
  workspace = await createWorkspace({ name: "KAN129 audited priorities", owner });
  await signIn();
  await scoped(async () => {
    await resetDemoSetup();
    gapId = await createReviewedGap({ statement: "No comparative evidence for the HTA submission." });
  });
}, 60_000);
afterAll(async () => {
  if (workspace) await sharedDb().execute(sql.raw(`DROP SCHEMA IF EXISTS "${workspace.schema_name}" CASCADE`));
  jar.clear();
  vi.unstubAllEnvs();
});

describe("audited manual priority decisions", () => {
  it("refuses a matrix drag without a human reason and leaves the judgement unset", async () => {
    const result = await post({ action: "move_placement", x_axis: "decision_impact", y_axis: "time_pressure", x: 80, y: 80, expected_version: null });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/reason/i);
    expect(await scoped(listPlacements)).toEqual([]);
  });

  it("records the reason separately from rationale and retains both judgements on confirmation and reconfirmation", async () => {
    const initial = await post({ action: "set_placement", band: "high", axis_scores: { decision_impact: 80, time_pressure: 80 }, rationale: "Evidence blocks the payer decision", reason: "New manual assessment", expected_version: null });
    expect(initial.status).toBe(200);
    expect(initial.body.placement.rationale).toBe("Evidence blocks the payer decision");
    const confirmed = await post({ action: "validate_band", band: "high", reason: "Reviewed for this planning cycle", expected_version: initial.body.placement.version });
    expect(confirmed.status).toBe(200);
    const reconfirmed = await post({ action: "validate_band", band: "high", reason: "Reviewed again with the team", expected_version: confirmed.body.placement.version });
    expect(reconfirmed.status).toBe(200);
    expect(reconfirmed.body.placement).toMatchObject({ validated: true, rationale: "Evidence blocks the payer decision", axis_scores: { decision_impact: 80, time_pressure: 80 } });
    const history = await scoped(() => entityHistory([gapId]));
    expect(history.filter((entry) => entry.field === "placement")).toHaveLength(3);
    const entry = history.find((row) => row.rationale === "Reviewed again with the team")!;
    expect(entry.actor_name).toBe("Priority Reviewer");
    expect(entry.actor_principal).toBe(owner);
    expect(entry.actor_role).toBe("medical_affairs");
    expect(JSON.parse(entry.before!)).toMatchObject({ band: "high", confirmed: true, rationale: "Evidence blocks the payer decision" });
    expect(JSON.parse(entry.after!)).toMatchObject({ band: "high", confirmed: true });
    expect((await scoped(listPlacements)).find((row) => row.gap_id === gapId)).toEqual(reconfirmed.body.placement);
  });

  it("ignores unchanged saves but records a score-only drag with its human reason", async () => {
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === gapId)!;
    const before = await scoped(() => entityHistory([gapId]));
    const noop = await post({ action: "set_placement", band: "high", axis_scores: current.axis_scores, reason: "No changes to make", expected_version: current.version });
    expect(noop.status).toBe(200);
    expect(noop.body.placement).toEqual(current);
    expect(await scoped(() => entityHistory([gapId]))).toEqual(before);
    const moved = await post({ action: "move_placement", x_axis: "decision_impact", y_axis: "time_pressure", x: 82, y: 80, reason: "Impact increased after review", expected_version: current.version });
    expect(moved.status).toBe(200);
    expect(moved.body.placement).toMatchObject({ validated: true, band: "high", rationale: current.rationale, axis_scores: { decision_impact: 82 } });
    const entry = (await scoped(() => entityHistory([gapId]))).find((row) => row.rationale === "Impact increased after review")!;
    expect(JSON.parse(entry.before!).axis_scores.decision_impact).toBe(80);
    expect(JSON.parse(entry.after!).axis_scores.decision_impact).toBe(82);
  });

  it("rejects competing stale edits, including two first assignments, without losing the winning history", async () => {
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === gapId)!;
    const edits = await Promise.all(["medium", "low"].map((band) => post({ action: "set_placement", band, reason: `Review chose ${band}`, expected_version: current.version })));
    expect(edits.filter((result) => result.status === 200)).toHaveLength(1);
    expect(edits.find((result) => result.status !== 200)!.body.error).toMatch(/review the latest priority/i);
    const winner = edits.find((result) => result.status === 200)!.body.placement;
    expect((await scoped(listPlacements)).find((row) => row.gap_id === gapId)).toEqual(winner);
    const firstId = await scoped(() => createReviewedGap({ statement: "No safety evidence in older patients." }));
    const first = await Promise.all(["high", "low"].map((band) => post({ gap_id: firstId, action: "set_placement", band, reason: "First manual assessment", expected_version: null })));
    expect(first.filter((result) => result.status === 200)).toHaveLength(1);
    expect((await scoped(() => entityHistory([firstId]))).filter((entry) => entry.field === "placement")).toHaveLength(1);
  });

  it.each(["edit_records", "priority_placements", "public.audit_events"])("a %s persistence failure rolls back both judgement and history", async (table) => {
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === gapId)!;
    const history = await scoped(() => entityHistory([gapId]));
    const audit = await listAuditEvents({ entity_id: gapId, category: "plan" });
    const triggerName = `fail_priority_${table.replace(".", "_")}`;
    await scoped(async () => {
      await db().execute(sql.raw(`CREATE FUNCTION fail_priority_save() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'KAN129 injected persistence failure'; END $$`));
      await db().execute(sql.raw(`CREATE TRIGGER ${triggerName} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW ${table === "public.audit_events" ? `WHEN (NEW.entity_id = '${gapId}')` : ""} EXECUTE FUNCTION fail_priority_save()`));
    });
    try {
      const result = await post({ action: "set_placement", band: "defer", reason: "Must be saved atomically", expected_version: current.version });
      expect(result.status).toBe(400);
      expect((await scoped(listPlacements)).find((row) => row.gap_id === gapId)).toEqual(current);
      expect(await scoped(() => entityHistory([gapId]))).toEqual(history);
      expect(await listAuditEvents({ entity_id: gapId, category: "plan" })).toEqual(audit);
    } finally {
      await scoped(async () => {
        await db().execute(sql.raw(`DROP TRIGGER ${triggerName} ON ${table}`));
        await db().execute(sql.raw("DROP FUNCTION fail_priority_save()"));
      });
    }
  });
  it("keeps legacy confirmed human priorities confirmed without inventing a reason", async () => {
    const legacyId = await scoped(() => createReviewedGap({ statement: "Long-term comparative safety remains uncertain." }));
    await scoped(() => db().insert(kernel.priorityPlacements).values({ gap_id: legacyId, axis_scores: { decision_impact: 70 }, suggested_band: "high", suggested_rationale: "Original model rationale", band: "high", validated: true, rationale: "Original human rationale", actor_name: "Earlier reviewer", actor_function: "medical_affairs", at: "2025-01-01T00:00:00.000Z" }));
    const legacy = (await scoped(listPlacements)).find((row) => row.gap_id === legacyId)!;
    expect(legacy).toMatchObject({ validated: true, rationale: "Original human rationale", band: "high" });
    expect(await scoped(() => entityHistory([legacyId]))).not.toEqual(expect.arrayContaining([expect.objectContaining({ field: "placement" })]));
    const result = await post({ action: "validate_band", gap_id: legacyId, band: "high", reason: "Reviewed legacy decision today", expected_version: legacy.version });
    expect(result.status).toBe(200);
    const entry = (await scoped(() => entityHistory([legacyId]))).find((row) => row.field === "placement")!;
    expect(JSON.parse(entry.before!)).toMatchObject({ confirmed: true, rationale: "Original human rationale", actor_name: "Earlier reviewer", at: "2025-01-01T00:00:00.000Z" });
  });

  it("retains the suggested band when a reviewer edits one score on an unbanded suggestion", async () => {
    const id = await scoped(() => createReviewedGap({ statement: "No comparative subgroup evidence." }));
    await scoped(() => db().insert(kernel.priorityPlacements).values({ gap_id: id, axis_scores: { decision_impact: 60 }, suggested_band: "medium", suggested_rationale: "Relevant to the decision", band: null, validated: false, at: "2026-01-01T00:00:00.000Z" }));
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === id)!;
    const result = await post({ action: "set_placement", gap_id: id, axis_scores: { decision_impact: 70 }, reason: "Reviewed the decision impact", expected_version: current.version });
    expect(result.status).toBe(200);
    expect(result.body.placement).toMatchObject({ band: "medium", axis_scores: { decision_impact: 70 }, suggested_rationale: "Relevant to the decision" });
  });

  it("keeps an explicit null suggestion when a reviewer saves a manual band", async () => {
    const id = await scoped(() => createReviewedGap({ statement: "No evidence distinguishes the treatment settings." }));
    const run = new RunRecorder({
      workspace_id: workspace.id,
      stage: "S8",
      module_id: "s8.test",
      module_version: "test",
      actor: { name: "Priority Reviewer", function: "medical_affairs" },
      input: { gap_ids: [id] },
    });
    await scoped(async () => {
      await openRun(run);
      await closeRun({ recorder: run, status: "ok", output: { placements: [] } });
    });
    await scoped(() => db().insert(kernel.priorityPlacements).values({
      gap_id: id,
      run_id: run.id,
      axis_scores: {},
      suggested_band: null,
      suggested_rationale: "Insufficient evidence to recommend a band",
      band: null,
      validated: false,
      at: "2026-01-01T00:00:00.000Z",
    }));
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === id)!;

    const result = await post({
      action: "set_placement",
      gap_id: id,
      band: "medium",
      reason: "Committee set a provisional planning band",
      expected_version: current.version,
    });

    expect(result.status).toBe(200);
    expect(result.body.placement).toMatchObject({ band: "medium", suggested_band: null });
    expect((await scoped(listPlacements)).find((row) => row.gap_id === id)).toMatchObject({
      band: "medium",
      suggested_band: null,
    });

    const saved = (await scoped(listPlacements)).find((row) => row.gap_id === id)!;
    const confirmed = await post({
      action: "validate_band",
      gap_id: id,
      band: "medium",
      reason: "Committee confirmed the provisional planning band",
      expected_version: saved.version,
    });

    expect(confirmed.status).toBe(200);
    expect(confirmed.body.placement).toMatchObject({ band: "medium", suggested_band: null, validated: true });
    const examples = await sharedDb().execute(sql`
      select kind from public.decision_examples
      where workspace_id = ${workspace.id} and subject_id = ${id}
    `);
    expect(examples).toEqual([]);
  });

  it("rejects missing/short reasons and missing versions for every priority entry point", async () => {
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === gapId)!;
    const history = await scoped(() => entityHistory([gapId]));
    for (const action of ["set_placement", "move_placement", "validate_band", "accept_priority_suggestion"]) {
      for (const reason of [undefined, "  ", "x"]) {
        const result = await post({ action, band: "high", x_axis: "decision_impact", y_axis: "time_pressure", x: 80, y: 80, reason, expected_version: current.version });
        expect(result.status).toBe(400);
        expect(result.body.error).toMatch(/reason/i);
      }
      expect((await post({ action, band: "high", x_axis: "decision_impact", y_axis: "time_pressure", x: 80, y: 80, reason: "Review completed" })).status).toBe(400);
    }
    expect((await scoped(listPlacements)).find((row) => row.gap_id === gapId)).toEqual(current);
    expect(await scoped(() => entityHistory([gapId]))).toEqual(history);
  });

  it("accepts supplied support into the same attributable history and rejects unsupported or unrelated targets", async () => {
    await scoped(() => db().insert(sources).values({ id: "kan132-audit-source", filename: "committee.txt", title: "Committee interview", source_type: "stakeholder_interview", stakeholder_function: "medical_affairs", ingested_at: "2026-10-16T00:00:00Z", full_text: "Comparative evidence is required for the committee." }));
    const id = await scoped(() => createReviewedGap({ statement: "Comparative evidence is required for the committee.", source_id: "kan132-audit-source", source_quote: "Comparative evidence is required for the committee." }));
    const reference = { entity_type: "gap" as const, entity_id: id, reason: "The evidence statement describes the missing comparison" };
    const state = await scoped(loadState);
    const references = [reference, { entity_type: "objective" as const, entity_id: state.gaps.find(row => row.id === id)!.objective_id, reason: "The linked objective identifies the affected decision" }, { entity_type: "source" as const, entity_id: "kan132-audit-source", reason: "The interview explicitly describes the committee evidence need" }];
    await scoped(() => db().insert(kernel.priorityPlacements).values({ gap_id: id, axis_scores: { decision_impact: 80, time_pressure: 75 }, suggested_band: "high", suggested_rationale: "The comparison supports the committee decision", suggested_references: references, band: "high", validated: false, at: "2026-01-01T00:00:00.000Z" }));
    const current = (await scoped(listPlacements)).find(row => row.gap_id === id)!;
    expect((await scoped(() => gapRecord(id)))?.priority).toMatchObject({ version: current.version, suggested_rationale: current.suggested_rationale });
    const inspected = await scoped(() => referenceGET(new Request(`http://localhost/api/plan/references?gap_id=${id}`)));
    expect(inspected.status).toBe(200);
    const inspectedBody = await inspected.json();
    expect(inspectedBody).toMatchObject({ version: current.version, references });
    expect(inspectedBody.references.find((ref: { entity_type: string }) => ref.entity_type === "source")).toMatchObject({ excerpt: "Comparative evidence is required for the committee.", href: "/sources/kan132-audit-source" });
    const missing = await scoped(() => referenceGET(new Request("http://localhost/api/plan/references?gap_id=foreign-gap")));
    expect(missing.status).toBe(404);
    const accepted = await post({ action: "accept_priority_suggestion", gap_id: id, band: "high", expected_version: current.version, reason: "Inspected the supplied evidence need" });
    expect(accepted.status).toBe(200);
    expect(accepted.body.placement).toMatchObject({ validated: true, rationale: "The comparison supports the committee decision", suggested_references: references });
    const entry = (await scoped(() => entityHistory([id]))).find(row => row.field === "placement")!;
    expect(entry).toMatchObject({ rationale: "Inspected the supplied evidence need", actor_principal: owner, supporting_references: references });
    const audit = await listAuditEvents({ entity_id: id, category: "plan" });
    expect(audit.events.some(row => JSON.stringify(row).includes("supporting_references"))).toBe(true);
    // Simulate older/invalid persisted model output through the existing persistence fixture boundary.
    for (const references of [[], [{ ...reference, entity_id: "not-in-this-workspace" }], [{ ...reference, entity_id: gapId }], [{ ...reference, reason: "" }]]) {
      await scoped(() => db().execute(sql`UPDATE priority_placements SET validated = false, human_band = false, suggested_references = ${JSON.stringify(references)}::jsonb WHERE gap_id = ${id}`));
      const before = (await scoped(listPlacements)).find(row => row.gap_id === id)!;
      const history = await scoped(() => entityHistory([id]));
      const denied = await post({ action: "accept_priority_suggestion", gap_id: id, band: "high", expected_version: before.version, reason: "Cannot accept unsupported output" });
      expect(denied.status).toBe(400);
      expect(denied.body.error).toMatch(/Supporting references/);
      expect((await scoped(listPlacements)).find(row => row.gap_id === id)).toEqual(before);
      expect(await scoped(() => entityHistory([id]))).toEqual(history);
    }
    await scoped(() => db().execute(sql`UPDATE priority_placements SET needs_review = true, suggested_references = ${JSON.stringify([reference])}::jsonb WHERE gap_id = ${id}`));
    const changedContext = (await scoped(listPlacements)).find(row => row.gap_id === id)!;
    const staleSupport = await post({ action: "accept_priority_suggestion", gap_id: id, band: "high", expected_version: changedContext.version, reason: "Cannot endorse stale model context" });
    expect(staleSupport.status).toBe(400);
    expect(staleSupport.body.error).toMatch(/manual judgement/);
    const beforeManual = (await scoped(listPlacements)).find(row => row.gap_id === id)!;
    const manual = await post({ action: "validate_band", gap_id: id, band: "high", expected_version: beforeManual.version, reason: "My explicit judgement from committee experience" });
    expect(manual.status).toBe(200);
    expect((await scoped(() => entityHistory([id]))).find(row => row.rationale === "My explicit judgement from committee experience")?.supporting_references).toEqual([]);
  });

  it("rolls back supported acceptance and its references if the audit insert fails", async () => {
    const id = await scoped(() => createReviewedGap({ statement: "No comparative survival evidence." }));
    await scoped(() => db().insert(kernel.priorityPlacements).values({ gap_id: id, axis_scores: { decision_impact: 80 }, suggested_band: "high", suggested_rationale: "Missing survival evidence informs access", suggested_references: [{ entity_type: "gap", entity_id: id, reason: "The statement identifies the missing survival evidence" }], band: "high", validated: false, at: "2026-01-01T00:00:00.000Z" }));
    const before = (await scoped(listPlacements)).find(row => row.gap_id === id)!;
    const history = await scoped(() => entityHistory([id]));
    await scoped(async () => {
      await db().execute(sql.raw("CREATE FUNCTION fail_supported_priority() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected supported-priority audit failure'; END $$"));
      await db().execute(sql.raw("CREATE TRIGGER fail_supported_priority BEFORE INSERT ON edit_records FOR EACH ROW EXECUTE FUNCTION fail_supported_priority()"));
    });
    try {
      const failed = await post({ action: "accept_priority_suggestion", gap_id: id, band: "high", expected_version: before.version, reason: "Reviewed the supplied evidence statement" });
      expect(failed.status).toBe(400);
      expect((await scoped(listPlacements)).find(row => row.gap_id === id)).toEqual(before);
      expect(await scoped(() => entityHistory([id]))).toEqual(history);
    } finally {
      await scoped(async () => {
        await db().execute(sql.raw("DROP TRIGGER fail_supported_priority ON edit_records"));
        await db().execute(sql.raw("DROP FUNCTION fail_supported_priority()"));
      });
    }
  });

  it("refuses all priority actions for a viewer and prevents cross-workspace writes", async () => {
    const current = (await scoped(listPlacements)).find((row) => row.gap_id === gapId)!;
    const history = await scoped(() => entityHistory([gapId]));
    const viewer = `viewer-${owner}`;
    await inviteMember({ workspace_id: workspace.id, email: viewer, by: owner });
    await signIn("viewer", viewer);
    try {
      for (const action of ["set_placement", "move_placement", "validate_band", "accept_priority_suggestion"]) {
        const result = await post({ action, band: "high", x_axis: "decision_impact", y_axis: "time_pressure", x: 80, y: 80, reason: "Forged viewer decision", expected_version: current.version });
        expect(result.status).toBe(403);
      }
    } finally { await signIn(); }
    const other = await createWorkspace({ name: "KAN129 other workspace", owner });
    const session = await signIn();
    jar.set(WORKSPACE_COOKIE, workspaceCookieValue(other.id, session.id));
    try {
      const response = await withWorkspace(other.id, () => POST(new Request("http://localhost/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "validate_band", gap_id: gapId, band: "high", reason: "Wrong workspace", expected_version: current.version }) })));
      expect(response.status).toBe(400);
      expect(await withWorkspace(other.id, listPlacements)).toEqual([]);
    } finally {
      await sharedDb().execute(sql.raw(`DROP SCHEMA IF EXISTS "${other.schema_name}" CASCADE`));
      await signIn();
    }
    expect((await scoped(listPlacements)).find((row) => row.gap_id === gapId)).toEqual(current);
    expect(await scoped(() => entityHistory([gapId]))).toEqual(history);
  });

});
