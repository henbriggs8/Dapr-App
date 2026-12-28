import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { db } from "./db";
import { cancelBooking } from "./booking-cancellation";
import { confirmZeroAmountBooking, createBookingFromQuote, createNativeQuote, reviewNativePayment } from "./native-payment-contract";
import { NativeContractError } from "./native-contract-error";
import { eligibleRebookSource, getScheduledAvailability, rebookingEventSchema, serviceZip } from "./rebooking";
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
  const state = { service: {...service}, paint: "Blue", address: {...address, latitude: 33.34, longitude: -111.75}, source: {...source}, slot: {...slot}, supply: true,
    vehicle: true, quote: undefined as any, booking: undefined as any, scans: 0, reservations: 0, pendingId: 0 };
  const lookup = (table: unknown, fields: any, windows = false) => {
    if (table === bookingQuotes) return state.quote ? [state.quote] : [];
    if (table === vehicles) return state.vehicle ? [{id:5,userId:customer,year:2025,make:"Honda",model:"Accord",color:state.paint}] : [];
    if (table === services) return [state.service];
    if (table === savedAddresses) return [state.address];
    if (table === timeSlots) return !windows || state.supply ? [state.slot] : [];
    if (table === users) return [{credit:0}];
    if (table === referrals) return [];
    if (table === bookings) {
      if (fields?.pendingId) return state.pendingId ? [{pendingId:state.pendingId}] : [];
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
  state.quote = {...quote, serviceLocation: outside};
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

test("Garage quotes use the saved pin and keep the original car on the receipt", async t => {
  const state = fixture(t);
  const quote = await createNativeQuote(customer, randomUUID(), {
    ...input, savedAddressId: state.address.id, serviceLatitude: 30, serviceLongitude: -110,
  });
  assert.equal(quote.serviceLatitude, state.address.latitude);
  assert.equal(quote.serviceLongitude, state.address.longitude);
  const booking = await createBookingFromQuote(customer, quote.id, randomUUID());
  assert.equal(booking.vehicleSummary, "2025 Honda Accord Blue");
  assert.equal(booking.serviceLocation, state.address.address);
  assert.equal(booking.serviceLongitude, state.address.longitude);
});

test("Garage permits legacy saved addresses with no point", async t => {
  const state = fixture(t);
  Object.assign(state.address, {latitude: null, longitude: null});
  const quote = await createNativeQuote(customer, randomUUID(), input, context);
  const booking = await createBookingFromQuote(customer, quote.id, randomUUID());
  assert.equal(booking.serviceLatitude, null);
  assert.equal(booking.serviceLongitude, null);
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

for (const failure of ["price","slot","window","address","pin","paint","vehicle","refund","retired"] as const) {
  test(`confirmation rechecks ${failure} before creating a booking or touching capacity`, async t => {
    const state = fixture(t);
    const quote = await createNativeQuote(customer,randomUUID(),input,context);
    switch (failure) {
      case "price": state.service.price++; break;
      case "slot": state.supply = false; break;
      case "window": state.slot.endTime = "11:30"; break;
      case "address": state.address.address = "1 Other Dr, Gilbert, AZ 85234"; break;
      case "pin": state.address.latitude += 0.01; break;
      case "paint": state.paint = "Red"; break;
      case "vehicle": state.vehicle = false; break;
      case "refund": state.source.paymentStatus = "refunded"; break;
      case "retired": state.service.category = "premium"; break;
    }
    const code = {price:"QUOTE_STALE",slot:"TIME_SLOT_UNAVAILABLE",window:"TIME_SLOT_UNAVAILABLE",address:"ADDRESS_CHANGED",
      pin:"ADDRESS_CHANGED",paint:"QUOTE_STALE",vehicle:"VEHICLE_UNAVAILABLE",refund:"REBOOK_SOURCE_UNAVAILABLE",retired:"SERVICE_NOT_BOOKABLE"}[failure];
    await assert.rejects(createBookingFromQuote(customer,quote.id,randomUUID()), rejected(code));
    assert.equal(state.reservations,0); assert.equal(state.booking,undefined);
  });
}

// Only Stripe's test double is exercised. Count each release, credit reversal
// and paid notification independently so retries cannot appear to be harmless.
function paymentFixture(t: TestContext) {
  const record = {
    id:51, userId:8, quoteId:"fixture", stripeSessionId:"pi_test" as string | null, amount:3900, isPaid:false,
    status:"awaiting_payment", paymentStatus:"payment_pending", paymentExpiresAt:"2099-01-01T00:00:00Z",
    slotReservedAt:"2019-01-01T00:00:00Z", slotReservationReleasedAt:null, timeSlotId:7, referralCreditAppliedCents:500,
  };
  const counts = { cancels:0, releases:0, credits:0, outbox:0 };
  const policy = { insideCutoff: false };
  const read = () => ({from: (table:unknown) => ({where: () => ({
    limit: async () => table === users ? [{stripeCustomerId:"cus_test"}] : [{...record}],
    for: async () => [{...record}],
    then: (resolve: Function) => {
      assert.equal(table,timeSlots);
      resolve(policy.insideCutoff ? [{id:record.timeSlotId}] : []);
    },
  })})});
  t.mock.method(db,"select",read as any);
  const tx = {
    execute:async () => {}, select:read,
    update:(table:unknown) => ({set:(values:any) => ({where:() => {
      if (table === timeSlots) { counts.releases++; return Promise.resolve(); }
      if (table === users) { counts.credits++; return Promise.resolve(); }
      if (table === referrals) return Promise.resolve();
      assert.equal(table,bookings);
      return {returning:async () => [Object.assign(record,values)]};
    }})}),
    insert:() => ({values:() => ({onConflictDoNothing:async () => {counts.outbox++;}})}),
  };
  const fixture = { record, counts, policy, beforeLock: () => {} };
  t.mock.method(db,"transaction",(async (run:Function) => { fixture.beforeLock(); return run(tx); }) as any);
  return fixture;
}

for (const [status, open, end] of [
  ["processing","still_verifying","hold"], ["requires_capture","still_verifying","hold"],
  ["requires_payment_method","retryable","cancel"], ["requires_action","requires_action","cancel"],
  ["requires_confirmation","retryable","cancel"], ["succeeded","confirmed","settle"],
  ["canceled","closed","release"], ["network_error","still_verifying","hold"],
  ["wrong_amount","still_verifying","hold"], ["wrong_customer","still_verifying","hold"],
  ["cancel_race","retryable","hold"], ["wrong_cancel","retryable","hold"],
] as const) {
  for (const mode of ["open", "abandon", "expired"] as const) {
    test(`Garage ${mode} with Stripe state ${status} protects the original booking`, async t => {
      const { default: Stripe } = await import("stripe");
      const {record, counts} = paymentFixture(t);
      if (mode === "expired") record.paymentExpiresAt = "2020-01-01T00:00:00Z";
      const intent = {id:"pi_test", amount:3900, currency:"usd", customer:"cus_test",
        metadata:{bookingId:"51",contract:"native_payment_sheet_v1"},client_secret:"synthetic-secret"};
      t.mock.method(Stripe.resources.PaymentIntents.prototype,"retrieve",(async () => {
        if (status === "network_error") throw new Error("synthetic offline response");
        if (status === "wrong_amount") return {...intent,amount:4200,status:"succeeded"};
        if (status === "wrong_customer") return {...intent,customer:"cus_other",status:"requires_payment_method"};
        return {...intent,status:status === "cancel_race" || status === "wrong_cancel" ? "requires_payment_method" : status};
      }) as any);
      t.mock.method(Stripe.resources.PaymentIntents.prototype,"cancel",(async () => {
        counts.cancels++;
        if (status === "cancel_race") throw new Error("synthetic payment just succeeded");
        return {...intent,id:status === "wrong_cancel" ? "pi_other" : "pi_test",status:"canceled"};
      }) as any);
      const check = () => reviewNativePayment(8,51,mode === "abandon");
      const result = await check();
      const release = end === "release" || end === "cancel" && mode !== "open";
      const expected = mode === "open" ? open : release ? "closed" : end === "settle" ? "confirmed" : "still_verifying";
      assert.equal(result.status.reconciliationStatus,expected);
      assert.equal(result.status.isPaid,end === "settle");
      assert.equal(result.status.amountCents,3900);
      assert.equal(Object.hasOwn(result.status,"clientSecret"),false);
      if (release || end === "settle") assert.equal((await check()).status.reconciliationStatus,expected);
      assert.deepEqual(counts,{
        cancels:Number(mode !== "open" && (open === "retryable" || open === "requires_action")),
        releases:Number(release), credits:Number(release), outbox:Number(end === "settle"),
      });
    });
  }
}

test("Garage paid cancellation enforces ownership and cutoff, then releases once without changing the charge", async t => {
  const {record,counts,policy} = paymentFixture(t);
  Object.assign(record,{isPaid:true,status:"confirmed",paymentStatus:"completed",providerId:27,providerEarnings:2535});
  await assert.rejects(cancelBooking(51,{customerId:9}),rejected("BOOKING_ACCESS_DENIED"));
  policy.insideCutoff = true;
  await assert.rejects(cancelBooking(51,{customerId:8}),rejected("CANCELLATION_CUTOFF"));
  policy.insideCutoff = false;
  record.status = "on_the_way";
  await assert.rejects(cancelBooking(51,{customerId:8}),rejected("BOOKING_NOT_CANCELLABLE"));
  assert.equal(counts.releases,0);
  record.status = "confirmed";
  const first = await cancelBooking(51,{customerId:8});
  assert.equal(first.newlyCancelled,true);
  const second = await cancelBooking(51,{customerId:8});
  assert.equal(second.newlyCancelled,false);
  assert.equal(second.booking.status,"cancelled");
  assert.equal(second.booking.isPaid,true);
  assert.equal(second.booking.paymentStatus,"completed");
  assert.equal(second.booking.amount,3900);
  assert.equal(second.booking.stripeSessionId,"pi_test");
  assert.equal(second.booking.providerEarnings,2535);
  assert.deepEqual(counts,{cancels:0,releases:1,credits:0,outbox:1});
});

test("Garage abandonment loses a race to first intent attachment without releasing capacity", async t => {
  const fixture = paymentFixture(t);
  fixture.record.stripeSessionId = null;
  fixture.beforeLock = () => { fixture.record.stripeSessionId = "pi_arrived"; };
  assert.equal((await reviewNativePayment(8,51,true)).status.reconciliationStatus,"still_verifying");
  assert.equal(fixture.counts.releases,0);
  assert.equal(fixture.counts.credits,0);
});

test("Garage releases a checkout before the first sheet once and rejects a late confirmation", async t => {
  const { record, counts } = paymentFixture(t);
  record.stripeSessionId = null;
  assert.equal((await reviewNativePayment(8,51)).status.reconciliationStatus,"retryable");
  for (let i=0; i<2; i++) assert.equal((await reviewNativePayment(8,51,true)).status.reconciliationStatus,"closed");
  await assert.rejects(confirmZeroAmountBooking(51),rejected("BOOKING_CANCELLED"));
  assert.deepEqual(counts,{cancels:0,releases:1,credits:1,outbox:0});
});

test("Garage zero confirmation checks the stored balance, active intent and expiration under the lock", async t => {
  const { record, counts } = paymentFixture(t);
  await assert.rejects(confirmZeroAmountBooking(51),rejected("PAYMENT_REQUIRED"));
  record.amount = 0;
  await assert.rejects(confirmZeroAmountBooking(51),rejected("PAYMENT_REQUIRED"));
  record.stripeSessionId = null;
  record.paymentExpiresAt = "2020-01-01T00:00:00Z";
  await assert.rejects(confirmZeroAmountBooking(51),rejected("PAYMENT_ATTEMPT_CLOSED"));
  record.paymentExpiresAt = "2099-01-01T00:00:00Z";
  for (let i=0; i<2; i++) assert.equal((await confirmZeroAmountBooking(51))?.isPaid,true);
  assert.deepEqual(counts,{cancels:0,releases:0,credits:0,outbox:1});
});

const garageInput = { ...input, savedAddressId: address.id };

test("Garage refuses a second open reservation before debiting credits or capacity", async t => {
  const state = fixture(t);
  const quote = await createNativeQuote(customer,randomUUID(),garageInput);
  state.pendingId = 54;
  await assert.rejects(createBookingFromQuote(customer, quote.id, randomUUID()),rejected("CHECKOUT_PENDING"));
  assert.equal(state.reservations,0);
  assert.equal(state.booking,undefined);
});
const schedule = { vehicleId: input.vehicleId, serviceId: input.serviceId, addressId: address.id, date: slot.date };

test("Garage scheduling needs a real calendar day, saved car, eligible service and covered address, without a previous visit", async t => {
  const state = fixture(t);
  state.source.status = "cancelled";
  assert.deepEqual(await getScheduledAvailability(customer, schedule), [slot]);
  await assert.rejects(getScheduledAvailability(customer, { ...schedule, date: "2099-02-30" }), { name: "ZodError" });
  await assert.rejects(getScheduledAvailability(customer, { ...schedule, addOnIds: ["unknown"] }), rejected("INVALID_ADD_ON"));
  state.vehicle = false;
  await assert.rejects(getScheduledAvailability(customer, schedule), rejected("VEHICLE_UNAVAILABLE"));
  state.vehicle = true;
  state.address.address = "123 Other Rd, Chandler, AZ 85225";
  await assert.rejects(getScheduledAvailability(customer, schedule), rejected("OUTSIDE_SERVICE_AREA"));
  state.address.address = address.address;
  state.service.category = "premium";
  await assert.rejects(getScheduledAvailability(customer, schedule), rejected("SERVICE_NOT_BOOKABLE"));
  assert.equal(state.reservations, 0);
});

test("Garage does not quote a window lost between selection and review", async t => {
  const state = fixture(t);
  state.supply = false;
  assert.deepEqual(await getScheduledAvailability(customer, schedule), []);
  await assert.rejects(createNativeQuote(customer, randomUUID(), garageInput), rejected("TIME_SLOT_UNAVAILABLE"));
  assert.equal(state.quote, undefined);
  assert.equal(state.reservations, 0);
});

for (const change of ["capacity", "start", "price", "duration"] as const) {
  test(`Garage rechecks ${change} when reserving the reviewed quote`, async t => {
    const state = fixture(t);
    const quote = await createNativeQuote(customer, randomUUID(), garageInput);
    switch (change) {
      case "capacity": state.supply = false; break;
      case "start": state.slot.startTime = "10:15"; break;
      case "price": state.service.price++; break;
      case "duration": state.service.duration++; break;
    }
    await assert.rejects(createBookingFromQuote(customer, quote.id, randomUUID()),
      rejected(change === "price" || change === "duration" ? "QUOTE_STALE" : "TIME_SLOT_UNAVAILABLE"));
    assert.equal(state.reservations, 0);
    assert.equal(state.booking, undefined);
  });
}

test("Garage retries one reservation and retains the server price and service duration", async t => {
  const state = fixture(t);
  state.service.price = 149;
  state.service.duration = 90;
  const key = randomUUID();
  const quote = await createNativeQuote(customer, key, garageInput);
  assert.equal((await createNativeQuote(customer, key, garageInput)).id, quote.id);
  assert.equal(state.reservations, 0);
  const booking = await createBookingFromQuote(customer, quote.id, key);
  assert.equal(booking.scheduledDurationMinutes, 90);
  assert.equal(booking.amount, 14900);
  assert.equal((await createBookingFromQuote(customer, quote.id, key)).id, booking.id);
  assert.equal(state.reservations, 1);
});

test("Garage Arrive Now can book without scheduled supply and never increments a slot", async t => {
  const state = fixture(t);
  state.supply = false;
  const quote = await createNativeQuote(customer, randomUUID(), {
    ...garageInput, fulfillmentMode: "asap", date: undefined, time: undefined, timeSlotId: undefined,
  });
  const booking = await createBookingFromQuote(customer, quote.id, randomUUID());
  assert.equal(booking.timeSlotId, null);
  assert.equal(booking.slotReservedAt, null);
  assert.equal(booking.time, "ASAP");
  assert.equal(state.reservations, 0);
});
