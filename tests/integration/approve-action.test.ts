import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeRequireRole, signInAs, signedOut } from "../helpers/session";

vi.mock("@/lib/auth/access", () => ({
  requireRole: (role: "customer" | "technician") => fakeRequireRole(role),
}));
const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("next/cache", () => cache);
vi.mock("next/server", () => ({ connection: async () => {} }));

const adminHolder = vi.hoisted(() => ({ broken: false }));
vi.mock("@/lib/firebase/admin", async () => {
  const real = await vi.importActual<typeof import("@/lib/firebase/admin")>(
    "@/lib/firebase/admin",
  );
  return {
    ...real,
    getAdminFirestore: () => {
      if (adminHolder.broken) throw new Error("database down");
      return real.getAdminFirestore();
    },
  };
});

import { approvePlan } from "@/app/customer/repairs/[id]/actions";
import { INITIAL_APPROVAL_STATE } from "@/lib/repairs/approval-state";
import {
  approveRepairPlan,
  loadMyRepair,
  loadRepairForTechnician,
  publishRepairPlan,
  saveRepairRequest,
  startRepairReview,
} from "@/lib/repairs/server";
import { clearEmulator, rawRepairDocs } from "../helpers/emulator";

const input = {
  deviceType: "phone",
  brand: "Google",
  model: "Pixel 8",
  description: "The screen flickers and goes black after a few minutes.",
};

const plan = {
  findings: "The display flex cable is damaged near the hinge.",
  proposedRepair: "Replace the display flex cable.",
};

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

type Stage = "submitted" | "in_review" | "plan_ready";

async function seed({ stage = "plan_ready" as Stage, owner = "user_a" } = {}): Promise<string> {
  signInAs(owner, "customer");
  const saved = await saveRepairRequest(input, randomUUID());
  if (!saved.ok) throw new Error("seed failed");
  signInAs("tech_1", "technician");
  if (stage !== "submitted") {
    if (!(await startRepairReview(saved.id)).ok) throw new Error("start review failed");
  }
  if (stage === "plan_ready") {
    if (!(await publishRepairPlan(saved.id, plan)).ok) throw new Error("publish failed");
  }
  signedOut();
  return saved.id;
}

beforeEach(async () => {
  await clearEmulator();
  signedOut();
  adminHolder.broken = false;
  cache.revalidatePath.mockClear();
});

