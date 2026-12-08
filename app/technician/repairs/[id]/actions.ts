"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/access";
import type { PublishPlanState } from "@/lib/repairs/plan-state";
import type { StartReviewState } from "@/lib/repairs/review-state";
import { isValidRepairId, validatePlanInput } from "@/lib/repairs/schema";
import { publishRepairPlan, startRepairReview } from "@/lib/repairs/server";

const SAVE_FAILED =
  "We couldn’t save the change. The status shown is the last saved one. Please try again.";

/**
 * Moves a Submitted repair request to In Review.
 *
 * Only the request ID is read from the form. The new status is fixed here and
 * the store only ever applies Submitted → In Review, so a posted "status" (or
 * any other field) is never looked at.
 */
export async function startReview(
  _previous: StartReviewState,
  formData: FormData,
): Promise<StartReviewState> {
  // Server Actions are public endpoints: check access here, every time.
  await requireRole("technician");

  const id = formData.get("repairId");
  if (!isValidRepairId(id)) {
    return { status: "error", message: SAVE_FAILED };
  }

  const result = await startRepairReview(id);
  if (!result.ok) {
    return {
      status: "error",
      message:
        result.reason === "not_found"
          ? "This repair request no longer exists."
          : SAVE_FAILED,
    };
  }

  // Re-render this page with the saved status, and drop any client-side copy
  // of the queue and the customer's pages so they show it the next time.
  revalidatePath(`/technician/repairs/${id}`);
  revalidatePath("/technician");
  revalidatePath(`/customer/repairs/${id}`);
  revalidatePath("/customer");
  return { status: "success" };
}

const PLAN_SAVE_FAILED =
  "We couldn’t publish the repair plan. The repair is still In Review and nothing was shared with the customer. Your text is kept below. Please try again.";

/**
 * Publishes the diagnosis ("What we found") and proposed repair, and moves an
 * In Review repair to Plan Ready in one operation.
 *
 * Only the request ID and the two plan fields are read from the form. The new
 * status is fixed here and the store only ever applies In Review → Plan Ready,
 * so a posted "status" (or any other field) is never looked at.
 */
export async function publishPlan(
  _previous: PublishPlanState,
  formData: FormData,
): Promise<PublishPlanState> {
  // Server Actions are public endpoints: check access here, every time.
  await requireRole("technician");

  const checked = validatePlanInput({
    findings: formData.get("findings"),
    proposedRepair: formData.get("proposedRepair"),
  });
  if (!checked.ok) {
    return { status: "error", errors: checked.errors, values: checked.values };
  }

  const failed = (message: string): PublishPlanState => ({
    status: "error",
    message,
    errors: {},
    values: checked.data,
  });

  const id = formData.get("repairId");
  if (!isValidRepairId(id)) return failed(PLAN_SAVE_FAILED);

  const result = await publishRepairPlan(id, checked.data);
  if (!result.ok) {
    switch (result.reason) {
      case "not_found":
        return failed("This repair request no longer exists.");
      case "not_in_review":
        return failed(
          "A repair plan can only be published while the repair is In Review. Reload the page to see its current status.",
        );
      default:
        return failed(PLAN_SAVE_FAILED);
    }
  }

  revalidatePath(`/technician/repairs/${id}`);
  revalidatePath("/technician");
  revalidatePath(`/customer/repairs/${id}`);
  revalidatePath("/customer");
  return { status: "success" };
}
