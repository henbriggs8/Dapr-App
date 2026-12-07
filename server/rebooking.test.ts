import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { db } from "./db";
import { createBookingFromQuote, createNativeQuote } from "./native-payment-contract";
import { NativeContractError } from "./native-contract-error";
import { eligibleRebookSource, rebookingEventSchema, serviceZip } from "./rebooking";
import { bookingQuotes, bookings, referrals, savedAddresses, services, timeSlots, users, vehicles } from "@shared/schema";

const customer = 8;
const address = { id: 4, userId: customer, address: "123 Fixture Dr, Gilbert, AZ 85234", label: "home" };
const service = { id: 1, name: "Essential Wash", price: 49, duration: 30, category: "basic" };
const slot = { id: 2, date: "2099-11-30", startTime: "10:00", endTime: "10:30", isPublished: true, isAvailable: true, currentBookings: 0, maxBookings: 1 };
const source = { id: 12, userId: customer, status: "completed", isPaid: true, paymentStatus: "completed", tipAmount: 900, totalPrice: 39, stripeSessionId: "pi_old", providerId: 33 };
const context = { sourceBookingId: source.id, addressId: address.id, source: "home" as const };
const input = { vehicleId: 5, serviceId: service.id, timeSlotId: slot.id, fulfillmentMode: "scheduled",
  date: slot.date, time: slot.startTime, serviceLocation: address.address, serviceLocationType: "home", applyReferralCredits: false };
const rejected = (code: string) => (error: unknown) => error instanceof NativeContractError && error.code === code;

// Model the database results at the contract boundary. SQL predicates and
// cross-session locks are exercised separately by the PostgreSQL integration suite.
function fixture(t: TestContext) {
  const state = { service: {...service}, address: {...address}, source: {...source}, slot: {...slot}, supply: true,
    vehicle: true, quote: undefined as any, booking: undefined as any, scans: 0, reservations: 0 };
  const lookup = (table: unknown, fields: any, windows = false) => {
    if (table === bookingQuotes) return state.quote ? [state.quote] : [];
    if (table === vehicles) return state.vehicle ? [{id:5,userId:customer}] : [];
    if (table === services) return [state.service];
    if (table === savedAddresses) return [state.address];
    if (table === timeSlots) return !windows || state.supply ? [state.slot] : [];
    if (table === users) return [{credit:0}];
    if (table === referrals) return [];
    if (table === bookings) {
      if (fields?.status || fields?.id && !state.quote) return [state.source];
      return state.booking ? [state.booking] : [];
    }
    throw Error("Unexpected fixture lookup");
  };
  const select = (fields?: any) => ({ from: (table: unknown) => ({
    orderBy: async () => lookup(table,fields), where: () => ({
      limit: async () => lookup(table,fields),
      orderBy: () => ({limit: async () => lookup(table,fields,true)}),
      then: (resolve: Function) => resolve(lookup(table,fields)),
    }),
  })});
  const insert = (table: unknown) => ({ values: (values: any) => {
    const returning = async () => {
      if (table === bookingQuotes) { state.quote = {...values}; return [state.quote]; }
      if (table === bookings) { state.booking = { ...values,id:88 }; return [state.booking]; }
      throw Error("Unexpected insert");
    };
    return { returning, onConflictDoNothing: () => ({returning}) };
  }});
  const update = (table: unknown) => ({set: (values: any) => ({where: () => {
    if (table === timeSlots) { state.reservations++; return {returning:async () => [state.slot]}; }
    if (table === bookingQuotes) { Object.assign(state.quote,values); return Promise.resolve(); }
    throw Error("Unexpected update");
  }})});
  t.mock.method(db,"select",select as any);
  t.mock.method(db,"insert",insert as any);
  t.mock.method(db,"transaction",(async (run:Function) => run({select,insert,update,execute:async () => { state.scans++; }})) as any);
  return state;
}

test("outside addresses stop standard and repeat purchases before reserving capacity", async t => {
  const state = fixture(t);
  const outside = "123 S Gilbert Rd, Mesa, AZ 85296";
  await assert.rejects(createNativeQuote(customer, randomUUID(), {...input, serviceLocation: outside}), rejected("OUTSIDE_SERVICE_AREA"));
  assert.equal(state.quote, undefined);
  state.address.address = outside;
  await assert.rejects(createNativeQuote(customer, randomUUID(), input, context), rejected("OUTSIDE_SERVICE_AREA"));
  state.address.address = address.address;
  const quote = await createNativeQuote(customer, randomUUID(), input);
  state.quote.serviceLocation = outside;
  await assert.rejects(createBookingFromQuote(customer, quote.id, randomUUID()), rejected("OUTSIDE_SERVICE_AREA"));
  assert.equal(state.reservations, 0);
  assert.equal(state.booking, undefined);
});

test("completed eligibility rejects refunded, failed, incomplete and cancelled history", () => {
  assert.ok(eligibleRebookSource(source));
  assert.equal(eligibleRebookSource({...source,isPaid:false}),false);
  for (const status of ["cancelled","awaiting_payment","failed","refunded"]) assert.equal(eligibleRebookSource({...source,status}), false);
  for (const paymentStatus of ["failed","payment_failed","refunded","partially_refunded","pending"]) assert.equal(eligibleRebookSource({...source,paymentStatus}), false);
});

test("service addresses require a street, city, Arizona and a service ZIP", () => {
  assert.equal(serviceZip(address.address),"85234");
  assert.equal(serviceZip("6 E Example Ln, Gilbert, Arizona 85234-0001"),"85234");
  for (const value of ["85234","AZ 85234","12345 Unknown Way","1 Road, Gilbert, UT 85234","1 Test Dr, Gilbert, AZ"]) assert.equal(serviceZip(value),undefined);
});

