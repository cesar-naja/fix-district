"use client";

import { useActionState, useEffect, useRef, useState, type FormEvent } from "react";
import { INITIAL_PLAN_STATE, type PublishPlanState } from "@/lib/repairs/plan-state";
import {
  EMPTY_PLAN_VALUES,
  PLAN_FIELD_LABEL,
  PLAN_LIMITS,
  validatePlanInput,
  type PlanFieldErrors,
  type PlanFieldName,
  type PlanFormValues,
} from "@/lib/repairs/schema";

type Props = {
  repairId: string;
  action: (
    previous: PublishPlanState,
    formData: FormData,
  ) => Promise<PublishPlanState>;
};

const controlClass =
  "block w-full min-h-12 border-2 border-ink bg-white px-3 py-2.5 text-ink placeholder:text-muted aria-[invalid=true]:border-accent aria-[invalid=true]:border-4";

const FIELD_ORDER: PlanFieldName[] = ["findings", "proposedRepair"];

const FIELD_HINT: Record<PlanFieldName, string> = {
  findings: "Explain the cause of the problem in plain language for the customer.",
  proposedRepair: "Describe the repair you recommend, in plain language.",
};

function fieldId(name: PlanFieldName) {
  return `plan-${name}`;
}

/**
 * "Publish repair plan" for an In Review repair. The page only renders this
 * while the saved status is In Review; after a successful save the page
 * re-renders with Plan Ready and the published plan, and this form is gone.
 * On failure the typed text is kept so the technician can retry as-is.
 */
export function PublishPlanForm({ repairId, action }: Props) {
  const [state, formAction, isPending] = useActionState(action, INITIAL_PLAN_STATE);
  // Errors found by the in-browser check. The server repeats the same check.
  const [clientErrors, setClientErrors] = useState<PlanFieldErrors | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  const serverError = state.status === "error" ? state : null;
  const errors: PlanFieldErrors = clientErrors ?? serverError?.errors ?? {};
  const message = clientErrors ? undefined : serverError?.message;
  // After a failed save the form is re-filled from what the server received.
  const values: PlanFormValues = serverError?.values ?? EMPTY_PLAN_VALUES;
  const errorFields = FIELD_ORDER.filter((name) => errors[name]);
  const hasProblem = !isPending && (errorFields.length > 0 || Boolean(message));

  useEffect(() => {
    if (hasProblem) summaryRef.current?.focus();
  }, [hasProblem, clientErrors, serverError]);

  if (state.status === "success" && !isPending) return null;

  function checkBeforeSending(event: FormEvent<HTMLFormElement>) {
    const data = new FormData(event.currentTarget);
    const result = validatePlanInput({
      findings: data.get("findings"),
      proposedRepair: data.get("proposedRepair"),
    });
    if (result.ok) {
      setClientErrors(null);
    } else {
      event.preventDefault();
      setClientErrors(result.errors);
    }
  }

  function describedBy(name: PlanFieldName) {
    return [`${fieldId(name)}-hint`, errors[name] ? `${fieldId(name)}-error` : undefined]
      .filter(Boolean)
      .join(" ");
  }

  function field(name: PlanFieldName) {
    const error = errors[name];
    return (
      <div className="mt-6">
        <label htmlFor={fieldId(name)} className="mb-2 block font-semibold">
          {PLAN_FIELD_LABEL[name]} <span className="label text-muted">Required</span>
        </label>
        <p id={`${fieldId(name)}-hint`} className="mb-2 text-sm text-ink-soft">
          {FIELD_HINT[name]} Up to {PLAN_LIMITS[name].max.toLocaleString("en-US")} characters.
        </p>
        <textarea
          id={fieldId(name)}
          name={name}
          rows={5}
          maxLength={PLAN_LIMITS[name].max}
          defaultValue={values[name]}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(name)}
          className={controlClass}
        />
        {error ? (
          <p id={`${fieldId(name)}-error`} className="mt-2 font-semibold text-accent">
            <span className="label mr-2">Error</span>
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <form
      action={formAction}
      onSubmit={checkBeforeSending}
      noValidate
      aria-busy={isPending}
      aria-labelledby="plan-form-heading"
      className="mt-10 border-2 border-ink bg-paper p-6 sm:p-8"
    >
      <h2 id="plan-form-heading" className="display text-2xl sm:text-3xl">
        Repair plan
      </h2>
      <p className="mt-2 text-ink-soft">
        The customer sees both fields once you publish. Publishing does not
        authorize the repair.
      </p>
      <input type="hidden" name="repairId" value={repairId} />

      {hasProblem ? (
        <div
          ref={summaryRef}
          tabIndex={-1}
          role="alert"
          aria-labelledby="plan-form-problem"
          className="mt-6 border-2 border-accent bg-white p-5"
        >
          <p id="plan-form-problem" className="font-bold text-accent">
            {errorFields.length > 0
              ? "Please fix the following before publishing:"
              : "The repair plan was not published."}
          </p>
          {message ? <p className="mt-2 text-ink">{message}</p> : null}
          {errorFields.length > 0 ? (
            <ul className="mt-2 list-disc pl-5">
              {errorFields.map((name) => (
                <li key={name}>
                  <a
                    href={`#${fieldId(name)}`}
                    className="font-semibold text-accent underline underline-offset-4"
                  >
                    {PLAN_FIELD_LABEL[name]}: {errors[name]}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {field("findings")}
      {field("proposedRepair")}

      <div className="mt-8 flex flex-wrap items-center gap-4">
        <button
          type="submit"
          disabled={isPending}
          className="inline-flex min-h-12 items-center justify-center border-2 border-accent bg-accent px-6 py-3 font-display text-sm font-bold uppercase tracking-[0.14em] text-paper transition-colors hover:border-ink hover:bg-ink disabled:cursor-not-allowed disabled:border-muted disabled:bg-muted"
        >
          {isPending ? "Publishing…" : "Publish repair plan"}
        </button>
        <p role="status" className="text-sm text-ink-soft">
          {isPending ? "Publishing the repair plan…" : ""}
        </p>
      </div>
    </form>
  );
}
