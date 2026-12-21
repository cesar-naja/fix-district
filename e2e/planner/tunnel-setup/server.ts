import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The setup side's loopback API for the two-runner Playwright MCP fixture.
 *
 * It runs on the app runner, next to the Clerk credentials, and is reachable
 * only through the run-scoped gateway (which checks the run token and maps
 * /__planner/setup/* to this server). The browser runner never holds the Clerk
 * secret key; it receives only:
 *  - public facts about the fixture (publishable key, the seeded repair), and
 *  - short-lived credentials minted on request: a Testing Token (bot-protection
 *    bypass) and a single-use, 60-second sign-in ticket per role.
 *
 * Nothing here writes to a log. Responses are never cacheable.
 */

export type Role = "customer" | "technician";

export type SetupDeps = {
  /** Public facts about the seeded fixture. */
  fixture: { repairId: string; marker: string; brand: string; model: string; description: string };
  /** Public by design (it is in every page the app serves). */
  publishableKey: string;
  frontendApi: string;
  ticketFor: (role: Role) => Promise<string>;
  testingToken: () => Promise<string>;
};

const isRole = (value: unknown): value is Role => value === "customer" || value === "technician";

export function createSetupServer(deps: SetupDeps): http.Server {
  return http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", "http://setup");

    if (req.method === "GET" && url.pathname === "/fixture") {
      deps
        .testingToken()
        .then((testingToken) =>
          reply(200, {
            ...deps.fixture,
            publishableKey: deps.publishableKey,
            frontendApi: deps.frontendApi,
            testingToken,
          }),
        )
        .catch(() => reply(502, { error: "testing token unavailable" }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ticket") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1024) req.destroy();
      });
      req.on("end", () => {
        let role: unknown;
        try {
          role = (JSON.parse(body) as { role?: unknown }).role;
        } catch {
          return reply(400, { error: "invalid body" });
        }
        if (!isRole(role)) return reply(400, { error: "role must be customer or technician" });
        deps
          .ticketFor(role)
          .then((ticket) => reply(200, { ticket }))
          .catch(() => reply(502, { error: "ticket unavailable" }));
      });
      return;
    }

    reply(404, { error: "not found" });
  });
}

/** Listens on loopback only and resolves with the bound port. */
export async function listenOnLoopback(server: http.Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}
