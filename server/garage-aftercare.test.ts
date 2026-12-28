import assert from "node:assert/strict";
import { test } from "node:test";
import Stripe from "stripe";
import { checkTipIntent, requireCompleted, resolveTip, reviewInput, setupGarageCard, tipCommand, tipContract } from "./garage-aftercare";
import { stagingStripePublishableKey } from "./runtime-policy";

type Visit = Parameters<typeof resolveTip>[0];
type Intent = Parameters<typeof checkTipIntent>[1];
const visit: Visit = {
  id: 31, userId: 7, providerId: 19, rating: 4, tipAmount: null, status: "completed",
  paymentStatus: "paid", isPaid: true, pendingTipSessionId: "pi_original", pendingTipCents: 525,
};
const intent: Intent = {
  id: "pi_original", amount: 525, amount_received: 525, currency: "usd",
  client_secret: "pi_original_secret_fixture", livemode: false, status: "succeeded",
  metadata: { contract: tipContract, visit: "31", owner: "7", pro: "19" },
};
const requestID = "4dbfa255-779f-49b8-a453-e899963f1227";
const prepare = { action: "prepare" as const, cents: 525, requestID };
const status = { action: "status" as const };

test("only the owner of a completed paid visit can rate and then tip its pro", () => {
  assert.throws(() => requireCompleted(undefined, 7), { status: 404 });
  assert.throws(() => requireCompleted(visit, 9), { status: 404 });
  for (const change of [{ status: "in_progress" }, { isPaid: false }, { paymentStatus: "refunded" },
                        { status: "cancelled" }, { providerId: null }]) {
    assert.throws(() => requireCompleted({ ...visit, ...change }, 7, false), { status: 409 });
  }
  requireCompleted({ ...visit, rating: null }, 7, false);
  for (const rating of [null, 0, 1.5, 6]) {
    assert.throws(() => requireCompleted({ ...visit, rating }, 7), { code: "RATING_REQUIRED" });
  }
  requireCompleted(visit, 7);
});

test("review and tip commands reject forged identity, rounding, invalid references and excess input", () => {
  assert.deepEqual(reviewInput.parse({ rating: 5, comment: "  Great!  " }), { rating: 5, comment: "Great!" });
  for (const bad of [{ rating: 5.5 }, { rating: 0 }, { rating: "4" }, { rating: 1, owner: 9 },
                     { rating: 4, comment: "x".repeat(1001) }]) assert.equal(reviewInput.safeParse(bad).success, false);
  for (const cents of [0, 99, 100.5, "525", -525, 100_000_000, null]) {
    assert.equal(tipCommand.safeParse({ ...prepare, cents }).success, false);
  }
  for (const bad of [{ ...prepare, requestID: "invalid" }, { ...status, owner: 8 },
                     { action: "discard", intentID: "cs_session" }, { ...prepare, providerId: 19 }]) {
    assert.equal(tipCommand.safeParse(bad).success, false);
  }
  for (const good of [status, prepare, { ...prepare, cents: 100 }, { action: "discard", intentID: intent.id }]) {
    assert.ok(tipCommand.safeParse(good).success);
  }
});

test("Garage payment entry points require both staging test keys", () => {
  const env = { APP_ENV: "staging", STRIPE_SECRET_KEY: "sk_test_unit", VITE_STRIPE_PUBLISHABLE_KEY: "pk_test_unit" };
  assert.equal(stagingStripePublishableKey(env), "pk_test_unit");
  for (const bad of [{ APP_ENV: "production" }, { STRIPE_SECRET_KEY: "sk_live_fake" },
                     { VITE_STRIPE_PUBLISHABLE_KEY: "pk_live_fake" }, { VITE_STRIPE_PUBLISHABLE_KEY: "pk_test_placeholder" }]) {
    assert.equal(stagingStripePublishableKey({ ...env, ...bad }), null);
  }
});

test("tip settlement binds test intent, owner, visit, provider, currency and the full amount received", () => {
  assert.equal(checkTipIntent(visit, intent), "paid");
  for (const bad of [{ id: "pi_wrong" }, { livemode: true }, { amount_received: 0 }, { currency: "cad" },
                     { amount: 526 }, ...["owner", "pro", "visit", "contract"].map(field => ({
                       metadata: { ...intent.metadata, [field]: "wrong" },
                     }))]) {
    assert.throws(() => checkTipIntent(visit, { ...intent, ...bad }), { code: "TIP_UNVERIFIED" });
  }
  assert.equal(checkTipIntent(visit, { ...intent, status: "processing" }), "processing");
  assert.equal(checkTipIntent(visit, { ...intent, status: "requires_action" }), "ready");
  assert.equal(checkTipIntent(visit, { ...intent, status: "canceled" }), "closed");
});