describe("approvePlan (server action)", () => {
  it("moves the owner's Plan Ready repair to Approved and refreshes both roles' pages", async () => {
    const id = await seed();
    signInAs("user_a", "customer");

    const state = await approvePlan(INITIAL_APPROVAL_STATE, form({ repairId: id }));

    expect(state).toEqual({ status: "success" });
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("approved");
    expect(data.plan).toMatchObject(plan);
    const paths = cache.revalidatePath.mock.calls.map(([path]) => path);
    expect(paths).toEqual(
      expect.arrayContaining([
        `/customer/repairs/${id}`,
        "/customer",
        `/technician/repairs/${id}`,
        "/technician",
      ]),
    );

    // After a reload: the owner and the technician see Approved and the plan.
    const forOwner = await loadMyRepair(id);
    expect(forOwner.ok && forOwner.data?.status).toBe("approved");
    expect(forOwner.ok && forOwner.data?.plan).toMatchObject(plan);
    signInAs("tech_1", "technician");
    const forTechnician = await loadRepairForTechnician(id);
    expect(forTechnician.ok && forTechnician.data?.status).toBe("approved");
    expect(forTechnician.ok && forTechnician.data?.plan).toMatchObject(plan);
  });

  it("rejects technicians with a 403 and signed-out visitors with a redirect, changing nothing", async () => {
    const id = await seed();
    const before = await rawRepairDocs();
    const body = form({ repairId: id });

    signInAs("tech_1", "technician");
    await expect(approvePlan(INITIAL_APPROVAL_STATE, body)).rejects.toThrow("403");
    await expect(approveRepairPlan(id)).rejects.toThrow("403");
    signedOut();
    await expect(approvePlan(INITIAL_APPROVAL_STATE, body)).rejects.toThrow("NEXT_REDIRECT");
    await expect(approveRepairPlan(id)).rejects.toThrow("NEXT_REDIRECT");

    expect(await rawRepairDocs()).toEqual(before);
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("does not let another customer approve, and answers as if the repair did not exist", async () => {
    const id = await seed({ owner: "user_a" });
    const before = await rawRepairDocs();

    signInAs("user_b", "customer");
    const state = await approvePlan(INITIAL_APPROVAL_STATE, form({ repairId: id }));

    expect(state).toEqual({ status: "error", message: "This repair request no longer exists." });
    expect(await rawRepairDocs()).toEqual(before);
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("leaves a Submitted or In Review repair in that status", async () => {
    for (const stage of ["submitted", "in_review"] as const) {
      await clearEmulator();
      const id = await seed({ stage });
      signInAs("user_a", "customer");

      const state = await approvePlan(INITIAL_APPROVAL_STATE, form({ repairId: id }));

      expect(state.status).toBe("error");
      expect(state.status === "error" && state.message).toMatch(
        /only be approved while the repair is Plan Ready/,
      );
      const [{ data }] = await rawRepairDocs();
      expect(data.status).toBe(stage);
      expect(data.approvedAt).toBeUndefined();
    }
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("treats a repeated approval as success and leaves it Approved with the plan intact", async () => {
    const id = await seed();
    signInAs("user_a", "customer");
    await approvePlan(INITIAL_APPROVAL_STATE, form({ repairId: id }));
    const [{ data: first }] = await rawRepairDocs();

    const again = await approvePlan(INITIAL_APPROVAL_STATE, form({ repairId: id }));

    expect(again).toEqual({ status: "success" });
    const [{ data }] = await rawRepairDocs();
    expect(data).toEqual(first);
    expect(data.status).toBe("approved");
    expect(data.plan).toMatchObject(plan);
  });

  it("ignores any posted status, owner, or plan text", async () => {
    const id = await seed();
    signInAs("user_a", "customer");
    await approvePlan(
      INITIAL_APPROVAL_STATE,
      form({
        repairId: id,
        status: "completed",
        ownerId: "user_x",
        findings: "forged",
        proposedRepair: "forged",
      }),
    );
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("approved");
    expect(data.ownerId).toBe("user_a");
    expect(data.plan).toMatchObject(plan);
  });

  it("on a failed save shows an error, keeps the repair Plan Ready, and can be retried", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await seed();
    signInAs("user_a", "customer");

    adminHolder.broken = true;
    const failed = await approvePlan(INITIAL_APPROVAL_STATE, form({ repairId: id }));
    expect(failed.status).toBe("error");
    expect(failed.status === "error" && failed.message).toMatch(/couldn’t save your approval/);
    expect(failed.status === "error" && failed.message).toMatch(/still Plan Ready/);
    expect(cache.revalidatePath).not.toHaveBeenCalled();

    adminHolder.broken = false;
    const [{ data: afterFailure }] = await rawRepairDocs();
    expect(afterFailure.status).toBe("plan_ready");
    expect(afterFailure.approvedAt).toBeUndefined();
    const stillReady = await loadMyRepair(id);
    expect(stillReady.ok && stillReady.data?.status).toBe("plan_ready");

    const retried = await approvePlan(failed, form({ repairId: id }));
    expect(retried).toEqual({ status: "success" });
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("approved");
    log.mockRestore();
  });

  it("returns an error for missing, malformed, or unknown request IDs", async () => {
    signInAs("user_a", "customer");
    const invalidFields: Record<string, string>[] = [
      {},
      { repairId: "../x" },
      { repairId: "0".repeat(40) },
    ];
    for (const fields of invalidFields) {
      const state = await approvePlan(INITIAL_APPROVAL_STATE, form(fields));
      expect(state.status).toBe("error");
    }
    expect(await rawRepairDocs()).toHaveLength(0);
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });
});
