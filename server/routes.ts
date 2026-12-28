import { createCar, editCar, readAddress } from "./garage-records";
import { deliverCustomerLaunchAlert, launchDeliveryFilter, registerCustomerLaunchAlerts } from "./customer-launch-alerts";
import { marketForZIP, requireServiceAddress } from "./customer-service-area";
import { bookingDurations } from "./booking-duration";
import { db } from "./db";
import { inArray } from "drizzle-orm";
import { users as accountTable } from "@shared/schema";
import { claimRebookPaymentFailure, getRebookingOptions, getScheduledAvailability, rebookingContextSchema, rebookingEventSchema } from "./rebooking";
import { requireBookableService } from "./service-catalog";
import { bookableServices, catalogService } from "@shared/service-catalog";
import { loadBookingServiceSubtotals } from "./booking-compensation";
import { providerPayoutCents } from "./provider-compensation";
import express from "express";
import type { Express } from "express";
import { Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { attachAuthenticatedWebSocketServer } from "./authenticated-websocket";
import { setupAuth } from "./auth";
import { registerClerkAccountRoutes } from "./clerk-account-routes";
import { ReferralError, storage } from "./storage";
import { insertBookingSchema, insertPricingConfigSchema, insertServiceSchema, insertTimeSlotSchema, insertContactMessageSchema, requiresGuardedVehicleVerificationApproval } from "@shared/schema";
import type { User, Vehicle } from "@shared/schema";
import { ADD_ONS, ADD_ONS_BY_ID, resolveBookingAddOns } from "@shared/add-ons";
import { clerkAuthMiddleware, ClerkRequest, resolveUserFromBearer } from "./clerk-middleware";
import { cancelBooking } from "./booking-cancellation";
import { clerkClient } from "@clerk/clerk-sdk-node";
import fs from "fs";
import path from "path";
import { canAccessBookingTracking, canMutateAssignedBooking, isAllowedProviderStage, isAllowedProviderStatusTransition, serializeAvailableJob, serializePublicProvider, unknownAddOnIds } from "./booking-route-safety";
import { reconcileExpiredNativeCheckouts, attachNativePaymentIntent, confirmZeroAmountBooking, createBookingFromQuote, createNativeQuote, markNativeBookingPaid, NativeContractError, reviewNativePayment, redeemFreeWashCreditBooking, refundReferralCreditsForFailedPayment, serializeQuote } from "./native-payment-contract";
import { getAsapAvailability } from "./asap-availability";
import { publishTimeSlotCapacity, TimeSlotCapacityConflictError, unpublishTimeSlotCapacity } from "./time-slot-capacity";
import { approveVehicleVerification, registerProviderVerificationRoutes } from "./provider-verification-routes";
import { registerCareerApplicationRoutes } from "./career-application-routes";
import { VerificationMediaError, providerApplicationAdminAccess } from "./provider-verification-policy";
import { registerProviderSetupRoutes } from "./provider-setup-routes";
import { DatabasePushDeviceRepository } from "./push-device-repository";
import { PushService } from "./push-service";
import { registerPushDeviceRoutes } from "./push-device-routes";
import { createBookingNotifier, lifecycleEventForStatusChange } from "./booking-notifications";
import { dispatchNotificationBatch, dispatchStagingOffers, getBookingNotificationEvents, runPaidBookingNotificationDispatch } from "./paid-booking-notifications";
import { providerAPNSMode } from "./staging-provider-apns";
import { loadProviderEligibility, setProviderAvailability, touchProviderHeartbeat } from "./provider-eligibility";
import { approveLegacyProvider, LegacyProviderApprovalError } from "./legacy-provider-approval";
import { passMarketplaceBooking } from "./provider-marketplace";
import { dispatchProvider, routeOffer } from "./garage-routing";
import { z } from "zod";
import { nativeTip, rateGarageVisit, receiveTip, reviewInput, setupGarageCard, testPayments, tipCents,
  tipCommand, tipContract, webTip } from "./garage-aftercare";
import { customerVisit, paidBookingStates, readLocation, readTripLocation, trackingSnapshot, traveling } from "./live-tracking";
import { BookingLifecycleError, canUseAdminLifecycle, nextAdminLifecycleAction, transitionBookingLifecycle, type BookingLifecycleAction } from "./booking-lifecycle";

function isAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user?.isAdmin) {
    return res.status(403).send("Admin access required");
  }
  next();
}

function requireProviderApplicationAdmin(req: Request, res: Response, next: NextFunction) {
  const access = providerApplicationAdminAccess(req.user);
  if (access === 401) {
    return res.status(401).json({
      code: "UNAUTHENTICATED",
      error: "Authentication required.",
    });
  }
  if (access === 403) {
    return res.status(403).json({
      code: "ADMIN_REQUIRED",
      error: "Admin access required.",
    });
  }
  next();
}

function isProvider(req: Request, res: Response, next: NextFunction) {
  if (!req.user?.isProvider) {
    return res.status(403).send("Provider access required");
  }
  next();
}

function providerAuthError(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ error: message, code, message });
}

function referralAuthError(res: Response) {
  return res.status(401).json({ code: 'UNAUTHENTICATED', message: 'Authentication is required.' });
}

function requireIdempotencyKey(req: Request): string {
  const value = req.get("Idempotency-Key")?.trim();
  if (!value || !/^[A-Za-z0-9._:-]{16,128}$/.test(value)) {
    throw new NativeContractError(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be 16-128 safe characters.");
  }
  return value;
}

function nativeContractError(res: Response, error: unknown) {
  if (error instanceof NativeContractError) return res.status(error.status).json({ code: error.code, error: error.message });
  if (error && typeof error === "object" && "issues" in error) return res.status(400).json({ code: "INVALID_REQUEST", error: "Request validation failed.", details: (error as any).issues });
  console.error("Native payment contract error:", error);
  return res.status(500).json({ code: "INTERNAL_ERROR", error: "The request could not be completed." });
}

function serializeReferral(referral: any) {
  return {
    id: referral.id,
    referrerUserId: referral.referrerId,
    referredUserId: referral.referredUserId,
    referralCodeUsed: referral.referralCodeUsed,
    rewardStatus: referral.rewardStatus,
    discountStatus: referral.discountStatus,
    relatedBookingId: referral.relatedBookingId,
    createdAt: referral.createdAt,
    completedAt: referral.completedAt,
    rewardedAt: referral.rewardedAt,
  };
}

function requireProvider(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    return providerAuthError(res, 401, "UNAUTHENTICATED", "Please sign in again.");
  }

  if (!req.user.isProvider) {
    return providerAuthError(res, 403, "PROVIDER_REQUIRED", "This account is not approved as a Dapr Pro yet.");
  }

  next();
}

function safeProviderProfile(user: Express.User) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    profileImage: user.profileImage,
    rating: user.rating,
    ratingCount: user.ratingCount,
    currentStatus: user.currentStatus,
    isProvider: user.isProvider,
  };
}

/** Returns true only for real Stripe customer IDs (cus_...). */
function isValidStripeCustomerId(id: string | null | undefined): id is string {
  return typeof id === 'string' && id.startsWith('cus_');
}

/**
 * Returns the Stripe customer ID for any authenticated user.
 * Works for both Clerk users (via clerkStripeMapping table) and non-Clerk users.
 * Creates a Stripe customer if one doesn't exist yet and persists it on the user record for fast future lookups.
 */
async function resolveOrCreateStripeCustomerId(user: Express.User): Promise<string | undefined> {
  // Fast path: a valid Stripe customer ID is already on the user record
  if (isValidStripeCustomerId(user.stripeCustomerId)) return user.stripeCustomerId;

  try {
    const { createStripeCustomer } = await import('./payment-service');

    if (user.username.startsWith('clerk_')) {
      const clerkUserId = user.username.substring(6);
      let mapping = await storage.getClerkStripeMapping(clerkUserId);

      // If no mapping or the stored ID is not a valid Stripe customer ID, create a fresh one
      if (!mapping || !isValidStripeCustomerId(mapping.stripeCustomerId)) {
        const newId = await createStripeCustomer(
          user.email || undefined,
          user.phone || undefined,
          user.name || undefined,
          `dapr:user:${user.id}:stripe-customer`,
        );
        await storage.upsertClerkStripeMapping(clerkUserId, newId);
        mapping = { ...(mapping ?? { id: 0, email: null, phone: null, name: null, createdAt: new Date().toISOString() }), clerkUserId, stripeCustomerId: newId };
      }
      // Persist on user record for future fast-path lookups
      await storage.updateUserStripeCustomerId(user.id, mapping.stripeCustomerId);
      return mapping.stripeCustomerId;
    }

    // Non-Clerk user: create a Stripe customer and store it on the user record
    const newId = await createStripeCustomer(
      user.email || undefined,
      user.phone || undefined,
      user.name || undefined,
      `dapr:user:${user.id}:stripe-customer`,
    );
    await storage.updateUserStripeCustomerId(user.id, newId);
    return newId;
  } catch (err) {
    console.error('resolveOrCreateStripeCustomerId error:', err);
    return undefined;
  }
}

function clerkUserIdFor(user: Express.User): string | undefined {
  return user.username.startsWith("clerk_") ? user.username.substring(6) : undefined;
}

function stripeErrorMetadata(error: unknown) {
  if (!error || typeof error !== "object") return { errorType: typeof error };
  const value = error as {
    type?: unknown;
    code?: unknown;
    param?: unknown;
    requestId?: unknown;
    statusCode?: unknown;
  };
  return {
    type: typeof value.type === "string" ? value.type : undefined,
    code: typeof value.code === "string" ? value.code : undefined,
    param: typeof value.param === "string" ? value.param : undefined,
    requestId: typeof value.requestId === "string" ? value.requestId : undefined,
    statusCode: typeof value.statusCode === "number" ? value.statusCode : undefined,
  };
}

/**
 * Replaces a stale Customer reference in both local caches using the
 * currently configured Stripe environment. This is called only after Stripe has
 * explicitly rejected the saved Customer as missing.
 */
async function recoverStaleStripeCustomerId(user: Express.User, staleCustomerId: string): Promise<string> {
  const clerkUserId = clerkUserIdFor(user);
  const { createStripeCustomer } = await import("./payment-service");
  let customerId: string;
  try {
    customerId = await createStripeCustomer(
      user.email || undefined,
      user.phone || undefined,
      user.name || undefined,
      `dapr:user:${user.id}:replace:${staleCustomerId}`,
    );
  } catch (error) {
    console.error("[Stripe] Replacement customer creation failed", { userId: user.id, ...stripeErrorMetadata(error) });
    throw new NativeContractError(502, "STRIPE_CUSTOMER_CREATE_FAILED", "Stripe could not create a new payment profile. Please try again.");
  }

  try {
    if (clerkUserId) await storage.upsertClerkStripeMapping(clerkUserId, customerId);
    await storage.updateUserStripeCustomerId(user.id, customerId);
  } catch (error) {
    console.error("[Stripe] Replacement customer persistence failed", { userId: user.id, ...stripeErrorMetadata(error) });
    throw new NativeContractError(500, "STRIPE_CUSTOMER_SAVE_FAILED", "The new payment profile could not be saved. Please try again.");
  }
  return customerId;
}

