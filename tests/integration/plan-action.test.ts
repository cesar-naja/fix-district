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

import { publishPlan } from "@/app/technician/repairs/[id]/actions";
import { INITIAL_PLAN_STATE } from "@/lib/repairs/plan-state";
import {
  loadMyRepair,
  loadRepairForTechnician,
  saveRepairRequest,
  startRepairReview,
} from "@/lib/repairs/server";
import { clearEmulator, rawRepairDocs } from "../helpers/emulator";

const input = {
  deviceType: "laptop",
  brand: "Dell",
  model: "XPS 13",
  description: "The keyboard stopped responding after a coffee spill.",
};

const plan = {
  findings: "Liquid reached the keyboard ribbon cable and corroded it.",
  proposedRepair: "Clean the logic board and replace the keyboard.",
};

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

async function seed({ review = true, owner = "user_a" } = {}): Promise<string> {
  signInAs(owner, "customer");
  const saved = await saveRepairRequest(input, randomUUID());
  if (!saved.ok) throw new Error("seed failed");
  if (review) {
    signInAs("tech_1", "technician");
    const started = await startRepairReview(saved.id);
    if (!started.ok) throw new Error("start review failed");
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

describe("publishPlan (server action)", () => {
  it("publishes the plan and Plan Ready in one step and refreshes both roles' pages", async () => {
    const id = await seed();
    signInAs("tech_1", "technician");

    const state = await publishPlan(INITIAL_PLAN_STATE, form({ repairId: id, ...plan }));

    expect(state).toEqual({ status: "success" });
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("plan_ready");
    expect(data.plan).toMatchObject(plan);
    const paths = cache.revalidatePath.mock.calls.map(([path]) => path);
    expect(paths).toEqual(
      expect.arrayContaining([
        `/technician/repairs/${id}`,
        "/technician",
        `/customer/repairs/${id}`,
        "/customer",
      ]),
    );

    // After a reload: the technician and the owner see Plan Ready and the plan.
    const forTechnician = await loadRepairForTechnician(id);
    expect(forTechnician.ok && forTechnician.data?.plan).toMatchObject(plan);
    signInAs("user_a", "customer");
    const forOwner = await loadMyRepair(id);
    expect(forOwner.ok && forOwner.data?.status).toBe("plan_ready");
    expect(forOwner.ok && forOwner.data?.plan).toMatchObject(plan);
    // Other customers cannot read it.
    signInAs("user_b", "customer");
    expect(await loadMyRepair(id)).toEqual({ ok: true, data: null });
  });

  it("shows validation messages for blank or whitespace-only text and keeps the repair In Review", async () => {
    const id = await seed();
    signInAs("tech_1", "technician");

    const cases: Record<string, string>[] = [
      { repairId: id },
      { repairId: id, findings: "   ", proposedRepair: "\n\t" },
      { repairId: id, findings: plan.findings, proposedRepair: "   " },
      { repairId: id, findings: "", proposedRepair: plan.proposedRepair },
    ];
    for (const fields of cases) {
      const state = await publishPlan(INITIAL_PLAN_STATE, form(fields));
      expect(state.status).toBe("error");
      if (state.status !== "error") continue;
      expect(Object.keys(state.errors).length).toBeGreaterThan(0);
      // What was typed comes back so the form keeps it.
      expect(state.values.findings).toBe((fields.findings ?? "").trim());
    }

    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("in_review");
    expect(data.plan).toBeUndefined();
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("does not let a Submitted repair skip straight to Plan Ready", async () => {
    const id = await seed({ review: false });
    signInAs("tech_1", "technician");

    const state = await publishPlan(INITIAL_PLAN_STATE, form({ repairId: id, ...plan }));

    expect(state.status).toBe("error");
    expect(state.status === "error" && state.message).toMatch(/only be published while the repair is In Review/);
    expect(state.status === "error" && state.values).toEqual(plan);
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("submitted");
    expect(data.plan).toBeUndefined();
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("rejects customer accounts (even the owner) and signed-out visitors", async () => {
    const id = await seed({ owner: "user_a" });
    const body = form({ repairId: id, ...plan });

    signInAs("user_a", "customer");
    await expect(publishPlan(INITIAL_PLAN_STATE, body)).rejects.toThrow("403");
    signInAs("user_b", "customer");
    await expect(publishPlan(INITIAL_PLAN_STATE, body)).rejects.toThrow("403");
    signedOut();
    await expect(publishPlan(INITIAL_PLAN_STATE, body)).rejects.toThrow("NEXT_REDIRECT");

    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("in_review");
    expect(data.plan).toBeUndefined();
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("ignores any posted status or owner", async () => {
    const id = await seed();
    signInAs("tech_1", "technician");
    await publishPlan(
      INITIAL_PLAN_STATE,
      form({ repairId: id, ...plan, status: "completed", ownerId: "user_x" }),
    );
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("plan_ready");
    expect(data.ownerId).toBe("user_a");
  });

  it("on a failed save keeps the repair In Review and unpublished, returns the text, and can be retried", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await seed();
    signInAs("tech_1", "technician");

    adminHolder.broken = true;
    const failed = await publishPlan(INITIAL_PLAN_STATE, form({ repairId: id, ...plan }));
    expect(failed.status).toBe("error");
    if (failed.status !== "error") throw new Error("expected an error state");
    expect(failed.message).toMatch(/couldn’t publish the repair plan/);
    expect(failed.message).toMatch(/still In Review/);
    expect(failed.values).toEqual(plan);
    expect(cache.revalidatePath).not.toHaveBeenCalled();

    adminHolder.broken = false;
    const [{ data: afterFailure }] = await rawRepairDocs();
    expect(afterFailure.status).toBe("in_review");
    expect(afterFailure.plan).toBeUndefined();

    // Retry with the values the form was re-filled with.
    const retried = await publishPlan(failed, form({ repairId: id, ...failed.values }));
    expect(retried).toEqual({ status: "success" });
    const [{ data }] = await rawRepairDocs();
    expect(data.status).toBe("plan_ready");
    expect(data.plan).toMatchObject(plan);
    log.mockRestore();
  });

  it("returns an error for missing, malformed, or unknown request IDs", async () => {
    signInAs("tech_1", "technician");
    const invalidFields: Record<string, string>[] = [
      { ...plan },
      { ...plan, repairId: "../x" },
      { ...plan, repairId: "0".repeat(40) },
    ];
    for (const fields of invalidFields) {
      const state = await publishPlan(INITIAL_PLAN_STATE, form(fields));
      expect(state.status).toBe("error");
    }
    expect(await rawRepairDocs()).toHaveLength(0);
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });
});
