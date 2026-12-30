import "server-only";
import { createHash } from "node:crypto";
import { FieldValue, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { Role } from "@/lib/auth/roles";
import {
  INITIAL_STATUS,
  LIST_LIMIT,
  hasPublishedPlan,
  isRepairStatus,
  isValidRepairId,
  isValidRequestKey,
  validatePlanInput,
  validateRepairInput,
  type DeviceType,
  type PlanInput,
  type RepairInput,
  type RepairStatus,
} from "@/lib/repairs/schema";
import type {
  RepairDetail,
  RepairList,
  RepairPlan,
  RepairSummary,
} from "@/lib/repairs/types";

/**
 * Data-access layer for repair requests (Firestore, via Firebase Admin).
 *
 * Every operation takes the authenticated actor and enforces role and
 * ownership itself, so callers cannot skip a check. Firebase Admin bypasses
 * Firestore security rules, which makes these checks the real access control.
 *
 * Application code should not import this file directly; use
 * lib/repairs/server.ts, which resolves the actor from Clerk. This file takes
 * the Firestore instance as a parameter so tests can run it on the emulator.
 */

export const REPAIRS_COLLECTION = "repairRequests";

/** The authenticated user, as resolved by lib/auth/access.ts. */
export type Actor = { userId: string; role: Role };

export class RepairAccessError extends Error {
  constructor(message = "Not allowed.") {
    super(message);
    this.name = "RepairAccessError";
  }
}

export class RepairValidationError extends Error {
  constructor() {
    super("Invalid repair request.");
    this.name = "RepairValidationError";
  }
}

export class RepairDataError extends Error {
  constructor() {
    super("Stored repair data is malformed.");
    this.name = "RepairDataError";
  }
}

function assertActor(actor: Actor, role: Role): void {
  if (
    !actor ||
    typeof actor.userId !== "string" ||
    actor.userId.length === 0 ||
    actor.role !== role
  ) {
    throw new RepairAccessError();
  }
}

/**
 * Deterministic document ID for one customer's one form submission. Because
 * the owner is part of the hash, a retry by the same customer maps to the same
 * document (no duplicate), and nobody can target another customer's document
 * by choosing a key.
 */
export function repairIdFor(userId: string, requestKey: string): string {
  return createHash("sha256")
    .update(`${userId}:${requestKey}`)
    .digest("hex")
    .slice(0, 40);
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === 6 || error.code === "already-exists")
  );
}

function toSummary(id: string, data: FirebaseFirestore.DocumentData): RepairSummary {
  const createdAt: unknown = data.createdAt;
  if (
    !(createdAt instanceof Timestamp) ||
    typeof data.brand !== "string" ||
    typeof data.model !== "string" ||
    !isRepairStatus(data.status) ||
    typeof data.deviceType !== "string"
  ) {
    throw new RepairDataError();
  }
  // Explicit field-by-field copy: nothing else (e.g. ownerId) can leak through.
  return {
    id,
    deviceType: data.deviceType as DeviceType,
    brand: data.brand,
    model: data.model,
    status: data.status,
    createdAt: createdAt.toDate().toISOString(),
  };
}

/**
 * The published plan, or null while no plan has been published. A plan is
 * only ever shown together with the Plan Ready or Approved status, so an
 * unpublished plan can never reach a screen.
 */
function toPlan(status: RepairStatus, data: FirebaseFirestore.DocumentData): RepairPlan | null {
  if (!hasPublishedPlan(status)) return null;
  const plan: unknown = data.plan;
  if (typeof plan !== "object" || plan === null) throw new RepairDataError();
  const { findings, proposedRepair, publishedAt } = plan as Record<string, unknown>;
  if (
    typeof findings !== "string" ||
    typeof proposedRepair !== "string" ||
    !(publishedAt instanceof Timestamp)
  ) {
    throw new RepairDataError();
  }
  return { findings, proposedRepair, publishedAt: publishedAt.toDate().toISOString() };
}

