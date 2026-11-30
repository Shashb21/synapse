"use client";

import { requestErrorMessage } from "@/lib/post-json";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Check, ChevronsUpDown, FolderKanban, Loader2, LogOut, Plus, Settings, ShieldCheck, UserRound } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { DemoBadge } from "./demo-badge";
import { sendJson, WORKSPACE_ROLE_LABELS, type WorkspaceTagModel } from "./model";

/**
 * The workspace you are working in. Press it to switch workspace, start a new
 * one, manage them, turn the workspace's AI assistance on or off, or sign out. Every page of the customer app shows it, so
 * which client's plan you are editing is never in doubt.
 */
export function WorkspaceTag({ tag, dense }: { tag: WorkspaceTagModel; dense?: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function switchTo(id: string) {
    if (id === tag.current.id) return;
    setPending(id);
    setError(null);
    try {
      await sendJson("/api/workspaces/select", { workspace_id: id });
      // A full load, so nothing from the previous workspace survives in client state.
      window.location.assign("/");
    } catch (err) {
      setPending(null);
      setError(requestErrorMessage(err, "Could not switch workspace. Check the current state before trying again. If this continues, contact your Synapse administrator."));
    }
  }

  async function signOut() {
    setPending("sign-out");
    try {
      await sendJson("/api/auth/logout", {});
    } finally {
      window.location.assign("/login");
    }
  }

  const initial = tag.current.name.trim().charAt(0).toUpperCase() || "W";

  return (
    <div className="grid gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger
          data-testid="workspace-tag"
          aria-label={`Workspace: ${tag.current.name}${tag.current.demo ? " (demo data)" : ""}. Switch workspace`}
          title={`Workspace: ${tag.current.name}${tag.current.demo ? " (demo data)" : ""}`}
          className={cn(
            "flex w-full items-center gap-2 rounded-md border border-sidebar-border bg-sidebar-accent/40 text-left text-sidebar-foreground transition-colors hover:bg-sidebar-accent",
            dense ? "h-9 border-transparent bg-transparent px-[3px] group-data-[open=true]/rail:border-sidebar-border group-data-[open=true]/rail:bg-sidebar-accent/40 group-has-[:focus-visible]/rail:border-sidebar-border" : "h-9 px-2",
          )}
        >
          <span
            aria-hidden
            className="flex size-5 shrink-0 items-center justify-center rounded bg-primary/80 text-caption font-semibold text-primary-foreground"
          >
            {initial}
          </span>
          <span className={cn("min-w-0 flex-1", dense && "opacity-0 transition-opacity group-data-[open=true]/rail:opacity-100 group-has-[:focus-visible]/rail:opacity-100")}>
            <span className="flex items-center gap-1.5 text-caption uppercase tracking-wide text-sidebar-foreground/60">
              Workspace
              {tag.current.demo ? <DemoBadge testId="workspace-tag-demo" /> : null}
            </span>
            <span className="block truncate text-callout font-medium" data-testid="workspace-tag-name">
              {tag.current.name}
            </span>
          </span>
          <ChevronsUpDown className={cn("size-3.5 shrink-0 opacity-60", dense && "opacity-0 transition-opacity group-data-[open=true]/rail:opacity-100 group-has-[:focus-visible]/rail:opacity-100 group-data-[open=true]/rail:opacity-60")} aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-64 min-w-64" align="start">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Switch workspace</DropdownMenuLabel>
            {tag.workspaces.map((ws) => (
              <DropdownMenuItem
                key={ws.id}
                data-testid="workspace-option"
                onClick={() => void switchTo(ws.id)}
                aria-current={ws.id === tag.current.id ? "true" : undefined}
              >
                <FolderKanban aria-hidden />
                <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                {ws.demo ? <DemoBadge /> : null}
                <span className="text-caption text-muted-foreground">{WORKSPACE_ROLE_LABELS[ws.role]}</span>
                {pending === ws.id ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : ws.id === tag.current.id ? (
                  <Check aria-label="Current workspace" />
                ) : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>Workspace settings</DropdownMenuLabel>
            <DropdownMenuItem onClick={() => router.push(`/workspaces/${encodeURIComponent(tag.current.id)}`)}>
              <Settings aria-hidden />
              This workspace&apos;s settings
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => router.push("/workspaces?new=1")}>
            <Plus aria-hidden />
            New workspace
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => router.push("/workspaces")}>
            <Settings aria-hidden />
            Manage workspaces
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className="font-normal">
              Signed in as <span className="font-medium text-foreground">{tag.person.name}</span>
              {tag.person.email ? <span className="block truncate">{tag.person.email}</span> : null}
            </DropdownMenuLabel>
            <DropdownMenuItem onClick={() => router.push("/account")}>
              <UserRound aria-hidden />
              Your account
            </DropdownMenuItem>
            {tag.person.owner ? (
              <DropdownMenuItem onClick={() => router.push("/admin")}>
                <ShieldCheck aria-hidden />
                Admin
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onClick={() => void signOut()} disabled={pending === "sign-out"}>
              <LogOut aria-hidden />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
