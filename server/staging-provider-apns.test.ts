import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { offerAlert, providerAPNSMode, validateProviderAPNS, apnsResult, sendStagingAlert } from "./staging-provider-apns";

const stage = {
  APP_ENV:"staging", STAGING_ISOLATION_CONFIRMED:"true",
  PUSH_NOTIFICATION_ENVIRONMENT:"development", OUTBOUND_DELIVERY_MODE:"disabled",
  BOOKING_NOTIFICATION_DISPATCH_ENABLED:"false", PROVIDER_NOTIFICATION_DISPATCH_ENABLED:"false",
  STAGING_PROVIDER_APNS_MODE:"sandbox",
};
test("sandbox is opt-in, isolated from FCM, and requires a valid P-256 key", () => {
  assert.equal(providerAPNSMode({}), "off");
  for (const change of [{APP_ENV:"production"}, {STAGING_ISOLATION_CONFIRMED:"false"},
      {STAGING_PROVIDER_APNS_MODE:"production"}, {PUSH_NOTIFICATION_ENVIRONMENT:"production"},
      {BOOKING_NOTIFICATION_DISPATCH_ENABLED:"true"}, {PROVIDER_NOTIFICATION_DISPATCH_ENABLED:"true"},
      {OUTBOUND_DELIVERY_MODE:"enabled"}, {FIREBASE_SERVICE_ACCOUNT_JSON:"fixture"}, {RESEND_API_KEY:"fixture"}]) {
    const unsafe = {...stage,...change};
    assert.equal(providerAPNSMode(unsafe),"off");
    assert.throws(() => validateProviderAPNS(unsafe));
  }
  assert.doesNotThrow(() => validateProviderAPNS({...stage, STAGING_PROVIDER_APNS_MODE:"register-only"}));
  assert.throws(() => validateProviderAPNS(stage));
  const signing = {...stage, STAGING_PROVIDER_APNS_KEY_ID:"ABCDEFGHIJ"};
  const pem = generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({type:"pkcs8",format:"pem"}).toString();
  assert.doesNotThrow(() => validateProviderAPNS({...signing, STAGING_PROVIDER_APNS_KEY_P8:pem.replaceAll("\n","\\n")}));
  assert.throws(() => validateProviderAPNS({...signing, STAGING_PROVIDER_APNS_KEY_P8:"invalid"}));
});
test("visible alerts use only the provider staging topic with no personal information", async () => {
  const expires=Date.now()+120000;
  const {headers,payload}=offerAlert(61,expires);
  assert.equal(headers["apns-topic"],"com.autodapper.provider.staging");
  assert.equal(headers["apns-push-type"],"alert");
  assert.equal(headers["apns-priority"],"10");
  assert.equal(headers["apns-collapse-id"],"job-61");
  assert.equal(headers["apns-expiration"],String(Math.floor(expires/1000)));
  assert.deepEqual(Object.keys(payload).sort(),["aps","bookingId","event"]);
  assert.equal(payload.event,"provider.job_available");
  assert.equal(payload.bookingId,"61");
  assert.ok(payload.aps.alert.body && payload.aps.sound);
  assert.throws(()=>offerAlert(-4,expires));
  await assert.rejects(sendStagingAlert("af".repeat(32),61,expires),/blocked/);
  assert.equal(apnsResult(200),"accepted");
  assert.equal(apnsResult(410),"invalid");
  assert.equal(apnsResult(400,"DeviceTokenNotForTopic"),"invalid");
  assert.equal(apnsResult(400,"BadDeviceToken"),"invalid");
  for (const n of [400,403,429,500,503]) assert.throws(()=>apnsResult(n));
});

test("staging outbox creates a separate delivery per device and rechecks the job and provider before sending", async t => {
  const { db } = await import("./db");
  const { deliverStagingOffer } = await import("./paid-booking-notifications");
  const before = {...process.env};
  Object.assign(process.env, stage);
  t.after(()=>{ for (const name of Object.keys(stage)) {
    if (before[name] === undefined) delete process.env[name]; else process.env[name]=before[name];
  }});
  const job = {id:61,userId:21,serviceLocation:"1 Test St, Gilbert, AZ 85296",status:"confirmed",isPaid:true,
    paymentStatus:"paid",fulfillmentMode:"asap",providerId:null,previousProviders:[]};
  const pro = {id:31,isProvider:true,currentStatus:"online",applicationStatus:"active_provider",confirmed:true,
    weekdays:true,weekends:true,zips:["85296"],lastHeartbeatAt:null};
  const device = {id:7,userId:pro.id};
  const token = "af".repeat(32);
  const event = {notificationType:"staging_offer_fanout", provider:"apns-sandbox",channel:"push",
    bookingId:job.id,eventType:"provider.job_available",createdAt:new Date()} as Parameters<typeof deliverStagingOffer>[0];
  const selections: unknown[][] = [];
  const inserted: any[] = [];
  const query = {
    from:()=>query, innerJoin:()=>query, leftJoin:()=>query, where:()=>query, orderBy:()=>query, limit:()=>query,
    then:(resolve:(rows:unknown[])=>void)=>{const rows=selections.shift();assert.ok(rows);resolve(rows);},
  };
  t.mock.method(db, "select", ()=>query);
  t.mock.method(db, "insert", ()=>({values:(row: unknown)=>{
    inserted.push(row);
    return {onConflictDoNothing:()=>({returning:()=>[{id:11}]})};
  }}));
  const sent:number[]=[];
  const send = async (value:string,id:number) => {
    assert.equal(value,token);
    sent.push(id);
    return "accepted" as const;
  };
  selections.push([job],[device],[pro]);
  await deliverStagingOffer(event, send);
  assert.equal(inserted.length,1);
  assert.equal(inserted[0].idempotencyKey,"apns-sandbox:61:7");
  assert.deepEqual(inserted[0].metadata,{deviceId:7});
  const delivery = inserted[0];
  selections.push([job],[pro],[{token:"apns.sandbox."+token}]);
  assert.equal((await deliverStagingOffer(delivery,send)).messageId,"apns-sandbox:accepted");
  selections.push([{...job,status:"cancelled"}],[job],[{...pro,currentStatus:"offline"}],[job],[pro],[]);
  for (let n=0;n<3;n++) assert.match((await deliverStagingOffer(delivery,send)).messageId,/^skipped:/);
  assert.equal((await deliverStagingOffer({...delivery,createdAt:new Date(0)},send)).messageId,"skipped:expired");
  await assert.rejects(deliverStagingOffer({...event,provider:"firebase"},send));
  assert.deepEqual(selections,[]);
  assert.deepEqual(sent,[61]);
});
