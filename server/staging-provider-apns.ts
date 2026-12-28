import { createPrivateKey, sign } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";

// Staging build settings pin the same team and bundle. No configurable URL or production fallback.
const server = "https://api.sandbox.push.apple.com";
const team = "G9GT4V5F7G";
export const stagingProviderTopic = "com.autodapper.provider.staging";
export const sandboxPrefix = "apns.sandbox.";
export const sandboxToken = /^(?:[a-f0-9]{2}){16,256}$/;
export const alertLifetime = 5 * 60_000;

export function providerAPNSMode(env: NodeJS.ProcessEnv = process.env) {
  if (env.APP_ENV !== "staging" || env.STAGING_ISOLATION_CONFIRMED !== "true" ||
      env.PUSH_NOTIFICATION_ENVIRONMENT !== "development" || env.OUTBOUND_DELIVERY_MODE !== "disabled" ||
      env.BOOKING_NOTIFICATION_DISPATCH_ENABLED !== "false" || env.PROVIDER_NOTIFICATION_DISPATCH_ENABLED !== "false" ||
      env.FIREBASE_SERVICE_ACCOUNT_JSON || env.RESEND_API_KEY) return "off";
  const mode = env.STAGING_PROVIDER_APNS_MODE;
  return mode === "sandbox" || mode === "register-only" ? mode : "off";
}

function credentials(env: NodeJS.ProcessEnv) {
  const id = env.STAGING_PROVIDER_APNS_KEY_ID?.trim();
  const pem = env.STAGING_PROVIDER_APNS_KEY_P8?.trim().replace(/\\n/g, "\n");
  if (id && /^[A-Z0-9]{10}$/.test(id) && pem?.startsWith("-----BEGIN PRIVATE KEY-----")) {
    try {
      const key = createPrivateKey(pem);
      if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") return { id, key };
    } catch { /* Never log key material or parsing errors. */ }
  }
  throw new Error("Invalid staging provider APNs sandbox signing configuration");
}

export function validateProviderAPNS(env: NodeJS.ProcessEnv) {
  const mode = env.STAGING_PROVIDER_APNS_MODE || "off";
  if (mode !== providerAPNSMode(env)) throw new Error("Invalid provider APNs mode or staging isolation");
  if (mode === "sandbox") credentials(env);
}

let cached: { issued: number; jwt: string } | undefined;
function signingToken() {
  const issued = Math.floor(Date.now() / 1000);
  if (cached && issued >= cached.issued && issued - cached.issued < 45 * 60) return cached.jwt;
  const { id, key } = credentials(process.env);
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const input = encode({alg:"ES256", kid:id}) + "." + encode({iss:team, iat:issued});
  const signature = sign("sha256", Buffer.from(input), {key, dsaEncoding:"ieee-p1363"});
  cached = { issued, jwt: input + "." + signature.toString("base64url") };
  return cached.jwt;
}

export function offerAlert(bookingId: number, expires: number) {
  if (!Number.isSafeInteger(bookingId) || bookingId <= 0 || !Number.isFinite(expires)) {
    throw new Error("Invalid staging offer");
  }
  return {
    headers: {
      "apns-topic": stagingProviderTopic, "apns-push-type": "alert", "apns-priority": "10",
      "apns-expiration": String(Math.floor(expires / 1000)), "apns-collapse-id": "job-" + bookingId,
    },
    payload: {
      aps: { alert: { title: "New job available", body: "Open Pro Staging to check a new request in your service area." }, sound: "default" },
      event: "provider.job_available", bookingId: String(bookingId),
    },
  };
}

export function apnsResult(status: number, reason?: string) {
  if (status === 200) return "accepted";
  if (status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))) return "invalid";
  if (status === 403 && reason === "ExpiredProviderToken") cached = undefined;
  throw new Error("Staging APNs request failed (HTTP " + status + ")");
}

let session: ClientHttp2Session | undefined;
function connection() {
  if (session && !session.closed && !session.destroyed) return session;
  const client = connect(server);
  client.on("error", () => client.destroy());
  client.on("goaway", () => client.close());
  client.setTimeout(60_000, () => client.close());
  session = client;
  return client;
}

export async function sendStagingAlert(token: string, bookingId: number, expires: number) {
  if (providerAPNSMode() !== "sandbox" || !sandboxToken.test(token) ||
      expires <= Date.now() || expires > Date.now() + alertLifetime) throw new Error("Sandbox delivery blocked");
  const { headers, payload } = offerAlert(bookingId, expires);
  const authorization = "bearer " + signingToken();
  const client = connection();
  const response = await new Promise<{status: number; reason?: string}>((resolve, reject) => {
    const stream = client.request({ ":method": "POST", ":path": "/3/device/" + token, authorization, ...headers });
    let status = 0, data = "";
    const fail = () => reject(new Error("Sandbox APNs transport failed"));
    const deadline = setTimeout(() => { fail(); stream.destroy(); }, 10_000);
    stream.on("response", h => { status = Number(h[":status"]); });
    stream.setEncoding("utf8");
    stream.on("data", chunk => { if (data.length < 4096) data += chunk; });
    stream.on("error", fail);
    stream.on("close", () => { clearTimeout(deadline); fail(); });
    stream.on("end", () => {
      try { resolve({ status, reason: data ? JSON.parse(data).reason : undefined }); }
      catch { fail(); }
    });
    stream.end(JSON.stringify(payload));
  });
  return apnsResult(response.status, response.reason);
}
