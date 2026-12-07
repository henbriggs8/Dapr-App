import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { eq } from "drizzle-orm";
import { notificationEvents, users } from "@shared/schema";
import { requireLocalIntegrationDatabase } from "./test/isolated-integration";
import { db, pool } from "./db";
import { customerMarkets, marketForZIP } from "./customer-service-area";
import { registerCustomerLaunchAlerts, launchDeliveryFilter, deliverCustomerLaunchAlert } from "./customer-launch-alerts";
import { dispatchNotificationBatch } from "./paid-booking-notifications";

requireLocalIntegrationDatabase();

async function run() {
  const accounts = await db.insert(users).values(["alice", "bob", "moved", "other"].map(name => ({
    username: "clerk_" + name, password: "test-only",
  }))).returning();
  const locations: Record<string, string> = { alice: "85225", bob: "85225", moved: "85225", other: "85201" };
  let verified = true;
  const profile = async (id: string) => ({
    primaryEmailAddressId: "primary", unsafeMetadata: { daprServiceZIP: locations[id] },
    emailAddresses: [{ id: "primary", emailAddress: id + "@example.test", verification: { status: verified ? "verified" : "unverified" } }],
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = accounts.find(account => account.username === "clerk_" + req.get("X-Test-Account"));
    next();
  });
  registerCustomerLaunchAlerts(app, db, profile);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const binding = server.address();
    assert.ok(binding && typeof binding !== "string");
    const base = "http://127.0.0.1:" + binding.port;
    const request = (name: string, zip: string, body?: object) => fetch(base + "/api/customer/launch-alert/" + zip, {
      method: body ? "PUT" : "GET",
      headers: { "X-Test-Account": name, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    assert.deepEqual((await (await fetch(base + "/api/customer/service-markets")).json()).markets, customerMarkets);
    assert.equal((await request("guest", "85225")).status, 401);
    assert.equal((await request("alice", "8522")).status, 400);
    assert.equal((await request("alice", "85225", { enabled: true, email: "someone@example.test" })).status, 400);
    assert.equal((await request("alice", "85201", { enabled: true })).status, 409);
    verified = false;
    assert.equal((await request("alice", "85225", { enabled: true })).status, 422);
    verified = true;
    for (const name of ["alice", "alice", "bob", "moved", "other"]) {
      const saved = await request(name, locations[name], { enabled: true });
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { zipCode: locations[name], enabled: true, email: name + "@example.test" });
    }
    assert.equal((await request("bob", "85225", { enabled: false })).status, 200);
    assert.equal((await (await request("bob", "85225")).json()).enabled, false);
    assert.equal((await (await request("alice", "85225")).json()).enabled, true);
    assert.equal((await (await request("other", "85225")).json()).enabled, false);
    locations.moved = "02110";
    const future = [...customerMarkets, { city: "Chandler", state: "AZ", stateName: "Arizona", zipCodes: ["85225"] }];
    assert.equal(marketForZIP("85225"), undefined);
    const delivered: string[] = [];
    const send = async (email: string, city: string, zip: string, key: string) => {
      assert.equal(email, "alice@example.test");
      assert.equal(city, "Chandler");
      assert.equal(zip, "85225");
      assert.ok(key.startsWith("customer.launch:"));
      delivered.push(email);
      return { messageId: "test-accepted" };
    };
    const deliver = (event: typeof notificationEvents.$inferSelect) => deliverCustomerLaunchAlert(event, profile, db, send, future);
    await dispatchNotificationBatch(launchDeliveryFilter(), deliver);
    assert.deepEqual(delivered, []);
    // A transient provider error leaves this customer eligible for a retry.
    await dispatchNotificationBatch(launchDeliveryFilter(future), async () => { throw new Error("test provider unavailable"); }, 1);
    const [failed] = await db.select().from(notificationEvents).where(eq(notificationEvents.status, "failed"));
    assert.ok(failed.nextAttemptAt && !failed.sentAt);
    await db.update(notificationEvents).set({ nextAttemptAt: new Date(0) }).where(eq(notificationEvents.id, failed.id));
    await Promise.all([dispatchNotificationBatch(launchDeliveryFilter(future), deliver), dispatchNotificationBatch(launchDeliveryFilter(future), deliver)]);
    await dispatchNotificationBatch(launchDeliveryFilter(future), deliver);
    assert.deepEqual(delivered, ["alice@example.test"]);
    const events = await db.select().from(notificationEvents).where(eq(notificationEvents.notificationType, "customer_city_launch"));
    assert.equal(events.length, 3);
    assert.equal(events.find(e => e.recipient === "other@example.test")?.status, "pending");
    assert.equal(events.find(e => e.recipient === "alice@example.test")?.providerMessageId, "test-accepted");
    assert.equal(events.find(e => e.recipient === "moved@example.test")?.providerMessageId, "skipped:account-changed");
    console.log("PASS: signed-in alert preferences persist, opt-outs and other areas are excluded, a city opening delivers one verified launch email across retries");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
