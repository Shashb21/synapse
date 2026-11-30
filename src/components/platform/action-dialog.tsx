"use client";

import { useId, useState } from "react";
import { usePageRefresh } from "@/components/platform/use-page-refresh";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { ACTOR_FUNCTIONS, FUNCTION_LABELS, type ActorFunction } from "@/lib/iegp/enums";
import { tacticDatesError } from "@/lib/iegp/tactic-dates";
import { postJson } from "@/lib/post-json";

export type ActionField = {
  name: string;
  label: string;
  type?: "text" | "textarea" | "number" | "date" | "select";
  options?: { value: string; label: string }[];
  defaultValue?: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  /** Send one trimmed nonempty value per line as a JSON array. */
  serialize?: "lines";
  /** Checks the typed value before anything is sent; returns the message to show, or null. */
  validate?: (value: string) => string | null;
};

export type ActionIdentity = {
  signed_in: boolean;
  actor_name: string;
  actor_function: ActorFunction;
};

/**
 * One dialog for every platform mutation. It collects the fields an action needs,
 * always collects the rationale when the action records an edit, and posts to the
 * module API.
 */
/**
 * Many rows share a button label ("Set dates"); a title that starts with it
 * ("Set dates for an activity under …") tells them apart for a screen reader,
 * and still contains the visible words.
 */
export function triggerName(label: string, title?: string): string | undefined {
  if (!title || title === label) return undefined;
  return title.toLowerCase().startsWith(label.toLowerCase()) ? title : undefined;
}

