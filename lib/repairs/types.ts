import type { DeviceType, RepairStatus } from "@/lib/repairs/schema";

// Lists use RepairSummary only, so a repair plan is never part of a list.

/**
 * What the interface is allowed to see. Deliberately excludes the owner's
 * user ID and any other storage field. Add a field here only when a screen
 * actually needs it.
 */
export type RepairSummary = {
  id: string;
  deviceType: DeviceType;
  brand: string;
  model: string;
  status: RepairStatus;
  /** ISO 8601, assigned by the server when the request was saved. */
  createdAt: string;
};

/** The technician's published diagnosis and proposed repair. */
export type RepairPlan = {
  findings: string;
  proposedRepair: string;
  /** ISO 8601, assigned by the server when the plan was published. */
  publishedAt: string;
};

export type RepairDetail = RepairSummary & {
  description: string;
  /** Set once the plan is published (status Plan Ready or Approved); otherwise null. */
  plan: RepairPlan | null;
};

export type RepairList = {
  items: RepairSummary[];
  /** True when more requests exist than were returned. */
  hasMore: boolean;
};
