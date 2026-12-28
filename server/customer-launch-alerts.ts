import { garageCapabilities } from "./garage-release";
import type { Express } from "express";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { notificationEvents, users } from "@shared/schema";
import { db } from "./db";
import { customerMarkets, marketForZIP, type CustomerMarket } from "./customer-service-area";
import { sendCustomerLaunchEmail } from "./email-service";

const launchType = "customer_city_launch";
const preference = z.object({ enabled: z.boolean() }).strict();
type LaunchDB = Pick<typeof db, "select" | "insert" | "delete">;
type ProfileLookup = (id: string) => Promise<{
  primaryEmailAddressId: string | null;
  emailAddresses: { id: string; emailAddress: string; verification: {status: string} | null }[];
  unsafeMetadata: Record<string, unknown>;
}>;

function launchKey(userId: number, zip: string) {
  return `customer.launch:${userId}:${zip}`;
}

function verifiedEmail(profile: Awaited<ReturnType<ProfileLookup>>) {
  return profile.emailAddresses.find(email =>
    email.id === profile.primaryEmailAddressId && email.verification?.status === "verified")?.emailAddress.trim().toLowerCase();
}

export function launchDeliveryFilter(markets: CustomerMarket[] = customerMarkets) {
  return and(eq(notificationEvents.notificationType, launchType), isNotNull(notificationEvents.userId),
    inArray(sql<string>`${notificationEvents.metadata}->>'zipCode'`, markets.flatMap(market => market.zipCodes)))!;
}

export function registerCustomerLaunchAlerts(app: Express, database: LaunchDB, getProfile: ProfileLookup) {
  app.get("/api/customer/service-markets", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ markets: customerMarkets, ...garageCapabilities() });
  });

  const path = "/api/customer/launch-alert/:zip";
  // setupAuth has already resolved the session or verified bearer into req.user.
  app.route(path).all((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!req.user?.username.startsWith("clerk_")) return res.sendStatus(401);
    if (!/^[0-9]{5}$/.test(req.params.zip)) return res.status(400).json({ error: "Enter a five-digit ZIP code." });
    next();
  }).get(async (req, res) => {
    const zipCode = req.params.zip;
    try {
      const [row] = await database.select({ email: notificationEvents.recipient }).from(notificationEvents)
        .where(eq(notificationEvents.idempotencyKey, launchKey(req.user!.id, zipCode))).limit(1);
      return res.json({ zipCode, enabled: !!row, email: row?.email ?? null });
    } catch {
      return res.status(503).json({ error: "Could not load your launch alert. Try again." });
    }
  }).put(async (req, res) => {
    const user = req.user!;
    const zipCode = req.params.zip;
    const parsed = preference.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Choose whether to receive a launch email." });
    const key = launchKey(user.id, zipCode);
    try {
      if (!parsed.data.enabled) {
        // Once the delivery worker has claimed an email it may already be in flight.
        await database.delete(notificationEvents).where(and(eq(notificationEvents.idempotencyKey, key), ne(notificationEvents.status, "processing")));
        const [remaining] = await database.select({ id: notificationEvents.id }).from(notificationEvents)
          .where(eq(notificationEvents.idempotencyKey, key)).limit(1);
        if (remaining) return res.status(409).json({ error: "Your launch email is already being processed." });
        return res.json({ zipCode, enabled: false, email: null });
      }
      const profile = await getProfile(user.username.slice("clerk_".length));
      const email = verifiedEmail(profile);
      if (!email) return res.status(422).json({ error: "Verify your account email to receive a launch alert." });
      if (profile.unsafeMetadata.daprServiceZIP !== zipCode || marketForZIP(zipCode)) {
        return res.status(409).json({ error: "Refresh your home to check availability for your current ZIP." });
      }
      await database.insert(notificationEvents).values({
        userId: user.id, eventType: "customer.city_launch", notificationType: launchType,
        recipient: email, idempotencyKey: key, metadata: { zipCode },
      }).onConflictDoUpdate({ target: notificationEvents.idempotencyKey, set: { recipient: email },
        setWhere: eq(notificationEvents.status, "pending") });
      return res.json({ zipCode, enabled: true, email });
    } catch {
      return res.status(503).json({ error: "Could not save your launch alert. Try again." });
    }
  });
}

export async function deliverCustomerLaunchAlert(event: typeof notificationEvents.$inferSelect, getProfile: ProfileLookup,
  database: LaunchDB = db, send = sendCustomerLaunchEmail, markets = customerMarkets) {
  const zip = (event.metadata as { zipCode?: string } | null)?.zipCode;
  const market = zip && marketForZIP(zip, markets);
  if (!event.userId || !market || !zip) throw new Error("Launch email does not have an active market and account");
  const [account] = await database.select({ username: users.username }).from(users).where(eq(users.id, event.userId)).limit(1);
  if (!account?.username.startsWith("clerk_")) return { messageId: "skipped:account-removed" };
  const profile = await getProfile(account.username.slice("clerk_".length));
  if (profile.unsafeMetadata.daprServiceZIP !== zip || verifiedEmail(profile) !== event.recipient) {
    return { messageId: "skipped:account-changed" };
  }
  return send(event.recipient, market.city, zip, event.idempotencyKey);
}
