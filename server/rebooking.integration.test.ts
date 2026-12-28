import { requireLocalIntegrationDatabase } from "./test/isolated-integration";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { bookingQuotes, bookings, notificationEvents, providerApplications, providerApplicationSetup, savedAddresses,
  services, timeSlots, users, vehicles } from "@shared/schema";
import { db, pool } from "./db";
import { storage } from "./storage";
import { attachNativePaymentIntent, createNativeQuote, createBookingFromQuote, markNativeBookingPaid, reconcileExpiredNativeCheckouts } from "./native-payment-contract";
import { claimRebookPaymentFailure, getRebookingOptions } from "./rebooking";

requireLocalIntegrationDatabase();
const now = new Date().toISOString();
try {
  await storage.initialize();
  const [wash] = await db.select().from(services).where(eq(services.category,"basic"));
  const [owner,other,pro] = await db.insert(users).values(["owner","other","pro"].map(username => ({
    username,password:"synthetic",isProvider:username === "pro",
  }))).returning();
  const [car] = await db.insert(vehicles).values({userId:owner.id,year:2022,make:"Fixture",model:"One"}).returning();
  const [address] = await db.insert(savedAddresses).values({userId:owner.id,label:"home",address:"25 Test Road, Gilbert, AZ 85234"}).returning();
  const [source] = await db.insert(bookings).values({userId:owner.id,serviceId:wash.id,vehicleId:car.id,status:"completed",
    isPaid:true,paymentStatus:"completed",priceTier:"basic",timestamp:now,serviceLocation:address.address,
    serviceLocationType:"home",tipAmount:999,providerId:pro.id,stripeSessionId:"pi_old_fixture",totalPrice:19}).returning();
  const windows = await db.insert(timeSlots).values(["09:00","09:15","12:00"].map((startTime,i) => ({
    date:"2099-01-06",startTime,endTime:["09:30","09:45","12:30"][i],maxBookings:2,currentBookings:0,isAvailable:true,isPublished:true,
  }))).returning();
  const [first, , late] = windows;
  const selection = {sourceBookingId:source.id,vehicleId:car.id,serviceId:wash.id,addressId:address.id,addOnIds:[]};
  const context = { sourceBookingId:source.id,addressId:address.id,source:"home" as const, attemptId:randomUUID(), startedAtMs:Date.now() };
  const options = () => getRebookingOptions(owner.id,selection);
  const quote = (slot = first,key = randomUUID()) => createNativeQuote(owner.id,key,{
    serviceId:wash.id,vehicleId:car.id,fulfillmentMode:"scheduled",timeSlotId:slot.id,date:slot.date,time:slot.startTime,
    serviceLocation:address.address,serviceLocationType:"home",applyReferralCredits:false,
  },context);
  assert.deepEqual((await options()).slots,[]);
  await assert.rejects(getRebookingOptions(other.id,selection),{code:"REBOOK_SOURCE_UNAVAILABLE"});
  const [application] = await db.insert(providerApplications).values({userId:pro.id,applicationStatus:"active_provider",
    availableWeekdays:true,availableWeekends:true,createdAt:now,updatedAt:now}).returning();
  await db.insert(providerApplicationSetup).values({userId:pro.id,applicationId:application.id,serviceAreaRegion:"Gilbert",
    serviceAreaZipCodes:["85234"],maxTravelRadius:15,serviceAreaConfirmedAt:now,createdAt:now,updatedAt:now});
  assert.deepEqual((await options()).slots.map(s=>s.id),windows.map(s=>s.id));
  await db.update(savedAddresses).set({address:"25 Test Road, Gilbert, AZ 85297"}).where(eq(savedAddresses.id,address.id));
  assert.deepEqual((await options()).slots,[]);
  await db.update(savedAddresses).set({address:address.address}).where(eq(savedAddresses.id,address.id));

  const [alternateAddress] = await db.insert(savedAddresses).values({userId: owner.id, label: "work", address: "82 Test Drive, Gilbert, AZ 85234"}).returning();
  const alternate = {...selection, addressId: alternateAddress.id, selectedSlotId: late.id};
  assert.ok((await getRebookingOptions(owner.id, alternate)).slots.some(s => s.id === late.id));
  await db.update(savedAddresses).set({address:"82 Test Drive, Gilbert, AZ 85297"}).where(eq(savedAddresses.id, alternateAddress.id));
  assert.deepEqual((await getRebookingOptions(owner.id, alternate)).slots, []);
  const replayKey = randomUUID();
  const [a,b] = await Promise.all([quote(first,replayKey),quote(first,replayKey)]);
  assert.equal(a.id,b.id);
  assert.equal(a.totalAmountCents,wash.price * 100);
  assert.equal(await claimRebookPaymentFailure(other.id, a.id), undefined);
  assert.equal(await claimRebookPaymentFailure(owner.id, a.id, randomUUID()), undefined);
  const failures = await Promise.all([claimRebookPaymentFailure(owner.id, a.id), claimRebookPaymentFailure(owner.id, a.id, context.attemptId)]);
  assert.equal(failures.filter(Boolean).length, 1);
  assert.deepEqual(Object.keys(failures.find(Boolean)!).sort(), ["attempt","elapsedMs","event","source"]);
  const bookingKey = randomUUID();
  const [one,two] = await Promise.all([createBookingFromQuote(owner.id,a.id,bookingKey),createBookingFromQuote(owner.id,a.id,bookingKey)]);
  assert.equal(one.id,two.id);
  assert.equal(one.status,"awaiting_payment"); assert.equal(one.providerId,null); assert.equal(one.stripeSessionId,null);
  assert.ok(!one.tipAmount);
  assert.deepEqual((await options()).slots.map(s=>s.id),[late.id],"overlapping inventory is held across windows");
  assert.equal((await db.select().from(timeSlots).where(eq(timeSlots.id,first.id)))[0].currentBookings,1);
  await db.update(bookings).set({paymentExpiresAt:"2000-01-01T00:00:00Z"}).where(eq(bookings.id,one.id));
  await reconcileExpiredNativeCheckouts();
  assert.equal((await db.select().from(timeSlots).where(eq(timeSlots.id,first.id)))[0].currentBookings,0);

  const fresh = await quote(late);
  const newBooking = await createBookingFromQuote(owner.id,fresh.id,randomUUID());
  // A synthetic verified-payment result exercises the shared dispatch path without using Stripe.
  await attachNativePaymentIntent(newBooking.id,randomUUID(),"pi_synthetic_local");
  const result = await markNativeBookingPaid(newBooking.id,"pi_synthetic_local");
  assert.equal(result?.newlyPaid,true);
  assert.equal((await markNativeBookingPaid(newBooking.id,"pi_synthetic_local"))?.newlyPaid,false);
  assert.ok((await storage.getAdminDispatchBookings()).some(b=>b.id === newBooking.id));
  assert.ok((await db.select().from(notificationEvents).where(eq(notificationEvents.bookingId,newBooking.id))).length > 0);
  await storage.assignBookingToProvider(newBooking.id,pro.id,{acceptedByProvider:true,notifyProvider:false});
  assert.ok((await storage.getProviderBookings(pro.id)).some(b=>b.id === newBooking.id));
  assert.equal((await db.select().from(bookingQuotes).where(eq(bookingQuotes.id,fresh.id)))[0].rebooking?.sourceBookingId,source.id);
  console.log("PASS rebooking supply, ownership, concurrent retries, expiry and simulated payment-to-dispatch");
} finally {
  await pool.end();
}
