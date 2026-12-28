import { and, eq, isNull, sql } from "drizzle-orm";
import Stripe from "stripe";
import { z } from "zod";
import { bookings, users, type Booking } from "@shared/schema";
import { db } from "./db";
import { NativeContractError } from "./native-contract-error";
import { stagingStripePublishableKey } from "./runtime-policy";
import { paidBookingStates } from "./live-tracking";

export const tipContract = "garage_tip_v1";
export const tipCents = z.number().int().min(100).max(99_999_999);
export const tipCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }).strict(),
  z.object({ action: z.literal("prepare"), cents: tipCents, requestID: z.string().uuid() }).strict(),
  z.object({ action: z.literal("discard"), intentID: z.string().regex(/^pi_[A-Za-z0-9]+$/) }).strict(),
]);
export const reviewInput = z.object({
  rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional(),
}).strict();

type Visit = Pick<Booking, "id" | "providerId" | "userId" | "status" | "paymentStatus" | "isPaid" |
  "rating" | "tipAmount" | "pendingTipCents" | "pendingTipSessionId">;

function conflict(): never {
  throw new NativeContractError(409, "TIP_UNVERIFIED", "We couldn't verify this tip. Check the receipt before trying again.");
}

export function requireCompleted(row: Visit | undefined, owner: number, needsReview = true): asserts row is Visit {
  if (!row || row.userId !== owner) throw new NativeContractError(404, "NOT_FOUND", "Visit unavailable.");
  if (row.status !== "completed" || !row.providerId || !row.isPaid || !paidBookingStates.includes(row.paymentStatus ?? "")) {
    throw new NativeContractError(409, "VISIT_NOT_COMPLETED", "Only a completed, paid visit can be reviewed.");
  }
  if (needsReview && (!Number.isInteger(row.rating) || !row.rating || row.rating < 1 || row.rating > 5)) {
    throw new NativeContractError(409, "RATING_REQUIRED", "Rate this visit before tipping.");
  }
}

export function testPayments() {
  const key = stagingStripePublishableKey();
  if (!key) throw new NativeContractError(503, "GARAGE_PAYMENTS_UNAVAILABLE", "Test payments are unavailable.");
  return { key, stripe: new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: "2026-04-22.dahlia", timeout: 7000, maxNetworkRetries: 0,
  }) };
}

export async function setupGarageCard(owner: number, customer: string, requestID: string,
    { key, stripe } = testPayments()) {
  const setup = await stripe.setupIntents.create({
    customer, usage: "on_session", payment_method_types: ["card"],
    metadata: { contract: "garage_wallet_v1", owner: String(owner) },
  }, { idempotencyKey: `garage:wallet:${owner}:${requestID}` });
  if (setup.livemode !== false || setup.customer !== customer || !setup.id.startsWith("seti_") ||
      !setup.client_secret?.startsWith(setup.id + "_secret_") ||
      setup.metadata?.owner !== String(owner) || setup.metadata.contract !== "garage_wallet_v1") conflict();
  return { accountID: owner, intentID: setup.id, clientSecret: setup.client_secret, publishableKey: key };
}

type Intent = Pick<Stripe.PaymentIntent, "id" | "amount" | "amount_received" | "currency" | "metadata" | "livemode" |
  "status" | "client_secret">;

export function checkTipIntent(visit: Visit, intent: Intent): 'paid' | 'closed' | 'processing' | 'ready' {
  if (!visit.pendingTipSessionId?.startsWith("pi_") || intent.id !== visit.pendingTipSessionId ||
      intent.livemode !== false || intent.currency !== "usd" || intent.amount !== visit.pendingTipCents ||
      !tipCents.safeParse(intent.amount).success || intent.metadata?.contract !== tipContract ||
      intent.metadata.visit !== String(visit.id) || intent.metadata.owner !== String(visit.userId) ||
      intent.metadata.pro !== String(visit.providerId)) conflict();
  switch (intent.status) {
    case "succeeded":
      if (intent.amount_received !== intent.amount) conflict();
      return "paid";
    case "canceled": return "closed";
    case "requires_confirmation": case "requires_payment_method": case "requires_action": return "ready";
    default: return "processing";
  }
}

// Native and web tips compete for the same durable reference. Lock the visit
// before looking up or creating an intent. Only the winning reference is usable.
type TipPatch = { pendingTipSessionId: string | null; pendingTipCents: number | null; tipAmount?: number };
async function withTip<T>(owner: number, id: number,
    work: (row: Booking, save: (patch: TipPatch) => Promise<Booking>) => Promise<T>) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(bookings).where(and(eq(bookings.id, id), eq(bookings.userId, owner))).for("update");
    requireCompleted(row, owner);
    return work(row, async patch => {
      const [updated] = await tx.update(bookings).set(patch).where(and(eq(bookings.id, id),
        eq(bookings.userId, owner), isNull(bookings.tipAmount))).returning();
      if (!updated) conflict();
      return updated;
    });
  });
}

const closed = { pendingTipSessionId: null, pendingTipCents: null };

type Command = z.infer<typeof tipCommand>;
type Reply = {
  bookingID: number; accountID: number; status: "paid" | "none" | "ready" | "processing" | "web";
  cents?: number; intentID?: string; clientSecret?: string; publishableKey?: string; requiresAction?: boolean;
};

export async function nativeTip(owner: number, id: number, command: Command): Promise<Reply> {
  const gateway = testPayments();
  return withTip(owner, id, (row, save) => resolveTip(row, save, command, gateway));
}