test("analytics accepts only the defined event fields, sources and duration", () => {
  const event = {event:"rebook_tapped",source:"history",elapsedMs:83,attempt:randomUUID()};
  assert.ok(rebookingEventSchema.safeParse(event).success);
  for (const extra of [{email:"test@example.invalid"},{address:"private"},{source:"third-party"},{elapsedMs:-1}])
    assert.equal(rebookingEventSchema.safeParse({...event,...extra}).success,false);
});

test("current pricing, same quote replay, explicit reservation and repeat confirmation", async t => {
  const state = fixture(t);
  const key = randomUUID();
  const quote = await createNativeQuote(customer,key,input,context);
  assert.equal(quote.totalAmountCents,4900);
  assert.equal(quote.rebooking?.windowEndTime,slot.endTime);
  assert.equal((await createNativeQuote(customer,key,input,context)).id,quote.id);
  assert.equal(state.reservations,0);
  const booking = await createBookingFromQuote(customer,quote.id,"booking-fixture");
  assert.equal(booking.status,"awaiting_payment");
  assert.equal(booking.amount,4900);
  for (const field of ["stripeSessionId","providerId","tipAmount"] as const) assert.ok(!booking[field]);
  const replay = await createBookingFromQuote(customer,quote.id,"booking-fixture");
  assert.equal(replay.id,booking.id); assert.equal(state.reservations,1);
});

for (const failure of ["price","slot","window","address","vehicle","refund","retired"] as const) {
  test(`confirmation rechecks ${failure} before creating a booking or touching capacity`, async t => {
    const state = fixture(t);
    const quote = await createNativeQuote(customer,randomUUID(),input,context);
    switch (failure) {
      case "price": state.service.price++; break;
      case "slot": state.supply = false; break;
      case "window": state.slot.endTime = "11:30"; break;
      case "address": state.address.address = "1 Other Dr, Gilbert, AZ 85234"; break;
      case "vehicle": state.vehicle = false; break;
      case "refund": state.source.paymentStatus = "refunded"; break;
      case "retired": state.service.category = "premium"; break;
    }
    const code = {price:"QUOTE_STALE",slot:"TIME_SLOT_UNAVAILABLE",window:"TIME_SLOT_UNAVAILABLE",address:"ADDRESS_CHANGED",
      vehicle:"VEHICLE_UNAVAILABLE",refund:"REBOOK_SOURCE_UNAVAILABLE",retired:"SERVICE_NOT_BOOKABLE"}[failure];
    await assert.rejects(createBookingFromQuote(customer,quote.id,randomUUID()), rejected(code));
    assert.equal(state.reservations,0); assert.equal(state.booking,undefined);
  });
}

for (const [status, expected] of [
  ["processing","hold"], ["requires_capture","hold"], ["requires_payment_method","cancel"], ["requires_action","cancel"],
  ["succeeded","settle"], ["canceled","release"], ["network_error","hold"], ["wrong_amount","hold"],
] as const) {
  test(`an expired reservation with Stripe state ${status} must ${expected}`, async t => {
    const { default: Stripe } = await import("stripe");
    const { nativePaymentStatus } = await import("./native-payment-contract");
    const record = {id:51,userId:8,quoteId:"fixture",stripeSessionId:"pi_test",amount:3900,isPaid:false,
      status:"awaiting_payment",paymentStatus:"payment_pending",paymentExpiresAt:"2020-01-01T00:00:00Z",
      slotReservedAt:"2019-01-01T00:00:00Z",slotReservationReleasedAt:null,timeSlotId:7,referralCreditAppliedCents:0};
    let cancels = 0, releases = 0, outboxWrites = 0;
    const read = () => ({from: (table:unknown) => ({where: () => ({limit: async () => table === users ? [{stripeCustomerId:"cus_test"}] : [record]})})});
    t.mock.method(db,"select",read as any);
    t.mock.method(Stripe.resources.PaymentIntents.prototype,"retrieve",(async () => {
      if (status === "network_error") throw new Error("synthetic offline response");
      return {id:"pi_test",amount:status === "wrong_amount" ? 4200 : 3900,currency:"usd",customer:"cus_test",
        metadata:{bookingId:"51",contract:"native_payment_sheet_v1"},status:status === "wrong_amount" ? "succeeded" : status,
        client_secret:"synthetic-secret"};
    }) as any);
    t.mock.method(Stripe.resources.PaymentIntents.prototype,"cancel",(async () => { cancels++; return {status:"canceled"}; }) as any);
    t.mock.method(db,"transaction",(async (run:Function) => run({
      execute:async () => {}, select:read,
      update:(table:unknown) => ({set:(values:any) => ({where:() => {
        if (table === timeSlots) { releases++; return Promise.resolve(); }
        if (table === referrals) return Promise.resolve();
        assert.equal(table,bookings);
        return {returning:async () => [Object.assign(record,values)]};
      }})}),
      insert:() => ({values:() => ({onConflictDoNothing:async () => {outboxWrites++;}})}),
    })) as any);
    const result = await nativePaymentStatus(8,51);
    assert.equal(cancels,expected === "cancel" ? 1 : 0);
    assert.equal(releases,["release","cancel"].includes(expected) ? 1 : 0);
    assert.equal(result?.isPaid,expected === "settle");
    assert.equal(outboxWrites,expected === "settle" ? 1 : 0);
  });
}
