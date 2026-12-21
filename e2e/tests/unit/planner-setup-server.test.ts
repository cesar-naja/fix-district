import { afterEach, describe, expect, it } from "vitest";
import type http from "node:http";
import { createSetupServer, listenOnLoopback, type Role } from "../../planner/tunnel-setup/server";

// Dummy values only. No Clerk, no network beyond loopback.
const SECRET = "sk_test_dummy_secret_marker_must_never_appear";
const calls: Role[] = [];
let server: http.Server | undefined;

async function start() {
  server = createSetupServer({
    fixture: { repairId: "a".repeat(40), marker: "m1", brand: "Tunnel Fixture", model: "Model m1", description: "Synthetic." },
    publishableKey: "pk_test_dummy",
    frontendApi: "dummy.clerk.accounts.dev",
    ticketFor: async (role) => {
      calls.push(role);
      return `ticket-for-${role}`;
    },
    testingToken: async () => "testing-token-dummy",
  });
  const port = await listenOnLoopback(server, 0);
  return `http://127.0.0.1:${port}`;
}

afterEach(() => {
  server?.close();
  server?.closeAllConnections();
  calls.length = 0;
});

describe("tunnel setup server", () => {
  it("serves public fixture facts and a fresh Testing Token, never cacheable, never the secret", async () => {
    const base = await start();
    const response = await fetch(`${base}/fixture`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ repairId: "a".repeat(40), marker: "m1", publishableKey: "pk_test_dummy", testingToken: "testing-token-dummy" });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body).not.toHaveProperty("secretKey");
  });

  it("mints a ticket for exactly the requested role", async () => {
    const base = await start();
    const post = (role: unknown) =>
      fetch(`${base}/ticket`, { method: "POST", body: JSON.stringify({ role }) });
    expect(await (await post("customer")).json()).toEqual({ ticket: "ticket-for-customer" });
    expect(await (await post("technician")).json()).toEqual({ ticket: "ticket-for-technician" });
    expect(calls).toEqual(["customer", "technician"]);
  });

  it("refuses other roles, malformed bodies, other methods and other paths without minting anything", async () => {
    const base = await start();
    expect((await fetch(`${base}/ticket`, { method: "POST", body: JSON.stringify({ role: "admin" }) })).status).toBe(400);
    expect((await fetch(`${base}/ticket`, { method: "POST", body: "not json" })).status).toBe(400);
    expect((await fetch(`${base}/ticket`)).status).toBe(404);
    expect((await fetch(`${base}/anything`)).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("listens on loopback only", async () => {
    await start();
    expect((server?.address() as { address: string }).address).toBe("127.0.0.1");
  });
});