export function ActionDialog({
  endpoint,
  payload,
  fields = [],
  label,
  title,
  description,
  confirmLabel,
  rationaleLabel,
  rationaleFieldName = "rationale",
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  requireRationale = true,
  identity,
  variant = "outline",
  size = "sm",
  className,
  trigger,
  triggerContent,
  validateForm,
  protectUnsavedChanges = false,
  onSuccess,
}: {
  protectUnsavedChanges?: boolean;
  /** Run with the saved server result as refreshed data arrives. */
  onSuccess?: (result: Record<string, unknown>) => void;
  endpoint: string;
  payload: Record<string, unknown>;
  fields?: ActionField[];
  label: string;
  title?: string;
  description?: string;
  confirmLabel?: string;
  rationaleLabel?: string;
  rationaleFieldName?: "rationale" | "reason";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  requireRationale?: boolean;
  identity: ActionIdentity;
  variant?: "default" | "outline" | "ghost" | "secondary";
  size?: "sm" | "default" | "icon-sm";
  className?: string;
  trigger?: React.ReactElement | null;
  /** Shown on the trigger instead of `label` (e.g. an icon); `title` then names the button. */
  triggerContent?: React.ReactNode;
  /** A check across fields (by name, as typed) once each field passes its own; message or null. */
  validateForm?: (values: Record<string, string>) => string | null;
}) {
  const { refreshing, refresh } = usePageRefresh();
  const formId = useId();
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const [openedPayload, setOpenedPayload] = useState(payload);
  const [openedFields, setOpenedFields] = useState(fields);
  function setOpen(value: boolean) {
    setLocalOpen(value);
    controlledOnOpenChange?.(value);
  }
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<string | null>(null);
  const errorId = `${formId}-error`;
  const [actorName, setActorName] = useState(identity.signed_in ? identity.actor_name : "");
  const [actorFunction, setActorFunction] = useState<ActorFunction>(identity.actor_function);

  async function submit(form: HTMLFormElement) {
    if (pending || refreshing || unconfirmed) return;
    const data = new FormData(form);
    const rationale = String(data.get(rationaleFieldName) ?? "").trim();
    setError(null);
    setInvalidField(null);
    if (requireRationale && rationale.length < 3) {
      setInvalidField(rationaleFieldName);
      setError(rationaleFieldName === "reason" ? "A meaningful reason is required. It is stored with the decision." : "A short rationale is required. It is stored with the edit.");
      return;
    }
    if (!identity.signed_in && !actorName.trim()) {
      setInvalidField("actor_name");
      setError("Type your name so the edit has an actor.");
      return;
    }
    const extra: Record<string, unknown> = {};
    const typed: Record<string, string> = {};
    for (const field of openedFields) {
      const value = data.get(field.name);
      if (value !== null) extra[field.name] = field.serialize === "lines" ? String(value).split(/\r?\n/).map(line => line.trim()).filter(Boolean) : field.type === "number" ? Number(value) : String(value);
      typed[field.name] = String(value ?? "");
      if (field.required && !String(value ?? "").trim()) {
        setInvalidField(field.name);
        setError(`${field.label} is required.`);
        return;
      }
      const invalid = field.validate?.(String(value ?? ""));
      if (invalid) {
        setInvalidField(field.name);
        setError(invalid);
        return;
      }
    }
    // A tactic's dates, checked as the server will (KAN-68); a server page can't pass validateForm.
    const invalid =
      ("evidence_available" in typed ? tacticDatesError(typed.start_date, typed.evidence_available) : null) ??
      validateForm?.(typed);
    if (invalid) {
      setError(invalid);
      return;
    }
    setPending(true);
    const res = await postJson(endpoint, {
        ...openedPayload,
        ...extra,
        [rationaleFieldName]: rationale,
        actor_name: actorName.trim() || identity.actor_name,
        actor_function: actorFunction,
      });
    const json = res.json as Record<string, unknown> & { error?: string };
    setPending(false);
    if (!res.ok) {
      setUnconfirmed(res.outcome === "unknown");
      setError(json.error ?? "We couldn’t complete this change. Check the current state before trying again.");
      return;
    }
    setError(null);
    // The dialog closes as the refreshed data arrives, so the page never shows the old value.
    refresh(() => { setOpen(false); onSuccess?.(json); });
  }

  function onOpenChange(next: boolean) {
    // Each opening starts clean: an error from an earlier attempt does not linger.
    if (next) {
      setDirty(false);
      setOpenedPayload(payload);
      setOpenedFields(fields);
      setError(null);
      setInvalidField(null);
      setPending(false);
    }
    if (!next && protectUnsavedChanges && (pending || refreshing || (dirty && !window.confirm("Discard unsaved changes?")))) return;
    setOpen(next);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger !== null ? <DialogTrigger
        render={trigger ?? <Button size={size} variant={variant} className={className} />}
        aria-label={triggerContent ? (title ?? label) : triggerName(label, title)}
        title={triggerContent ? (title ?? label) : undefined}
      >
        {triggerContent ?? label}
      </DialogTrigger> : null}
      <DialogContent className="z-[60] sm:max-w-md">
        <form
          id={formId}
          noValidate
          aria-describedby={error && !invalidField ? errorId : undefined}
          onChange={() => setDirty(true)}
          onSubmit={(event) => {
            event.preventDefault();
            void submit(event.currentTarget);
          }}
        >
          <DialogHeader>
            <DialogTitle>{title ?? label}</DialogTitle>
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </DialogHeader>
          <div className="grid gap-3 py-3">
            {openedFields.map((field) => (
              // A new default (the page refreshed after a save) remounts the control: Base UI
              // refuses to change an uncontrolled field's default in place (KAN-68).
              <label key={`${field.name}:${field.defaultValue ?? ""}`} className="grid gap-1 text-callout text-muted-foreground">
                {field.label}{field.required ? " (required)" : ""}
                {field.type === "textarea" ? (
                  <Textarea name={field.name} rows={3} defaultValue={field.defaultValue} placeholder={field.placeholder}
                    required={field.required} aria-required={field.required || undefined}
                    aria-invalid={invalidField === field.name || undefined}
                    aria-describedby={invalidField === field.name ? errorId : undefined} />
                ) : field.type === "select" ? (
                  <select
                    name={field.name}
                    required={field.required}
                    aria-required={field.required || undefined}
                    aria-invalid={invalidField === field.name || undefined}
                    aria-describedby={invalidField === field.name ? errorId : undefined}
                    defaultValue={field.defaultValue ?? (field.placeholder ? "" : undefined)}
                    className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm text-foreground"
                  >
                    {/* A placeholder means nothing is picked until the person picks it. */}
                    {field.placeholder ? (
                      <option value="" disabled>
                        {field.placeholder}
                      </option>
                    ) : null}
                    {(field.options ?? []).map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <Input
                    name={field.name}
                    required={field.required}
                    aria-required={field.required || undefined}
                    aria-invalid={invalidField === field.name || undefined}
                    aria-describedby={invalidField === field.name ? errorId : undefined}
                    type={field.type ?? "text"}
                    defaultValue={field.defaultValue}
                    placeholder={field.placeholder}
                  />
                )}
                {field.hint ? <span className="text-caption text-muted-foreground/80">{field.hint}</span> : null}
              </label>
            ))}
            {requireRationale ? (
              <label className="grid gap-1 text-callout text-muted-foreground">
                {rationaleLabel ?? "Rationale (required)"}
                <Textarea name={rationaleFieldName} rows={3} placeholder="Why this decision, in one line"
                  required aria-required="true"
                  aria-invalid={invalidField === rationaleFieldName || undefined}
                  aria-describedby={invalidField === rationaleFieldName ? errorId : undefined} />
                <span className="text-caption text-muted-foreground/80">
                  Stored on the edit record.
                </span>
              </label>
            ) : (
              <input type="hidden" name={rationaleFieldName} value="" />
            )}
            {!identity.signed_in ? (
              <div className="grid gap-2 border-t border-border pt-3">
                <label className="grid gap-1 text-callout text-muted-foreground">
                  Name
                  <Input
                    value={actorName}
                    required aria-required="true"
                    aria-invalid={invalidField === "actor_name" || undefined}
                    aria-describedby={invalidField === "actor_name" ? errorId : undefined}
                    placeholder="Your name"
                    onChange={(event) => setActorName(event.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-callout text-muted-foreground">
                  Function
                  <select
                    className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm text-foreground"
                    value={actorFunction}
                    onChange={(event) => setActorFunction(event.target.value as ActorFunction)}
                  >
                    {ACTOR_FUNCTIONS.map((fn) => (
                      <option key={fn} value={fn}>
                        {FUNCTION_LABELS[fn]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {error ? (
              <p id={errorId} role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            {unconfirmed ? <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Check current state</Button> : null}
            <Button type="submit" size="sm" disabled={pending || refreshing || unconfirmed}>
              {pending || refreshing ? "Saving…" : (confirmLabel ?? "Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
