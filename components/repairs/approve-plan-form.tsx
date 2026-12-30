"use client";

import { useActionState } from "react";
import {
  INITIAL_APPROVAL_STATE,
  type ApprovePlanState,
} from "@/lib/repairs/approval-state";

type Props = {
  repairId: string;
  action: (
    previous: ApprovePlanState,
    formData: FormData,
  ) => Promise<ApprovePlanState>;
};

/**
 * "Approve repair plan" for the owner of a Plan Ready repair. The page only
 * renders this while the saved status is Plan Ready; after a successful save
 * the page re-renders with Approved and this form is gone. On failure the
 * status shown on the page is left untouched (it is the last one the server
 * confirmed) and the button stays so the customer can try again.
 */
export function ApprovePlanForm({ repairId, action }: Props) {
  const [state, formAction, isPending] = useActionState(action, INITIAL_APPROVAL_STATE);

  if (state.status === "success" && !isPending) return null;

  return (
    <form
      action={formAction}
      aria-busy={isPending}
      aria-labelledby="approve-plan-heading"
      className="mt-6 grid gap-3 border-2 border-ink bg-paper p-6 sm:p-8"
    >
      <h2 id="approve-plan-heading" className="font-bold">
        Approve this plan
      </h2>
      <p className="text-ink-soft">
        Approving tells the technician you accept the proposed repair.
      </p>
      <input type="hidden" name="repairId" value={repairId} />
      {state.status === "error" && !isPending ? (
        <p role="alert" className="font-semibold text-accent">
          {state.message}
        </p>
      ) : null}
      <div>
        <button
          type="submit"
          disabled={isPending}
          className="inline-flex min-h-12 items-center justify-center border-2 border-accent bg-accent px-6 py-3 font-display text-sm font-bold uppercase tracking-[0.14em] text-paper transition-colors hover:border-ink hover:bg-ink disabled:cursor-not-allowed disabled:border-muted disabled:bg-muted"
        >
          {isPending ? "Approving…" : "Approve repair plan"}
        </button>
      </div>
      <p role="status" className="text-sm text-ink-soft">
        {isPending ? "Saving your approval…" : ""}
      </p>
    </form>
  );
}
