import type { PlanFieldErrors, PlanFormValues } from "@/lib/repairs/schema";

/** Result passed from the "Publish repair plan" action back to its form. */
export type PublishPlanState =
  | { status: "idle" }
  | {
      status: "error";
      /** Form-level message (save failure, status changed meanwhile). */
      message?: string;
      errors: PlanFieldErrors;
      /** What the technician typed, so the form keeps it for a retry. */
      values: PlanFormValues;
    }
  | { status: "success" };

export const INITIAL_PLAN_STATE: PublishPlanState = { status: "idle" };