export function registerRoutes(app: Express, auth: { verifyToken?: (token: string) => Promise<{ sub: string }> } = {}): Server {
  const verifyToken = auth.verifyToken ?? (token => clerkClient.verifyToken(token));
  const pushDevices = new DatabasePushDeviceRepository();
  const pushService = new PushService(pushDevices);
  registerPushDeviceRoutes(app, pushDevices, pushService, {
    providerEligible: async userId => (await loadProviderEligibility(userId, false))?.result.eligible ?? false,
  });
  const notifyBookingCustomer = createBookingNotifier(pushService);
  void runPaidBookingNotificationDispatch().catch(error => console.error("[notification] Initial outbox pass failed:", error));
  const getLaunchProfile = (id: string) => clerkClient.users.getUser(id);
  const dispatchLaunchEmails = () => {
    if (process.env.OUTBOUND_DELIVERY_MODE === "disabled" || !process.env.RESEND_API_KEY) return;
    void dispatchNotificationBatch(launchDeliveryFilter(), event => deliverCustomerLaunchAlert(event, getLaunchProfile))
      .catch(() => console.error("[notification] Customer launch email dispatch failed"));
  };
  dispatchLaunchEmails();
  let reconcilingHolds = false;
  let lastHoldId = 0;
  const dispatchTimer = setInterval(() => {
    dispatchLaunchEmails();
    if (!reconcilingHolds) {
      reconcilingHolds = true;
      void reconcileExpiredNativeCheckouts(lastHoldId)
        .then(cursor => { lastHoldId = cursor; })
        .catch(() => { console.error("[Rebooking] Could not reconcile expired reservations"); })
        .finally(() => { reconcilingHolds = false; });
    }
    void runPaidBookingNotificationDispatch().catch(error => console.error("[notification] Outbox retry pass failed:", error));
  }, 60_000).unref();
  const sessionMiddleware = setupAuth(app, storage, verifyToken);
  registerCustomerLaunchAlerts(app, db, getLaunchProfile);
  registerClerkAccountRoutes(app, {
    verifyToken,
    getClerkUser: id => clerkClient.users.getUser(id),
    getUserByUsername: username => storage.getUserByUsername(username),
    createUser: input => storage.createUser(input),
  });

  const httpServer = createServer(app);
  const realtime = attachAuthenticatedWebSocketServer(httpServer, {
    sessionMiddleware,
    readSession: id => new Promise((resolve, reject) => {
      storage.sessionStore.get(id, (error, session) => error ? reject(error) : resolve(session));
    }),
    getUser: id => storage.getUser(id),
    getUserByUsername: username => storage.getUserByUsername(username),
    verifyToken: token => clerkClient.verifyToken(token),
  });

  httpServer.once("dapr:shutdown", () => { clearInterval(dispatchTimer); realtime.close(); });
  if (providerAPNSMode() === "sandbox") {
    const timer = setInterval(() => {
      void dispatchStagingOffers().catch(() => console.error("[notification] Staging alert queue unavailable"));
    }, 5_000).unref();
    httpServer.once("dapr:shutdown", () => clearInterval(timer));
    httpServer.once("close", () => clearInterval(timer));
  }
  httpServer.once("close", () => clearInterval(dispatchTimer));

  const sendBookingEvent = (booking: { userId: number; providerId?: number | null }, payload: unknown) => {
    const participantIds = new Set([booking.userId, booking.providerId].filter((id): id is number => typeof id === "number"));
    void realtime.sendToUsers(Array.from(participantIds), payload);
  };

  const lifecycleDependencies = {
    markOnTheWay: (bookingId: number) => storage.markOnTheWay(bookingId),
    markArrived: (bookingId: number) => storage.markArrived(bookingId),
    startServiceTimer: (bookingId: number) => storage.startServiceTimer(bookingId),
    completeServiceTimer: (bookingId: number) => storage.completeServiceTimer(bookingId),
    notifyCustomer: async (event: any, booking: any) => {
      await notifyBookingCustomer(event, booking);
    },
    publishUpdate: (action: BookingLifecycleAction, booking: any) => {
      if (action === "arrived") {
        sendBookingEvent(booking, {
          type: "provider_arrived",
          bookingId: booking.id,
          arrivalTime: booking.arrivalTime,
          estimatedCompletionTime: booking.estimatedCompletionTime,
          extraTimeMinutes: booking.extraTimeMinutes,
          timeAdjustments: booking.timeAdjustments,
        });
        return;
      }
      sendBookingEvent(booking, {
        type: "booking_update",
        booking: {
          id: booking.id,
          status: booking.status,
          stage: booking.currentStage || null,
          startTime: booking.startTime,
          endTime: booking.endTime,
          serviceDuration: booking.serviceDuration,
        },
      });
    },
    afterCompletion: async (booking: any) => {
      try {
        await storage.awardReferralForCompletedBooking(booking.id);
      } catch (error) {
        console.error("Referral credit error:", error);
      }
    },
    audit: (entry: unknown) => {
      console.info("[booking-lifecycle]", JSON.stringify(entry));
    },
  };

  const loadProviderMutableBooking = async (req: Request, res: Response, bookingId: number) => {
    if (!req.user || (!req.user.isProvider && !req.user.isAdmin)) {
      res.status(403).json({ code: "PROVIDER_REQUIRED", error: "Provider or admin access required" });
      return null;
    }
    const booking = await storage.getBookingById(bookingId);
    if (!booking) {
      res.status(404).json({ code: "BOOKING_NOT_FOUND", error: "Booking not found" });
      return null;
    }
    if (!canMutateAssignedBooking(req.user, booking)) {
      res.status(403).json({ code: "BOOKING_ASSIGNMENT_REQUIRED", error: "Only the assigned provider or an admin can update this booking" });
      return null;
    }
    if (!req.user.isAdmin) {
      const eligibility = await loadProviderEligibility(req.user.id, false);
      if (!eligibility?.result.eligible) {
        res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider approval and setup must be active." });
        return null;
      }
    }
    return booking;
  };


  // Public endpoints
  app.get("/api/providers", async (req, res) => {
    const providers = await storage.getProviders();
    res.json(providers.map(serializePublicProvider));
  });

  app.get("/api/pricing", async (req, res) => {
    const pricing = await storage.getPricingConfig();
    res.json(pricing);
  });

  // Weather-based service recommendations
  app.get("/api/weather/recommendations", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    try {
      const { lat, lon } = req.query;
      
      if (!lat || !lon) {
        return res.status(400).json({ error: "Latitude and longitude required" });
      }
      
      const latitude = parseFloat(lat as string);
      const longitude = parseFloat(lon as string);
      
      if (isNaN(latitude) || isNaN(longitude)) {
        return res.status(400).json({ error: "Invalid coordinates" });
      }
      
      const { weatherService } = await import('./weather-service');
      const recommendations = await weatherService.getServiceRecommendations(latitude, longitude);
      
      res.json(recommendations);
    } catch (error) {
      console.error("Weather recommendations error:", error);
      res.status(500).json({ error: "Failed to get weather recommendations" });
    }
  });

  app.get("/api/weather/current", async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    try {
      const { lat, lon } = req.query;
      
      if (!lat || !lon) {
        return res.status(400).json({ error: "Latitude and longitude required" });
      }
      
      const latitude = parseFloat(lat as string);
      const longitude = parseFloat(lon as string);
      
      if (isNaN(latitude) || isNaN(longitude)) {
        return res.status(400).json({ error: "Invalid coordinates" });
      }
      
      const { weatherService } = await import('./weather-service');
      const weather = await weatherService.getCurrentWeather(latitude, longitude);
      
      if (!weather) {
        return res.status(503).json({ error: "Weather service unavailable" });
      }
      
      res.json(weather);
    } catch (error) {
      console.error("Weather data error:", error);
      res.status(500).json({ error: "Failed to get weather data" });
    }
  });

  // GPS Tracking endpoints
  app.post("/api/tracking/enable/:bookingId", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    try {
      const bookingId = parseInt(req.params.bookingId);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid booking ID" });
      const existing = await storage.getBookingById(bookingId);
      if (!existing) return res.status(404).json({ error: "Booking not found" });
      if (!canAccessBookingTracking(req.user, existing)) return res.status(403).json({ error: "Access denied" });
      if (!existing.isPaid || !existing.providerId || existing.arrivalTime || existing.slotReservationReleasedAt ||
          !paidBookingStates.includes(existing.paymentStatus ?? "") ||
          !["confirmed","assigned","on_the_way"].includes(existing.status)) {
        return res.status(409).json({code:"TRACKING_INACTIVE", error:"This trip is not active."});
      }
      const booking = await storage.enableTrackingForBooking(bookingId);
      if (!booking) return res.status(409).json({code:"TRACKING_INACTIVE", error:"This trip is not active."});
      res.set("Cache-Control","no-store").json(customerVisit(booking));
    } catch (error) {
      console.error("Enable tracking error:", error);
      res.status(500).json({ error: "Failed to enable tracking" });
    }
  });

  app.get("/api/tracking/active", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    try {
      const bookings = await storage.getActiveTrackingBookings(req.user.id);
      res.set("Cache-Control","no-store").json(bookings.map(customerVisit));
    } catch (error) {
      console.error("Get active tracking bookings error:", error);
      res.status(500).json({ error: "Failed to get active bookings" });
    }
  });

  app.get("/api/tracking/:bookingId", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    try {
      const bookingId = parseInt(req.params.bookingId);
      if (isNaN(bookingId)) return res.status(400).json({ error: "Invalid booking ID" });
      const booking = await storage.getBookingById(bookingId);
      if (!booking) return res.status(404).json({ error: "Booking not found" });
      if (!canAccessBookingTracking(req.user, booking)) return res.status(403).json({ error: "Access denied" });
      // Use the exact row checked above. Never return the next provider's fix
      // to a client that was authorized against a previous assignment.
      res.set("Cache-Control","no-store").json(trackingSnapshot(booking));
    } catch (error) {
      console.error("Get tracking info error:", error);
      res.status(500).json({ error: "Failed to get tracking info" });
    }
  });

  // Provider endpoints
  app.get("/api/provider/me", resolveUserFromBearer, requireProvider, async (req, res) => {
    res.json(safeProviderProfile(req.user!));
  });

  app.post("/api/provider/location", isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const fix = readLocation(req.body);
    if (!fix) return res.status(400).json({code:"INVALID_COORDINATES",error:"A fresh location is required."});
    const {lat:latitude,lng:longitude} = fix;
    const eligibility = await loadProviderEligibility(req.user.id);
    if (!eligibility?.result.eligible) {
      return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider must be active, online, and present." });
    }
    await storage.updateProviderLocation(req.user.id, latitude, longitude, fix.at);
    await touchProviderHeartbeat(req.user.id);
    res.json({ success: true });
  });

  app.post("/api/provider/location/booking/:bookingId", isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    try {
      const bookingId = Number(req.params.bookingId);
      if (!Number.isSafeInteger(bookingId) || bookingId <= 0) return res.status(400).json({error:"Invalid booking ID"});
      const fix = readTripLocation(req.body);
      if (!fix) return res.status(400).json({code:"INVALID_COORDINATES",error:"A fresh location is required."});
      const existing = await loadProviderMutableBooking(req,res,bookingId);
      if (!existing) return;
      if (existing.providerId !== req.user.id || !traveling(existing)) {
        return res.status(409).json({code:"TRACKING_INACTIVE",error:"Location sharing is only available on the way."});
      }
      const booking = await storage.updateProviderLocationForBooking(bookingId,req.user.id,fix.lat,fix.lng,fix.at);
      await touchProviderHeartbeat(req.user.id);
      sendBookingEvent(booking, {type:"location_update",bookingId,latitude:fix.lat,longitude:fix.lng,
        eta:booking.estimatedArrival,distance:booking.distanceToCustomer,lastUpdate:fix.at});
      res.set("Cache-Control","no-store").json({success:true});
    } catch (error) {
      if (error instanceof NativeContractError) return nativeContractError(res,error);
      console.error("Update provider location for booking error:", error);
      res.status(500).json({ error: "Failed to update location" });
    }
  });

  app.patch("/api/provider/status", resolveUserFromBearer, isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const { status } = req.body;
    if (status !== "online" && status !== "offline") {
      return res.status(400).json({ code: "INVALID_PROVIDER_STATUS", error: "Provider status must be online or offline" });
    }
    const eligibility = await loadProviderEligibility(req.user.id, false);
    if (!eligibility?.result.eligible) {
      return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider approval and setup must be active." });
    }
    const user = await setProviderAvailability(req.user.id, status);
    res.json(user);
  });

  app.patch("/api/provider/heartbeat", resolveUserFromBearer, isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const eligibility = await loadProviderEligibility(req.user.id, false);
    if (!eligibility?.result.eligible) {
      return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider approval and setup must be active." });
    }
    if (eligibility.user.currentStatus !== "online") {
      return res.status(409).json({ code: "PROVIDER_OFFLINE", error: "Go online before sending a presence heartbeat." });
    }
    const presence = await touchProviderHeartbeat(req.user.id);
    res.json({ success: true, lastHeartbeatAt: presence?.lastHeartbeatAt ?? null });
  });

  app.patch("/api/provider/location", isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const fix = readLocation(req.body);
    if (!fix) return res.status(400).json({code:"INVALID_COORDINATES",error:"A fresh location is required."});
    const {lat:latitude,lng:longitude} = fix;
    const eligibility = await loadProviderEligibility(req.user.id);
    if (!eligibility?.result.eligible) {
      return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider must be active, online, and present." });
    }
    await storage.updateProviderLocation(req.user.id, latitude, longitude, fix.at);
    await touchProviderHeartbeat(req.user.id);
    
    const updatedUser = await storage.getUser(req.user.id);
    res.json(updatedUser ? safeProviderProfile(updatedUser) : {success:true});
  });

  // User profile update endpoint
  app.patch("/api/user/profile", async (req, res) => {
    let userId: number | undefined = req.user?.id;

    // Also support Clerk bearer token auth for customers
    if (!userId) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        try {
          const token = authHeader.substring(7);
          const { clerkClient: cc } = await import("@clerk/clerk-sdk-node");
          const verified = await cc.verifyToken(token);
          if (verified?.sub) {
            const localUser = await storage.getUserByUsername(`clerk_${verified.sub}`);
            if (localUser) userId = localUser.id;
          }
        } catch {
          // fall through
        }
      }
    }

    if (!userId) return res.sendStatus(401);

    try {
      const { name, email, phone, address, description, profileImage, birthday } = req.body;
      const updatedUser = await storage.updateUserProfile(userId, {
        name,
        email,
        phone,
        address,
        description,
        ...(birthday !== undefined && { birthday }),
        ...(profileImage !== undefined && { profileImage }),
      });
      res.json(updatedUser);
    } catch (error) {
      console.error("Profile update error:", error);
      res.status(500).json({ error: "Failed to update profile" });
    }
  });

  app.delete("/api/user", async (req, res) => {
    let userId: number | undefined = req.user?.id;

    if (!userId) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        try {
          const token = authHeader.substring(7);
          const { clerkClient: cc } = await import("@clerk/clerk-sdk-node");
          const verified = await cc.verifyToken(token);
          if (verified?.sub) {
            const localUser = await storage.getUserByUsername(`clerk_${verified.sub}`);
            if (localUser) userId = localUser.id;
          }
        } catch {
          // fall through
        }
      }
    }

    if (!userId) return res.sendStatus(401);

    try {
      await storage.deleteUser(userId);
      res.sendStatus(204);
    } catch (error) {
      console.error("Delete account error:", error);
      res.status(500).json({ error: "Failed to delete account" });
    }
  });

  app.get("/api/bookings/active", isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const bookings = await storage.getActiveBookings(req.user.id);
    res.json(bookings);
  });

  // Native transactional quote and PaymentSheet contract.
  app.post("/api/availability/asap", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      return res.json(await getAsapAvailability(req.user.id, req.body));
    } catch (error) {
      return nativeContractError(res, error);
    }
  });

  app.post("/api/availability/scheduled", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      return res.set("Cache-Control", "no-store").json(await getScheduledAvailability(req.user.id, req.body));
    } catch (error) {
      return nativeContractError(res, error);
    }
  });

  app.post("/api/rebooking/options", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      return res.set("Cache-Control", "no-store").json(await getRebookingOptions(req.user.id, req.body));
    } catch (error) {
      return nativeContractError(res, error);
    }
  });

  app.post("/api/rebooking/events", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const event = rebookingEventSchema.safeParse(req.body);
    if (!event.success) return res.sendStatus(400);
    const {quoteId, ...payload} = event.data;
    if (quoteId && payload.event === "rebook_failed") {
      try {
        const failure = await claimRebookPaymentFailure(req.user.id, quoteId, payload.attempt);
        if (failure) console.info("[Rebooking]", JSON.stringify(failure));
      } catch (error) {
        return nativeContractError(res, error);
      }
    } else {
      console.info("[Rebooking]", JSON.stringify(payload));
    }
    return res.sendStatus(204);
  });

  app.post(["/api/quotes", "/api/rebooking/quotes"], resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      const context = req.path === "/api/rebooking/quotes" ? rebookingContextSchema.parse(req.body?.rebooking) : undefined;
      const quote = await createNativeQuote(req.user.id, requireIdempotencyKey(req), req.body, context);
      return res.status(201).json(serializeQuote(quote));
    } catch (error) {
      return nativeContractError(res, error);
    }
  });

  app.post("/api/bookings", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      const quoteId = typeof req.body?.quoteId === "string" ? req.body.quoteId.trim() : "";
      if (!quoteId) throw new NativeContractError(400, "QUOTE_ID_REQUIRED", "quoteId is required; client prices are not accepted.");
      const booking = await createBookingFromQuote(req.user.id, quoteId, requireIdempotencyKey(req));
      return res.status(201).json(booking);
    } catch (error) {
      return nativeContractError(res, error);
    }
  });

  app.post("/api/bookings/:id/payment-sheet", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isInteger(bookingId) || bookingId <= 0) throw new NativeContractError(400, "INVALID_BOOKING_ID", "Invalid booking ID.");
      const idempotencyKey = requireIdempotencyKey(req);
      res.set("Cache-Control", "no-store");
      const { booking, status } = await reviewNativePayment(req.user.id, bookingId);
      if (status.reconciliationStatus === "closed") {
        throw new NativeContractError(410, "PAYMENT_ATTEMPT_CLOSED", "This checkout is closed.");
      }
      if (booking.isPaid) return res.json({ bookingId, amountCents: status.amountCents, paymentStatus: booking.paymentStatus, clientSecret: null });
      if (status.reconciliationStatus === "still_verifying") {
        throw new NativeContractError(409, "PAYMENT_STILL_VERIFYING", "Check the original payment before continuing.");
      }
      requireServiceAddress(booking.serviceLocation);
      const amountCents = booking.amount ?? Math.round((booking.totalPrice ?? 0) * 100);
      if (amountCents === 0) {
        const paid = await confirmZeroAmountBooking(booking.id);
        if (!paid?.isPaid) throw new NativeContractError(409, "PAYMENT_STILL_VERIFYING", "Check the booking before continuing.");
        void runPaidBookingNotificationDispatch();
        return res.json({ bookingId, amountCents: 0, paymentStatus: paid.paymentStatus, clientSecret: null });
      }
      const includeCustomerSession = req.body?.includeCustomerSession === true;
      const { nativeCustomerSheetAccess } = await import("./payment-service");
      if (booking.stripeSessionId) {
        const { nativePaymentIntentDisposition, retrievePaymentSheetIntent, validateNativePaymentIntent } = await import("./payment-service");
        const existing = await retrievePaymentSheetIntent(booking.stripeSessionId);
        const validation = validateNativePaymentIntent(existing, {
          paymentIntentId: booking.stripeSessionId,
          bookingId: booking.id,
          amountCents,
          currency: "usd",
          customerId: req.user.stripeCustomerId ?? null,
        });
        if (!validation.valid) {
          console.warn("[Stripe] Existing native PaymentIntent validation blocked", {
            bookingId: booking.id,
            intentRef: `pi_…${existing.id.slice(-6)}`,
            status: existing.status,
            issues: validation.issues,
          });
          throw new NativeContractError(409, "PAYMENT_STILL_VERIFYING", "The existing payment is still being verified. Do not submit another payment.");
        }
        const disposition = nativePaymentIntentDisposition(existing);
        if (disposition === "paid") {
          throw new NativeContractError(409, "PAYMENT_STILL_VERIFYING", "The successful payment is still being applied to the booking. Do not submit another payment.");
        }
        if (disposition === "closed") {
          throw new NativeContractError(410, "PAYMENT_ATTEMPT_CLOSED", "This payment attempt is closed; create a new quote and booking.");
        }
        if (disposition === "reusable" && existing.client_secret) {
          const customer = typeof existing.customer === "string" ? existing.customer : existing.customer?.id;
          const access = await nativeCustomerSheetAccess(customer, includeCustomerSession && customer === req.user.stripeCustomerId);
          return res.json({ ...access, bookingId, paymentIntentId: existing.id, intentStatus: existing.status, clientSecret: existing.client_secret, amountCents: existing.amount, currency: existing.currency, paymentStatus: booking.paymentStatus });
        }
        throw new NativeContractError(409, "PAYMENT_INTENT_UNAVAILABLE", "The existing payment is still resolving. Check its status before trying again.");
      }
      let customerId = await resolveOrCreateStripeCustomerId(req.user);
      if (!customerId) throw new NativeContractError(502, "STRIPE_CUSTOMER_UNAVAILABLE", "Your payment profile could not be verified. Please try again.");
      const { createNativePaymentSheetIntent, isMissingStripeCustomerError, stripeEnvironment } = await import("./payment-service");
      let intent;
      try {
        intent = await createNativePaymentSheetIntent({ bookingId, amountCents, customerId, idempotencyKey: `native:${bookingId}:payment` });
      } catch (error) {
        if (!customerId || !isMissingStripeCustomerError(error)) {
          console.error("[Stripe] Native PaymentIntent creation failed", {
            userId: req.user.id,
            bookingId,
            stripeEnvironment: stripeEnvironment(),
            ...stripeErrorMetadata(error),
          });
          throw new NativeContractError(502, "PAYMENT_INTENT_CREATE_FAILED", "Stripe could not create the payment session. Please try again.");
        }

        console.warn("[Stripe] Recovering stale customer for active environment", {
          userId: req.user.id,
          bookingId,
          stripeEnvironment: stripeEnvironment(),
          staleCustomerRef: `cus_…${customerId.slice(-6)}`,
        });
        customerId = await recoverStaleStripeCustomerId(req.user, customerId);
        try {
          intent = await createNativePaymentSheetIntent({
            bookingId,
            amountCents,
            customerId,
            idempotencyKey: `native:${bookingId}:payment:customer-recovery`,
          });
        } catch (recoveryError) {
          console.error("[Stripe] PaymentIntent creation failed after stale customer recovery", {
            userId: req.user.id,
            bookingId,
            stripeEnvironment: stripeEnvironment(),
            ...stripeErrorMetadata(recoveryError),
          });
          throw new NativeContractError(502, "PAYMENT_INTENT_RECOVERY_FAILED", "Stripe could not create the payment session after refreshing your payment profile.");
        }
      }
      await attachNativePaymentIntent(bookingId, idempotencyKey, intent.paymentIntentId);
      const access = await nativeCustomerSheetAccess(customerId, includeCustomerSession);
      return res.status(201).json({ ...access, bookingId, ...intent, currency: "usd", paymentStatus: "payment_pending" });
    } catch (error) {
      return nativeContractError(res, error);
    }
  });

  const paymentReviewHandler = (abandon: boolean) => async (req: Request, res: Response) => {
    if (!req.user) return res.sendStatus(401);
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isSafeInteger(bookingId) || bookingId <= 0) throw new NativeContractError(400, "INVALID_BOOKING_ID", "Invalid booking ID.");
      const { status } = await reviewNativePayment(req.user.id, bookingId, abandon);
      return res.set("Cache-Control", "no-store").json(status);
    } catch (error) {
      return nativeContractError(res, error);
    }
  };
  app.get("/api/bookings/:id/payment-status", resolveUserFromBearer, paymentReviewHandler(false));
  app.post("/api/bookings/:id/abandon-checkout", resolveUserFromBearer, paymentReviewHandler(true));

  // Legacy web booking creation retained temporarily; native clients must not call it.
  app.post("/api/bookings/legacy", resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      console.log("Booking attempt without authentication");
      return res.status(401).json({ error: "Authentication required to create bookings. Please log in first." });
    }

    try {
      // ── Duplicate-booking guard ───────────────────────────────────────────
      // If this user already has an unpaid booking for the same service
      // created within the last hour, return it immediately instead of
      // creating a second booking (which would produce a second payment session).
      const incomingServiceId = Number(req.body.serviceId);
      const catalog = await storage.getServices();
      const service = catalog.find(service => service.id === incomingServiceId);
      requireBookableService(service, catalog);
      if (!isNaN(incomingServiceId)) {
        const existingBooking = await storage.findRecentUnpaidBooking(
          req.user.id,
          incomingServiceId
        );
        if (existingBooking) {
          console.log(`[bookings] Reusing existing unpaid booking #${existingBooking.id} for user ${req.user.id}`);
          // Re-broadcast the job so providers that missed the original notification can see it
          return res.status(200).json(existingBooking);
        }
      }
      // ─────────────────────────────────────────────────────────────────────

      const bookingData = insertBookingSchema.parse({
        ...req.body,
        userId: req.user.id,
        status: 'pending', // Explicitly set status for new bookings
        serviceLatitude: req.body.serviceLatitude || null,
        serviceLongitude: req.body.serviceLongitude || null
      });

      // Resolve add-ons against the shared catalogue. Accept either an
      // `addOnIds: string[]` or a legacy `addOns: [{id}]` payload from older
      // clients. Pricing and duration are always recomputed server-side.
      const incomingAddOnIds: unknown = Array.isArray(req.body.addOnIds)
        ? req.body.addOnIds
        : Array.isArray(req.body.addOns)
          ? req.body.addOns
              .map((a: any) => (a && typeof a === "object" ? a.id : a))
              .filter((v: unknown): v is string => typeof v === "string")
          : [];
      const invalidAddOnIds = unknownAddOnIds(incomingAddOnIds, new Set(Object.keys(ADD_ONS_BY_ID)));
      if (invalidAddOnIds.length > 0) {
        return res.status(400).json({ code: "INVALID_ADD_ON", error: "One or more add-ons are not recognized.", invalidAddOnIds });
      }
      const { addOns: resolvedAddOns, addOnTotal, addOnDurationMinutes } =
        resolveBookingAddOns(incomingAddOnIds);

      // Authoritative total = base service price + add-on subtotal. Anything
      // beyond that (e.g. vehicle-size markup) is layered in by the client and
      // sent as `totalPrice`; we never trust it to be lower than base+add-ons.
      const legacyTimeSlotId = bookingData.timeSlotId;
      if (legacyTimeSlotId == null) {
        return res.status(400).json({ code: "TIME_SLOT_REQUIRED", error: "This scheduled booking requires a time slot." });
      }
      const selectedTimeSlot = await storage.getTimeSlotById(legacyTimeSlotId);
      if (
        !selectedTimeSlot ||
        !selectedTimeSlot.isAvailable ||
        selectedTimeSlot.currentBookings >= selectedTimeSlot.maxBookings
      ) {
        return res.status(409).json({
          code: "TIME_SLOT_UNAVAILABLE",
          error: "The selected time slot does not exist or is no longer available.",
        });
      }
      if (selectedTimeSlot.date !== req.body.date) {
        return res.status(400).json({
          code: "SLOT_DATE_MISMATCH",
          error: "The selected time slot does not match the booking date.",
        });
      }
      if (bookingData.vehicleId != null) {
        const vehicle = await storage.getVehicleById(bookingData.vehicleId);
        if (!vehicle || vehicle.userId !== req.user.id) {
          return res.status(403).json({ code: "VEHICLE_ACCESS_DENIED", error: "The selected vehicle does not belong to this account." });
        }
      }
      const basePrice = service?.price ?? 0;
      const clientTotal = Number(req.body.totalPrice);
      const minimumTotal = basePrice + addOnTotal;
      const finalTotal = Number.isFinite(clientTotal) && clientTotal >= minimumTotal
        ? Math.round(clientTotal)
        : minimumTotal;

      // Reserve extra time on the booking so detailers can plan accordingly.
      const baseDuration = service?.duration ?? 0;
      const totalDuration = baseDuration + addOnDurationMinutes;

      // Remove id from booking data since it's auto-generated
      const { id, ...bookingWithoutId } = bookingData;
      // Create a properly typed booking object with all required fields
      const booking = {
        userId: bookingWithoutId.userId,
        providerId: null, // Always null on creation — providers are assigned via accept-job flow
        serviceId: bookingWithoutId.serviceId,
        timeSlotId: legacyTimeSlotId,
        serviceLocation: bookingWithoutId.serviceLocation,
        serviceLocationType: bookingWithoutId.serviceLocationType,
        priceTier: bookingWithoutId.priceTier,
        timestamp: bookingWithoutId.timestamp,
        
        // Optional or default fields
        status: 'pending',
        rating: null,
        serviceLatitude: bookingWithoutId.serviceLatitude || null,
        serviceLongitude: bookingWithoutId.serviceLongitude || null,
        vehicleId: bookingWithoutId.vehicleId || null,
        notes: null,
        date: req.body.date || null,
        time: req.body.time || null,
        currentStage: null,
        
        // New fields for earnings and metrics tracking
        ratingComment: null,
        amount: null,
        providerEarnings: null,
        startTime: null,
        endTime: null,
        scheduledDurationMinutes: totalDuration,
        serviceDuration: totalDuration,
        
        // Assignment system fields
        assignedAt: null,
        acceptedAt: null,
        rejectedAt: null,
        assignmentExpiry: null,
        previousProviders: [],
        addOns: resolvedAddOns,
        addOnTotal,
        totalPrice: finalTotal,

        // Track the extra minutes contributed by add-ons so the assigned
        // detailer's job sheet shows the reserved time bump.
        extraTimeMinutes: addOnDurationMinutes,

        // Payment fields
        isPaid: false,
        paymentStatus: 'pending',
        paymentId: null,
        paymentDate: null,
        paymentUrl: null,
        stripeSessionId: null
      };

      const newBooking = await storage.createBooking(booking, {
        id: selectedTimeSlot.id, date: selectedTimeSlot.date, duration: totalDuration,
      });

      // Find nearby detailers for job assignment (within 15 miles)
      if (booking.serviceLatitude && booking.serviceLongitude) {
        try {
          const nearbyProviders = await storage.getNearbyProviders(
            booking.serviceLatitude, 
            booking.serviceLongitude, 
            15 // 15 mile radius
          );
          
          if (!newBooking.isPaid || newBooking.status !== 'confirmed') return res.status(201).json(newBooking);
          // Notify nearby providers only after payment verification and confirmation.
          void realtime.notifyMarketplace("new_job_available", nearbyProviders.map(provider => provider.id));

          console.log(`Notified ${nearbyProviders.length} nearby providers about new booking ${newBooking.id}`);
        } catch (error) {
          console.error("Error finding nearby providers:", error);
        }
      }
      
      res.status(201).json(newBooking);
    } catch (error) {
      if (error instanceof NativeContractError) return res.status(error.status).json({ code: error.code, error: error.message });
      console.error("Error creating booking:", error instanceof Error ? error.message : String(error));
      res.status(400).json({ error: error instanceof Error ? error.message : "An error occurred" });
    }
  });

  app.get("/api/bookings", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const bookings = await storage.getUserBookings(req.user.id);
    const durations = await bookingDurations(bookings.map(b => b.id));
    res.set("Cache-Control","no-store").json(bookings.map(b => ({...customerVisit(b), estimatedDurationMinutes: durations.get(b.id)})));
  });
  
  app.get("/api/bookings/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid booking ID");
    }
    
    const booking = await storage.getBookingById(id);
    
    if (!booking) {
      return res.status(404).send("Booking not found");
    }
    
    // Check if the booking belongs to the user or if user is a provider for this booking
    if (booking.userId !== req.user.id && 
        (!req.user.isProvider || booking.providerId !== req.user.id) && 
        !req.user.isAdmin) {
      return res.status(403).send("Access denied");
    }

    // Enrich with provider name so the tracking screen can show the real name
    let providerName: string | null = null;
    if (booking.providerId) {
      const provider = await storage.getUser(booking.providerId);
      providerName = provider?.name?.trim() || null;
    }
    
    const durations = await bookingDurations([id]);
    res.set("Cache-Control","no-store").json({ ...customerVisit(booking), providerName, estimatedDurationMinutes: durations.get(id) });
  });
  
  app.get("/api/provider/active-bookings", async (req, res) => {
    if (!req.user?.isProvider) return res.status(403).send('Provider access required');
    
    const bookings = await storage.getActiveBookings(req.user.id);
    res.json(bookings);
  });

  app.get("/api/provider/jobs", isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    try {
      const providerBookings = await storage.getProviderBookings(req.user.id);
      const customerIds = Array.from(new Set(providerBookings.map(booking => booking.userId)));
      const vehicleIds = Array.from(
        new Set(
          providerBookings
            .map(booking => booking.vehicleId)
            .filter((id): id is number => typeof id === "number")
        )
      );
      const [customers, vehicles] = await Promise.all([
        Promise.all(customerIds.map(id => storage.getUser(id))),
        Promise.all(vehicleIds.map(id => storage.getVehicleById(id))),
      ]);
      const customerMap = new Map(
        customers.filter((customer): customer is User => Boolean(customer))
          .map(customer => [customer.id, customer])
      );
      const vehicleMap = new Map(
        vehicles.filter((vehicle): vehicle is Vehicle => Boolean(vehicle))
          .map(vehicle => [vehicle.id, vehicle])
      );

      const [providerSubtotals, durations] = await Promise.all([
        loadBookingServiceSubtotals(providerBookings), bookingDurations(providerBookings.map(b => b.id)),
      ]);
      res.json(providerBookings.map(booking => {
        const customer = customerMap.get(booking.userId);
        const vehicle = typeof booking.vehicleId === "number"
          ? vehicleMap.get(booking.vehicleId)
          : undefined;

        return {
          id: booking.id,
          serviceId: booking.serviceId,
          serviceLocation: booking.serviceLocation,
          date: booking.date,
          time: booking.time,
          totalPrice: booking.totalPrice,
          providerEarnings: booking.providerEarnings,
          payoutCents: providerPayoutCents(booking, providerSubtotals.get(booking.id)),
          estimatedDurationMinutes: durations.get(booking.id),
          serviceDuration: durations.get(booking.id),
          customerFirstName: customer?.name?.split(" ")[0] || null,
          vehicleLabel: vehicle
            ? `${vehicle.year} ${vehicle.make} ${vehicle.model}${vehicle.color ? ` · ${vehicle.color}` : ""}`
            : null,
          notes: booking.notes,
          status: booking.status,
          currentStage: booking.currentStage,
          acceptedAt: booking.acceptedAt,
          arrivalTime: booking.arrivalTime,
          startTime: booking.startTime,
          endTime: booking.endTime,
        };
      }));
    } catch (error) {
      console.error("Provider jobs error:", error);
      res.status(500).json({ error: "Failed to load provider jobs" });
    }
  });

  // Vehicle endpoints
  app.get("/api/vehicles", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const vehicles = await storage.getUserVehicles(req.user.id);
    res.json(vehicles);
  });

  app.get("/api/vehicles/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid vehicle ID");
    }
    
    const vehicle = await storage.getVehicleById(id);
    if (!vehicle) {
      return res.status(404).send("Vehicle not found");
    }
    
    // Check if the vehicle belongs to the current user
    if (vehicle.userId !== req.user.id) {
      return res.status(403).send("Access denied");
    }
    
    res.json(vehicle);
  });

  app.post("/api/vehicles", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    try {
      const vehicle = await storage.createVehicle({ ...createCar.parse(req.body), userId: req.user.id });
      res.status(201).json(vehicle);
    } catch (error) { return nativeContractError(res, error); }
  });

  app.patch("/api/vehicles/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid vehicle ID");
    }
    
    // Check if the vehicle exists and belongs to the user
    const vehicle = await storage.getVehicleById(id);
    if (!vehicle) {
      return res.status(404).send("Vehicle not found");
    }
    
    if (vehicle.userId !== req.user.id) {
      return res.status(403).send("Access denied");
    }
    
    try {
      const updated = await storage.updateVehicle(id, editCar.parse(req.body), req.user.id);
      res.json(updated);
    } catch (error) { return nativeContractError(res, error); }
  });

  app.delete("/api/vehicles/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid vehicle ID");
    }
    
    // Check if the vehicle exists and belongs to the user
    const vehicle = await storage.getVehicleById(id);
    if (!vehicle) {
      return res.status(404).send("Vehicle not found");
    }
    
    if (vehicle.userId !== req.user.id) {
      return res.status(403).send("Access denied");
    }
    
    try {
      await storage.deleteVehicle(id, req.user.id);
      res.json({success: true});
    } catch (error) { return nativeContractError(res, error); }
  });

  // Saved address endpoints
  app.get("/api/addresses", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const addresses = await storage.getSavedAddresses(req.user.id);
    res.json(addresses);
  });

  app.post("/api/addresses", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    try {
      const addr = await storage.createSavedAddress({ ...readAddress(req.body), userId: req.user.id });
      res.status(201).json(addr);
    } catch (error) { return nativeContractError(res, error); }
  });

  app.patch("/api/addresses/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).send("Invalid ID");
    const ownedAddress = (await storage.getSavedAddresses(req.user.id)).find(address => address.id === id);
    if (!ownedAddress) return res.status(404).json({ error: "Address not found" });
    try {
      const updated = await storage.updateSavedAddress(id, readAddress(req.body, ownedAddress), req.user.id);
      res.json(updated);
    } catch (error) { return nativeContractError(res, error); }
  });

  app.delete("/api/addresses/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).send("Invalid ID");
    const ownedAddress = (await storage.getSavedAddresses(req.user.id)).find(address => address.id === id);
    if (!ownedAddress) return res.status(404).json({ error: "Address not found" });
    try {
      await storage.deleteSavedAddress(id, req.user.id);
      res.sendStatus(204);
    } catch (error) { return nativeContractError(res, error); }
  });

  // Services endpoints
  app.get("/api/services", async (req, res) => {
    const services = await storage.getServices();
    // Keep retired records readable for history/admin/provider clients.
    res.json(services.map(service => catalogService(service, services)));
  });

  // Add-ons catalogue (single source of truth shared with the frontend)
  app.get("/api/add-ons", (_req, res) => {
    res.json(ADD_ONS);
  });

  app.get("/api/services/:id", async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid service ID");
    }
    
    const service = await storage.getServiceById(id);
    if (!service) {
      return res.status(404).send("Service not found");
    }
    
    res.json(catalogService(service, await storage.getServices()));
  });
  
  // Rebooking analysis endpoint
  app.get("/api/rebooking/suggestions", async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    try {
      const userBookings = await storage.getUserBookings(req.user.id);
      const services = await storage.getServices();
      const timeSlots = await storage.getAvailableTimeSlots();
      
      const suggestions = await storage.generateRebookingSuggestions(req.user.id, userBookings, bookableServices(services), timeSlots);
      res.json(suggestions);
    } catch (error) {
      console.error("Error generating rebooking suggestions:", error);
      res.status(500).json({ error: "Failed to generate suggestions" });
    }
  });

  // Time slots endpoints
  app.get("/api/timeslots", async (req, res) => {
    const date = req.query.date as string | undefined;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({
        code: "INVALID_DATE",
        error: "date is required in YYYY-MM-DD format.",
      });
    }
    const timeSlots = await storage.getAvailableTimeSlots(date);
    res.json(timeSlots);
  });
  
  app.get("/api/timeslots/:id", async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid time slot ID");
    }
    
    const timeSlot = await storage.getTimeSlotById(id);
    if (!timeSlot) {
      return res.status(404).send("Time slot not found");
    }
    
    res.json(timeSlot);
  });

  // Admin endpoints
  app.get("/api/admin/users", isAdmin, async (req, res) => {
    const users = await storage.getAllUsers();
    res.json(users);
  });

  app.get("/api/admin/bookings", isAdmin, async (req, res) => {
    try {
      const bookings = await storage.getAdminDispatchBookings(req.query.includeHistory === "true");
      if (!bookings.length) return res.json([]);
      const ids = [...new Set(bookings.flatMap(b => b.providerId ? [b.userId, b.providerId] : [b.userId]))];
      const [durations, accounts, catalog] = await Promise.all([
        bookingDurations(bookings.map(b => b.id)),
        db.select({id: accountTable.id, name: accountTable.name, username: accountTable.username})
          .from(accountTable).where(inArray(accountTable.id, ids)),
        storage.getServices(),
      ]);
      const names = new Map(accounts.map(user => [user.id, user.name || user.username]));
      const serviceNames = new Map(catalog.map(service => [service.id, service.name]));
      res.json(bookings.map(booking => ({
        ...booking, estimatedDurationMinutes: durations.get(booking.id),
        customerName: names.get(booking.userId) || "Unknown Customer",
        providerName: booking.providerId ? names.get(booking.providerId) || null : null,
        serviceName: serviceNames.get(booking.serviceId) || "Unknown Service",
      })));
    } catch (error) {
      console.error("Error fetching admin bookings:", error);
      res.status(500).json({ error: "Failed to fetch bookings" });
    }
  });

  app.post("/api/admin/bookings/:id/lifecycle", isAdmin, async (req, res) => {
    if (!canUseAdminLifecycle(req.user)) {
      return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Admin access required" });
    }

    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ code: "INVALID_BOOKING_ID", error: "Invalid booking ID" });
    }

    const action = req.body?.action as BookingLifecycleAction;
    if (!["on_the_way", "arrived", "start", "complete"].includes(action)) {
      return res.status(400).json({ code: "INVALID_LIFECYCLE_ACTION", error: "Unsupported lifecycle action" });
    }

    try {
      const booking = await storage.getBookingById(bookingId);
      if (!booking) {
        return res.status(404).json({ code: "BOOKING_NOT_FOUND", error: "Booking not found" });
      }

      const nextAction = nextAdminLifecycleAction(booking.status);
      const retryTarget =
        (action === "on_the_way" && booking.status === "on_the_way") ||
        (action === "arrived" && booking.status === "arrived") ||
        (action === "start" && booking.status === "in_progress") ||
        (action === "complete" && booking.status === "completed");
      if (nextAction !== action && !retryTarget) {
        return res.status(409).json({
          code: "INVALID_LIFECYCLE_TRANSITION",
          error: "Only the next valid lifecycle action can be applied.",
        });
      }

      const updated = await transitionBookingLifecycle(lifecycleDependencies, {
        booking,
        action,
        actor: { type: "admin", id: req.user!.id },
      });
      res.json(updated);
    } catch (error) {
      if (error instanceof BookingLifecycleError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      console.error("Admin lifecycle transition failed:", error);
      res.status(409).json({ code: "LIFECYCLE_TRANSITION_FAILED", error: error instanceof Error ? error.message : "Transition failed" });
    }
  });

  app.get("/api/admin/bookings/:id/notification-events", isAdmin, async (req, res) => {
    const bookingId = Number(req.params.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(400).json({ error: "Invalid booking ID" });
    }
    try {
      if (!await storage.getBookingById(bookingId)) {
        return res.status(404).json({ error: "Booking not found" });
      }
      res.json(await getBookingNotificationEvents(bookingId));
    } catch (error) {
      console.error("[notification] Failed to load booking notification history:", error);
      res.status(500).json({ error: "Failed to load notification history" });
    }
  });

  app.get("/api/admin/earnings", isAdmin, async (req, res) => {
    try {
      // Calculate earnings from completed bookings
      const allBookings = await storage.getUnassignedBookings();
      const completedBookings = allBookings.filter(b => b.status === 'completed');
      
      const totalRevenue = completedBookings.reduce((sum, booking) => sum + (booking.totalPrice || 0), 0);
      const totalBookings = completedBookings.length;
      const averageBookingValue = totalBookings > 0 ? totalRevenue / totalBookings : 0;
      
      // Mock monthly/weekly/daily breakdowns (in production, filter by date)
      const monthlyRevenue = totalRevenue * 0.3;
      const weeklyRevenue = totalRevenue * 0.1;
      const todayRevenue = totalRevenue * 0.02;
      
      res.json({
        totalRevenue,
        monthlyRevenue,
        weeklyRevenue,
        todayRevenue,
        averageBookingValue,
        totalBookings
      });
    } catch (error) {
      console.error("Error calculating earnings:", error);
      res.status(500).json({ error: "Failed to calculate earnings" });
    }
  });

  app.get("/api/admin/analytics", isAdmin, async (req, res) => {
    try {
      const allBookings = await storage.getUnassignedBookings();
      const allUsers = await storage.getAllUsers();
      const providers = allUsers.filter(u => u.isProvider);
      const customers = allUsers.filter(u => !u.isProvider && !u.isAdmin);
      
      const totalJobs = allBookings.length;
      const completedJobs = allBookings.filter(b => b.status === 'completed').length;
      const cancelledJobs = allBookings.filter(b => b.status === 'cancelled').length;
      
      // Calculate service popularity
      const serviceStats = new Map();
      for (const booking of allBookings) {
        const service = await storage.getServiceById(booking.serviceId);
        const serviceName = service?.name || 'Unknown';
        const current = serviceStats.get(serviceName) || { count: 0, revenue: 0 };
        serviceStats.set(serviceName, {
          count: current.count + 1,
          revenue: current.revenue + (booking.totalPrice || 0)
        });
      }
      
      const topServices = Array.from(serviceStats.entries())
        .map(([name, stats]) => ({ name, ...stats }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
      
      // Calculate provider performance
      const providerStats = new Map();
      for (const booking of allBookings.filter(b => b.providerId)) {
        const provider = await storage.getUser(booking.providerId!);
        const providerName = provider?.name || provider?.username || 'Unknown';
        const current = providerStats.get(booking.providerId!) || { 
          name: providerName, 
          completedJobs: 0, 
          revenue: 0, 
          rating: provider?.rating || 5 
        };
        
        if (booking.status === 'completed') {
          providerStats.set(booking.providerId!, {
            ...current,
            completedJobs: current.completedJobs + 1,
            revenue: current.revenue + (booking.totalPrice || 0)
          });
        }
      }
      
      const topProviders = Array.from(providerStats.entries())
        .map(([id, stats]) => ({ id: Number(id), ...stats }))
        .sort((a, b) => b.completedJobs - a.completedJobs)
        .slice(0, 5);
      
      res.json({
        totalJobs,
        completedJobs,
        cancelledJobs,
        userGrowth: {
          totalUsers: allUsers.length,
          newUsersThisMonth: Math.floor(allUsers.length * 0.1), // Mock calculation
          totalProviders: providers.length,
          activeProviders: providers.filter(p => p.currentStatus === 'online').length
        },
        topServices,
        topProviders
      });
    } catch (error) {
      console.error("Error generating analytics:", error);
      res.status(500).json({ error: "Failed to generate analytics" });
    }
  });

  app.patch("/api/admin/users/:id/status", isAdmin, async (req, res) => {
    try {
      const userId = parseInt(req.params.id);
      const { action } = req.body;
      
      if (isNaN(userId)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }
      
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      const newStatus = action === 'activate' ? 'offline' : 'inactive';
      const updatedUser = await storage.updateProviderStatus(userId, newStatus);
      
      res.json(updatedUser);
    } catch (error) {
      console.error("Error updating user status:", error);
      res.status(500).json({ error: "Failed to update user status" });
    }
  });

  app.patch("/api/admin/bookings/:id/reassign", isAdmin, async (req, res) => {
    try {
      const bookingId = parseInt(req.params.id);
      const { providerId } = req.body;
      
      if (isNaN(bookingId) || !providerId) {
        return res.status(400).json({ error: "Invalid booking ID or provider ID" });
      }
      
      const updatedBooking = await storage.assignBookingToProvider(bookingId, providerId, {
        acceptedByProvider: true,
        notifyProvider: false,
      });
      void notifyBookingCustomer("assigned", updatedBooking);
      res.json(updatedBooking);
    } catch (error) {
      console.error("Error reassigning booking:", error);
      res.status(500).json({ error: "Failed to reassign booking" });
    }
  });

  app.patch("/api/admin/bookings/:id/cancel", isAdmin, async (req, res) => {
    try {
      const bookingId = parseInt(req.params.id);
      
      if (isNaN(bookingId)) {
        return res.status(400).json({ error: "Invalid booking ID" });
      }
      
      const result = await cancelBooking(bookingId, { admin: true });
      if (result.newlyCancelled) void notifyBookingCustomer("cancelled", result.booking);
      return res.json(result.booking);
    } catch (error) { return nativeContractError(res, error); }
  });

  app.patch("/api/bookings/:id/cancel", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Unauthorized" });
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isSafeInteger(bookingId) || bookingId <= 0) return res.status(400).json({error: "Invalid booking ID"});
      const result = await cancelBooking(bookingId, {customerId: req.user.id});
      if (result.newlyCancelled) void notifyBookingCustomer("cancelled", result.booking);
      return res.json(result.booking);
    } catch (error) { return nativeContractError(res, error); }
  });

  // Service area pre-check — returns whether a lat/lng falls within our operating radius
  app.get("/api/service-area/check", async (req, res) => {
    const lat = parseFloat(req.query.lat as string);
    const lng = parseFloat(req.query.lng as string);
    if (isNaN(lat) || isNaN(lng)) return res.status(400).json({ error: "lat and lng are required" });
    try {
      const providers = await storage.getNearbyProviders(lat, lng, 15);
      // Compute nearest provider distance (haversine, miles)
      let nearestProviderMiles: number | null = null;
      for (const p of providers) {
        if (p.latitude == null || p.longitude == null) continue;
        const R = 3958.8;
        const dLat = (p.latitude - lat) * Math.PI / 180;
        const dLon = (p.longitude - lng) * Math.PI / 180;
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat * Math.PI / 180) * Math.cos(p.latitude * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
        const d = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        if (nearestProviderMiles === null || d < nearestProviderMiles) nearestProviderMiles = d;
      }
      res.json({ inServiceArea: providers.length > 0, providerCount: providers.length, nearestProviderMiles });
    } catch {
      // If the check fails, report in-area so we don't block customers
      res.json({ inServiceArea: true, providerCount: 0, nearestProviderMiles: null });
    }
  });

  app.get("/api/admin/revenue-by-location", isAdmin, async (req, res) => {
    const revenueData = await storage.getRevenueByLocation();
    res.json(revenueData);
  });

  app.get("/api/admin/provider-status", isAdmin, async (req, res) => {
    const statusData = await storage.getProviderStatusSummary();
    res.json(statusData);
  });

  app.patch("/api/admin/pricing", isAdmin, async (req, res) => {
    const pricing = insertPricingConfigSchema.parse({
      ...req.body,
      updatedAt: new Date().toISOString()
    });

    const updated = await storage.updatePricingConfig(pricing);
    res.json(updated);
  });
  
  // Admin service management
  app.post("/api/admin/services", isAdmin, async (req, res) => {
    const serviceData = insertServiceSchema.parse(req.body);
    const { id, ...serviceWithoutId } = serviceData;
    
    const newService = await storage.createService(serviceWithoutId);
    res.status(201).json(newService);
  });
  
  // Admin time slot management
  app.post("/api/admin/timeslots", isAdmin, async (req, res) => {
    const timeSlotData = insertTimeSlotSchema.parse(req.body);
    const { id, ...timeSlotWithoutId } = timeSlotData;
    
    const newTimeSlot = await storage.createTimeSlot({ ...timeSlotWithoutId, isPublished: true });
    res.status(201).json(newTimeSlot);
  });
  
  app.patch("/api/admin/timeslots/:id", isAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send("Invalid time slot ID");
    }
    
    try {
      const updatedTimeSlot = await storage.updateTimeSlot(id, req.body);
      res.json(updatedTimeSlot);
    } catch (error) {
      res.status(404).send(error instanceof Error ? error.message : "Time slot not found");
    }
  });

  app.post("/api/admin/time-slots/publish-capacity", isAdmin, async (req, res) => {
    try {
      return res.json(await publishTimeSlotCapacity(req.body));
    } catch (error) {
      if (error instanceof TimeSlotCapacityConflictError) {
        return res.status(409).json({ code: "TIME_SLOT_CONFLICT", error: error.message });
      }
      return nativeContractError(res, error);
    }
  });

  app.post("/api/admin/time-slots/unpublish-capacity", isAdmin, async (req, res) => {
    try {
      return res.json(await unpublishTimeSlotCapacity(req.body));
    } catch (error) {
      if (error instanceof TimeSlotCapacityConflictError) {
        return res.status(409).json({ code: "TIME_SLOT_CONFLICT", error: error.message });
      }
      return nativeContractError(res, error);
    }
  });

  // Get available jobs for providers (within 15 miles)
  app.get("/api/provider/available-jobs", async (req, res) => {
    if (!req.user || !req.user.isProvider) return res.sendStatus(401);

    try {
      const eligibility = await loadProviderEligibility(req.user.id);
      if (!eligibility?.result.eligible) {
        return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider is not eligible for marketplace jobs." });
      }
      const provider = await dispatchProvider(db,req.user.id);
      const unassignedBookings = await storage.getUnassignedBookings();
      const distances = new Map<number,number|null>();
      const unseenBookings = unassignedBookings.filter(job => {
        const offer = routeOffer(job,provider);
        if (!offer) return false;
        distances.set(job.id,offer.distanceMiles);
        return true;
      });

      // Batch-load only safe service and vehicle summaries for visible jobs.
      const uniqueVehicleIds = Array.from(new Set(unseenBookings.map(b => b.vehicleId).filter(Boolean))) as number[];
      const uniqueServiceIds = Array.from(new Set(unseenBookings.map(b => b.serviceId)));

      const [serviceMap, vehicleMap] = await Promise.all([
        Promise.all(uniqueServiceIds.map(id => storage.getServiceById(id))).then(items =>
          Object.fromEntries(items.filter(Boolean).map(item => [item!.id, item!]))
        ),
        Promise.all(uniqueVehicleIds.map(id => storage.getVehicleById(id))).then(vs =>
          Object.fromEntries(vs.filter(Boolean).map(v => [v!.id, v!]))
        ),
      ]);

      const [serviceSubtotals, durations] = await Promise.all([
        loadBookingServiceSubtotals(unseenBookings), bookingDurations(unseenBookings.map(b => b.id)),
      ]);
      const jobs = [];
      for (const booking of unseenBookings) {
        const vehicle = booking.vehicleId ? vehicleMap[booking.vehicleId] : null;
        const vehicleSummary = vehicle
          ? `${vehicle.year} ${vehicle.make} ${vehicle.model}`
          : null;

        const details = { serviceName: serviceMap[booking.serviceId]?.name ?? null, vehicleSummary,
          distanceMiles: distances.get(booking.id) ?? null, serviceSubtotalCents: serviceSubtotals.get(booking.id) };
        // Providers see the market until they have actually claimed the booking.
        const city = marketForZIP(requireServiceAddress(booking.serviceLocation))?.city ?? null;
        jobs.push({ ...serializeAvailableJob({ ...booking, serviceDuration: durations.get(booking.id) ?? null }, details), city });
      }

      res.set("Cache-Control","no-store").json(jobs);
    } catch (error) {
      console.error("Error fetching available jobs:", error);
      res.status(500).json({ error: "Failed to fetch available jobs" });
    }
  });

  // Accept a job
  app.post("/api/provider/accept-job/:bookingId", async (req, res) => {
    if (!req.user || !req.user.isProvider) return res.sendStatus(401);

    try {
      const eligibility = await loadProviderEligibility(req.user.id);
      if (!eligibility?.result.eligible) {
        return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider is not eligible to accept marketplace jobs." });
      }
      const bookingId = Number(req.params.bookingId);
      if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
        return res.status(400).json({ error: "Invalid booking ID" });
      }

      // Only paid, confirmed, unassigned bookings are provider-visible.
      const booking = await storage.getBookingById(bookingId);
      if (!booking || !booking.isPaid || booking.status !== 'confirmed' || booking.providerId) {
        return res.status(400).json({ error: "Job is no longer available" });
      }

      // Assign the job to this provider
      const updatedBooking = await storage.assignBookingToProvider(bookingId, req.user.id, { acceptedByProvider: true, marketplace: true });

      // The atomic assignment guard means this runs exactly once per booking.
      void notifyBookingCustomer("assigned", updatedBooking);
      
      // Notify via WebSocket that job was accepted
      const notification = {
        type: 'job_accepted',
        bookingId: bookingId,
        providerId: req.user.id,
        providerName: req.user.name?.trim() || null
      };
      
      sendBookingEvent(updatedBooking, notification);
      void realtime.notifyMarketplace("available_jobs_changed");

      res.json(updatedBooking);
    } catch (error) {
      if (error instanceof NativeContractError) return nativeContractError(res,error);
      console.error("Error accepting job:", error);
      res.status(500).json({ error: "Failed to accept job" });
    }
  });

  // Reject a job
  app.post("/api/provider/reject-job/:bookingId", async (req, res) => {
    if (!req.user || !req.user.isProvider) return res.sendStatus(401);

    try {
      const eligibility = await loadProviderEligibility(req.user.id);
      if (!eligibility?.result.eligible) {
        return res.status(403).json({ code: eligibility?.result.code ?? "PROVIDER_REQUIRED", error: "Provider is not eligible to pass marketplace jobs." });
      }
      const bookingId = Number(req.params.bookingId);
      if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
        return res.status(400).json({ error: "Invalid booking ID" });
      }

      const offer = await storage.getBookingById(bookingId);
      if (!offer || !routeOffer(offer, await dispatchProvider(db,req.user.id))) {
        return res.status(409).json({code:"JOB_UNAVAILABLE", error:"Job is no longer available"});
      }
      await passMarketplaceBooking(bookingId, req.user.id);
      
      res.json({ success: true, message: "Job rejected" });
    } catch (error) {
      console.error("Error rejecting job:", error);
      res.status(409).json({ code: "JOB_UNAVAILABLE", error: "Job is no longer available" });
    }
  });

  // Test Stripe connection endpoint
  app.get("/api/test-stripe", async (req, res) => {
    try {
      const hasKey = !!process.env.STRIPE_SECRET_KEY;
      const hasWebhookSecret = !!process.env.STRIPE_WEBHOOK_SECRET;
      
      if (!hasKey) {
        return res.json({
          status: "missing_credentials",
          credentials: { secret_key: hasKey, webhook_secret: hasWebhookSecret },
          message: "STRIPE_SECRET_KEY is not configured"
        });
      }
      
      const isLive = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_');
      
      res.json({
        status: "credentials_available",
        environment: isLive ? 'production' : 'test',
        webhookConfigured: hasWebhookSecret,
        message: "Stripe credentials are configured. Payment processing should work for bookings."
      });
    } catch (error: any) {
      console.error("Stripe connection test failed:", error);
      res.status(500).json({
        status: "error",
        message: error.message || "Failed to test Stripe connection"
      });
    }
  });

  // Provider earnings and metrics endpoints
  app.get('/api/provider/earnings', async (req, res) => {
    if (!req.user?.isProvider) {
      return res.status(403).send('Provider access required');
    }
    
    const period = req.query.period as string || 'month';
    try {
      const earnings = await storage.getProviderEarnings(req.user.id, period);
      res.json(earnings);
    } catch (error) {
      res.status(500).send(error instanceof Error ? error.message : 'Failed to get earnings data');
    }
  });
  
  app.get('/api/provider/metrics', async (req, res) => {
    if (!req.user?.isProvider) {
      return res.status(403).send('Provider access required');
    }
    
    try {
      const metrics = await storage.getProviderServiceMetrics(req.user.id);
      res.json(metrics);
    } catch (error) {
      res.status(500).send(error instanceof Error ? error.message : 'Failed to get service metrics');
    }
  });
  
  // Service timer endpoints
  app.post('/api/bookings/:id/start', async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).send('Invalid booking ID');

    try {
      const existing = await loadProviderMutableBooking(req, res, id);
      if (!existing) return;
      const booking = await transitionBookingLifecycle(lifecycleDependencies, {
        booking: existing,
        action: "start",
        actor: { type: "provider", id: req.user!.id },
      });
      res.json(booking);
    } catch (error) {
      if (error instanceof BookingLifecycleError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      res.status(404).send(error instanceof Error ? error.message : 'Booking not found');
    }
  });

  app.post('/api/bookings/:id/complete', async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).send('Invalid booking ID');

    try {
      const existing = await loadProviderMutableBooking(req, res, id);
      if (!existing) return;
      const booking = await transitionBookingLifecycle(lifecycleDependencies, {
        booking: existing,
        action: "complete",
        actor: { type: "provider", id: req.user!.id },
      });
      res.json(booking);
    } catch (error) {
      if (error instanceof BookingLifecycleError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      res.status(404).send(error instanceof Error ? error.message : 'Booking not found or timer not started');
    }
  });

  // Payment endpoints
  app.post('/api/bookings/:id/create-payment', async (req, res) => {
    // Support Clerk bearer token in addition to Passport session
    if (!req.user) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith("Bearer ")) {
        try {
          const token = authHeader.substring(7);
          const { clerkClient: cc } = await import("@clerk/clerk-sdk-node");
          const verified = await cc.verifyToken(token);
          if (verified?.sub) {
            const localUser = await storage.getUserByUsername(`clerk_${verified.sub}`);
            if (localUser) (req as any).user = localUser;
          }
        } catch {
          // fall through
        }
      }
    }

    if (!req.user) {
      return res.sendStatus(401);
    }
    
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send('Invalid booking ID');
    }
    
    try {
      // Get the booking and service details
      const booking = await storage.getBookingById(id);
      if (!booking) {
        return res.status(404).send('Booking not found');
      }
      
      // Verify this booking belongs to the user
      if (booking.userId !== req.user.id) {
        return res.status(403).send('Access denied');
      }
      
      // Check if booking is already paid
      if (booking.isPaid) {
        return res.status(400).send('Booking is already paid');
      }

      // Validate promo code early so we can decide whether to reuse an existing intent.
      const PROMO_CODES: Record<string, number> = {
        'DAPR99': 99,
        'TEST99': 99,
      };
      const promoCodeRaw = typeof req.body.promoCode === 'string' ? req.body.promoCode.trim().toUpperCase() : null;
      const discountPercent = promoCodeRaw ? (PROMO_CODES[promoCodeRaw] ?? 0) : 0;
      if (promoCodeRaw && !PROMO_CODES[promoCodeRaw]) {
        return res.status(400).json({ error: 'Invalid promo code.' });
      }

      // If a PaymentIntent was already created for this booking, reuse it —
      // but only when no promo code or free-credit is being applied (those change the amount).
      const applyingDiscount = promoCodeRaw || req.body.useFreeWashCredit;
      if (!applyingDiscount && booking.stripeSessionId && booking.paymentStatus === 'pending') {
        try {
          const Stripe = (await import('stripe')).default;
          const stripeInstance = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2026-04-22.dahlia' });
          const existing = await stripeInstance.paymentIntents.retrieve(booking.stripeSessionId);
          if (existing.client_secret && existing.status !== 'succeeded' && existing.status !== 'canceled') {
            return res.json({ paymentUrl: null, clientSecret: existing.client_secret, sessionId: existing.id, amountInCents: existing.amount });
          }
        } catch {
          // fall through to create a new intent
        }
      }
      
      // Handle free wash credit redemption
      if (req.body.useFreeWashCredit) {
        try {
          const result = await redeemFreeWashCreditBooking(booking.id, req.user.id);
          if (result.newlyPaid) {
            void notifyBookingCustomer("confirmed", result.booking);
            void runPaidBookingNotificationDispatch();
          }
          return res.json({ paymentUrl: null, free: true });
        } catch (error) {
          if (error instanceof NativeContractError) {
            return res.status(error.status).json({ error: error.message, code: error.code });
          }
          throw error;
        }
      }

      // Resolve or create a Stripe customer for this user (works for both Clerk and non-Clerk users)
      const stripeCustomerId = await resolveOrCreateStripeCustomerId(req.user);
      
      // Get service details
      const service = await storage.getServiceById(booking.serviceId);
      if (!service) {
        return res.status(404).send('Service not found');
      }
      
      try {
        const { createPaymentLink } = await import('./payment-service');
        const siteUrl = process.env.SITE_URL ||
          `${req.protocol}://${req.get('host')}`;
        const { url, clientSecret, sessionId, amountInCents } = await createPaymentLink(booking, service, siteUrl, discountPercent, stripeCustomerId, Boolean(req.body.saveCard));
        
        // Update booking with payment info
        await storage.updateBookingPaymentInfo(booking.id, {
          paymentUrl: url || undefined,
          stripeSessionId: sessionId,
          paymentStatus: 'pending'
        });
        
        res.json({ paymentUrl: url, clientSecret, sessionId, amountInCents });
      } catch (error) {
        console.error('Payment creation error:', error);
        res.status(500).json({ 
          error: error instanceof Error ? error.message : 'Failed to create payment link' 
        });
      }
    } catch (error) {
      console.error('Payment endpoint error:', error);
      res.status(500).json({ 
        error: error instanceof Error ? error.message : 'An error occurred' 
      });
    }
  });

  // iOS-specific Stripe Checkout Session (opens in Safari View Controller → supports Apple Pay)
  app.post("/api/bookings/:id/ios-checkout", resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    try {
      const booking = await storage.getBookingById(id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });
      if (booking.userId !== req.user.id) return res.status(403).json({ error: 'Access denied' });
      if (booking.isPaid) return res.status(400).json({ error: 'Already paid' });

      const service = await storage.getServiceById(booking.serviceId);
      if (!service) return res.status(404).json({ error: 'Service not found' });

      const PROMO_CODES: Record<string, number> = { 'DAPR99': 99, 'TEST99': 99 };
      const promoRaw = typeof req.body.promoCode === 'string' ? req.body.promoCode.trim().toUpperCase() : null;
      const discountPercent = promoRaw ? (PROMO_CODES[promoRaw] ?? 0) : 0;

      const stripeCustomerId = await resolveOrCreateStripeCustomerId(req.user!);
      const { createIOSCheckoutSession } = await import('./payment-service');
      const { url, sessionId, amountInCents } = await createIOSCheckoutSession(booking, service, discountPercent, stripeCustomerId);

      await storage.updateBookingPaymentInfo(booking.id, {
        stripeSessionId: sessionId,
        paymentStatus: 'pending',
      });

      res.json({ url, sessionId, amountInCents });
    } catch (error) {
      console.error('iOS checkout session error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to create checkout session' });
    }
  });
  
  // Confirm a PaymentIntent with a payment method tokenized on the client (iOS inline card form)
  app.post('/api/bookings/:id/confirm-payment', resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    const { paymentMethodId } = req.body;
    if (!paymentMethodId) return res.status(400).json({ error: 'paymentMethodId required' });
    try {
      const booking = await storage.getBookingById(id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });
      if (booking.userId !== req.user.id) return res.status(403).json({ error: 'Access denied' });
      if (booking.isPaid) return res.json({ success: true }); // idempotent

      const piId = booking.stripeSessionId;
      if (!piId || !piId.startsWith('pi_')) return res.status(400).json({ error: 'No PaymentIntent on this booking' });

      const Stripe = (await import('stripe')).default;
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2026-04-22.dahlia' as any });

      const intent = await stripe.paymentIntents.confirm(piId, {
        payment_method: paymentMethodId,
      } as any);

      if (intent.status === 'succeeded') {
        const result = await markNativeBookingPaid(id, intent.id);
        if (result?.newlyPaid) {
          void notifyBookingCustomer("confirmed", result.booking);
          void runPaidBookingNotificationDispatch();
        }
        return res.json({ success: true });
      }
      if (intent.status === 'requires_action') {
        return res.json({ requiresAction: true });
      }
      return res.status(400).json({ error: `Payment status: ${intent.status}` });
    } catch (err: any) {
      console.error('confirm-payment error:', err);
      const msg = err?.raw?.message || err?.message || 'Payment failed';
      return res.status(400).json({ error: msg });
    }
  });

  app.post('/api/bookings/:id/verify-payment', async (req, res) => {
    if (!req.user) {
      return res.sendStatus(401);
    }
    
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send('Invalid booking ID');
    }
    
    try {
      // Get the booking
      const booking = await storage.getBookingById(id);
      if (!booking) {
        return res.status(404).send('Booking not found');
      }
      
      // Verify payment status using Stripe
      const intentId = booking.stripeSessionId || booking.paymentId;
      if (intentId) {
        const { getPaymentDetails } = await import('./payment-service');
        const { isPaid, paymentMethod } = await getPaymentDetails(intentId);
        
        if (isPaid) {
          if (!booking.isPaid) {
            const result = await markNativeBookingPaid(booking.id, intentId, paymentMethod);
            if (result?.newlyPaid) {
              void notifyBookingCustomer("confirmed", result.booking);
              void runPaidBookingNotificationDispatch();
            }
          } else if (paymentMethod && !booking.paymentMethod) {
            await storage.updateBookingPaymentInfo(booking.id, { paymentMethod });
          }
          
          return res.json({
            verified: true,
            status: 'completed',
            paymentMethod: paymentMethod ?? booking.paymentMethod ?? null,
          });
        }
      }
      
      res.json({ 
        verified: booking.isPaid, 
        status: booking.paymentStatus,
        paymentMethod: booking.paymentMethod ?? null,
      });
    } catch (error) {
      console.error('Payment verification error:', error);
      res.status(500).json({ 
        error: error instanceof Error ? error.message : 'Failed to verify payment' 
      });
    }
  });
  
  // Stripe webhook endpoint — receives events from Stripe.
  // Raw body parsing is applied in index.ts (before express.json()) for this path.
  app.post('/api/webhooks/stripe', async (req, res) => {
      const sig = req.headers['stripe-signature'] as string;
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

      if (!webhookSecret) {
        console.error('CRITICAL: STRIPE_WEBHOOK_SECRET is not configured — webhook rejected. Set this env var to enable payment webhooks.');
        return res.status(500).json({ error: 'Webhook secret not configured' });
      }

      let event: import('stripe').Stripe.Event;
      try {
        const { constructWebhookEvent } = await import('./payment-service');
        event = constructWebhookEvent(req.body as Buffer, sig, webhookSecret);
      } catch (err: any) {
        console.error('Stripe webhook signature verification failed:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
      }

      const markBookingPaid = async (bookingId: number, intentId: string, detectedMethod?: string | null) => {
        const result = await markNativeBookingPaid(bookingId, intentId, detectedMethod);
        if (result?.newlyPaid) {
          void realtime.sendToUsers([result.booking.userId], { type: 'payment_completed', bookingId: result.booking.id });
          // newlyPaid is computed under an advisory lock, so this fires once.
          void notifyBookingCustomer("confirmed", result.booking);
            void runPaidBookingNotificationDispatch();
        }
      };

      try {
        if (event.type === "payment_intent.succeeded" || event.type === "payment_intent.canceled" || event.type === "payment_intent.payment_failed") {
          const intent = event.data.object;
          if (process.env.APP_ENV === "staging" && intent.metadata?.contract === tipContract) {
            if (event.type === "payment_intent.succeeded") {
              await receiveTip(intent);
            }
            return res.sendStatus(200);
          }
          if (intent.metadata.contract === "native_payment_sheet_v1") {
            const bookingId = Number(intent.metadata.bookingId);
            if (!Number.isSafeInteger(bookingId) || bookingId <= 0) return res.sendStatus(400);
            const booking = await storage.getBookingById(bookingId);
            if (!booking) return res.sendStatus(404);
            // Stripe may deliver before the API finishes attaching the intent.
            if (!booking.stripeSessionId) return res.sendStatus(503);
            const owner = await storage.getUser(booking.userId);
            const { validateNativePaymentIntent } = await import("./payment-service");
            const checked = validateNativePaymentIntent(intent, { paymentIntentId: booking.stripeSessionId,
              bookingId, amountCents: booking.amount ?? Math.round((booking.totalPrice ?? 0) * 100),
              currency: "usd", customerId: owner?.stripeCustomerId ?? null });
            if (!checked.valid) return res.sendStatus(409);
            // A declined card remains retryable on this same intent.
            if (event.type === "payment_intent.payment_failed") {
              if (booking.quoteId) {
                const failure = await claimRebookPaymentFailure(booking.userId, booking.quoteId);
                if (failure) console.info("[Rebooking]", JSON.stringify(failure));
              }
              return res.sendStatus(200);
            }
          }
        }
        if (event.type === 'payment_intent.succeeded') {
          const intent = event.data.object as import('stripe').Stripe.PaymentIntent;
          const bookingId = intent.metadata?.bookingId ? parseInt(intent.metadata.bookingId) : null;
          if (bookingId) {
            // Detect payment method from the intent's types list (no extra API call needed)
            let method: string | null = null;
            if (intent.payment_method_types?.includes('paypal')) method = 'paypal';
            else if (intent.payment_method_types?.length) method = 'card';
            await markBookingPaid(bookingId, intent.id, method);
          }
        }

        if (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') {
          const intent = event.data.object as import('stripe').Stripe.PaymentIntent;
          const bookingId = intent.metadata?.bookingId ? parseInt(intent.metadata.bookingId) : null;
          if (bookingId) {
            await refundReferralCreditsForFailedPayment(
              bookingId,
              event.type === 'payment_intent.canceled' ? 'payment_cancelled' : 'payment_failed',
              intent.metadata?.contract === 'native_payment_sheet_v1' ? intent.id : undefined,
            );
          }
        }

        if (event.type === "checkout.session.completed" || event.type === "checkout.session.expired" ||
            event.type === "checkout.session.async_payment_failed") {
          // A web tip has its own confirmation flow, separate from service payment and credits.
          if (process.env.APP_ENV === "staging" && event.data.object.metadata?.isTip === "true") return res.sendStatus(200);
        }
        if (event.type === 'checkout.session.completed') {
          const session = event.data.object as import('stripe').Stripe.Checkout.Session;
          const bookingId = session.metadata?.bookingId ? parseInt(session.metadata.bookingId) : null;
          if (bookingId && session.payment_status === 'paid') {
            let method: string | null = null;
            if (session.payment_method_types?.includes('paypal')) method = 'paypal';
            else if (session.payment_method_types?.length) method = 'card';
            await markBookingPaid(bookingId, session.id, method);
          }
        }

        if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
          const session = event.data.object as import('stripe').Stripe.Checkout.Session;
          const bookingId = session.metadata?.bookingId ? parseInt(session.metadata.bookingId) : null;
          if (bookingId) await refundReferralCreditsForFailedPayment(bookingId, 'payment_expired');
        }

        res.status(200).end();
      } catch (error) {
        console.error('Stripe webhook handling error:', error);
        res.status(500).end();
      }
    }
  );

  if (process.env.APP_ENV === "staging") {
    const aftercareError = (res: Response, error: unknown) => {
      if (error instanceof NativeContractError || error instanceof z.ZodError) return nativeContractError(res, error);
      return res.status(503).json({ code: "REVIEW_UNAVAILABLE", error: "Refresh your receipt before trying again." });
    };
    const visitID = z.coerce.number().int().positive().safe();

    app.post("/api/garage/bookings/:id/tip", resolveUserFromBearer, async (req, res) => {
      if (!req.user) return res.sendStatus(401);
      res.set("Cache-Control", "no-store");
      try {
        const result = await nativeTip(req.user.id, visitID.parse(req.params.id), tipCommand.parse(req.body));
        res.json(result);
      } catch (error) { aftercareError(res, error); }
    });

    app.post("/api/garage/wallet/setup", resolveUserFromBearer, async (req, res) => {
      if (!req.user) return res.sendStatus(401);
      res.set("Cache-Control", "no-store");
      try {
        const { requestID } = z.object({ requestID: z.string().uuid() }).strict().parse(req.body);
        const gateway = testPayments();
        const customer = await resolveOrCreateStripeCustomerId(req.user);
        if (!customer) throw new NativeContractError(503, "WALLET_UNAVAILABLE", "Payment account unavailable.");
        res.json(await setupGarageCard(req.user.id, customer, requestID, gateway));
      } catch (error) { aftercareError(res, error); }
    });

    // Both clients share the booking lock, so a web tab cannot replace a native tip in progress.
    app.post(["/api/bookings/:id/tip", "/api/bookings/:id/tip/confirm"], resolveUserFromBearer, async (req, res) => {
      if (!req.user) return res.sendStatus(401);
      res.set("Cache-Control", "no-store");
      try {
        const cents = req.path.endsWith("/confirm") ? undefined : tipCents.parse(req.body?.tipAmountCents);
        const result = await webTip(req.user.id, visitID.parse(req.params.id), cents);
        if ("alreadyPaid" in result) return res.status(409).json({ error: "Tip already paid." });
        res.json(result);
      } catch (error) { aftercareError(res, error); }
    });

    app.post("/api/bookings/:id/rating", resolveUserFromBearer, async (req, res) => {
      if (!req.user) return res.sendStatus(401);
      res.set("Cache-Control", "no-store");
      try {
        const { row, created } = await rateGarageVisit(req.user.id, visitID.parse(req.params.id), reviewInput.parse(req.body));
        if (created && row.providerId) {
          void realtime.sendToUsers([row.providerId], { type: "rating_received",
            booking: { id: row.id, rating: row.rating, ratingComment: row.ratingComment } });
        }
        const pro = row.providerId ? await storage.getUser(row.providerId) : undefined;
        res.json({ ...customerVisit(row), providerName: pro?.name?.trim() || null });
      } catch (error) { aftercareError(res, error); }
    });
  }

  // Rating endpoint
  app.post('/api/bookings/:id/rating', resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      return res.sendStatus(401);
    }
    
    const id = parseInt(req.params.id);
    const { rating, comment } = req.body;
    
    if (isNaN(id) || typeof rating !== 'number' || rating < 1 || rating > 5) {
      return res.status(400).send('Invalid booking ID or rating (must be 1-5)');
    }
    
    try {
      // Verify this booking belongs to the user and has been completed
      const booking = await storage.getBookingById(id);
      if (!booking || booking.userId !== req.user.id) {
        return res.status(403).send('Access denied');
      }
      if (booking.status !== 'completed') {
        return res.status(400).send('Ratings can only be submitted for completed bookings');
      }
      
      const updatedBooking = await storage.addBookingRating(id, rating, comment);
      
      // Notify the provider via WebSocket if they're connected
      if (updatedBooking.providerId) {
        void realtime.sendToUsers([updatedBooking.providerId], {
          type: 'rating_received',
          booking: {
            id: updatedBooking.id,
            rating: updatedBooking.rating,
            ratingComment: updatedBooking.ratingComment
          }
        });
      }
      
      res.json(updatedBooking);
    } catch (error) {
      res.status(404).send(error instanceof Error ? error.message : 'Booking not found');
    }
  });

  // Tip endpoint — creates a Stripe Checkout for the tip amount.
  // Persists the pending tip reference (sessionId + expectedCents) to the DB so it
  // survives server restarts and horizontal scaling.
  app.post('/api/bookings/:id/tip', async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const id = parseInt(req.params.id);
    const { tipAmountCents } = req.body;

    if (isNaN(id) || typeof tipAmountCents !== 'number' || tipAmountCents < 100) {
      return res.status(400).send('Invalid booking ID or tip amount (minimum $1.00)');
    }

    try {
      const booking = await storage.getBookingById(id);
      if (!booking || booking.userId !== req.user.id) {
        return res.status(403).send('Access denied');
      }
      if (booking.status !== 'completed') {
        return res.status(400).send('Tips can only be added to completed bookings');
      }
      if (booking.tipAmount !== null && booking.tipAmount !== undefined) {
        return res.status(409).send('A tip has already been recorded for this booking');
      }
      if (!booking.rating) {
        return res.status(400).send('Please submit a rating before adding a tip');
      }
      // Allow overwriting a stale/abandoned pending tip reference so customers
      // aren't permanently blocked if they close the Stripe tab without paying.

      const { createTipPaymentLink } = await import('./payment-service');
      const siteUrl = process.env.SITE_URL || `${req.protocol}://${req.get('host')}`;
      const { url, sessionId } = await createTipPaymentLink(id, tipAmountCents, siteUrl);

      // Store the pending tip reference in the DB (durable — survives restarts)
      await storage.updatePendingTipReference(id, sessionId, tipAmountCents);

      // tipAmount is NOT persisted here — only after Stripe confirms payment
      res.json({ url });
    } catch (error) {
      console.error('Tip endpoint error:', error);
      res.status(500).send(error instanceof Error ? error.message : 'Failed to create tip payment');
    }
  });

  // Called by the frontend when Stripe redirects back with tip_paid=1.
  // Reads the pending reference from the DB (no client-supplied values trusted),
  // verifies against Stripe Sessions API, then persists tipAmount.
  app.post('/api/bookings/:id/tip/confirm', async (req, res) => {
    if (!req.user) return res.sendStatus(401);

    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).send('Invalid booking ID');

    try {
      const booking = await storage.getBookingById(id);
      if (!booking || booking.userId !== req.user.id) {
        return res.status(403).send('Access denied');
      }
      if (booking.status !== 'completed') {
        return res.status(400).send('Tips can only be confirmed on completed bookings');
      }
      // Already confirmed — idempotent success
      if (booking.tipAmount !== null && booking.tipAmount !== undefined) {
        return res.json(booking);
      }

      // Read the pending reference from the DB
      if (!booking.pendingTipSessionId || !booking.pendingTipCents) {
        return res.status(400).send('No pending tip found for this booking');
      }

      // Verify the Stripe session is actually paid
      const { verifySessionPaid } = await import('./payment-service');
      const paid = await verifySessionPaid(booking.pendingTipSessionId);
      if (!paid) {
        return res.status(402).send('Tip payment not yet confirmed by Stripe');
      }

      // Payment verified — persist tipAmount and clear pending reference
      const updated = await storage.updateBookingTip(id, booking.pendingTipCents);
      res.json(updated);
    } catch (error) {
      console.error('Tip confirm error:', error);
      res.status(500).send(error instanceof Error ? error.message : 'Failed to confirm tip');
    }
  });


  // Add API endpoint to update booking status with notifications
  app.post('/api/bookings/:id/status', async (req, res) => {
    const { status, stage } = req.body;
    const id = parseInt(req.params.id);
    
    if (isNaN(id)) {
      return res.status(400).send('Invalid booking ID');
    }
    
    try {
      const existing = await loadProviderMutableBooking(req, res, id);
      if (!existing) return;
      if (!isAllowedProviderStatusTransition(existing.status, status)) {
        return res.status(409).json({ code: "INVALID_STATUS_TRANSITION", error: `Cannot transition booking from ${existing.status} to ${String(status)}` });
      }
      if (stage !== undefined && !isAllowedProviderStage(stage)) {
        return res.status(400).json({ code: "INVALID_BOOKING_STAGE", error: "Unsupported booking stage" });
      }
      const lifecycleAction: BookingLifecycleAction | null =
        status === "on_the_way" ? "on_the_way" :
        status === "arrived" ? "arrived" :
        status === "in_progress" ? "start" :
        status === "completed" ? "complete" : null;
      if (lifecycleAction && stage === undefined) {
        const booking = await transitionBookingLifecycle(lifecycleDependencies, {
          booking: existing,
          action: lifecycleAction,
          actor: {
            type: req.user!.isAdmin ? "admin" : "provider",
            id: req.user!.id,
          },
        });
        return res.json(booking);
      }

      // Update the booking status
      const booking = await storage.updateBookingStatus(id, status, stage);

      // Notify only on a real status change (stage-only or same-status retries
      // are suppressed by comparing against the previously stored status).
      const lifecycleEvent = lifecycleEventForStatusChange(existing.status, status);
      if (lifecycleEvent) void notifyBookingCustomer(lifecycleEvent, booking);

      if (status === 'completed') {
        try {
          await storage.awardReferralForCompletedBooking(booking.id);
        } catch (error) {
          console.error('Referral credit error:', error);
        }
      }
      
      // Notify the customer via WebSocket if they're connected
      if (booking.userId) {
        void realtime.sendToUsers([booking.userId], {
          type: 'booking_update',
          booking: {
            id: booking.id,
            status: booking.status,
            stage: booking.currentStage || null,
          }
        });
      }
      
      res.json(booking);
    } catch (error) {
      res.status(404).send(error instanceof Error ? error.message : 'Booking not found');
    }
  });
  
  // Provider marks arrival — provider auth/assignment remain above the shared transition.
  app.post('/api/bookings/:id/arrive', async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    try {
      const existing = await loadProviderMutableBooking(req, res, id);
      if (!existing) return;
      const booking = await transitionBookingLifecycle(lifecycleDependencies, {
        booking: existing,
        action: "arrived",
        actor: { type: "provider", id: req.user!.id },
        allowProviderArrivalShortcut: true,
      });
      res.json(booking);
    } catch (error) {
      if (error instanceof BookingLifecycleError) {
        return res.status(error.status).json({ code: error.code, error: error.message });
      }
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to mark arrival' });
    }
  });

  // Provider advances service stage — broadcasts stage_update to customer tracking screen
  app.post('/api/bookings/:id/stage', async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    const { stage } = req.body;
    if (!isAllowedProviderStage(stage)) return res.status(400).json({ code: "INVALID_BOOKING_STAGE", error: 'Unsupported booking stage' });
    try {
      const existing = await loadProviderMutableBooking(req, res, id);
      if (!existing) return;
      if (existing.status !== "in_progress") {
        return res.status(409).json({ code: "INVALID_BOOKING_STATE", error: "Stages can only be updated while service is in progress" });
      }
      const booking = await storage.updateBookingStage(id, stage);
      const msg = JSON.stringify({ type: 'stage_update', bookingId: booking.id, stage });
      sendBookingEvent(booking, JSON.parse(msg));
      res.json(booking);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update stage' });
    }
  });

  // Provider updates time adjustments — recalculates ETA, notifies customer
  app.patch('/api/bookings/:id/time-adjustments', async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    try {
      const existing = await loadProviderMutableBooking(req, res, id);
      if (!existing) return;
      if (existing.status !== "in_progress") {
        return res.status(409).json({ code: "INVALID_BOOKING_STATE", error: "Time adjustments require an in-progress booking" });
      }
      const { adjustments, providerNotes } = req.body;
      if (!Array.isArray(adjustments)) return res.status(400).json({ error: 'adjustments must be an array' });
      const booking = await storage.updateTimeAdjustments(id, adjustments, providerNotes);
      // Deliver ETA updates only to authenticated booking participants.
      const etaMsg = JSON.stringify({
        type: 'eta_update',
        bookingId: booking.id,
        estimatedCompletionTime: booking.estimatedCompletionTime,
        extraTimeMinutes: booking.extraTimeMinutes,
        timeAdjustments: booking.timeAdjustments,
      });
      sendBookingEvent(booking, JSON.parse(etaMsg));
      res.json(booking);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update adjustments' });
    }
  });

  // Booking photo endpoints
  app.get('/api/bookings/:id/photos', resolveUserFromBearer, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    try {
      if (!req.user) return res.status(401).json({ code: 'UNAUTHENTICATED', error: 'Authentication is required' });
      const booking = await storage.getBookingById(id);
      if (!booking) return res.status(404).json({ code: 'BOOKING_NOT_FOUND', error: 'Booking not found' });
      if (!canAccessBookingTracking(req.user, booking)) {
        return res.status(403).json({ code: 'BOOKING_ACCESS_DENIED', error: 'Access denied' });
      }
      const photos = await storage.getBookingPhotos(id);
      res.json(photos);
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch photos' });
    }
  });

  app.post('/api/bookings/:id/photos', resolveUserFromBearer, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    try {
      const booking = await loadProviderMutableBooking(req, res, id);
      if (!booking) return;
      const { photoType, dataUrl, caption } = req.body;
      if (!photoType || !dataUrl) return res.status(400).json({ error: 'photoType and dataUrl are required' });
      if (!['before', 'after'].includes(photoType)) return res.status(400).json({ error: 'photoType must be before or after' });
      const photo = await storage.addBookingPhoto(id, photoType, dataUrl, caption);
      res.json(photo);
    } catch (error) {
      res.status(500).json({ error: 'Failed to save photo' });
    }
  });

  app.delete('/api/bookings/:id/photos/:photoId', resolveUserFromBearer, async (req, res) => {
    const id = parseInt(req.params.id);
    const photoId = parseInt(req.params.photoId);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid booking ID' });
    if (isNaN(photoId)) return res.status(400).json({ error: 'Invalid photo ID' });
    try {
      const booking = await loadProviderMutableBooking(req, res, id);
      if (!booking) return;
      const photos = await storage.getBookingPhotos(id);
      if (!photos.some(photo => photo.id === photoId)) {
        return res.status(404).json({ code: 'PHOTO_NOT_FOUND', error: 'Photo not found for this booking' });
      }
      await storage.deleteBookingPhoto(photoId);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: 'Failed to delete photo' });
    }
  });

  // Booking assignment system endpoints
  
  // Get bookings by timeframe for provider dashboard
  app.get('/api/provider/bookings/:timeframe', isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    const timeframe = req.params.timeframe as 'day' | 'week' | 'month';
    if (!['day', 'week', 'month'].includes(timeframe)) {
      return res.status(400).send('Invalid timeframe. Must be day, week, or month');
    }
    
    try {
      const bookings = await storage.getBookingsByTimeframe(req.user.id, timeframe);
      res.json(bookings);
    } catch (error) {
      res.status(500).send(error instanceof Error ? error.message : 'Failed to get bookings');
    }
  });
  
  // Check for assigned bookings
  app.get('/api/provider/assignments', isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    try {
      const assignment = await storage.findBookingAssignment(req.user.id);
      
      if (assignment) {
        res.json(assignment);
      } else {
        res.json({ assigned: false });
      }
    } catch (error) {
      res.status(500).send(error instanceof Error ? error.message : 'Failed to get assignments');
    }
  });
  
  // Accept a booking assignment
  app.post('/api/provider/bookings/:id/accept', isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send('Invalid booking ID');
    }
    
    try {
      const assignment = await storage.getBookingById(id);
      if (!assignment || assignment.providerId !== req.user.id || assignment.status !== "assigned" ||
          !routeOffer({...assignment,providerId:null,status:"confirmed"}, await dispatchProvider(db,req.user.id))) {
        return res.status(409).json({code:"JOB_UNAVAILABLE",error:"This assignment is unavailable."});
      }
      const booking = await storage.acceptBooking(id, req.user.id);
      
      // Notify the customer about the accepted booking
      if (booking.userId) {
        void realtime.sendToUsers([booking.userId], {
          type: 'booking_accepted',
          booking: {
            id: booking.id,
            status: booking.status,
            providerId: booking.providerId,
            acceptedAt: booking.acceptedAt
          }
        });
      }
      
      res.json(booking);
    } catch (error) {
      res.status(400).send(error instanceof Error ? error.message : 'Failed to accept booking');
    }
  });
  
  // Reject a booking assignment
  app.post('/api/provider/bookings/:id/reject', isProvider, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).send('Invalid booking ID');
    }
    
    try {
      const booking = await storage.rejectBooking(id, req.user.id);
      
      // A declined trip re-enters the filtered marketplace, excluding the prior pro.
      void realtime.notifyMarketplace("available_jobs_changed");
      sendBookingEvent(booking,{type:"matching",bookingId:id});
      res.json(booking);
    } catch (error) {
      res.status(400).send(error instanceof Error ? error.message : 'Failed to reject booking');
    }
  });
  
  // Admin-only: manually assign booking to provider
  app.post('/api/admin/bookings/:id/assign/:providerId', isAdmin, async (req, res) => {
    const bookingId = parseInt(req.params.id);
    const providerId = parseInt(req.params.providerId);
    
    if (isNaN(bookingId) || isNaN(providerId)) {
      return res.status(400).send('Invalid booking ID or provider ID');
    }
    
    try {
      const booking = await storage.assignBookingToProvider(bookingId, providerId, {
        acceptedByProvider: true,
        notifyProvider: false,
      });
      void notifyBookingCustomer("assigned", booking);
      
      // Notify the provider
      void realtime.sendToUsers([providerId], {
        type: 'new_assignment',
        bookingId: booking.id
      });
      
      res.json(booking);
    } catch (error) {
      res.status(400).send(error instanceof Error ? error.message : 'Failed to assign booking');
    }
  });
  
  // List unassigned bookings (admin only)
  app.get('/api/admin/bookings/unassigned', isAdmin, async (req, res) => {
    try {
      const bookings = await storage.getUnassignedBookings();
      res.json(bookings);
    } catch (error) {
      res.status(500).send(error instanceof Error ? error.message : 'Failed to get unassigned bookings');
    }
  });

  app.get('/api/admin/passed-jobs', isAdmin, async (req, res) => {
    try {
      const jobs = await storage.getPassedJobs();
      res.json(jobs);
    } catch (error) {
      res.status(500).send(error instanceof Error ? error.message : 'Failed to get passed jobs');
    }
  });

  // Clerk-authenticated secure routes
  app.get('/api/secure/me', clerkAuthMiddleware, async (req: ClerkRequest, res: Response) => {
    try {
      if (!req.auth) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const clerkUserId = req.auth.userId;
      
      // Get Clerk user info
      const clerkUser = await clerkClient.users.getUser(clerkUserId);
      
      // Check if user is linked to Stripe
      const stripeMapping = await storage.getClerkStripeMapping(clerkUserId);
      
      res.json({
        id: clerkUser.id,
        email: clerkUser.emailAddresses[0]?.emailAddress || null,
        phone: clerkUser.phoneNumbers[0]?.phoneNumber || null,
        firstName: clerkUser.firstName,
        lastName: clerkUser.lastName,
        stripeCustomerId: stripeMapping?.stripeCustomerId || null,
        isLinkedToStripe: !!stripeMapping
      });
    } catch (error) {
      console.error('Secure /me error:', error);
      res.status(500).json({ error: 'Failed to get user info' });
    }
  });

  app.post('/api/secure/link-stripe', clerkAuthMiddleware, async (req: ClerkRequest, res: Response) => {
    try {
      if (!req.auth) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      const clerkUserId = req.auth.userId;
      
      // Check if already linked
      const existingMapping = await storage.getClerkStripeMapping(clerkUserId);
      if (existingMapping) {
        return res.json({ stripeCustomerId: existingMapping.stripeCustomerId });
      }
      
      // Get Clerk user info
      const clerkUser = await clerkClient.users.getUser(clerkUserId);
      
      const email = clerkUser.emailAddresses[0]?.emailAddress;
      const phone = clerkUser.phoneNumbers[0]?.phoneNumber;
      const name = [clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(' ');
      
      // Create Stripe customer
      const { createStripeCustomer } = await import('./payment-service');
      const stripeCustomerId = await createStripeCustomer(email, phone, name);
      
      // Create mapping
      const mapping = await storage.createClerkStripeMapping({
        clerkUserId,
        stripeCustomerId,
        email: email || null,
        phone: phone || null,
        name: name || null,
        createdAt: new Date().toISOString()
      });
      
      res.json({ stripeCustomerId: mapping.stripeCustomerId });
    } catch (error) {
      console.error('Link Stripe error:', error);
      res.status(500).json({ error: 'Failed to link Stripe customer' });
    }
  });

  // ── Saved payment methods routes ─────────────────────────────────────────
  async function resolveUserFromRequest(req: any): Promise<boolean> {
    if (req.user) return true;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const token = authHeader.substring(7);
        const { clerkClient: cc } = await import('@clerk/clerk-sdk-node');
        const verified = await cc.verifyToken(token);
        if (verified?.sub) {
          const localUser = await storage.getUserByUsername(`clerk_${verified.sub}`);
          if (localUser) { (req as any).user = localUser; return true; }
        }
      } catch { }
    }
    return false;
  }

  app.get('/api/payment-methods', resolveUserFromBearer, async (req, res) => {
    if (!req.user) return res.sendStatus(401);
    res.set('Cache-Control', 'no-store');
    try {
      // Use the unified resolver so existing Clerk-linked users without a populated
      // users.stripe_customer_id still see their saved cards on first load.
      const stripeCustomerId = await resolveOrCreateStripeCustomerId(req.user!);
      if (!stripeCustomerId) return res.json({ methods: [] });
      const { listSavedPaymentMethods } = await import('./payment-service');
      const methods = await listSavedPaymentMethods(stripeCustomerId);
      res.json({ methods });
    } catch (error) {
      console.error('Get payment methods error:', error);
      res.status(500).json({ error: 'Failed to get payment methods' });
    }
  });

  app.delete('/api/payment-methods/:pmId', async (req, res) => {
    if (!await resolveUserFromRequest(req)) return res.sendStatus(401);
    const { pmId } = req.params;
    if (!pmId.startsWith('pm_')) return res.status(400).json({ error: 'Invalid payment method ID' });
    try {
      const stripeCustomerId = await resolveOrCreateStripeCustomerId(req.user!);
      if (!stripeCustomerId) return res.status(403).json({ error: 'No payment account linked' });

      // Verify ownership: the payment method must belong to this user's Stripe customer
      const Stripe = (await import('stripe')).default;
      const stripeInstance = new Stripe(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2026-04-22.dahlia' });
      const pm = await stripeInstance.paymentMethods.retrieve(pmId);
      if (pm.customer !== stripeCustomerId) {
        return res.status(403).json({ error: 'Payment method does not belong to this account' });
      }

      const { detachPaymentMethod } = await import('./payment-service');
      await detachPaymentMethod(pmId);
      res.sendStatus(204);
    } catch (error) {
      console.error('Delete payment method error:', error);
      res.status(500).json({ error: 'Failed to delete payment method' });
    }
  });

  // ── Referral routes ──────────────────────────────────────────────────────
  app.get('/api/referrals/me', resolveUserFromBearer, async (req, res) => {
    if (!req.user) return referralAuthError(res);
    try {
      const info = await storage.getReferralInfo(req.user.id);
      res.json({ ...info, history: info.history.map(serializeReferral) });
    } catch (e) {
      console.error('Get referral info error:', e);
      res.status(500).json({ code: 'REFERRAL_SERVER_ERROR', message: 'Failed to get referral info.' });
    }
  });

  app.post('/api/referrals/apply', resolveUserFromBearer, async (req, res) => {
    if (!req.user) return referralAuthError(res);
    const { referralCode } = req.body;
    if (!referralCode || typeof referralCode !== 'string') {
      return res.status(400).json({ code: 'INVALID_REFERRAL_CODE', message: 'Referral code is required.' });
    }
    try {
      const referral = await storage.applyReferralCode(req.user.id, referralCode);
      res.status(201).json({
        referral: serializeReferral(referral),
        message: 'Referral code applied. You’ll receive $20 off your first eligible wash.',
      });
    } catch (e) {
      if (e instanceof ReferralError) {
        return res.status(e.code === 'REFERRAL_LIMIT_REACHED' ? 409 : 400).json({ code: e.code, message: e.message });
      }
      if ((e as any)?.code === '23505') {
        return res.status(409).json({ code: 'ALREADY_REFERRED', message: 'You have already applied a referral code.' });
      }
      console.error('Apply referral code error:', e);
      res.status(500).json({ code: 'REFERRAL_SERVER_ERROR', message: 'Failed to apply referral code.' });
    }
  });

  // Contact support endpoint
  app.post("/api/contact", async (req, res) => {
    const parsed = insertContactMessageSchema.safeParse({
      ...req.body,
      submittedAt: new Date().toISOString(),
    });
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    try {
      const message = await storage.createContactMessage(parsed.data);
      console.log(`[contact] New support request from ${message.name} <${message.email}> — callback: ${message.requestCallback}`);

      // Send emails (non-blocking): notify support team + confirm to customer
      import("./email-service").then(({ sendSupportNotificationEmail, sendSupportConfirmationEmail }) => {
        const emailPayload = {
          name: message.name,
          email: message.email,
          message: message.message,
          requestCallback: message.requestCallback,
          submittedAt: message.submittedAt,
        };
        sendSupportNotificationEmail(emailPayload).catch((err) => {
          console.error("[contact] Support notification email error:", err);
        });
        sendSupportConfirmationEmail(emailPayload).catch((err) => {
          console.error("[contact] Customer confirmation email error:", err);
        });
      }).catch((err) => {
        console.error("[contact] Failed to load email service:", err);
      });

      res.json({ success: true, id: message.id });
    } catch (error) {
      console.error("Contact submission error:", error);
      res.status(500).json({ error: "Failed to save contact message" });
    }
  });

  // Admin: get all contact messages
  app.get("/api/admin/contact-messages", isAdmin, async (req, res) => {
    try {
      const messages = await storage.getContactMessages();
      res.json(messages);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch contact messages" });
    }
  });

  // Admin: mark a contact message as resolved
  app.patch("/api/admin/contact-messages/:id/resolve", isAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid message ID" });
    try {
      const updated = await storage.resolveContactMessage(id);
      res.json(updated);
    } catch (error: any) {
      if (error?.message === "Contact message not found") {
        return res.status(404).json({ error: "Contact message not found" });
      }
      res.status(500).json({ error: "Failed to resolve contact message" });
    }
  });
  
  // Admin: reopen a resolved contact message
  app.patch("/api/admin/contact-messages/:id/reopen", isAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid message ID" });
    try {
      const updated = await storage.reopenContactMessage(id);
      res.json(updated);
    } catch (error: any) {
      if (error?.message === "Contact message not found") {
        return res.status(404).json({ error: "Contact message not found" });
      }
      res.status(500).json({ error: "Failed to reopen contact message" });
    }
  });

  // ── Provider Applications ──────────────────────────────────────────────────

  /** Status transition rules enforced server-side */
  const ADMIN_ALLOWED_TRANSITIONS: Record<string, string[]> = {
    submitted:              ["under_review"],
    under_review:           ["verification_requested", "rejected"],
    verification_submitted: ["approved_needs_setup", "rejected"],
    // active_provider set by controlled backend logic (setup completion), not direct admin action
  };

  /** Human-readable display labels — never expose raw status strings to applicants */
  function applicationDisplayStatus(status: string): string {
    const labels: Record<string, string> = {
      draft:                  "Draft",
      submitted:              "Application received",
      under_review:           "We're reviewing your application",
      verification_requested: "Verification needed",
      verification_submitted: "Verification submitted",
      approved_needs_setup:   "You're approved — finish setting up your Dapr Pro account",
      rejected:               "Application not approved",
      active_provider:        "You're ready to earn with Dapr",
      withdrawn:              "Application withdrawn",
    };
    return labels[status] || status;
  }

  /** Strip admin-only fields before returning to applicant */
  function safeApplicationForApplicant(app: any) {
    const {
      internalReviewNotes, reviewedBy, normalizedEmail, normalizedPhoneNumber, ...safe
    } = app;
    return {
      ...safe,
      displayStatus: applicationDisplayStatus(app.applicationStatus),
      canSubmitVerification: app.applicationStatus === "verification_requested",
      canBeginProviderSetup: app.applicationStatus === "approved_needs_setup",
      isActiveProvider: app.applicationStatus === "active_provider",
    };
  }

  /** Normalize phone to E.164-ish for duplicate detection (strips non-digits, keeps leading +) */
  function normalizePhone(phone: string): string {
    const digits = phone.replace(/\D/g, "");
    if (digits.length === 10) return `+1${digits}`;
    if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
    return `+${digits}`;
  }

  /** Normalize email for duplicate detection */
  function normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  /**
   * POST /api/provider-applications
   * Create a new draft, or return the authenticated user's existing application.
   * Duplicate detection: if normalizedEmail/phone matches ANOTHER user's application,
   * we do NOT attach it — we alert the applicant to contact support.
   */
  app.post("/api/provider-applications", resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ code: "UNAUTHENTICATED", error: "Sign in to save your application." });
    }

    try {
      // Return existing application for this user
      const existing = await storage.getProviderApplicationByUserId(req.user.id);
      if (existing) {
        return res.json({ created: false, application: safeApplicationForApplicant(existing) });
      }

      const { fullName, phoneNumber, email } = req.body;

      // Duplicate detection — don't link another user's record
      if (email) {
        const nEmail = normalizeEmail(email);
        const byEmail = await storage.getProviderApplicationByNormalizedEmail(nEmail);
        if (byEmail && byEmail.userId !== req.user.id) {
          return res.status(409).json({
            code: "DUPLICATE_EMAIL",
            error: "An application already exists with this email address. Contact support if you need help accessing your application.",
          });
        }
      }
      if (phoneNumber) {
        const nPhone = normalizePhone(phoneNumber);
        const byPhone = await storage.getProviderApplicationByNormalizedPhone(nPhone);
        if (byPhone && byPhone.userId !== req.user.id) {
          return res.status(409).json({
            code: "DUPLICATE_PHONE",
            error: "An application already exists with this phone number. Contact support if you need help accessing your application.",
          });
        }
      }

      const nEmail = email ? normalizeEmail(email) : undefined;
      const nPhone = phoneNumber ? normalizePhone(phoneNumber) : undefined;

      const app2 = await storage.createProviderApplication({
        userId: req.user.id,
        fullName: fullName || null,
        phoneNumber: phoneNumber || null,
        normalizedPhoneNumber: nPhone || null,
        email: email || null,
        normalizedEmail: nEmail || null,
        city: req.body.city || null,
        zipCode: req.body.zipCode || null,
        applicationStatus: "draft",
      });

      return res.status(201).json({ created: true, application: safeApplicationForApplicant(app2) });
    } catch (err) {
      console.error("[provider-applications] POST error:", err);
      res.status(500).json({ error: "Failed to create application" });
    }
  });

  /**
   * GET /api/provider-applications/me
   * Canonical endpoint for both the website and the native SwiftUI Dapr Pro app.
   * Returns { exists: false } if no application found.
   * Returns full safe application data with computed capability fields if found.
   */
  app.get("/api/provider-applications/me", resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ code: "UNAUTHENTICATED", error: "Authentication required." });
    }
    try {
      const application = await storage.getProviderApplicationByUserId(req.user.id);
      if (!application) {
        return res.json({ exists: false });
      }
      return res.json({ exists: true, ...safeApplicationForApplicant(application) });
    } catch (err) {
      console.error("[provider-applications] GET /me error:", err);
      res.status(500).json({ error: "Failed to retrieve application" });
    }
  });

  /**
   * PATCH /api/provider-applications/:id
   * Update draft fields. Only the owning user; only while status is 'draft'.
   */
  app.patch("/api/provider-applications/:id", resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ code: "UNAUTHENTICATED", error: "Sign in to update your application." });
    }
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid application ID" });

    try {
      const existing = await storage.getProviderApplicationById(id);
      if (!existing) return res.status(404).json({ error: "Application not found" });
      if (existing.userId !== req.user.id) return res.status(403).json({ error: "Access denied" });
      if (existing.applicationStatus !== "draft") {
        return res.status(409).json({ error: "Only draft applications can be edited" });
      }

      // Re-normalize if contact fields are being updated
      const updates: any = { ...req.body };
      if (updates.email) updates.normalizedEmail = normalizeEmail(updates.email);
      if (updates.phoneNumber) updates.normalizedPhoneNumber = normalizePhone(updates.phoneNumber);
      // Never allow client to set these fields directly
      delete updates.applicationStatus;
      delete updates.submittedAt;
      delete updates.reviewedAt;
      delete updates.reviewedBy;
      delete updates.internalReviewNotes;
      delete updates.userId;

      const updated = await storage.updateProviderApplication(id, updates);
      return res.json(safeApplicationForApplicant(updated));
    } catch (err) {
      console.error("[provider-applications] PATCH error:", err);
      res.status(500).json({ error: "Failed to update application" });
    }
  });

  /**
   * POST /api/provider-applications/:id/submit
   * Transition draft → submitted. Validates required fields are present.
   */
  app.post("/api/provider-applications/:id/submit", resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ code: "UNAUTHENTICATED", error: "Sign in to submit your application." });
    }
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid application ID" });

    try {
      const existing = await storage.getProviderApplicationById(id);
      if (!existing) return res.status(404).json({ error: "Application not found" });
      if (existing.userId !== req.user.id) return res.status(403).json({ error: "Access denied" });
      if (existing.applicationStatus !== "draft") {
        return res.status(409).json({ error: "Only draft applications can be submitted" });
      }

      // Validate required fields
      const required = [
        "fullName", "phoneNumber", "email", "city", "zipCode",
        "experienceLevel", "yearsDetailing", "vehicleType", "vehicleDescription",
        "privacyAcceptedAt", "applicantTermsAcceptedAt", "contactConsentAt",
      ] as const;
      const missing = required.filter(f => !(existing as any)[f]);
      if (missing.length > 0) {
        return res.status(422).json({ error: "Application is incomplete", missing });
      }
      if (!existing.availableWeekdays && !existing.availableWeekends) {
        return res.status(422).json({ error: "At least one availability option (weekdays or weekends) is required" });
      }

      const now = new Date().toISOString();
      const updated = await storage.updateProviderApplication(id, {
        applicationStatus: "submitted",
        submittedAt: now,
      });

      // Fire-and-forget emails
      import("./email-service").then(({ sendProviderApplicationAdminNotification, sendProviderApplicationConfirmation }) => {
        const params = {
          applicantName: existing.fullName!,
          applicantEmail: existing.email!,
          city: existing.city!,
          experienceLevel: existing.experienceLevel!,
          applicationId: id,
        };
        sendProviderApplicationAdminNotification(params).catch(e => console.error("[email] admin notify error:", e));
        sendProviderApplicationConfirmation(params).catch(e => console.error("[email] confirm error:", e));
      });

      return res.json({ submitted: true, application: safeApplicationForApplicant(updated) });
    } catch (err) {
      console.error("[provider-applications] submit error:", err);
      res.status(500).json({ error: "Failed to submit application" });
    }
  });

  /**
   * POST /api/provider-applications/:id/withdraw
   * Withdraw an application. Only allowed before active_provider status.
   */
  app.post("/api/provider-applications/:id/withdraw", resolveUserFromBearer, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ code: "UNAUTHENTICATED", error: "Authentication required." });
    }
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid application ID" });

    try {
      const existing = await storage.getProviderApplicationById(id);
      if (!existing) return res.status(404).json({ error: "Application not found" });
      if (existing.userId !== req.user.id) return res.status(403).json({ error: "Access denied" });
      if (existing.applicationStatus === "active_provider") {
        return res.status(409).json({ error: "Active provider accounts cannot be withdrawn through this endpoint" });
      }
      if (existing.applicationStatus === "withdrawn") {
        return res.status(409).json({ error: "Application is already withdrawn" });
      }

      const updated = await storage.updateProviderApplication(id, { applicationStatus: "withdrawn" });
      return res.json(safeApplicationForApplicant(updated));
    } catch (err) {
      console.error("[provider-applications] withdraw error:", err);
      res.status(500).json({ error: "Failed to withdraw application" });
    }
  });

  // ── Admin: Provider Applications ──────────────────────────────────────────

  /**
   * GET /api/admin/provider-applications
   * List all applications. Optional ?status= filter.
   */
  app.post("/api/admin/providers/:userId/legacy-approve", requireProviderApplicationAdmin, async (req, res) => {
    const userId = Number(req.params.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(400).json({
        code: "INVALID_USER_ID",
        error: "A valid user ID is required.",
      });
    }

    try {
      const result = await approveLegacyProvider(userId, req.user!.id);
      return res.json(result);
    } catch (error) {
      if (error instanceof LegacyProviderApprovalError) {
        return res.status(error.status).json({
          code: error.code,
          error: error.message,
        });
      }
      console.error("[admin/providers] Legacy approval error:", error);
      return res.status(500).json({
        code: "LEGACY_APPROVAL_FAILED",
        error: "Failed to approve legacy Provider.",
      });
    }
  });
  app.get("/api/admin/provider-applications", requireProviderApplicationAdmin, async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const applications = await storage.getAllProviderApplications(status ? { status } : undefined);
      return res.json(applications);
    } catch (err) {
      console.error("[admin/provider-applications] GET list error:", err);
      res.status(500).json({ error: "Failed to retrieve applications" });
    }
  });

  /**
   * GET /api/admin/provider-applications/:id
   * Full application detail including internal review notes.
   */
  app.get("/api/admin/provider-applications/:id", requireProviderApplicationAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid application ID" });
    try {
      const application = await storage.getProviderApplicationById(id);
      if (!application) return res.status(404).json({ error: "Application not found" });
      return res.json(application);
    } catch (err) {
      console.error("[admin/provider-applications] GET detail error:", err);
      res.status(500).json({ error: "Failed to retrieve application" });
    }
  });

  /**
   * PATCH /api/admin/provider-applications/:id/status
   * Transition application status. Enforces the allowed-transition map.
   * Records reviewedAt + reviewedBy on admin-initiated transitions.
   */
  app.patch("/api/admin/provider-applications/:id/status", requireProviderApplicationAdmin, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: "Invalid application ID" });

    const { status, internalReviewNotes } = req.body;
    if (!status || typeof status !== "string") {
      return res.status(400).json({ error: "status is required" });
    }

    try {
      const existing = await storage.getProviderApplicationById(id);
      if (!existing) return res.status(404).json({ error: "Application not found" });

      const allowed = ADMIN_ALLOWED_TRANSITIONS[existing.applicationStatus] ?? [];
      if (!allowed.includes(status)) {
        return res.status(409).json({
          code: "INVALID_TRANSITION",
          error: `Cannot transition from '${existing.applicationStatus}' to '${status}'`,
          allowedTransitions: allowed,
        });
      }

      if (requiresGuardedVehicleVerificationApproval(status)) {
        const approved = await approveVehicleVerification(
          id,
          req.user!.id,
          typeof internalReviewNotes === "string" ? internalReviewNotes : undefined,
        );
        return res.json(approved);
      }

      const now = new Date().toISOString();
      const updates: any = {
        applicationStatus: status,
        reviewedAt: now,
        reviewedBy: req.user!.id,
      };
      if (typeof internalReviewNotes === "string") {
        updates.internalReviewNotes = internalReviewNotes;
      }

      const updated = await storage.updateProviderApplication(id, updates);
      return res.json(updated);
    } catch (err) {
      if (err instanceof VerificationMediaError) {
        return res.status(err.status).json({ code: err.code, error: err.message, details: err.details });
      }
      console.error("[admin/provider-applications] PATCH status error:", err);
      res.status(500).json({ error: "Failed to update application status" });
    }
  });

  registerProviderVerificationRoutes(app, requireProviderApplicationAdmin);
  registerCareerApplicationRoutes(app);
  registerProviderSetupRoutes(app, requireProviderApplicationAdmin);

  return httpServer;
}
