/** Result passed from the "Approve repair plan" action back to its button. */
export type ApprovePlanState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | { status: "success" };

export const INITIAL_APPROVAL_STATE: ApprovePlanState = { status: "idle" };