test("retry reuses one intent, only matching prepare returns a secret, and settlement cannot charge twice", async t => {
  let row: Visit = { ...visit, pendingTipSessionId: null, pendingTipCents: null };
  const save: Parameters<typeof resolveTip>[1] = async patch => (row = { ...row, ...patch });
  const stripe = new Stripe("sk_test_offline");
  let current: Intent = { ...intent, status: "requires_payment_method", amount_received: 0 };
  const gateway = { key: "pk_test_offline", stripe };
  const create = t.mock.method(stripe.paymentIntents, "create", async (input: any, options: any) => {
    assert.equal(input.amount, 525);
    assert.deepEqual(input.metadata, intent.metadata);
    assert.equal(options.idempotencyKey, "garage:tip:7:31:" + requestID);
    return current;
  });
  t.mock.method(stripe.paymentIntents, "retrieve", async () => current);
  assert.equal((await resolveTip(row, save, status, gateway)).status, "none");
  assert.equal((await resolveTip(row, save, prepare, gateway)).clientSecret, current.client_secret);
  assert.equal((await resolveTip(row, save, status, gateway)).clientSecret, undefined);
  assert.equal((await resolveTip(row, save, { ...prepare, cents: 600 }, gateway)).clientSecret, undefined);
  assert.equal((await resolveTip(row, save, prepare, gateway)).intentID, intent.id);
  current = { ...intent, status: "requires_action" };
  assert.equal((await resolveTip(row, save, prepare, gateway)).requiresAction, true);
  current = { ...intent, status: "processing" };
  const cancel = t.mock.method(stripe.paymentIntents, "cancel", async () => { throw new Error("Must not cancel"); });
  assert.equal((await resolveTip(row, save, { action: "discard", intentID: intent.id }, gateway)).status, "processing");
  assert.equal(cancel.mock.callCount(), 0);
  current = intent;
  assert.equal((await resolveTip(row, save, status, gateway)).status, "paid");
  assert.deepEqual(row, { ...visit, pendingTipSessionId: null, pendingTipCents: null, tipAmount: 525 });
  assert.equal((await resolveTip(row, save, prepare, gateway)).status, "paid");
  assert.equal(create.mock.callCount(), 1);
});

test("changing a tip requires verified cancellation of the exact unconfirmed intent", async t => {
  const stripe = new Stripe("sk_test_offline");
  const gateway = { key: "pk_test_offline", stripe };
  let row = { ...visit };
  const save: Parameters<typeof resolveTip>[1] = async patch => (row = { ...row, ...patch });
  t.mock.method(stripe.paymentIntents, "retrieve", async () => ({ ...intent, status: "requires_payment_method" }));
  const cancel = t.mock.method(stripe.paymentIntents, "cancel", async () => ({ ...intent, status: "canceled" }));
  await assert.rejects(resolveTip(row, save, { action: "discard", intentID: "pi_other" }, gateway), { status: 409 });
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal((await resolveTip(row, save, { action: "discard", intentID: intent.id }, gateway)).status, "none");
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(row.pendingTipSessionId, null);
  assert.equal(row.tipAmount, null);
});

test("a web tip blocks native checkout until its original session settles or expires", async t => {
  const stripe = new Stripe("sk_test_offline");
  const gateway = { key: "pk_test_offline", stripe };
  let row = { ...visit, pendingTipSessionId: "cs_test_visit" } as Visit;
  const save: Parameters<typeof resolveTip>[1] = async patch => (row = { ...row, ...patch });
  let paid = false;
  t.mock.method(stripe.checkout.sessions, "retrieve", async () => ({
    id: "cs_test_visit", currency: "usd", livemode: false, amount_total: 525,
    metadata: { bookingId: "31", isTip: "true" }, payment_status: paid ? "paid" : "unpaid",
    status: paid ? "complete" : "open",
  }));
  const create = t.mock.method(stripe.paymentIntents, "create", async () => { throw new Error("Duplicate checkout"); });
  assert.equal((await resolveTip(row, save, prepare, gateway)).status, "web");
  paid = true;
  assert.equal((await resolveTip(row, save, status, gateway)).status, "paid");
  assert.equal(row.tipAmount, 525);
  assert.equal(create.mock.callCount(), 0);
});

test("card setup binds the on-session setup to the resolved Stripe customer without a payment", async t => {
  const gateway = { stripe: new Stripe("sk_test_offline"), key: "pk_test_offline" };
  const expected = {
    id: "seti_fixture", livemode: false, customer: "cus_fixture", client_secret: "seti_fixture_secret_x",
    metadata: { owner: "7", contract: "garage_wallet_v1" },
  };
  let setup = expected;
  t.mock.method(gateway.stripe.setupIntents, "create", async (input: Stripe.SetupIntentCreateParams, options: Stripe.RequestOptions) => {
    assert.equal(input.customer, "cus_fixture");
    assert.deepEqual(input.payment_method_types, ["card"]);
    assert.equal(input.usage, "on_session");
    assert.equal(options.idempotencyKey, "garage:wallet:7:" + requestID);
    return setup;
  });
  const request = () => setupGarageCard(7, "cus_fixture", requestID, gateway);
  assert.deepEqual(await request(), {
    accountID: 7, intentID: expected.id, clientSecret: expected.client_secret, publishableKey: gateway.key,
  });
  for (const change of [{ livemode: true }, { customer: "cus_other" }, { id: "seti_other" },
                        { metadata: { ...expected.metadata, owner: "8" } }]) {
    setup = { ...expected, ...change };
    await assert.rejects(request(), { status: 409 });
  }
});
