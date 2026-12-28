import type { Express, Request, Response } from "express";
import { z } from "zod";
import { resolveUserFromBearer } from "./clerk-middleware";
import type { PushAppType, PushDeviceRepository } from "./push-device-repository";
import { PushService } from "./push-service";
import { providerAPNSMode, sandboxPrefix, sandboxToken, stagingProviderTopic } from "./staging-provider-apns";

const sandboxDevice = z.object({
  apnsToken: z.string().regex(sandboxToken),
  topic: z.literal(stagingProviderTopic),
  environment: z.literal("development"),
}).strict();

const fcmToken = z.string().trim().min(20).max(4096).regex(/^[A-Za-z0-9_:.~-]+$/, "Invalid FCM token.");
const registerSchema = z.object({
  fcmToken,
  appType: z.enum(["customer", "provider"]),
  platform: z.literal("ios"),
  environment: z.enum(["development", "production"]),
}).strict();
const disableSchema = z.object({ fcmToken }).strict();
const legacyRegisterSchema = z.object({
  token: fcmToken,
  platform: z.literal("ios").optional(),
}).strict();
const testSchema = z.object({
  userId: z.number().int().positive(),
  appType: z.enum(["customer", "provider"]),
  environment: z.enum(["development", "production"]).default("development"),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(500),
  data: z.record(z.string().max(100), z.string().max(500)).optional(),
}).strict().refine(
  // Production test sends are deliberately limited to customer devices.
  (value) => value.environment !== "production" || value.appType === "customer",
  { message: "Production test sends may only target customer devices." },
);

function authenticatedUser(req: Request, res: Response): Express.User | undefined {
  if (!req.user) {
    res.status(401).json({ code: "UNAUTHENTICATED", error: "Authentication required." });
    return;
  }
  return req.user;
}

function invalidRequest(res: Response) {
  return res.status(400).json({ code: "INVALID_REQUEST", error: "Request validation failed." });
}

function pushStorageUnavailable(res: Response) {
  return res.status(503).json({ code: "PUSH_UNAVAILABLE", error: "Push device storage is not configured." });
}

function isMissingPushDevicesTable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const databaseError = error as { code?: unknown; table?: unknown; message?: unknown };
  return databaseError.code === "42P01"
    && (databaseError.table === "push_devices"
      || (typeof databaseError.message === "string" && /\bpush_devices\b/.test(databaseError.message)));
}

function appTypeForUser(user: Express.User, requestedAppType: PushAppType): PushAppType | undefined {
  // Customer registrations are valid for every account. Provider registrations
  // require a provider account, while still allowing providers to use the
  // customer app when needed.
  if (requestedAppType === "provider" && !user.isProvider) return undefined;
  return requestedAppType;
}

