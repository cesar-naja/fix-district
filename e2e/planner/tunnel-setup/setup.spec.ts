import { existsSync } from "node:fs";
import { test } from "../../fixtures";
import { repairInput } from "../../support/data";
import { createSetupServer, listenOnLoopback } from "./server";

/**
 * Setup side of the two-runner Playwright MCP fixture (planner-signed-in-fixture.yml).
 *
 * It reuses the regular fixtures: a disposable Clerk customer and technician
 * (each signed in once locally, proving the roles work), the Firestore
 * emulator, and the seed helper. Then it holds the loopback setup server open
 * until the workflow says the browser check is over (or a timeout), and the
 * fixtures' own teardown deletes the Clerk users and the seeded repair, pass or
 * fail.
 *
 * Run it with e2e/planner/tunnel-setup.config.ts, never with the regular suite.
 */
test("serve disposable customer and technician sign-ins for the tunnel check", async ({
  cfg,
  clerkUsers,
  customer,
  technician,
  seed,
  marker,
}) => {
  const minutes = Number(process.env.PLANNER_SETUP_MINUTES ?? 14);
  test.setTimeout((minutes + 3) * 60_000);

  const overrides = repairInput(marker, { brand: "Tunnel Fixture" });
  const repairId = await seed({ ownerId: customer.userId, overrides });

  const server = createSetupServer({
    fixture: {
      repairId,
      marker,
      brand: overrides.brand,
      model: overrides.model,
      description: overrides.description,
    },
    publishableKey: cfg.clerk.publishableKey,
    frontendApi: cfg.clerk.frontendApi,
    ticketFor: (role) => clerkUsers.signInTicket(role === "customer" ? customer.userId : technician.userId),
    testingToken: () => clerkUsers.testingToken(),
  });
  await listenOnLoopback(server, Number(process.env.PLANNER_SETUP_PORT ?? 3102));

  try {
    const done = process.env.PLANNER_DONE_FILE;
    const deadline = Date.now() + minutes * 60_000;
    while (!(done && existsSync(done)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
