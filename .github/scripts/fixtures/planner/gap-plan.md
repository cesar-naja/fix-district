# FD-1 coverage plan (fixture: gaps found)

## Planner handoff

- Jira issue: FD-1
- Tested commit: `0123456789abcdef0123456789abcdef01234567`
- Browser verification: Partial
- Coverage result: Test changes recommended
- Blocker: The owning customer and the technician cannot share one planner session, so owner-view scenarios were checked from code only.

## Acceptance criteria coverage

| Criterion | Outcome | Evidence (spec, assertion, layer) | Rationale |
| --- | --- | --- | --- |
| AC1: A technician moves a Submitted request to In Review | Keep | `e2e/tests/repairs/technician-start-review.spec.ts` asserts `toHaveText("In Review")` (browser) | Fails if the transition breaks. |
| AC2: The technician queue shows the new status | Revise | `e2e/tests/repairs/technician-start-review.spec.ts` asserts `row.getByText("In Review", { exact: true })` on the customer list only (browser) | Add the same row assertion on the technician list in the existing test. |
| AC3: Starting a review twice does not duplicate or regress the request | Add | `tests/integration/review-action.test.ts` asserts `expect(docs).toHaveLength(1)` (integration); no browser test double-submits | A browser double-click test gives an independent failure signal for the disabled-button guard. |

## Not browser-verified

- AC2 technician queue row after refresh (owner view needs two roles).

## Scenarios for review

- Revise AC2: assert the In Review row on the technician list (`e2e/tests/repairs/technician-start-review.spec.ts`).
- Add AC3: double-click Start review leaves one In Review request (`e2e/tests/repairs/technician-start-review-twice.spec.ts`).
