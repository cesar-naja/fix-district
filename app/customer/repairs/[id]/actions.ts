"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/access";
import type { ApprovePlanState } from "@/lib/repairs/approval-state";
import { isValidRepairId } from "@/lib/repairs/schema";
import { approveRepairPlan } from "@/lib/repairs/server";

const APPROVE_FAILED =
  "We couldn’t save your approval. The repair is still Plan Ready. Please try again.";

/**
 * Approves the published repair plan and moves a Plan Ready repair to
 * Approved.
 *
 * Only the request ID is read from the form. The owner is the signed-in
 * customer, the new status is fixed here, and the store only ever applies
 * Plan Ready → Approved for the owner, so a posted "status", owner, or plan
 * text is never looked at.
 */
export async function approvePlan(
  _previous: ApprovePlanState,
  formData: FormData,
): Promise<ApprovePlanState> {
  // Server Actions are public endpoints: check access here, every time.
  await requireRole("customer");

  const id = formData.get("repairId");
  if (!isValidRepairId(id)) return { status: "error", message: APPROVE_FAILED };

  const result = await approveRepairPlan(id);
  if (!result.ok) {
    switch (result.reason) {
      case "not_found":
        return { status: "error", message: "This repair request no longer exists." };
      case "not_plan_ready":
        return {
          status: "error",
          message:
            "A repair plan can only be approved while the repair is Plan Ready. Reload the page to see its current status.",
        };
      default:
        return { status: "error", message: APPROVE_FAILED };
    }
  }

  // Re-render this page with the saved status, and drop any client-side copy
  // of the list and the technician's pages so they show it the next time.
  revalidatePath(`/customer/repairs/${id}`);
  revalidatePath("/customer");
  revalidatePath(`/technician/repairs/${id}`);
  revalidatePath("/technician");
  return { status: "success" };
}