function toDetail(id: string, data: FirebaseFirestore.DocumentData): RepairDetail {
  if (typeof data.description !== "string") throw new RepairDataError();
  const summary = toSummary(id, data);
  return {
    ...summary,
    description: data.description,
    plan: toPlan(summary.status, data),
  };
}

/** Outcome of publishing a plan; null from publishPlan means "no such request". */
export type PublishPlanOutcome =
  | { published: true; status: "plan_ready" }
  /** The request was not In Review, so nothing was written. */
  | { published: false; status: RepairStatus };

/** Outcome of approving a plan; null from approvePlan means "no such request". */
export type ApprovePlanOutcome =
  /** This call moved the request from Plan Ready to Approved. */
  | { approved: true; status: "approved" }
  /**
   * Nothing was written: the request was not Plan Ready. `status` is the
   * stored one, which is "approved" for a repeated approval.
   */
  | { approved: false; status: RepairStatus };

export function createRepairStore(db: Firestore) {
  const collection = db.collection(REPAIRS_COLLECTION);

  function toList(docs: FirebaseFirestore.QueryDocumentSnapshot[]): RepairList {
    const page = docs.slice(0, LIST_LIMIT);
    return {
      items: page.map((doc) => toSummary(doc.id, doc.data())),
      hasMore: docs.length > LIST_LIMIT,
    };
  }

  return {
    /**
     * Saves a customer's request for themselves. Owner, status, and timestamp
     * are assigned here; nothing in `input` can set them. Calling again with the
     * same `requestKey` returns the original request instead of a duplicate.
     */
    async createForCustomer(
      actor: Actor,
      input: unknown,
      requestKey: unknown,
    ): Promise<{ id: string; created: boolean }> {
      assertActor(actor, "customer");
      if (!isValidRequestKey(requestKey)) throw new RepairValidationError();

      // Re-validated here so no caller can bypass the rules by skipping the action.
      const result = validateRepairInput(
        (typeof input === "object" && input !== null ? input : {}) as Partial<
          Record<keyof RepairInput, unknown>
        >,
      );
      if (!result.ok) throw new RepairValidationError();

      const id = repairIdFor(actor.userId, requestKey);
      const ref = collection.doc(id);

      try {
        await ref.create({
          ownerId: actor.userId,
          deviceType: result.data.deviceType,
          brand: result.data.brand,
          model: result.data.model,
          description: result.data.description,
          status: INITIAL_STATUS,
          createdAt: FieldValue.serverTimestamp(),
        });
        return { id, created: true };
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        // A retry of an already-saved submission. Confirm it is really ours.
        const existing = await ref.get();
        if (existing.data()?.ownerId !== actor.userId) throw new RepairAccessError();
        return { id, created: false };
      }
    },

    /** The customer's own requests, newest first, at most LIST_LIMIT. */
    async listForCustomer(actor: Actor): Promise<RepairList> {
      assertActor(actor, "customer");
      const snapshot = await collection
        .where("ownerId", "==", actor.userId)
        .orderBy("createdAt", "desc")
        .limit(LIST_LIMIT + 1)
        .get();
      return toList(snapshot.docs);
    },

    /**
     * One of the customer's own requests. Returns null both when the request
     * does not exist and when it belongs to someone else, so the two cases are
     * indistinguishable to the caller.
     */
    async getForCustomer(actor: Actor, id: string): Promise<RepairDetail | null> {
      assertActor(actor, "customer");
      if (!isValidRepairId(id)) return null;
      const doc = await collection.doc(id).get();
      const data = doc.data();
      if (!doc.exists || !data || data.ownerId !== actor.userId) return null;
      return toDetail(doc.id, data);
    },

    /** The repair queue for technicians, newest first, at most LIST_LIMIT. */
    async listQueue(actor: Actor): Promise<RepairList> {
      assertActor(actor, "technician");
      const snapshot = await collection
        .orderBy("createdAt", "desc")
        .limit(LIST_LIMIT + 1)
        .get();
      return toList(snapshot.docs);
    },

    /** Any request, for technicians. Null when it does not exist. */
    async getForTechnician(actor: Actor, id: string): Promise<RepairDetail | null> {
      assertActor(actor, "technician");
      if (!isValidRepairId(id)) return null;
      const doc = await collection.doc(id).get();
      const data = doc.data();
      if (!doc.exists || !data) return null;
      return toDetail(doc.id, data);
    },

    /**
     * Technicians only: moves a request from Submitted to In Review. Runs in a
     * transaction, so repeated or concurrent calls are safe and a request that
     * is already In Review stays that way. Only the status field is written.
     * Returns the resulting status, or null when the request does not exist.
     */
    async startReview(actor: Actor, id: string): Promise<RepairStatus | null> {
      assertActor(actor, "technician");
      if (!isValidRepairId(id)) return null;
      const ref = collection.doc(id);
      return db.runTransaction(async (transaction) => {
        const doc = await transaction.get(ref);
        const data = doc.data();
        if (!doc.exists || !data) return null;
        // Validates the stored record before writing to it.
        const { status } = toSummary(doc.id, data);
        if (status !== "submitted") return status;
        const next: RepairStatus = "in_review";
        transaction.update(ref, { status: next });
        return next;
      });
    },

    /**
     * Technicians only: saves the diagnosis and proposed repair and moves the
     * request from In Review to Plan Ready, in one transaction, so either both
     * are saved or neither is. Any other status (Submitted, or already Plan
     * Ready) is left untouched and reported back. Only `status` and `plan` are
     * written; the plan text is re-validated here. Returns null when the
     * request does not exist.
     */
    async publishPlan(
      actor: Actor,
      id: string,
      input: unknown,
    ): Promise<PublishPlanOutcome | null> {
      assertActor(actor, "technician");
      const result = validatePlanInput(
        (typeof input === "object" && input !== null ? input : {}) as Partial<
          Record<keyof PlanInput, unknown>
        >,
      );
      if (!result.ok) throw new RepairValidationError();
      if (!isValidRepairId(id)) return null;

      const ref = collection.doc(id);
      return db.runTransaction(async (transaction): Promise<PublishPlanOutcome | null> => {
        const doc = await transaction.get(ref);
        const data = doc.data();
        if (!doc.exists || !data) return null;
        // Validates the stored record before writing to it.
        const { status } = toSummary(doc.id, data);
        if (status !== "in_review") return { published: false, status };
        transaction.update(ref, {
          status: "plan_ready" satisfies RepairStatus,
          plan: {
            findings: result.data.findings,
            proposedRepair: result.data.proposedRepair,
            publishedAt: FieldValue.serverTimestamp(),
          },
        });
        return { published: true, status: "plan_ready" };
      });
    },

    /**
     * Customers only, and only the owner: approves the published plan, moving
     * the request from Plan Ready to Approved in a transaction. Any other
     * status (Submitted, In Review, or already Approved) is left untouched and
     * reported back, so repeated or concurrent approvals are safe. Only
     * `status` and `approvedAt` are written; the published plan is never
     * touched. Returns null both when the request does not exist and when it
     * belongs to someone else, so the two cases are indistinguishable.
     */
    async approvePlan(actor: Actor, id: string): Promise<ApprovePlanOutcome | null> {
      assertActor(actor, "customer");
      if (!isValidRepairId(id)) return null;

      const ref = collection.doc(id);
      return db.runTransaction(async (transaction): Promise<ApprovePlanOutcome | null> => {
        const doc = await transaction.get(ref);
        const data = doc.data();
        if (!doc.exists || !data || data.ownerId !== actor.userId) return null;
        // Validates the stored record, including the published plan, before writing.
        const { status } = toDetail(doc.id, data);
        if (status !== "plan_ready") return { approved: false, status };
        transaction.update(ref, {
          status: "approved" satisfies RepairStatus,
          approvedAt: FieldValue.serverTimestamp(),
        });
        return { approved: true, status: "approved" };
      });
    },
  };
}

export type RepairStore = ReturnType<typeof createRepairStore>;
