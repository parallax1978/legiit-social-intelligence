"use client";

import { useActionState } from "react";
import { Field, Input, Select, Switch } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { rangeText, type FieldDescriptor, type PolicySection } from "@/lib/admin/policy-fields";
import { IDLE_RESULT, type ActionResult } from "@/lib/admin/types";
import { cn } from "@/lib/ui/cn";
import type { ConsoleAction } from "./ActionForm";

function inputId(section: string, path: string): string {
  return `p-${section}-${path}`.replace(/[^A-Za-z0-9_-]/g, "-");
}

function FieldControl({ field, sectionKey, value, error }: { field: FieldDescriptor; sectionKey: string; value: string; error: string | undefined }) {
  const id = inputId(sectionKey, field.path);
  const describedBy = error ? `${id}-error` : `${id}-hint`;
  const hint = (
    <>
      {field.help} <span className="text-subtle">Allowed: {rangeText(field)}.</span>
    </>
  );
  if (field.kind === "boolean") {
    return (
      <div className="flex flex-col gap-1.5">
        <Switch id={id} name={field.path} defaultChecked={value === "true"} label={field.label} hint={hint} aria-describedby={error ? `${id}-error` : undefined} />
        {error ? (
          <p id={`${id}-error`} role="alert" className="text-small text-danger">
            {error}
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <Field label={field.label} htmlFor={id} hint={hint} error={error}>
      {field.kind === "enum" ? (
        <Select id={id} name={field.path} defaultValue={value} aria-invalid={error ? true : undefined} aria-describedby={describedBy}>
          {(field.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </Select>
      ) : (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            name={field.path}
            defaultValue={value}
            inputMode={field.kind === "text" ? "text" : "decimal"}
            type={field.kind === "text" ? "text" : "number"}
            step={field.kind === "int" ? 1 : field.kind === "number" ? "any" : undefined}
            min={field.min ?? undefined}
            max={field.max ?? undefined}
            required
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            className="nums max-w-[16rem]"
          />
          {field.unit && field.kind !== "text" ? <span className="text-small text-muted">{field.unit}</span> : null}
        </div>
      )}
    </Field>
  );
}

/** One section of the policy as a form. Values are checked again on the server. */
export function PolicySectionForm({ section, values, action }: { section: PolicySection; values: Record<string, string>; action: ConsoleAction }) {
  const [state, formAction] = useActionState<ActionResult, FormData>(action, IDLE_RESULT);
  // After a refused save the form shows what was submitted. A switch that was off is absent from
  // the submitted values, so it is put back as off rather than as the stored value.
  const submitted = state.status === "error" ? state.values : undefined;
  const shown: Record<string, string> = submitted
    ? Object.fromEntries(
        section.fields.map((f) => {
          if (f.kind === "boolean") {
            const raw = submitted[f.path];
            return [f.path, raw !== undefined && raw !== "" && raw !== "off" && raw !== "false" ? "true" : "false"];
          }
          return [f.path, submitted[f.path] ?? values[f.path] ?? ""];
        }),
      )
    : values;
  return (
    <form action={formAction} className="flex flex-col gap-5">
      <input type="hidden" name="section" value={section.key} />
      <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">
        {section.fields.map((field) => (
          <FieldControl key={field.path} field={field} sectionKey={section.key} value={shown[field.path] ?? ""} error={state.fieldErrors?.[field.path]} />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton variant="primary" size="sm">
          Save {section.title.toLowerCase()}
        </SubmitButton>
        {state.status !== "idle" && state.message ? (
          <p role={state.status === "error" ? "alert" : "status"} className={cn("text-small", state.status === "error" ? "text-danger" : "text-positive")}>
            {state.message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