export async function resolveTip(row: Visit, save: (patch: TipPatch) => Promise<Visit>, command: Command,
    { key, stripe }: ReturnType<typeof testPayments>): Promise<Reply> {
  const { id, userId: owner } = row;
  const base = { bookingID: id, accountID: owner };
  if (row.tipAmount != null) return { ...base, status: "paid", cents: row.tipAmount };
  if (row.pendingTipSessionId?.startsWith("cs_")) {
    const web = await readWebTip(stripe, row);
    if (web.status === "expired") {
      await save(closed);
      return { ...base, status: "none" };
    }
    if (web.payment_status !== "paid") return { ...base, status: "web", cents: row.pendingTipCents! };
    await save({ ...closed, tipAmount: row.pendingTipCents! });
    return { ...base, status: "paid", cents: row.pendingTipCents! };
  }
  let intent: Intent;
  if (row.pendingTipSessionId) {
    if (!row.pendingTipSessionId.startsWith("pi_")) conflict();
    intent = await stripe.paymentIntents.retrieve(row.pendingTipSessionId);
  } else {
    if (row.pendingTipCents != null) conflict();
    if (command.action !== "prepare") return { ...base, status: "none" };
    intent = await stripe.paymentIntents.create({
      amount: command.cents, currency: "usd", payment_method_types: ["card"],
      // Intentionally distinct from the service payment webhook metadata.
      metadata: { contract: tipContract, visit: String(id), owner: String(owner), pro: String(row.providerId) },
    }, { idempotencyKey: `garage:tip:${owner}:${id}:${command.requestID}` });
    row = await save({ pendingTipSessionId: intent.id, pendingTipCents: command.cents });
  }
  let state = checkTipIntent(row, intent);
  if (state === "ready" && command.action === "discard") {
    if (command.intentID !== intent.id) conflict();
    intent = await stripe.paymentIntents.cancel(intent.id, {}, { idempotencyKey: "garage:cancel-tip:" + intent.id });
    state = checkTipIntent(row, intent);
  }
  if (state === "closed") {
    await save(closed);
    return { ...base, status: "none" };
  }
  if (state === "paid") {
    await save({ ...closed, tipAmount: intent.amount });
    return { ...base, status: "paid", cents: intent.amount };
  }
  const result: Reply = { ...base, status: state, cents: intent.amount, intentID: intent.id };
  if (state !== "ready" || command.action !== "prepare" || command.cents !== intent.amount) return result;
  if (!intent.client_secret?.startsWith(intent.id + "_secret_")) conflict();
  return { ...result, clientSecret: intent.client_secret, publishableKey: key, requiresAction: intent.status === "requires_action" };
}

// Signed Stripe delivery can settle a paid tip after the user leaves the app.
// A late event cannot overwrite a newer intent or pay the underlying service.
export async function receiveTip(intent: Intent) {
  const owner = Number(intent.metadata.owner);
  const id = Number(intent.metadata.visit);
  if (!Number.isSafeInteger(owner) || !Number.isSafeInteger(id) || owner < 1 || id < 1) conflict();
  await withTip(owner, id, async (row, save) => {
    if (row.tipAmount != null || row.pendingTipSessionId !== intent.id) return;
    if (checkTipIntent(row, intent) === "paid") await save({ ...closed, tipAmount: intent.amount });
  });
}

async function readWebTip(stripe: Stripe, row: Visit) {
  if (!row.pendingTipSessionId?.startsWith("cs_test_") || !row.pendingTipCents) conflict();
  const web = await stripe.checkout.sessions.retrieve(row.pendingTipSessionId);
  if (web.id !== row.pendingTipSessionId || web.livemode !== false || web.amount_total !== row.pendingTipCents ||
      web.currency !== "usd" || web.metadata?.isTip !== "true" || web.metadata.bookingId !== String(row.id)) conflict();
  return web;
}

export async function webTip(owner: number, id: number, cents?: number) {
  const { stripe } = testPayments();
  return withTip<Booking | {url: string} | {alreadyPaid: true}>(owner, id, async (row, save) => {
    if (row.tipAmount != null) {
      if (cents != null) conflict();
      return row;
    }
    if (row.pendingTipSessionId) {
      const web = await readWebTip(stripe, row);
      if (web.payment_status === "paid") {
        const updated = await save({ ...closed, tipAmount: row.pendingTipCents! });
        if (cents != null) return { alreadyPaid: true };
        return updated;
      }
      if (web.status !== "expired") {
        if (cents === row.pendingTipCents && web.url) return { url: web.url };
        conflict();
      }
    }
    if (cents == null) conflict();
    const { createTipPaymentLink } = await import("./payment-service");
    const { sessionId, url } = await createTipPaymentLink(id, cents, "https://dapr-app-staging.up.railway.app");
    if (!sessionId.startsWith("cs_test_")) conflict();
    await save({ pendingTipSessionId: sessionId, pendingTipCents: cents });
    return { url };
  });
}

export async function rateGarageVisit(owner: number, id: number, input: z.infer<typeof reviewInput>) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(bookings).where(and(eq(bookings.id, id), eq(bookings.userId, owner))).for("update");
    requireCompleted(row, owner, false);
    if (row.rating != null) return { row, created: false };
    const [updated] = await tx.update(bookings).set({ rating: input.rating, ratingComment: input.comment || null })
      .where(and(eq(bookings.id, id), isNull(bookings.rating))).returning();
    if (!updated) throw new NativeContractError(409, "REVIEW_CHANGED", "Refresh this visit.");
    await tx.update(users).set({
      rating: sql`(coalesce(${users.rating}, 0) * coalesce(${users.ratingCount}, 0) + ${input.rating}::integer)
        / (coalesce(${users.ratingCount}, 0) + 1)`,
      ratingCount: sql`coalesce(${users.ratingCount}, 0) + 1`,
    }).where(eq(users.id, row.providerId!));
    return { row: updated, created: true };
  });
}