export function registerPushDeviceRoutes(
  app: Express,
  devices: PushDeviceRepository,
  pushService: PushService,
  options: { providerEligible?: (userId: number) => Promise<boolean> } = {},
) {
  const stagingPushDisabled = (res: Response) =>
    res.status(503).json({ code: "PUSH_DISABLED", error: "This notification channel is disabled in staging." });
  // APNs device tokens are never accepted through the Firebase endpoints.
  if (process.env.APP_ENV === "staging") {
    app.post("/api/provider/staging-push", resolveUserFromBearer, async (req, res, next) => {
      const user = authenticatedUser(req, res);
      if (!user) return;
      const mode = providerAPNSMode();
      if (mode === "off") return stagingPushDisabled(res);
      const parsed = sandboxDevice.safeParse(req.body);
      if (!parsed.success) return invalidRequest(res);
      try {
        if (!user.isProvider || !await options.providerEligible?.(user.id)) {
          return res.status(403).json({ code: "PROVIDER_NOT_ACTIVE", error: "Active providers only." });
        }
        await devices.register({
          userId: user.id, appType: "provider", platform: "ios", environment: "development",
          fcmToken: sandboxPrefix + parsed.data.apnsToken,
        });
        res.json({ enabled: mode === "sandbox" });
      } catch (error) {
        if (isMissingPushDevicesTable(error)) return pushStorageUnavailable(res);
        next(new Error("Staging provider device registration failed"));
      }
    });
    app.delete("/api/provider/staging-push", resolveUserFromBearer, async (req, res, next) => {
      const user = authenticatedUser(req, res);
      if (!user) return;
      const parsed = sandboxDevice.safeParse(req.body);
      if (!parsed.success) return invalidRequest(res);
      try {
        await devices.disableForUser(user.id, sandboxPrefix + parsed.data.apnsToken);
        res.json({ success: true });
      } catch { next(new Error("Staging provider device removal failed")); }
    });
  }
  app.post("/api/push-devices/register", resolveUserFromBearer, async (req, res, next) => {
    const user = authenticatedUser(req, res);
    if (!user) return;
    if (process.env.APP_ENV === "staging") return stagingPushDisabled(res);
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) return invalidRequest(res);
    const appType = appTypeForUser(user, parsed.data.appType);
    if (!appType) return invalidRequest(res);
    try {
      if (appType === "provider" && options.providerEligible && !(await options.providerEligible(user.id))) {
        return res.status(403).json({ code: "PROVIDER_NOT_ACTIVE", error: "Provider approval and setup must be active." });
      }
      await devices.register({ userId: user.id, ...parsed.data, appType });
      res.status(200).json({ success: true });
    } catch (error) {
      if (isMissingPushDevicesTable(error)) return pushStorageUnavailable(res);
      next(error);
    }
  });

  // Compatibility adapter for existing Capacitor/native clients. It writes only
  // to the multi-device store and can be removed after all clients switch.
  app.post("/api/user/push-token", resolveUserFromBearer, async (req, res, next) => {
    const user = authenticatedUser(req, res);
    if (!user) return;
    if (process.env.APP_ENV === "staging") return stagingPushDisabled(res);
    const parsed = legacyRegisterSchema.safeParse(req.body);
    if (!parsed.success) return invalidRequest(res);
    try {
      if (user.isProvider && options.providerEligible && !(await options.providerEligible(user.id))) {
        return res.status(403).json({ code: "PROVIDER_NOT_ACTIVE", error: "Provider approval and setup must be active." });
      }
      await devices.register({
        userId: user.id,
        fcmToken: parsed.data.token,
        appType: user.isProvider ? "provider" : "customer",
        platform: "ios",
        environment: process.env.NODE_ENV === "production" ? "production" : "development",
      });
      res.status(200).json({ success: true });
    } catch (error) {
      if (isMissingPushDevicesTable(error)) return pushStorageUnavailable(res);
      next(error);
    }
  });

  app.delete("/api/push-devices/current", resolveUserFromBearer, async (req, res, next) => {
    const user = authenticatedUser(req, res);
    if (!user) return;
    const parsed = disableSchema.safeParse(req.body);
    if (!parsed.success) return invalidRequest(res);
    try {
      await devices.disableForUser(user.id, parsed.data.fcmToken);
      res.status(200).json({ success: true });
    } catch (error) {
      if (isMissingPushDevicesTable(error)) return pushStorageUnavailable(res);
      next(error);
    }
  });

  app.post("/api/admin/push/test", resolveUserFromBearer, async (req, res) => {
    const user = authenticatedUser(req, res);
    if (!user) return;
    if (!user.isAdmin) return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Admin access required." });
    if (process.env.APP_ENV === "staging") return stagingPushDisabled(res);
    const parsed = testSchema.safeParse(req.body);
    if (!parsed.success) return invalidRequest(res);
    try {
      // Test sends target one explicitly selected user's stored, enabled
      // devices in a single explicit environment (default: development).
      // There is no broadcast path, and production is customer-only.
      const result = await pushService.send({
        userId: parsed.data.userId,
        appType: parsed.data.appType,
        environment: parsed.data.environment,
        title: parsed.data.title,
        body: parsed.data.body,
        data: parsed.data.data,
      });
      res.status(200).json({ success: true, ...result });
    } catch (error) {
      console.error("[push] admin test delivery failed:", error instanceof Error ? error.name : "unknown");
      res.status(503).json({ code: "PUSH_UNAVAILABLE", error: "Push delivery is not configured or currently unavailable." });
    }
  });
}
