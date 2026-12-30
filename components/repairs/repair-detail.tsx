import type { ReactNode } from "react";
import { PLAN_FIELD_LABEL, type PlanFieldName } from "@/lib/repairs/schema";
import type { RepairDetail, RepairPlan } from "@/lib/repairs/types";
import {
  deviceName,
  deviceTypeLabel,
  formatSubmitted,
  referenceCode,
  statusLabel,
} from "@/components/repairs/format";

/**
 * View of one repair request. `statusControl`, when given, is rendered under
 * the facts (the technician's "Start review" form), and `planControl` under
 * the description and published plan (the technician's "Publish repair plan"
 * form, or the customer's "Approve repair plan" form); otherwise it is
 * read-only. A published plan is shown to everyone who can see the request.
 */
export function RepairDetailView({
  repair,
  statusControl,
  planControl,
}: {
  repair: RepairDetail;
  statusControl?: ReactNode;
  planControl?: ReactNode;
}) {
  const facts: { term: string; value: ReactNode }[] = [
    { term: "Status", value: statusLabel(repair) },
    { term: "Device type", value: deviceTypeLabel(repair) },
    { term: "Brand", value: repair.brand },
    { term: "Model", value: repair.model },
    {
      term: "Submitted",
      value: (
        <time dateTime={repair.createdAt}>{formatSubmitted(repair.createdAt)}</time>
      ),
    },
  ];

  return (
    <div className="grid gap-10 lg:grid-cols-[0.8fr_1.2fr]">
      <div className="h-fit">
        <dl className="grid gap-px border-2 border-ink bg-ink">
          {facts.map((fact) => (
            <div key={fact.term} className="bg-paper p-5">
              <dt className="label text-muted">{fact.term}</dt>
              <dd className="mt-1 font-semibold">{fact.value}</dd>
            </div>
          ))}
        </dl>
        {statusControl}
      </div>
      <div>
        <h2 className="display text-3xl sm:text-4xl">Problem description</h2>
        <p className="mt-2 label text-muted">
          {deviceName(repair)} · Ref {referenceCode(repair.id)}
        </p>
        <p className="prose-measure mt-5 whitespace-pre-wrap break-words text-lg">
          {repair.description}
        </p>
        {repair.plan ? <PublishedPlan plan={repair.plan} /> : null}
        {planControl}
      </div>
    </div>
  );
}

function PublishedPlan({ plan }: { plan: RepairPlan }) {
  const parts: { name: PlanFieldName; text: string }[] = [
    { name: "findings", text: plan.findings },
    { name: "proposedRepair", text: plan.proposedRepair },
  ];
  return (
    <section
      aria-labelledby="repair-plan-heading"
      className="mt-10 border-2 border-ink bg-paper p-6 sm:p-8"
    >
      <h2 id="repair-plan-heading" className="display text-2xl sm:text-3xl">
        Repair plan
      </h2>
      <p className="mt-2 label text-muted">
        Published <time dateTime={plan.publishedAt}>{formatSubmitted(plan.publishedAt)}</time>
      </p>
      {parts.map((part) => (
        <section key={part.name} aria-labelledby={`plan-${part.name}-heading`} className="mt-6">
          <h3 id={`plan-${part.name}-heading`} className="font-bold">
            {PLAN_FIELD_LABEL[part.name]}
          </h3>
          <p className="prose-measure mt-2 whitespace-pre-wrap break-words">{part.text}</p>
        </section>
      ))}
    </section>
  );
}
