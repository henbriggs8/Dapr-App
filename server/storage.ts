import { dispatchProvider, routeOffer } from "./garage-routing";
import { drivingRoute, forgetRoute, paidBookingStates, point, retainRoute, trackingSnapshot, traveling, validFix } from "./live-tracking";
import { checkCarIsIdle, vehicleSummary, type AddressChanges } from "./garage-records";
import { bookingDurations } from "./booking-duration";
import { violatesUniqueConstraint } from "./postgres-errors";
import { scheduledCapacityLock, scheduledProviderCapacity, serviceZip } from "./rebooking";
import { NativeContractError } from "./native-contract-error";
import { CANONICAL_SERVICE_CATALOG } from "@shared/service-catalog";
import connectPgSimple from "connect-pg-simple";
import { pool } from "./db";
import { earningsForCompletedBooking } from "./booking-compensation";
import { providerPayoutCents, resolveServiceSubtotalCents } from "./provider-compensation";
import { users, bookings, services, timeSlots, vehicles, savedAddresses, pricingConfig, clerkStripeMapping, bookingPhotos, referrals, contactMessages, providerApplications, notificationEvents, User, Booking, InsertBooking, InsertUser, PricingConfig, Service, TimeSlot, InsertService, InsertTimeSlot, Vehicle, InsertVehicle, ClerkStripeMapping, InsertClerkStripeMapping, BookingPhoto, Referral, ContactMessage, InsertContactMessage, SavedAddress, ProviderApplication, InsertProviderApplication } from "@shared/schema";
import { db } from "./db";
import { assertBookingPaymentOpen, cancelBooking } from "./booking-cancellation";
import { eq, ne, and, gte, lte, gt, lt, desc, asc, sql, isNull, isNotNull, or, inArray } from "drizzle-orm";
import session from "express-session";
import createMemoryStore from "memorystore";
import { scrypt, randomBytes } from "crypto";
import { promisify } from "util";
const MemoryStore = createMemoryStore(session);

const scryptAsync = promisify(scrypt);

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const buf = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${buf.toString("hex")}.${salt}`;
}

export const REFERRAL_DISCOUNT_CENTS = 2000;
export const REFERRAL_REWARD_CENTS = 2000;
export const REFERRAL_MAX_REWARDS = 5;
// bookings.totalPrice follows the existing checkout contract and is stored in
// whole USD (for example 39), while referral ledger amounts are stored in cents.
// Stripe converts totalPrice to cents at the payment boundary.
const REFERRAL_DISCOUNT_BOOKING_DOLLARS = REFERRAL_DISCOUNT_CENTS / 100;

export type ReferralErrorCode =
  | 'INVALID_REFERRAL_CODE'
  | 'SELF_REFERRAL_NOT_ALLOWED'
  | 'ALREADY_REFERRED'
  | 'REFERRAL_LIMIT_REACHED';

export class ReferralError extends Error {
  constructor(public readonly code: ReferralErrorCode, message: string) {
    super(message);
    this.name = 'ReferralError';
  }
}

export type ReferralSummary = {
  referralCode: string;
  creditBalanceCents: number;
  successfulReferralCount: number;
  maxRemainingReferrals: number;
  totalCreditsEarnedCents: number;
  hasPendingReferralDiscount: boolean;
  history: Referral[];
};

function generateReferralCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  return Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('');
}

// Three visible catalog definitions; only basic and standard are bookable.
// Keep selection, API policy, and empty-staging initialization in sync.
export const TIER_SEEDS: InsertService[] = CANONICAL_SERVICE_CATALOG.map(tier => ({ ...tier }));

type BookingWindow = Pick<TimeSlot, "id" | "date"> & { duration: number };

export interface IStorage {
  initialize(): Promise<void>;
  getUser(id: number): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  updateUserProfile(id: number, updates: Partial<Pick<User, 'name' | 'email' | 'phone' | 'address' | 'description' | 'profileImage'>>): Promise<User>;
  updateUser(id: number, updates: Partial<Pick<User, 'isProvider' | 'isAdmin'>>): Promise<User>;
  updateUserStripeCustomerId(id: number, stripeCustomerId: string | null): Promise<void>;
  deleteUser(id: number): Promise<void>;
  getProviders(): Promise<User[]>;
  getAllUsers(): Promise<User[]>;
  createBooking(booking: InsertBooking, window?: BookingWindow): Promise<Booking>;
  getBookingById(id: number): Promise<Booking | undefined>;
  getUserBookings(userId: number): Promise<Booking[]>;
  findRecentUnpaidBooking(userId: number, serviceId: number): Promise<Booking | undefined>;
  getActiveBookings(providerId: number): Promise<Booking[]>;
  getProviderBookings(providerId: number): Promise<Booking[]>;
  updateBookingStatus(id: number, status: string, stage?: string): Promise<Booking>;
  updateProviderLocation(userId: number, latitude: number, longitude: number, at?: string): Promise<void>;
  updateProviderStatus(userId: number, status: string): Promise<User>;
  getPricingConfig(): Promise<PricingConfig>;
  updatePricingConfig(config: Omit<PricingConfig, "id">): Promise<PricingConfig>;
  
  // Booking assignment system methods
  getNearbyProviders(latitude: number, longitude: number, radius: number): Promise<User[]>;
  assignBookingToProvider(bookingId: number, providerId: number, options?: { acceptedByProvider?: boolean; notifyProvider?: boolean; marketplace?: boolean }): Promise<Booking>;
  acceptBooking(bookingId: number, providerId: number): Promise<Booking>;
  rejectBooking(bookingId: number, providerId: number): Promise<Booking>;
  getPassedJobs(): Promise<Booking[]>;
  findBookingAssignment(providerId: number): Promise<Booking | undefined>;
  getBookingsByTimeframe(providerId: number, timeframe: 'day' | 'week' | 'month'): Promise<Booking[]>;
  getUnassignedBookings(): Promise<Booking[]>;
  getAdminDispatchBookings(includeHistory?: boolean): Promise<Booking[]>;
  
  // Provider earnings and metrics
  getProviderEarnings(providerId: number, period?: string): Promise<{ 
    totalEarnings: number;
    completedServices: number;
    averageRating: number;
    serviceTypeBreakdown: { [key: string]: number };
  }>;
  getProviderServiceMetrics(providerId: number): Promise<{
    averageDuration: { [key: string]: number };
    totalServiceTime: number;
  }>;
  
  // Admin dashboards
  getRevenueByLocation(): Promise<{
    totalRevenue: number;
    locationData: {
      latitude: number;
      longitude: number;
      location: string;
      revenue: number;
      bookingsCount: number;
    }[];
  }>;
  getProviderStatusSummary(): Promise<{
    totalProviders: number;
    onlineProviders: number;
    onlineProvidersList: { id: number; name: string; username: string; latitude?: number; longitude?: number; lastLocationUpdate?: string; }[];
    allProviders: { id: number; name: string; username: string; status: string; latitude?: number; longitude?: number; lastLocationUpdate?: string; }[];
  }>;
  
  // Booking timing methods
  startServiceTimer(bookingId: number): Promise<Booking>;
  completeServiceTimer(bookingId: number): Promise<Booking>;
  
  // Rating methods
  addBookingRating(bookingId: number, rating: number, comment?: string): Promise<Booking>;
  updateBookingTip(bookingId: number, tipAmount: number): Promise<Booking>;
  updatePendingTipReference(bookingId: number, orderId: string, tipCents: number): Promise<Booking>;
  
  // Vehicle methods
  getUserVehicles(userId: number): Promise<Vehicle[]>;
  getVehicleById(id: number): Promise<Vehicle | undefined>;
  createVehicle(vehicle: InsertVehicle): Promise<Vehicle>;
  updateVehicle(id: number, updates: Partial<Vehicle>, owner: number): Promise<Vehicle>;
  deleteVehicle(id: number, owner: number): Promise<boolean>;
  
  // Service methods
  getServices(): Promise<Service[]>;
  getServiceById(id: number): Promise<Service | undefined>;
  createService(service: InsertService): Promise<Service>;
  
  // Time slot methods
  getTimeSlots(): Promise<TimeSlot[]>;
  getTimeSlotById(id: number): Promise<TimeSlot | undefined>;
  getAvailableTimeSlots(date?: string): Promise<TimeSlot[]>;
  createTimeSlot(timeSlot: InsertTimeSlot): Promise<TimeSlot>;
  updateTimeSlot(id: number, updates: Partial<TimeSlot>): Promise<TimeSlot>;
  
  // Payment methods
  /** Atomically flips isPaid false→true. Returns true only for the single
   *  caller that performed the transition — used to dedupe paid/confirmed
   *  notifications across concurrent payment-confirmation paths. */
  claimPaidTransition(bookingId: number): Promise<boolean>;
  updateBookingPaymentInfo(
    bookingId: number, 
    paymentInfo: {
      paymentStatus?: string;
      paymentId?: string;
      paymentDate?: string;
      paymentUrl?: string;
      stripeSessionId?: string;
      isPaid?: boolean;
      paymentMethod?: string;
    }
  ): Promise<Booking>;
  
  getPendingPaymentBookings(): Promise<Booking[]>;
  
  // Rebooking analysis methods
  generateRebookingSuggestions(
    userId: number,
    userBookings: Booking[],
    services: Service[],
    timeSlots: TimeSlot[]
  ): Promise<any[]>;
  
  // GPS Tracking methods
  updateProviderLocationForBooking(bookingId: number, providerId: number, latitude: number, longitude: number, at: string): Promise<Booking>;
  getActiveTrackingBookings(userId: number): Promise<Booking[]>;
  enableTrackingForBooking(bookingId: number): Promise<Booking>;
  // Time adjustment methods
  markOnTheWay(bookingId: number): Promise<Booking>;
  markArrived(bookingId: number, _legacyDuration?: number): Promise<Booking>;
  updateTimeAdjustments(bookingId: number, adjustments: any[], providerNotes?: string): Promise<Booking>;
  updateBookingStage(bookingId: number, stage: string): Promise<Booking>;

  getTrackingInfo(bookingId: number): Promise<{
    providerLocation: { lat: number; lng: number } | null;
    customerLocation: { lat: number; lng: number } | null;
    eta: string | null;
    distance: number | null;
    lastUpdate: string | null;
  } | null>;
  
  // Clerk-Stripe mapping methods
  getClerkStripeMapping(clerkUserId: string): Promise<ClerkStripeMapping | undefined>;
  createClerkStripeMapping(mapping: InsertClerkStripeMapping): Promise<ClerkStripeMapping>;
  upsertClerkStripeMapping(clerkUserId: string, stripeCustomerId: string): Promise<void>;
  deleteClerkStripeMapping(clerkUserId: string): Promise<void>;

  // Referral methods
  getUserByReferralCode(code: string): Promise<User | undefined>;
  ensureReferralCode(userId: number): Promise<string>;
  applyReferralCode(newUserId: number, code: string): Promise<Referral>;
  getReferralInfo(userId: number): Promise<ReferralSummary>;
  consumeFreeWashCredit(userId: number): Promise<boolean>;
  awardReferralForCompletedBooking(bookingId: number): Promise<boolean>;

  // Booking photo methods
  addBookingPhoto(bookingId: number, photoType: string, dataUrl: string, caption?: string): Promise<BookingPhoto>;
  getBookingPhotos(bookingId: number): Promise<BookingPhoto[]>;
  deleteBookingPhoto(photoId: number): Promise<void>;

  // Contact message methods
  createContactMessage(message: InsertContactMessage): Promise<ContactMessage>;
  getContactMessages(): Promise<ContactMessage[]>;
  resolveContactMessage(id: number): Promise<ContactMessage>;
  reopenContactMessage(id: number): Promise<ContactMessage>;

  // Saved address methods
  getSavedAddresses(userId: number): Promise<SavedAddress[]>;
  createSavedAddress(data: { userId: number; label: string; address: string; isDefault: boolean } & AddressChanges): Promise<SavedAddress>;
  updateSavedAddress(id: number, updates: AddressChanges, owner: number): Promise<SavedAddress>;
  deleteSavedAddress(id: number, owner: number): Promise<boolean>;

  sessionStore: session.Store;
}

export class MemStorage implements IStorage {
  private users: Map<number, User>;
  private bookings: Map<number, Booking>;
  private services: Map<number, Service>;
  private timeSlots: Map<number, TimeSlot>;
  private vehicles: Map<number, Vehicle>;
  private savedAddressesMap: Map<number, SavedAddress>;
  private pricingConfig: PricingConfig;
  sessionStore: session.Store;
  currentUserId: number;
  currentBookingId: number;
  currentServiceId: number;
  currentTimeSlotId: number;
  currentVehicleId: number;
  currentSavedAddressId: number;

  constructor() {
    this.users = new Map();
    this.bookings = new Map();
    this.services = new Map();
    this.timeSlots = new Map();
    this.vehicles = new Map();
    this.savedAddressesMap = new Map();
    this.currentUserId = 1;
    this.currentBookingId = 1;
    this.currentServiceId = 1;
    this.currentTimeSlotId = 1;
    this.currentVehicleId = 1;
    this.currentSavedAddressId = 1;
    this.sessionStore = new MemoryStore({
      checkPeriod: 86400000,
    });

    // Set default pricing
    this.pricingConfig = {
      id: 1,
      basic: 39,
      interior: 89,
      standard: 149,
      premium: 299,
      updatedAt: new Date().toISOString()
    };

    // Privileged identities are never seeded, including in memory storage.

    // Create the four customer-facing service tiers (mirrors /services marketing copy)
    for (const tier of TIER_SEEDS) {
      this.createService(tier);
    }
    
    // Create some time slots for the next 7 days
    const today = new Date();
    for (let i = 0; i < 7; i++) {
      const date = new Date(today);
      date.setDate(today.getDate() + i);
      const dateString = date.toISOString().split('T')[0];
      
      // Create 8 time slots per day from 8 AM to 4 PM
      for (let hour = 8; hour <= 15; hour++) {
        const startHour = hour.toString().padStart(2, '0');
        const endHour = (hour + 1).toString().padStart(2, '0');
        this.createTimeSlot({
          date: dateString,
          startTime: `${startHour}:00`,
          endTime: `${endHour}:00`,
          isAvailable: true,
          maxBookings: 3,
          currentBookings: 0
        });
      }
    }

    // Create a test customer for demo purposes
    this.createUser({
      username: "testcustomer",
      password: "password123",
      name: "Sarah Johnson",
      phone: "+1 (555) 123-4567",
      address: "456 Oak Street, Salt Lake City, UT 84102"
    });

    // Create sample completed bookings to demonstrate rebooking feature
    this.createBooking({
      userId: 4,
      serviceId: 1, // Basic service
      timeSlotId: 1,
      providerId: 1,
      vehicleId: null,
      status: "completed",
      currentStage: null,
      rating: 5,
      ratingComment: "Great service!",
      priceTier: "basic",
      timestamp: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(), // 20 days ago
      serviceLocation: "456 Oak Street, Salt Lake City, UT 84102",
      serviceLocationType: "residential",
      serviceLatitude: 40.7589,
      serviceLongitude: -111.8883,
      notes: "Regular customer wash",
      date: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
      time: "09:00",
      amount: 3900,
      providerEarnings: 2900,
      startTime: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
      endTime: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000 + 30 * 60 * 1000).toISOString(),
      scheduledDurationMinutes: 30,
      serviceDuration: 30,
      assignedAt: null,
      acceptedAt: null,
      rejectedAt: null,
      assignmentExpiry: null,
      previousProviders: [],
      addOns: [],
      addOnTotal: 0,
      totalPrice: 3900,
      isPaid: true,
      paymentStatus: "completed",
      paymentId: "sample_payment_1",
      paymentDate: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
      paymentUrl: null,
      stripeSessionId: null,
    });
  }

  async initialize(): Promise<void> {
    // MemStorage seeds data in constructor — nothing extra needed
  }

  async getUser(id: number): Promise<User | undefined> {
    return this.users.get(id);
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    return Array.from(this.users.values()).find(
      (user) => user.username === username,
    );
  }

  async getAllUsers(): Promise<User[]> {
    return Array.from(this.users.values());
  }

  async createUser(insertUser: InsertUser): Promise<User> {
    const id = this.currentUserId++;
    
    // Hash password if it's not already hashed (doesn't contain a dot separator)
    let hashedPassword = insertUser.password;
    if (!insertUser.password.includes('.')) {
      hashedPassword = await hashPassword(insertUser.password);
    }
    
    const user: User = {
      id,
      ...insertUser,
      password: hashedPassword,
      rating: 5,
      ratingCount: 0,
      currentStatus: insertUser.currentStatus || 'offline',
      lastLocationUpdate: new Date().toISOString(),
      lastOnlineAt: null,
      lastHeartbeatAt: null,
      latitude: insertUser.latitude || null,
      longitude: insertUser.longitude || null,
      description: insertUser.description || null,
      profileImage: insertUser.profileImage || null,
      name: insertUser.name || null,
      email: insertUser.email || null,
      phone: insertUser.phone || null,
      address: insertUser.address || null,
      isProvider: insertUser.isProvider || false,
      isAdmin: insertUser.isAdmin || false,
      birthday: (insertUser as any).birthday ?? null,
      referralCode: generateReferralCode(),
      freeWashCredits: 0,
      referredByCode: null,
      referralCreditBalanceCents: 0,
      stripeCustomerId: null,
    };
    this.users.set(id, user);
    return user;
  }

  async updateUserProfile(id: number, updates: Partial<Pick<User, 'name' | 'email' | 'phone' | 'address' | 'description' | 'profileImage'>>): Promise<User> {
    const user = await this.getUser(id);
    if (!user) {
      throw new Error('User not found');
    }
    
    const updatedUser = {
      ...user,
      ...updates
    };
    
    this.users.set(id, updatedUser);
    return updatedUser;
  }

  async updateUser(id: number, updates: Partial<Pick<User, 'isProvider' | 'isAdmin'>>): Promise<User> {
    const user = await this.getUser(id);
    if (!user) throw new Error('User not found');
    const updated = { ...user, ...updates };
    this.users.set(id, updated);
    return updated;
  }

  async updateUserStripeCustomerId(id: number, stripeCustomerId: string | null): Promise<void> {
    const user = await this.getUser(id);
    if (user) this.users.set(id, { ...user, stripeCustomerId });
  }

  async deleteUser(id: number): Promise<void> {
    this.users.delete(id);
  }

  async updateProviderLocation(userId: number, latitude: number, longitude: number): Promise<void> {
    const user = await this.getUser(userId);
    if (user && user.isProvider) {
      this.users.set(userId, {
        ...user,
        latitude,
        longitude,
        lastLocationUpdate: new Date().toISOString()
      });
    }
  }

  async updateProviderStatus(userId: number, status: string): Promise<User> {
    const user = await this.getUser(userId);
    if (!user || !user.isProvider) {
      throw new Error('User not found or not a provider');
    }
    const updatedUser = {
      ...user,
      currentStatus: status
    };
    this.users.set(userId, updatedUser);
    return updatedUser;
  }

  async getProviders(): Promise<User[]> {
    return Array.from(this.users.values()).filter((user) => user.isProvider);
  }

  async createBooking(booking: InsertBooking, window?: BookingWindow): Promise<Booking> {
    const slot = window && this.timeSlots.get(window.id);
    if (window && (!slot || !slot.isAvailable || slot.date !== window.date || slot.currentBookings >= slot.maxBookings)) {
      throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "The selected time slot is no longer available.");
    }
    const id = this.currentBookingId++;
    const newBooking: Booking = {
      id,
      userId: booking.userId,
      providerId: booking.providerId ?? null,
      serviceId: booking.serviceId,
      timeSlotId: booking.timeSlotId ?? null,
      vehicleId: booking.vehicleId ?? null,
      vehicleSummary: booking.vehicleId && this.vehicles.get(booking.vehicleId)?.userId === booking.userId
        ? vehicleSummary(this.vehicles.get(booking.vehicleId)!) : null,
      status: booking.status || 'pending',
      currentStage: booking.currentStage ?? null,
      rating: booking.rating ?? null,
      ratingComment: booking.ratingComment ?? null,
      priceTier: booking.priceTier,
      timestamp: booking.timestamp,
      serviceLocation: booking.serviceLocation,
      serviceLocationType: booking.serviceLocationType,
      serviceLatitude: booking.serviceLatitude ?? null,
      serviceLongitude: booking.serviceLongitude ?? null,
      notes: booking.notes ?? null,
      date: booking.date ?? null,
      time: booking.time ?? null,
      amount: booking.amount ?? null,
      providerEarnings: booking.providerEarnings ?? null,
      startTime: booking.startTime ?? null,
      endTime: booking.endTime ?? null,
      scheduledDurationMinutes: booking.scheduledDurationMinutes ?? null,
      serviceDuration: booking.serviceDuration ?? null,
      assignedAt: booking.assignedAt ?? null,
      acceptedAt: booking.acceptedAt ?? null,
      rejectedAt: booking.rejectedAt ?? null,
      assignmentExpiry: booking.assignmentExpiry ?? null,
      previousProviders: booking.previousProviders ?? [],
      addOns: booking.addOns ?? [],
      addOnTotal: booking.addOnTotal ?? null,
      totalPrice: booking.totalPrice ?? null,
      referralDiscountCents: booking.referralDiscountCents ?? 0,
      referralCreditAppliedCents: booking.referralCreditAppliedCents ?? 0,
      quoteId: booking.quoteId ?? null,
      bookingIdempotencyKey: booking.bookingIdempotencyKey ?? null,
      paymentIntentIdempotencyKey: booking.paymentIntentIdempotencyKey ?? null,
      paymentExpiresAt: booking.paymentExpiresAt ?? null,
      referralCreditRefundedAt: booking.referralCreditRefundedAt ?? null,
      fulfillmentMode: booking.fulfillmentMode ?? "scheduled",
      slotReservedAt: booking.slotReservedAt ?? null,
      slotReservationReleasedAt: booking.slotReservationReleasedAt ?? null,
      isPaid: booking.isPaid ?? false,
      paymentStatus: booking.paymentStatus ?? 'pending',
      paymentId: booking.paymentId ?? null,
      paymentDate: booking.paymentDate ?? null,
      paymentUrl: booking.paymentUrl ?? null,
      stripeSessionId: booking.stripeSessionId ?? null,
      paymentMethod: booking.paymentMethod ?? null,
      tipAmount: booking.tipAmount ?? null,
      pendingTipSessionId: booking.pendingTipSessionId ?? null,
      pendingTipCents: booking.pendingTipCents ?? null,
      providerLatitude: booking.providerLatitude ?? null,
      providerLongitude: booking.providerLongitude ?? null,
      estimatedArrival: booking.estimatedArrival ?? null,
      lastLocationUpdate: booking.lastLocationUpdate ?? null,
      distanceToCustomer: booking.distanceToCustomer ?? null,
      trackingEnabled: booking.trackingEnabled ?? false,
      arrivalTime: booking.arrivalTime ?? null,
      extraTimeMinutes: booking.extraTimeMinutes ?? 0,
      estimatedCompletionTime: booking.estimatedCompletionTime ?? null,
      timeAdjustments: booking.timeAdjustments ?? [],
      providerNotes: booking.providerNotes ?? null,
      bookingRef: (() => { const c='ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let r='DAPR-'; for(let i=0;i<6;i++) r+=c[Math.floor(Math.random()*c.length)]; return r; })(),
    };
    if (slot) slot.currentBookings++;
    this.bookings.set(id, newBooking);
    return newBooking;
  }

  async getUserBookings(userId: number): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      (booking) => booking.userId === userId
    );
  }

  async findRecentUnpaidBooking(userId: number, serviceId: number): Promise<Booking | undefined> {
    const cutoff = Date.now() - 60 * 60 * 1000; // 60 minutes
    return Array.from(this.bookings.values()).find(
      (b) =>
        b.userId === userId &&
        b.serviceId === serviceId &&
        !b.isPaid &&
        b.status === 'pending' &&
        new Date(b.timestamp).getTime() > cutoff
    );
  }

  async getActiveBookings(providerId: number): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      (booking) => 
        booking.providerId === providerId && 
        ['assigned', 'confirmed', 'on_the_way', 'arrived', 'in_progress'].includes(booking.status)
    );
  }

  async getProviderBookings(providerId: number): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      (booking) => booking.providerId === providerId && booking.isPaid === true
    );
  }
  
  async getBookingById(id: number): Promise<Booking | undefined> {
    return this.bookings.get(id);
  }
  
  async updateBookingStatus(id: number, status: string, stage?: string): Promise<Booking> {
    const booking = await this.getBookingById(id);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    // If status is changing to completed and there is start time, calculate duration
    let serviceDuration = booking.serviceDuration;
    if (status === 'completed' && booking.startTime && !booking.endTime) {
      const endTime = new Date().toISOString();
      const startTime = new Date(booking.startTime);
      const endTimeDate = new Date(endTime);
      
      // Calculate duration in minutes
      serviceDuration = Math.round((endTimeDate.getTime() - startTime.getTime()) / (1000 * 60));
      
      // Get service details to calculate provider earnings
      const service = await this.getServiceById(booking.serviceId);
      const providerEarnings = providerPayoutCents(booking, resolveServiceSubtotalCents(booking, null, service));
      if (providerEarnings == null) throw new Error("Cannot finalize provider earnings: service subtotal is unavailable");
      
      const updatedBooking = {
        ...booking,
        status,
        currentStage: stage || booking.currentStage,
        notes: booking.notes,
        endTime,
        serviceDuration,
        providerEarnings
      };
      
      this.bookings.set(id, updatedBooking);
      return updatedBooking;
    }
    
    const derivedStage = stage
      || (status === "arrived" || status === "in_progress" || status === "completed" ? status : booking.currentStage);
    const updatedBooking = {
      ...booking,
      status,
      currentStage: derivedStage,
      // Record arrival exactly once; retries keep the original time.
      arrivalTime: status === "arrived" ? (booking.arrivalTime || new Date().toISOString()) : booking.arrivalTime,
      notes: booking.notes
    };
    
    this.bookings.set(id, updatedBooking);
    return updatedBooking;
  }
  
  // Provider metrics methods
  async getProviderEarnings(providerId: number, period: string = 'month'): Promise<{ 
    totalEarnings: number;
    completedServices: number;
    averageRating: number;
    serviceTypeBreakdown: { [key: string]: number };
  }> {
    // Get all completed bookings for this provider
    const bookings = Array.from(this.bookings.values()).filter(
      (booking) => booking.providerId === providerId && booking.status === 'completed'
    );
    
    // Filter by time period if needed
    const now = new Date();
    let filteredBookings = bookings;
    
    if (period === 'today') {
      const today = now.toISOString().split('T')[0];
      filteredBookings = bookings.filter(booking => booking.date === today);
    } else if (period === 'week') {
      const weekAgo = new Date(now);
      weekAgo.setDate(now.getDate() - 7);
      filteredBookings = bookings.filter(booking => {
        const bookingDate = new Date(booking.timestamp);
        return bookingDate >= weekAgo;
      });
    } else if (period === 'month') {
      const monthAgo = new Date(now);
      monthAgo.setMonth(now.getMonth() - 1);
      filteredBookings = bookings.filter(booking => {
        const bookingDate = new Date(booking.timestamp);
        return bookingDate >= monthAgo;
      });
    }
    
    // Calculate total earnings (provider's cut)
    const totalEarnings = filteredBookings.reduce((sum, booking) => 
      sum + (booking.providerEarnings || 0), 0);
    
    // Count completed services
    const completedServices = filteredBookings.length;
    
    // Calculate average rating
    const validRatings = filteredBookings.filter(booking => booking.rating !== null);
    const averageRating = validRatings.length > 0 
      ? validRatings.reduce((sum, booking) => sum + (booking.rating || 0), 0) / validRatings.length
      : 0;
    
    // Get breakdown by service type
    const serviceTypeBreakdown: { [key: string]: number } = {};
    for (const booking of filteredBookings) {
      const service = await this.getServiceById(booking.serviceId);
      if (service) {
        const category = service.category;
        serviceTypeBreakdown[category] = (serviceTypeBreakdown[category] || 0) + 1;
      }
    }
    
    return {
      totalEarnings,
      completedServices,
      averageRating,
      serviceTypeBreakdown
    };
  }
  
  async getProviderServiceMetrics(providerId: number): Promise<{
    averageDuration: { [key: string]: number };
    totalServiceTime: number;
  }> {
    // Get all completed bookings with duration for this provider
    const bookings = Array.from(this.bookings.values()).filter(
      (booking) => booking.providerId === providerId && 
                  booking.status === 'completed' && 
                  booking.serviceDuration !== null
    );
    
    // Calculate average duration by service type
    const durationByService: { [key: string]: number[] } = {};
    let totalServiceTime = 0;
    
    for (const booking of bookings) {
      const service = await this.getServiceById(booking.serviceId);
      if (service && booking.serviceDuration) {
        const category = service.category;
        if (!durationByService[category]) {
          durationByService[category] = [];
        }
        durationByService[category].push(booking.serviceDuration);
        totalServiceTime += booking.serviceDuration;
      }
    }
    
    // Calculate averages
    const averageDuration: { [key: string]: number } = {};
    for (const [category, durations] of Object.entries(durationByService)) {
      averageDuration[category] = Math.round(
        durations.reduce((sum, duration) => sum + duration, 0) / durations.length
      );
    }
    
    return {
      averageDuration,
      totalServiceTime
    };
  }
  
  // Admin dashboard methods
  async getRevenueByLocation(): Promise<{
    totalRevenue: number;
    locationData: {
      latitude: number;
      longitude: number;
      location: string;
      revenue: number;
      bookingsCount: number;
    }[];
  }> {
    // Get all completed bookings
    const completedBookings = Array.from(this.bookings.values()).filter(
      booking => booking.status === 'completed' && booking.amount
    );
    
    // Calculate total revenue
    const totalRevenue = completedBookings.reduce((sum, booking) => sum + (booking.amount || 0), 0);
    
    // Group by location
    const locationMap = new Map<string, {
      latitude: number;
      longitude: number;
      location: string;
      revenue: number;
      bookingsCount: number;
    }>();
    
    for (const booking of completedBookings) {
      // Create a unique location key
      const lat = booking.serviceLatitude;
      const lng = booking.serviceLongitude;
      
      if (lat && lng) {
        // Round to 2 decimal places for location grouping
        const roundedLat = Math.round(lat * 100) / 100;
        const roundedLng = Math.round(lng * 100) / 100;
        const locationKey = `${roundedLat},${roundedLng}`;
        
        if (!locationMap.has(locationKey)) {
          locationMap.set(locationKey, {
            latitude: lat,
            longitude: lng,
            location: booking.serviceLocation || 'Unknown location',
            revenue: 0,
            bookingsCount: 0
          });
        }
        
        const locationData = locationMap.get(locationKey)!;
        locationData.revenue += booking.amount || 0;
        locationData.bookingsCount += 1;
      }
    }
    
    return {
      totalRevenue,
      locationData: Array.from(locationMap.values())
    };
  }
  
  async getProviderStatusSummary(): Promise<{
    totalProviders: number;
    onlineProviders: number;
    onlineProvidersList: { id: number; name: string; username: string; latitude?: number; longitude?: number; lastLocationUpdate?: string; }[];
    allProviders: { id: number; name: string; username: string; status: string; latitude?: number; longitude?: number; lastLocationUpdate?: string; }[];
  }> {
    const providers = await this.getProviders();
    const onlineProviders = providers.filter(provider => provider.currentStatus === 'online');
    const onlineProvidersList = onlineProviders.map(provider => ({
      id: provider.id,
      name: provider.name || '',
      username: provider.username,
      latitude: provider.latitude === null ? undefined : provider.latitude,
      longitude: provider.longitude === null ? undefined : provider.longitude,
      lastLocationUpdate: provider.lastLocationUpdate === null ? undefined : provider.lastLocationUpdate
    }));
    return {
      totalProviders: providers.length,
      onlineProviders: onlineProviders.length,
      onlineProvidersList,
      allProviders: providers.map(p => ({
        id: p.id,
        name: p.name || p.username,
        username: p.username,
        status: p.currentStatus || 'offline',
        latitude: p.latitude === null ? undefined : p.latitude,
        longitude: p.longitude === null ? undefined : p.longitude,
        lastLocationUpdate: p.lastLocationUpdate === null ? undefined : p.lastLocationUpdate
      }))
    };
  }
  
  // Service timing methods
  async startServiceTimer(bookingId: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    // Set the service start exactly once; retries keep the original time.
    const startTime = booking.startTime || new Date().toISOString();
    const estimatedCompletionTime = booking.estimatedCompletionTime
      || new Date(new Date(startTime).getTime() + (booking.serviceDuration || 60) * 60 * 1000).toISOString();
    const updatedBooking = {
      ...booking,
      startTime,
      estimatedCompletionTime,
      status: 'in_progress',
      currentStage: 'in_progress'
    };
    
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }
  
  async completeServiceTimer(bookingId: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    if (booking.status === 'completed' && booking.endTime) return booking;
    if (!booking.startTime) {
      throw new Error('Cannot complete service that has not been started');
    }
    
    // Complete exactly once: a retry keeps the original endTime and duration.
    const endTime = booking.endTime || new Date().toISOString();
    const startTime = new Date(booking.startTime);
    const endTimeDate = new Date(endTime);
    const serviceDuration = booking.endTime && booking.serviceDuration != null
      ? booking.serviceDuration
      : Math.round((endTimeDate.getTime() - startTime.getTime()) / (1000 * 60));
    
    // Get service details to calculate provider earnings
    const service = await this.getServiceById(booking.serviceId);
    const providerEarnings = providerPayoutCents(booking, resolveServiceSubtotalCents(booking, null, service));
    if (providerEarnings == null) throw new Error("Cannot finalize provider earnings: service subtotal is unavailable");
    
    const updatedBooking = {
      ...booking,
      status: 'completed',
      currentStage: 'completed',
      endTime,
      serviceDuration,
      providerEarnings
    };
    
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }
  
  // Rating methods
  async addBookingRating(bookingId: number, rating: number, comment?: string): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    // Update booking with rating and comment
    const updatedBooking = {
      ...booking,
      rating,
      ratingComment: comment || null
    };
    
    this.bookings.set(bookingId, updatedBooking);
    
    // Update provider rating (idempotent: handle re-rating)
    if (booking.providerId !== null) {
      const provider = await this.getUser(booking.providerId);
      if (provider) {
        const currentRatingCount = provider.ratingCount || 0;
        const currentRating = provider.rating || 5;

        let newRatingCount: number;
        let newRating: number;

        if (booking.rating !== null && booking.rating !== undefined) {
          // Booking already had a rating — replace it in the running average
          if (currentRatingCount <= 1) {
            newRatingCount = 1;
            newRating = rating;
          } else {
            newRatingCount = currentRatingCount;
            newRating = ((currentRating * currentRatingCount) - booking.rating + rating) / currentRatingCount;
          }
        } else {
          // New rating — increment count
          newRatingCount = currentRatingCount + 1;
          newRating = ((currentRating * currentRatingCount) + rating) / newRatingCount;
        }

        this.users.set(provider.id, {
          ...provider,
          rating: newRating,
          ratingCount: newRatingCount
        });
      }
    }
    
    return updatedBooking;
  }

  async updateBookingTip(bookingId: number, tipAmount: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) throw new Error('Booking not found');
    const updatedBooking = { ...booking, tipAmount, pendingTipSessionId: null, pendingTipCents: null };
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }

  async updatePendingTipReference(bookingId: number, sessionId: string, tipCents: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) throw new Error('Booking not found');
    const updatedBooking = { ...booking, pendingTipSessionId: sessionId, pendingTipCents: tipCents };
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }

  async getPricingConfig(): Promise<PricingConfig> {
    return this.pricingConfig;
  }

  async updatePricingConfig(config: Omit<PricingConfig, "id">): Promise<PricingConfig> {
    this.pricingConfig = { ...config, id: this.pricingConfig.id };
    // Sync service prices so customers see the updated prices immediately
    const categoryPriceMap: Record<string, number> = {
      basic: config.basic,
      interior: config.interior,
      standard: config.standard,
      premium: config.premium,
    };
    for (const [id, service] of Array.from(this.services.entries())) {
      if (service.category in categoryPriceMap) {
        this.services.set(id, { ...service, price: categoryPriceMap[service.category] });
      }
    }
    return this.pricingConfig;
  }
  
  // Service methods
  async getServices(): Promise<Service[]> {
    return Array.from(this.services.values());
  }
  
  async getServiceById(id: number): Promise<Service | undefined> {
    return this.services.get(id);
  }
  
  async createService(service: InsertService): Promise<Service> {
    const id = this.currentServiceId++;
    const newService: Service = {
      ...service,
      id
    };
    this.services.set(id, newService);
    return newService;
  }
  
  // Time slot methods
  async getTimeSlots(): Promise<TimeSlot[]> {
    return Array.from(this.timeSlots.values());
  }
  
  async getTimeSlotById(id: number): Promise<TimeSlot | undefined> {
    return this.timeSlots.get(id);
  }
  
  async getAvailableTimeSlots(date?: string): Promise<TimeSlot[]> {
    let slots = Array.from(this.timeSlots.values()).filter(slot => slot.isPublished && slot.isAvailable && slot.currentBookings < slot.maxBookings);
    
    if (date) {
      slots = slots.filter(slot => slot.date === date);
    }
    
    // Sort by date and then by start time
    return slots.sort((a, b) => {
      if (a.date !== b.date) {
        return a.date.localeCompare(b.date);
      }
      return a.startTime.localeCompare(b.startTime);
    });
  }
  
  async createTimeSlot(timeSlot: InsertTimeSlot): Promise<TimeSlot> {
    const id = this.currentTimeSlotId++;
    const newTimeSlot: TimeSlot = {
      ...timeSlot,
      id,
      isAvailable: timeSlot.isAvailable ?? true,
      maxBookings: timeSlot.maxBookings ?? 3,
      currentBookings: timeSlot.currentBookings ?? 0,
      isPublished: timeSlot.isPublished ?? false,
    };
    this.timeSlots.set(id, newTimeSlot);
    return newTimeSlot;
  }
  
  async updateTimeSlot(id: number, updates: Partial<TimeSlot>): Promise<TimeSlot> {
    const timeSlot = await this.getTimeSlotById(id);
    if (!timeSlot) {
      throw new Error('Time slot not found');
    }
    
    const updatedTimeSlot = {
      ...timeSlot,
      ...updates
    };
    
    this.timeSlots.set(id, updatedTimeSlot);
    return updatedTimeSlot;
  }

  // Vehicle methods
  async getUserVehicles(userId: number): Promise<Vehicle[]> {
    return Array.from(this.vehicles.values()).filter(
      (vehicle) => vehicle.userId === userId
    );
  }

  async getVehicleById(id: number): Promise<Vehicle | undefined> {
    return this.vehicles.get(id);
  }

  async createVehicle(vehicle: InsertVehicle): Promise<Vehicle> {
    const id = this.currentVehicleId++;
    const newVehicle: Vehicle = {
      ...vehicle,
      id,
      color: vehicle.color || null,
      bodyStyle: vehicle.bodyStyle ?? null,
      licensePlate: vehicle.licensePlate || null,
      notes: vehicle.notes || null
    };
    this.vehicles.set(id, newVehicle);
    return newVehicle;
  }

  private carForChange(id: number, owner: number) {
    const vehicle = this.vehicles.get(id);
    if (!vehicle || vehicle.userId !== owner) throw new NativeContractError(404, "VEHICLE_NOT_FOUND", "Vehicle not found.");
    const linked = [...this.bookings.values()].filter(b => b.vehicleId === id && b.userId === owner);
    checkCarIsIdle(linked);
    for (const booking of linked) booking.vehicleSummary ??= vehicleSummary(vehicle);
    return vehicle;
  }

  async updateVehicle(id: number, updates: Partial<Vehicle>, owner: number): Promise<Vehicle> {
    const updated = { ...this.carForChange(id, owner), ...updates, id, userId: owner };
    this.vehicles.set(id, updated);
    return updated;
  }

  async deleteVehicle(id: number, owner: number): Promise<boolean> {
    this.carForChange(id, owner);
    return this.vehicles.delete(id);
  }

  async getSavedAddresses(userId: number): Promise<SavedAddress[]> {
    return Array.from(this.savedAddressesMap.values()).filter((a) => a.userId === userId);
  }

  async createSavedAddress(data: { userId: number; label: string; address: string; isDefault: boolean } & AddressChanges): Promise<SavedAddress> {
    if (![...this.savedAddressesMap.values()].some(a => a.userId === data.userId)) data = { ...data, isDefault: true };
    if (data.isDefault) {
      for (const [k, v] of this.savedAddressesMap.entries()) {
        if (v.userId === data.userId && v.isDefault) {
          this.savedAddressesMap.set(k, { ...v, isDefault: false });
        }
      }
    }
    const id = this.currentSavedAddressId++;
    const addr: SavedAddress = { id, ...data, latitude: data.latitude ?? null, longitude: data.longitude ?? null };
    this.savedAddressesMap.set(id, addr);
    return addr;
  }

  async updateSavedAddress(id: number, updates: AddressChanges, owner: number): Promise<SavedAddress> {
    const existing = this.savedAddressesMap.get(id);
    if (!existing || existing.userId !== owner) throw new NativeContractError(404, 'ADDRESS_NOT_FOUND', 'Address not found.');
    if (updates.isDefault) {
      for (const [k, v] of this.savedAddressesMap.entries()) {
        if (v.userId === existing.userId && v.isDefault && k !== id) {
          this.savedAddressesMap.set(k, { ...v, isDefault: false });
        }
      }
    }
    const updated = { ...existing, ...updates };
    this.savedAddressesMap.set(id, updated);
    return updated;
  }

  async deleteSavedAddress(id: number, owner: number): Promise<boolean> {
    const existing = this.savedAddressesMap.get(id);
    if (existing?.userId !== owner) return false;
    this.savedAddressesMap.delete(id);
    const next = [...this.savedAddressesMap.values()].find(a => a.userId === owner);
    if (existing.isDefault && next) this.savedAddressesMap.set(next.id, { ...next, isDefault: true });
    return true;
  }

  // Booking assignment system methods
  async getNearbyProviders(latitude: number | null, longitude: number | null, radius: number): Promise<User[]> {
    // Get all providers
    const providers = await this.getProviders().then(providers => 
      providers.filter(p => p.currentStatus === 'online')
    );
    
    // If latitude or longitude is null, return empty array
    if (latitude === null || longitude === null) {
      return [];
    }
    
    // Calculate distance and filter by radius (in kilometers)
    return providers.filter(provider => {
      if (!provider.latitude || !provider.longitude) return false;
      
      // Simple distance calculation using Haversine formula
      const R = 6371; // Earth radius in km
      const dLat = this.deg2rad(provider.latitude - latitude);
      const dLon = this.deg2rad(provider.longitude - longitude);
      const a = 
        Math.sin(dLat/2) * Math.sin(dLat/2) +
        Math.cos(this.deg2rad(latitude)) * Math.cos(this.deg2rad(provider.latitude)) * 
        Math.sin(dLon/2) * Math.sin(dLon/2); 
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a)); 
      const distance = R * c;
      
      return distance <= radius;
    });
  }
  
  private deg2rad(deg: number): number {
    return deg * (Math.PI/180);
  }
  
  async assignBookingToProvider(bookingId: number, providerId: number, options?: { acceptedByProvider?: boolean; notifyProvider?: boolean; marketplace?: boolean }): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    // Atomic guard: reject if already claimed by another provider
    if (booking.status !== 'pending' || booking.providerId != null) {
      throw new Error('Job is no longer available');
    }
    
    const provider = await this.getUser(providerId);
    if (!provider || !provider.isProvider) {
      throw new Error('Provider not found');
    }
    
    const now = new Date();
    const expiryTime = new Date(now.getTime() + 5 * 60000);
    
    const updatedBooking = {
      ...booking,
      providerId,
      status: 'assigned',
      currentStage: 'assigned',
      assignedAt: now.toISOString(),
      // Only a provider's own accept action records acceptance (set-once).
      acceptedAt: options?.acceptedByProvider ? (booking.acceptedAt || now.toISOString()) : booking.acceptedAt,
      assignmentExpiry: expiryTime.toISOString()
    };
    
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }
  
  async acceptBooking(bookingId: number, providerId: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    if (booking.providerId !== providerId) {
      throw new Error('Booking not assigned to this provider');
    }
    
    if (booking.status !== 'assigned') {
      throw new Error('Booking is not in assigned state');
    }
    
    const now = new Date();
    const updatedBooking = {
      ...booking,
      status: 'confirmed',
      acceptedAt: now.toISOString()
    };
    
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }
  
  async rejectBooking(bookingId: number, providerId: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) throw new Error('Booking not found');

    const previousProviders = Array.isArray(booking.previousProviders)
      ? [...(booking.previousProviders as number[])]
      : [];
    if (!previousProviders.includes(providerId)) previousProviders.push(providerId);

    const isAssigned = booking.providerId === providerId;
    const updatedBooking = {
      ...booking,
      ...(isAssigned ? { providerId: null, status: 'pending' } : {}),
      rejectedAt: new Date().toISOString(),
      previousProviders,
    };
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }

  async getPassedJobs(): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      b => b.rejectedAt && b.status === 'pending'
    );
  }
  
  // Fix the parameter nullable issue with this helper method
  private ensureNumber(value: number | null | undefined): number {
    // Default to 0 if null or undefined
    return value ?? 0;
  }
  
  async findBookingAssignment(providerId: number): Promise<Booking | undefined> {
    // Find the most recent booking assigned to this provider
    const assignments = Array.from(this.bookings.values()).filter(
      (booking) => 
        booking.providerId === providerId && 
        booking.status === 'assigned' &&
        booking.assignmentExpiry && 
        new Date(booking.assignmentExpiry) > new Date()
    );
    
    // Sort by assignment time, newest first
    assignments.sort((a, b) => {
      const dateA = a.assignedAt ? new Date(a.assignedAt).getTime() : 0;
      const dateB = b.assignedAt ? new Date(b.assignedAt).getTime() : 0;
      return dateB - dateA;
    });
    
    return assignments.length > 0 ? assignments[0] : undefined;
  }
  
  async getBookingsByTimeframe(providerId: number, timeframe: 'day' | 'week' | 'month'): Promise<Booking[]> {
    const allBookings = Array.from(this.bookings.values()).filter(
      (booking) => booking.providerId === providerId
    );
    
    const now = new Date();
    const today = now.toISOString().split('T')[0];
    
    if (timeframe === 'day') {
      return allBookings.filter(booking => booking.date === today);
    }
    
    if (timeframe === 'week') {
      const weekAgo = new Date(now);
      weekAgo.setDate(now.getDate() - 7);
      
      return allBookings.filter(booking => {
        if (!booking.date) return false;
        const bookingDate = new Date(booking.date);
        return bookingDate >= weekAgo && bookingDate <= now;
      });
    }
    
    if (timeframe === 'month') {
      const monthAgo = new Date(now);
      monthAgo.setMonth(now.getMonth() - 1);
      
      return allBookings.filter(booking => {
        if (!booking.date) return false;
        const bookingDate = new Date(booking.date);
        return bookingDate >= monthAgo && bookingDate <= now;
      });
    }
    
    return allBookings;
  }
  
  async getUnassignedBookings(): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      (booking) => 
        booking.status === 'confirmed' &&
        booking.isPaid === true &&
        (!booking.providerId)

    );
  }

  async getAdminDispatchBookings(includeHistory?: boolean): Promise<Booking[]> {
    const activeStatuses = new Set(["confirmed", "assigned", "on_the_way", "arrived", "in_progress"]);
    return Array.from(this.bookings.values()).filter(
      booking => (booking.isPaid === true && activeStatuses.has(booking.status)) || Boolean(includeHistory && (booking.status === "cancelled" || (booking.isPaid && booking.status === "completed"))),
    );
  }
  
  // Payment methods
  async claimPaidTransition(bookingId: number): Promise<boolean> {
    const booking = await this.getBookingById(bookingId);
    if (!booking || booking.isPaid) return false;
    this.bookings.set(bookingId, { ...booking, isPaid: true });
    return true;
  }

  async updateBookingPaymentInfo(
    bookingId: number, 
    paymentInfo: {
      paymentStatus?: string;
      paymentId?: string;
      paymentDate?: string;
      paymentUrl?: string;
      stripeSessionId?: string;
      isPaid?: boolean;
      paymentMethod?: string;
    }
  ): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) {
      throw new Error('Booking not found');
    }
    
    const updatedBooking = {
      ...booking,
      paymentStatus: paymentInfo.paymentStatus || booking.paymentStatus || 'pending',
      paymentId: paymentInfo.paymentId || booking.paymentId || null,
      paymentDate: paymentInfo.paymentDate || booking.paymentDate || null,
      paymentUrl: paymentInfo.paymentUrl || booking.paymentUrl || null,
      stripeSessionId: paymentInfo.stripeSessionId || booking.stripeSessionId || null,
      isPaid: paymentInfo.isPaid !== undefined ? paymentInfo.isPaid : booking.isPaid || false,
      paymentMethod: paymentInfo.paymentMethod || booking.paymentMethod || null,
    };
    
    this.bookings.set(bookingId, updatedBooking);
    return updatedBooking;
  }
  
  async getPendingPaymentBookings(): Promise<Booking[]> {
    return Array.from(this.bookings.values()).filter(
      booking => booking.paymentStatus === 'pending' || booking.paymentStatus === 'processing'
    );
  }

  async generateRebookingSuggestions(
    userId: number,
    userBookings: Booking[],
    services: Service[],
    timeSlots: TimeSlot[]
  ): Promise<any[]> {
    const completedBookings = userBookings
      .filter(booking => booking.status === 'completed')
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    if (completedBookings.length === 0) return [];

    const suggestions: any[] = [];

    // Analyze the most recent booking for immediate rebooking
    const mostRecent = completedBookings[0];
    const recentService = services.find(s => s.id === mostRecent.serviceId);
    
    if (recentService) {
      // Calculate suggested date based on service type and frequency
      const daysSinceLastService = Math.floor(
        (Date.now() - new Date(mostRecent.timestamp).getTime()) / (1000 * 60 * 60 * 24)
      );

      let suggestedDaysFromNow = 0;
      let reason = "";
      let confidence = 80;

      // Intelligent scheduling based on service type
      if (recentService.category === 'basic') {
        if (daysSinceLastService >= 14) {
          suggestedDaysFromNow = 1;
          reason = "Your car is due for a refresh";
          confidence = 90;
        } else if (daysSinceLastService >= 7) {
          suggestedDaysFromNow = 3;
          reason = "Maintain that fresh look";
          confidence = 75;
        }
      } else if (recentService.category === 'interior') {
        if (daysSinceLastService >= 30) {
          suggestedDaysFromNow = 1;
          reason = "Time to reset your interior";
          confidence = 90;
        } else if (daysSinceLastService >= 21) {
          suggestedDaysFromNow = 7;
          reason = "Keep your cabin feeling new";
          confidence = 75;
        }
      } else if (recentService.category === 'standard') {
        if (daysSinceLastService >= 21) {
          suggestedDaysFromNow = 1;
          reason = "Time for your regular detail";
          confidence = 95;
        } else if (daysSinceLastService >= 14) {
          suggestedDaysFromNow = 7;
          reason = "Keep your vehicle pristine";
          confidence = 80;
        }
      } else if (recentService.category === 'premium') {
        if (daysSinceLastService >= 45) {
          suggestedDaysFromNow = 1;
          reason = "Premium care is overdue";
          confidence = 95;
        } else if (daysSinceLastService >= 30) {
          suggestedDaysFromNow = 7;
          reason = "Maintain premium condition";
          confidence = 85;
        }
      }

      if (suggestedDaysFromNow > 0) {
        // Find preferred time based on history
        const preferredTimes = completedBookings
          .map(b => b.time)
          .filter(Boolean)
          .reduce((acc: {[key: string]: number}, time) => {
            if (time) {
              acc[time] = (acc[time] || 0) + 1;
            }
            return acc;
          }, {});

        const mostPreferredTime = Object.entries(preferredTimes)
          .sort(([,a], [,b]) => b - a)[0]?.[0] || "09:00";

        const suggestedDate = new Date();
        suggestedDate.setDate(suggestedDate.getDate() + suggestedDaysFromNow);
        
        // Find the best available time slot
        const availableSlots = timeSlots.filter(slot => 
          slot.date === suggestedDate.toISOString().split('T')[0] &&
          slot.isAvailable &&
          slot.currentBookings < slot.maxBookings
        );

        const preferredSlot = availableSlots.find(slot => 
          slot.startTime === mostPreferredTime
        ) || availableSlots[0];

        if (preferredSlot) {
          suggestions.push({
            booking: mostRecent,
            service: recentService,
            suggestedDate: suggestedDate.toISOString().split('T')[0],
            suggestedTime: preferredSlot.startTime,
            confidence,
            reason,
            timeSlot: preferredSlot
          });
        }
      }
    }

    // Analyze service upgrade opportunities
    const serviceFrequency = completedBookings.reduce((acc: {[key: string]: number}, booking) => {
      const service = services.find(s => s.id === booking.serviceId);
      if (service) {
        acc[service.category] = (acc[service.category] || 0) + 1;
      }
      return acc;
    }, {});

    // Suggest upgrade if customer frequently books basic services
    if (serviceFrequency.basic >= 3 && !serviceFrequency.standard) {
      const standardService = services.find(s => s.category === 'standard');
      if (standardService) {
        const nextWeek = new Date();
        nextWeek.setDate(nextWeek.getDate() + 7);
        
        const availableSlots = timeSlots.filter(slot => 
          slot.date === nextWeek.toISOString().split('T')[0] &&
          slot.isAvailable &&
          slot.currentBookings < slot.maxBookings
        );

        if (availableSlots.length > 0) {
          suggestions.push({
            booking: mostRecent,
            service: standardService,
            suggestedDate: nextWeek.toISOString().split('T')[0],
            suggestedTime: availableSlots[0].startTime,
            confidence: 70,
            reason: "Ready for an upgrade? Try our premium service",
            timeSlot: availableSlots[0]
          });
        }
      }
    }

    return suggestions.slice(0, 2); // Return top 2 suggestions
  }

  // GPS Tracking methods for MemStorage (simplified implementation)
  async updateProviderLocationForBooking(bookingId: number, latitude: number, longitude: number): Promise<Booking> {
    throw new Error("GPS tracking not implemented in MemStorage");
  }
  async getActiveTrackingBookings(userId: number): Promise<Booking[]> {
    return [];
  }
  async enableTrackingForBooking(bookingId: number): Promise<Booking> {
    throw new Error("GPS tracking not implemented in MemStorage");
  }
  async getTrackingInfo(bookingId: number): Promise<any> {
    return null;
  }

  async markOnTheWay(bookingId: number): Promise<Booking> {
    const booking = await this.getBookingById(bookingId);
    if (!booking) throw new Error("Booking not found");
    if (booking.status === "on_the_way") return booking;
    if (!booking.providerId || !["assigned", "confirmed"].includes(booking.status)) {
      throw new Error("Booking is not ready to be marked on the way");
    }
    const updated: Booking = {
      ...booking,
      status: "on_the_way",
      currentStage: "on_the_way",
    };
    this.bookings.set(bookingId, updated);
    return updated;
  }

  async markArrived(bookingId: number, _legacyDuration?: number): Promise<Booking> {
    throw new Error("markArrived not implemented in MemStorage");
  }

  async updateTimeAdjustments(bookingId: number, adjustments: any[], providerNotes?: string): Promise<Booking> {
    throw new Error("updateTimeAdjustments not implemented in MemStorage");
  }

  async updateBookingStage(bookingId: number, stage: string): Promise<Booking> {
    throw new Error("updateBookingStage not implemented in MemStorage");
  }

  // Clerk-Stripe mapping methods for MemStorage (not implemented)
  async getClerkStripeMapping(clerkUserId: string): Promise<ClerkStripeMapping | undefined> {
    throw new Error("Clerk-Stripe mapping not implemented in MemStorage");
  }
  async createClerkStripeMapping(mapping: InsertClerkStripeMapping): Promise<ClerkStripeMapping> {
    throw new Error("Clerk-Stripe mapping not implemented in MemStorage");
  }
  async upsertClerkStripeMapping(_clerkUserId: string, _stripeCustomerId: string): Promise<void> {
    throw new Error("upsertClerkStripeMapping not implemented in MemStorage");
  }
  async deleteClerkStripeMapping(_clerkUserId: string): Promise<void> {
    throw new Error("deleteClerkStripeMapping not implemented in MemStorage");
  }

  // Booking photo methods for MemStorage (not implemented)
  async addBookingPhoto(bookingId: number, photoType: string, dataUrl: string, caption?: string): Promise<BookingPhoto> {
    throw new Error("addBookingPhoto not implemented in MemStorage");
  }
  async getBookingPhotos(bookingId: number): Promise<BookingPhoto[]> {
    throw new Error("getBookingPhotos not implemented in MemStorage");
  }
  async deleteBookingPhoto(photoId: number): Promise<void> {
    throw new Error("deleteBookingPhoto not implemented in MemStorage");
  }

  async getUserByReferralCode(code: string): Promise<User | undefined> { throw new Error("Not implemented in MemStorage"); }
  async ensureReferralCode(_userId: number): Promise<string> { throw new Error("Not implemented in MemStorage"); }
  async applyReferralCode(newUserId: number, code: string): Promise<Referral> { throw new Error("Not implemented in MemStorage"); }
  async getReferralInfo(userId: number): Promise<ReferralSummary> { throw new Error("Not implemented in MemStorage"); }
  async consumeFreeWashCredit(userId: number): Promise<boolean> { throw new Error("Not implemented in MemStorage"); }
  async awardReferralForCompletedBooking(bookingId: number): Promise<boolean> { throw new Error("Not implemented in MemStorage"); }
  async createContactMessage(message: InsertContactMessage): Promise<ContactMessage> {
    throw new Error("createContactMessage not implemented in MemStorage");
  }
  async getContactMessages(): Promise<ContactMessage[]> {
    throw new Error("getContactMessages not implemented in MemStorage");
  }
  async resolveContactMessage(id: number): Promise<ContactMessage> {
    throw new Error("resolveContactMessage not implemented in MemStorage");
  }

  async reopenContactMessage(id: number): Promise<ContactMessage> {
    throw new Error("reopenContactMessage not implemented in MemStorage");
  }
}



export class DatabaseStorage implements IStorage {
  sessionStore: session.Store;

  constructor() {
    if (process.env.SESSION_STORE === "postgres") {
      const PgStore = connectPgSimple(session);
      this.sessionStore = new PgStore({ pool, tableName: "session", createTableIfMissing: false });
    } else {
      this.sessionStore = new MemoryStore({ checkPeriod: 86400000 });
    }
  }

  async getUser(id: number): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user || undefined;
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.username, username));
    return user || undefined;
  }

  async getAllUsers(): Promise<User[]> {
    return await db.select().from(users);
  }

  async createUser(insertUser: InsertUser): Promise<User> {
    const passwordToStore = insertUser.password.includes('.')
      ? insertUser.password
      : await hashPassword(insertUser.password);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const [user] = await db
          .insert(users)
          .values({ ...insertUser, password: passwordToStore, referralCode: generateReferralCode() })
          .returning();
        return user;
      } catch (error: any) {
        if (!violatesUniqueConstraint(error, 'users_referral_code_unique') || attempt === 4) throw error;
      }
    }
    throw new Error('Unable to generate a unique referral code.');
  }

  async updateUserProfile(id: number, updates: Partial<Pick<User, 'name' | 'email' | 'phone' | 'address' | 'description' | 'profileImage'>>): Promise<User> {
    const [user] = await db
      .update(users)
      .set(updates)
      .where(eq(users.id, id))
      .returning();
    return user;
  }

  async updateUser(id: number, updates: Partial<Pick<User, 'isProvider' | 'isAdmin'>>): Promise<User> {
    const [user] = await db.update(users).set(updates).where(eq(users.id, id)).returning();
    return user;
  }

  async updateUserStripeCustomerId(id: number, stripeCustomerId: string | null): Promise<void> {
    await db.update(users).set({ stripeCustomerId }).where(eq(users.id, id));
  }

  async deleteUser(id: number): Promise<void> {
    await db.delete(users).where(eq(users.id, id));
  }

  async updateProviderLocation(userId: number, latitude: number, longitude: number, at = new Date().toISOString()): Promise<void> {
    await db.update(users).set({latitude, longitude, lastLocationUpdate: at})
      .where(and(eq(users.id,userId), or(isNull(users.lastLocationUpdate), lt(users.lastLocationUpdate,at))));
  }

  async updateProviderStatus(userId: number, status: string): Promise<User> {
    const [user] = await db
      .update(users)
      .set({ currentStatus: status })
      .where(eq(users.id, userId))
      .returning();
    return user;
  }

  async getProviders(): Promise<User[]> {
    return await db.select().from(users).where(eq(users.isProvider, true));
  }

  async createBooking(booking: InsertBooking, window?: BookingWindow): Promise<Booking> {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let ref = 'DAPR-';
    for (let i = 0; i < 6; i++) ref += chars[Math.floor(Math.random() * chars.length)];
    return await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${booking.userId})`);
      let summary: string | null = null;
      if (booking.vehicleId != null) {
        const [car] = await tx.select().from(vehicles).where(and(eq(vehicles.userId, booking.userId), eq(vehicles.id, booking.vehicleId)));
        if (!car) throw new NativeContractError(403, "VEHICLE_ACCESS_DENIED", "Choose a saved vehicle.");
        summary = vehicleSummary(car);
      }
      if (window) {
        await tx.execute(scheduledCapacityLock);
        const [reserved] = await tx.update(timeSlots).set({ currentBookings: sql`${timeSlots.currentBookings} + 1` })
          .where(and(eq(timeSlots.id, window.id), eq(timeSlots.date, window.date), eq(timeSlots.isAvailable, true),
            lt(timeSlots.currentBookings, timeSlots.maxBookings),
            scheduledProviderCapacity(serviceZip(booking.serviceLocation), window.duration, booking.vehicleId ?? null, "standard")))
          .returning({ id: timeSlots.id });
        if (!reserved) throw new NativeContractError(409, "TIME_SLOT_UNAVAILABLE", "The selected time slot is no longer available.");
      }
      const [availableReferral] = await tx
        .select()
        .from(referrals)
        .where(and(
          eq(referrals.referredUserId, booking.userId),
          eq(referrals.discountStatus, 'available')
        ))
        .limit(1);

      const [priorPaidBooking] = await tx
        .select({ id: bookings.id })
        .from(bookings)
        .where(and(eq(bookings.userId, booking.userId), eq(bookings.isPaid, true)))
        .limit(1);

      const eligibleReferral = priorPaidBooking ? undefined : availableReferral;

      const discountCents = eligibleReferral ? REFERRAL_DISCOUNT_CENTS : 0;
      const originalTotal = booking.totalPrice ?? 0;
      const discountedTotal = Math.max(
        0,
        originalTotal - (eligibleReferral ? REFERRAL_DISCOUNT_BOOKING_DOLLARS : 0),
      );
      const [newBooking] = await tx
        .insert(bookings)
        .values({
          ...booking,
          bookingRef: ref,
          vehicleSummary: summary,
          ...(window ? {slotReservedAt: new Date().toISOString()} : {}),
          totalPrice: discountedTotal,
          referralDiscountCents: discountCents,
        } as any)
        .returning();

      if (eligibleReferral) {
        const [claimed] = await tx
          .update(referrals)
          .set({
            discountStatus: 'applied',
            relatedBookingId: newBooking.id,
          })
          .where(and(
            eq(referrals.id, eligibleReferral.id),
            eq(referrals.discountStatus, 'available')
          ))
          .returning();
        if (!claimed) throw new Error('Referral discount was claimed concurrently. Please retry.');
      }

      return newBooking;
    });
  }

  async getUserBookings(userId: number): Promise<Booking[]> {
    return await db.select().from(bookings).where(eq(bookings.userId, userId));
  }

  async findRecentUnpaidBooking(userId: number, serviceId: number): Promise<Booking | undefined> {
    const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const [booking] = await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.userId, userId),
          eq(bookings.serviceId, serviceId),
          eq(bookings.isPaid, false),
          eq(bookings.status, 'pending'),
          gt(bookings.timestamp, cutoff)
        )
      )
      .orderBy(desc(bookings.id))
      .limit(1);
    return booking || undefined;
  }

  async getActiveBookings(providerId: number): Promise<Booking[]> {
    return await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, providerId),
          inArray(bookings.status, ['assigned', 'confirmed', 'on_the_way', 'arrived', 'in_progress'])
        )
      );
  }

  async getProviderBookings(providerId: number): Promise<Booking[]> {
    return await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, providerId),
          eq(bookings.isPaid, true)
        )
      )
      .orderBy(desc(bookings.id));
  }

  async getBookingById(id: number): Promise<Booking | undefined> {
    const [booking] = await db.select().from(bookings).where(eq(bookings.id, id));
    return booking || undefined;
  }

  async updateBookingStatus(id: number, status: string, stage?: string): Promise<Booking> {
    if (status === "cancelled") return (await cancelBooking(id, {admin: true})).booking;
    const updates: any = { status };
    if (stage) {
      updates.currentStage = stage;
    } else if (status === "arrived" || status === "in_progress" || status === "completed") {
      // Keep the visible progress stage in sync with lifecycle statuses so it
      // never lags behind (e.g. stuck at "arrived" after start/complete).
      updates.currentStage = status;
    }
    if (status === "arrived") {
      // Record arrival exactly once; idempotent retries keep the original time.
      updates.arrivalTime = sql`COALESCE(${bookings.arrivalTime}, ${new Date().toISOString()})`;
    }

    return db.transaction(async tx => {
      const [before] = await tx.select().from(bookings).where(eq(bookings.id, id)).limit(1).for("update");
      if (!before) throw new Error("Booking not found");
      if (before.status === "cancelled") throw new NativeContractError(409, "BOOKING_CANCELLED", "This booking was cancelled.");
      if (status === "completed") {
        if (before.status === "completed") return before;
        updates.endTime = before.endTime || new Date().toISOString();
        updates.serviceDuration = before.startTime ? (before.endTime && before.serviceDuration != null ? before.serviceDuration : Math.floor((new Date(updates.endTime).getTime() - new Date(before.startTime).getTime()) / 60_000)) : before.serviceDuration;
        updates.providerEarnings = await earningsForCompletedBooking(before, tx);
      }
      const [booking] = await tx.update(bookings).set(updates).where(eq(bookings.id, id)).returning();
      return booking;
    });
  }

  async getPricingConfig(): Promise<PricingConfig> {
    const [config] = await db.select().from(pricingConfig).orderBy(desc(pricingConfig.id)).limit(1);
    if (!config) {
      const [newConfig] = await db
        .insert(pricingConfig)
        .values({ basic: 39, interior: 89, standard: 149, premium: 299, updatedAt: new Date().toISOString() })
        .returning();
      return newConfig;
    }
    if (config.interior == null) {
      // Backfill interior on existing row rather than inserting a duplicate
      const [updated] = await db
        .update(pricingConfig)
        .set({ interior: 89, updatedAt: new Date().toISOString() })
        .where(eq(pricingConfig.id, config.id))
        .returning();
      return updated;
    }
    return config;
  }

  async updatePricingConfig(config: Omit<PricingConfig, "id">): Promise<PricingConfig> {
    const [updatedConfig] = await db
      .insert(pricingConfig)
      .values(config)
      .returning();
    // Sync service prices so customers see the updated prices immediately
    const categoryPriceMap: Record<string, number> = {
      basic: config.basic,
      interior: config.interior,
      standard: config.standard,
      premium: config.premium,
    };
    for (const [category, price] of Object.entries(categoryPriceMap)) {
      await db
        .update(services)
        .set({ price })
        .where(eq(services.category, category));
    }
    return updatedConfig;
  }

  async getServices(): Promise<Service[]> {
    return await db.select().from(services).orderBy(asc(services.id));
  }

  async getServiceById(id: number): Promise<Service | undefined> {
    const [service] = await db.select().from(services).where(eq(services.id, id));
    return service || undefined;
  }

  async createService(service: InsertService): Promise<Service> {
    const [newService] = await db
      .insert(services)
      .values(service)
      .returning();
    return newService;
  }

  async getTimeSlots(): Promise<TimeSlot[]> {
    return await db.select().from(timeSlots);
  }

  async getTimeSlotById(id: number): Promise<TimeSlot | undefined> {
    const [timeSlot] = await db.select().from(timeSlots).where(eq(timeSlots.id, id));
    return timeSlot || undefined;
  }

  async getAvailableTimeSlots(date?: string): Promise<TimeSlot[]> {
    if (date) {
      return await db.select().from(timeSlots).where(
        and(
          eq(timeSlots.isPublished, true),
          eq(timeSlots.isAvailable, true),
          eq(timeSlots.date, date),
          lt(timeSlots.currentBookings, timeSlots.maxBookings)
        )
      );
    }
    
    return await db.select().from(timeSlots).where(
      and(
        eq(timeSlots.isPublished, true),
        eq(timeSlots.isAvailable, true),
        lt(timeSlots.currentBookings, timeSlots.maxBookings)
      )
    );
  }

  private async generateTimeSlotsForDate(dateString: string): Promise<void> {
    // Generate time slots from 8 AM to 4 PM for the given date
    for (let hour = 8; hour <= 15; hour++) {
      const startHour = hour.toString().padStart(2, '0');
      const endHour = (hour + 1).toString().padStart(2, '0');
      
      await this.createTimeSlot({
        date: dateString,
        startTime: `${startHour}:00`,
        endTime: `${endHour}:00`,
        isAvailable: true,
        maxBookings: 3,
        currentBookings: 0
      });
    }
  }

  async createTimeSlot(timeSlot: InsertTimeSlot): Promise<TimeSlot> {
    const [newTimeSlot] = await db
      .insert(timeSlots)
      .values(timeSlot)
      .returning();
    return newTimeSlot;
  }

  async updateTimeSlot(id: number, updates: Partial<TimeSlot>): Promise<TimeSlot> {
    const [timeSlot] = await db
      .update(timeSlots)
      .set(updates)
      .where(eq(timeSlots.id, id))
      .returning();
    return timeSlot;
  }

  async getUserVehicles(userId: number): Promise<Vehicle[]> {
    return await db.select().from(vehicles).where(eq(vehicles.userId, userId));
  }

  async getVehicleById(id: number): Promise<Vehicle | undefined> {
    const [vehicle] = await db.select().from(vehicles).where(eq(vehicles.id, id));
    return vehicle || undefined;
  }

  async createVehicle(vehicle: InsertVehicle): Promise<Vehicle> {
    const [newVehicle] = await db
      .insert(vehicles)
      .values(vehicle)
      .returning();
    return newVehicle;
  }

  // Use the same per-customer transaction lock as native booking creation.
  private changeVehicle(id: number, owner: number, updates?: Partial<Vehicle>): Promise<Vehicle> {
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${owner})`);
      const owned = and(eq(vehicles.id, id), eq(vehicles.userId, owner));
      const [existing] = await tx.select().from(vehicles).where(owned).for("update");
      if (!existing) throw new NativeContractError(404, "VEHICLE_NOT_FOUND", "Vehicle not found.");
      const linked = and(eq(bookings.userId, owner), eq(bookings.vehicleId, id));
      checkCarIsIdle(await tx.select({status: bookings.status, paymentStatus: bookings.paymentStatus})
        .from(bookings).where(linked).for("update"));
      // Keep the original identity of legacy visits before changing the vehicle.
      await tx.update(bookings).set({ vehicleSummary: vehicleSummary(existing) })
        .where(and(linked, isNull(bookings.vehicleSummary)));
      if (!updates) {
        await tx.delete(vehicles).where(owned);
        return existing;
      }
      const [saved] = await tx.update(vehicles).set({ ...updates, userId: owner, id }).where(owned).returning();
      return saved;
    });
  }

  async updateVehicle(id: number, updates: Partial<Vehicle>, owner: number): Promise<Vehicle> {
    return this.changeVehicle(id, owner, updates);
  }

  async deleteVehicle(id: number, owner: number): Promise<boolean> {
    await this.changeVehicle(id, owner);
    return true;
  }

  async getSavedAddresses(userId: number): Promise<SavedAddress[]> {
    return db.select().from(savedAddresses).where(eq(savedAddresses.userId, userId)).orderBy(asc(savedAddresses.id));
  }

  async createSavedAddress(data: { userId: number; label: string; address: string; isDefault: boolean } & AddressChanges): Promise<SavedAddress> {
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${data.userId})`);
      const owned = eq(savedAddresses.userId, data.userId);
      const [first] = await tx.select({id: savedAddresses.id}).from(savedAddresses).where(owned).limit(1);
      if (data.isDefault) await tx.update(savedAddresses).set({ isDefault: false }).where(owned);
      const [addr] = await tx.insert(savedAddresses).values({...data, isDefault: data.isDefault || !first}).returning();
      return addr;
    });
  }

  async updateSavedAddress(id: number, updates: AddressChanges, owner: number): Promise<SavedAddress> {
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${owner})`);
      const owned = eq(savedAddresses.userId, owner);
      if (updates.isDefault) await tx.update(savedAddresses).set({ isDefault: false }).where(owned);
      const [saved] = await tx.update(savedAddresses).set(updates).where(and(owned, eq(savedAddresses.id, id))).returning();
      if (!saved) throw new NativeContractError(404, "ADDRESS_NOT_FOUND", "Address not found.");
      return saved;
    });
  }

  async deleteSavedAddress(id: number, owner: number): Promise<boolean> {
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${owner})`);
      const owned = eq(savedAddresses.userId, owner);
      const [deleted] = await tx.delete(savedAddresses).where(and(owned, eq(savedAddresses.id, id))).returning();
      if (!deleted) return false;
      if (deleted.isDefault) {
        const [next] = await tx.select().from(savedAddresses).where(owned).orderBy(asc(savedAddresses.id)).limit(1);
        if (next) await tx.update(savedAddresses).set({isDefault: true}).where(eq(savedAddresses.id, next.id));
      }
      return true;
    });
  }

  async getNearbyProviders(latitude: number, longitude: number, radius: number): Promise<User[]> {
    // Using a simple distance calculation for PostgreSQL
    // For production, consider using PostGIS for more accurate geospatial queries
    const providers = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.isProvider, true),
          eq(users.currentStatus, 'online')
        )
      );

    return providers.filter(provider => {
      if (!provider.latitude || !provider.longitude) return false;
      const distance = this.calculateDistance(latitude, longitude, provider.latitude, provider.longitude);
      return distance <= radius;
    });
  }

  private calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 3959; // Radius of the earth in miles
    const dLat = this.deg2rad(lat2 - lat1);
    const dLon = this.deg2rad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(this.deg2rad(lat1)) * Math.cos(this.deg2rad(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    const d = R * c; // Distance in miles
    return d;
  }

  private deg2rad(deg: number): number {
    return deg * (Math.PI / 180);
  }

  async assignBookingToProvider(bookingId: number, providerId: number, options?: { acceptedByProvider?: boolean; notifyProvider?: boolean; marketplace?: boolean }): Promise<Booking> {
    return db.transaction(async tx => {
    if (options?.marketplace) {
      // Serialize competing claims and passes before re-checking the exact offer.
      const [candidate] = await tx.select().from(bookings).where(eq(bookings.id,bookingId)).for("update");
      if (!candidate || !routeOffer(candidate, await dispatchProvider(tx,providerId))) {
        throw new NativeContractError(409, "JOB_UNAVAILABLE", "Job is no longer available");
      }
    }
    // Atomic update: only succeeds if the booking is still paid, confirmed, and unassigned.
    const [booking] = await tx
      .update(bookings)
      .set({
        providerId,
        status: 'assigned',
        currentStage: 'assigned',
        assignedAt: new Date().toISOString(),
        // Only a provider's own accept action records acceptance. Admin/manual
        // assignment leaves acceptedAt for the later explicit acceptBooking
        // step. Set-once: COALESCE protects an existing timestamp, and the
        // atomic WHERE guard means a retry can never match this row again.
        ...(options?.acceptedByProvider
          ? { acceptedAt: sql`COALESCE(${bookings.acceptedAt}, ${new Date().toISOString()})` }
          : {}),
        assignmentExpiry: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        trackingEnabled: true,
        providerLatitude:null, providerLongitude:null, estimatedArrival:null,
        lastLocationUpdate:null, distanceToCustomer:null
      })
      .where(
        and(
          eq(bookings.id, bookingId),
          eq(bookings.status, 'confirmed'),
          eq(bookings.isPaid, true),
          isNull(bookings.providerId)
        )
      )
      .returning();
    if (!booking) {
      throw new NativeContractError(409,"JOB_UNAVAILABLE","Job is no longer available");
    }
    if (options?.notifyProvider) {
      await tx.insert(notificationEvents).values({
        eventType: "provider.job_assigned",
        bookingId: booking.id,
        userId: booking.userId,
        providerId,
        recipient: `provider:${providerId}`,
        channel: "push",
        provider: "firebase",
        notificationType: "provider_job_assigned",
        status: "pending",
        idempotencyKey: `booking:${booking.id}:provider:${providerId}:assigned`,
        metadata: { event: "provider.job_assigned", bookingId: String(booking.id) },
      }).onConflictDoNothing({ target: notificationEvents.idempotencyKey });
    }
    return booking;
    });
  }

  async acceptBooking(bookingId: number, providerId: number): Promise<Booking> {
    const [booking] = await db.update(bookings)
      .set({acceptedAt: new Date().toISOString(), currentStage: "assigned"})
      .where(and(eq(bookings.id,bookingId), eq(bookings.providerId,providerId), eq(bookings.isPaid,true),
        eq(bookings.status,"assigned"), isNull(bookings.acceptedAt), isNull(bookings.slotReservationReleasedAt)))
      .returning();
    if (!booking) throw new NativeContractError(409,"JOB_UNAVAILABLE","Job is no longer available");
    return booking;
  }

  async rejectBooking(bookingId: number, providerId: number): Promise<Booking> {
    // Return a declined assignment to the paid queue. A late rejection must not
    // unassign a new pro or rewind a job which has already started.
    const [booking] = await db.update(bookings).set({
      providerId:null, status:"confirmed", currentStage:"confirmed", assignedAt:null, acceptedAt:null,
      trackingEnabled:false, providerLatitude:null, providerLongitude:null, lastLocationUpdate:null,
      estimatedArrival:null, distanceToCustomer:null, assignmentExpiry:null,
      rejectedAt:new Date().toISOString(),
      previousProviders:sql`(coalesce(${bookings.previousProviders}, '[]'::json)::jsonb || jsonb_build_array(${providerId}::integer))::json`,
    }).where(and(eq(bookings.id,bookingId), eq(bookings.providerId,providerId), eq(bookings.isPaid,true),
      inArray(bookings.status,["assigned","confirmed"]),isNull(bookings.slotReservationReleasedAt))).returning();
    if (!booking) throw new NativeContractError(409,"JOB_UNAVAILABLE","Job is no longer available");
    return booking;
  }

  async getPassedJobs(): Promise<Booking[]> {
    return await db
      .select()
      .from(bookings)
      .where(and(eq(bookings.status, 'pending'), isNotNull(bookings.rejectedAt)))
      .orderBy(desc(bookings.rejectedAt));
  }

  async findBookingAssignment(providerId: number): Promise<Booking | undefined> {
    const [booking] = await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, providerId),
          eq(bookings.status, 'assigned')
        )
      )
      .limit(1);
    return booking || undefined;
  }

  async getBookingsByTimeframe(providerId: number, timeframe: 'day' | 'week' | 'month'): Promise<Booking[]> {
    const now = new Date();
    let startDate: Date;

    switch (timeframe) {
      case 'day':
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        break;
      case 'week':
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
      case 'month':
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        break;
    }

    return await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, providerId),
          gte(bookings.timestamp, startDate.toISOString())
        )
      );
  }

  async getUnassignedBookings(): Promise<Booking[]> {
    return await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.status, 'confirmed'),
          eq(bookings.isPaid, true),
          isNull(bookings.providerId)
        )
      );
  }

  async getAdminDispatchBookings(includeHistory = false): Promise<Booking[]> {
    const active = and(eq(bookings.isPaid, true), inArray(bookings.status, ["confirmed", "assigned", "on_the_way", "arrived", "in_progress"]));
    const history = or(eq(bookings.status, "cancelled"), and(eq(bookings.isPaid, true), eq(bookings.status, "completed")));
    return db.select().from(bookings).where(includeHistory ? or(active, history) : active);
  }

  async getProviderEarnings(providerId: number, period: string = 'month'): Promise<{
    totalEarnings: number;
    completedServices: number;
    averageRating: number;
    serviceTypeBreakdown: { [key: string]: number };
  }> {
    const completedBookings = await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, providerId),
          eq(bookings.status, 'completed')
        )
      );

    const totalEarnings = completedBookings.reduce((sum, booking) => sum + (booking.providerEarnings || 0), 0);
    const completedServices = completedBookings.length;
    const ratingsSum = completedBookings.reduce((sum, booking) => sum + (booking.rating || 0), 0);
    const averageRating = completedServices > 0 ? ratingsSum / completedServices : 0;

    const serviceTypeBreakdown: { [key: string]: number } = {};
    completedBookings.forEach(booking => {
      const tier = booking.priceTier;
      serviceTypeBreakdown[tier] = (serviceTypeBreakdown[tier] || 0) + 1;
    });

    return {
      totalEarnings,
      completedServices,
      averageRating,
      serviceTypeBreakdown
    };
  }

  async getProviderServiceMetrics(providerId: number): Promise<{
    averageDuration: { [key: string]: number };
    totalServiceTime: number;
  }> {
    const completedBookings = await db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, providerId),
          eq(bookings.status, 'completed')
        )
      );

    const averageDuration: { [key: string]: number } = {};
    const totalServiceTime = completedBookings.reduce((sum, booking) => sum + (booking.serviceDuration || 0), 0);

    const tierDurations: { [key: string]: number[] } = {};
    completedBookings.forEach(booking => {
      const tier = booking.priceTier;
      const duration = booking.serviceDuration || 0;
      if (!tierDurations[tier]) tierDurations[tier] = [];
      tierDurations[tier].push(duration);
    });

    Object.keys(tierDurations).forEach(tier => {
      const durations = tierDurations[tier];
      averageDuration[tier] = durations.reduce((sum, d) => sum + d, 0) / durations.length;
    });

    return { averageDuration, totalServiceTime };
  }

  async getRevenueByLocation(): Promise<{
    totalRevenue: number;
    locationData: {
      latitude: number;
      longitude: number;
      location: string;
      revenue: number;
      bookingsCount: number;
    }[];
  }> {
    const completedBookings = await db
      .select()
      .from(bookings)
      .where(eq(bookings.status, 'completed'));

    const totalRevenue = completedBookings.reduce((sum, booking) => sum + (booking.totalPrice || 0), 0);
    
    const locationMap = new Map();
    completedBookings.forEach(booking => {
      if (booking.serviceLatitude && booking.serviceLongitude) {
        const key = `${booking.serviceLatitude},${booking.serviceLongitude}`;
        if (!locationMap.has(key)) {
          locationMap.set(key, {
            latitude: booking.serviceLatitude,
            longitude: booking.serviceLongitude,
            location: booking.serviceLocation,
            revenue: 0,
            bookingsCount: 0
          });
        }
        const location = locationMap.get(key);
        location.revenue += booking.totalPrice || 0;
        location.bookingsCount += 1;
      }
    });

    return {
      totalRevenue,
      locationData: Array.from(locationMap.values())
    };
  }

  async getProviderStatusSummary(): Promise<{
    totalProviders: number;
    onlineProviders: number;
    onlineProvidersList: { id: number; name: string; username: string; latitude?: number; longitude?: number; lastLocationUpdate?: string; }[];
    allProviders: { id: number; name: string; username: string; status: string; latitude?: number; longitude?: number; lastLocationUpdate?: string; }[];
  }> {
    const allProviders = await db
      .select()
      .from(users)
      .where(eq(users.isProvider, true));

    const onlineProviders = allProviders.filter(p => p.currentStatus === 'online');

    return {
      totalProviders: allProviders.length,
      onlineProviders: onlineProviders.length,
      onlineProvidersList: onlineProviders.map(p => ({
        id: p.id,
        name: p.name || '',
        username: p.username,
        latitude: p.latitude || undefined,
        longitude: p.longitude || undefined,
        lastLocationUpdate: p.lastLocationUpdate || undefined
      })),
      allProviders: allProviders.map(p => ({
        id: p.id,
        name: p.name || p.username,
        username: p.username,
        status: p.currentStatus || 'offline',
        latitude: p.latitude || undefined,
        longitude: p.longitude || undefined,
        lastLocationUpdate: p.lastLocationUpdate || undefined
      }))
    };
  }

  async startServiceTimer(bookingId: number): Promise<Booking> {
    const existing = await this.getBookingById(bookingId);
    if (!existing) throw new Error("Booking not found");
    const startTime = existing.startTime || new Date().toISOString();
    const duration = (await bookingDurations([bookingId])).get(bookingId);
    const estimatedCompletionTime = existing.estimatedCompletionTime
      ?? (duration ? new Date(Date.parse(startTime) + duration * 60_000).toISOString() : null);
    const [booking] = await db
      .update(bookings)
      .set({
        status: 'in_progress',
        currentStage: 'in_progress',
        // Set the service start exactly once; retries keep the original time.
        startTime: sql`COALESCE(${bookings.startTime}, ${startTime})`,
        estimatedCompletionTime: sql`COALESCE(${bookings.estimatedCompletionTime}, ${estimatedCompletionTime})`,
      })
      .where(and(eq(bookings.id, bookingId), inArray(bookings.status, ["arrived", "in_progress"])))
      .returning();
    if (!booking) throw new Error("Booking is not ready to start");
    return booking;
  }

  async completeServiceTimer(bookingId: number): Promise<Booking> {
    return db.transaction(async tx => {
      const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1).for("update");
      if (!booking) throw new Error("Booking is not ready for completion");
      if (booking.status === "completed" && booking.endTime) return booking;
      if (booking.status !== "in_progress" || !booking.startTime || !booking.providerId) throw new Error("Booking is not ready for completion");
      const endTime = booking.endTime || new Date().toISOString();
      const serviceDuration = booking.endTime && booking.serviceDuration != null ? booking.serviceDuration
        : Math.floor((new Date(endTime).getTime() - new Date(booking.startTime).getTime()) / 60_000);
      const providerEarnings = await earningsForCompletedBooking(booking, tx);
      const [updated] = await tx.update(bookings).set({ status: "completed", currentStage: "completed", endTime, serviceDuration, providerEarnings })
        .where(eq(bookings.id, bookingId)).returning();
      return updated;
    });
  }

  async addBookingRating(bookingId: number, rating: number, comment?: string): Promise<Booking> {
    // Fetch existing booking to check for a prior rating (for idempotent aggregation)
    const [existing] = await db
      .select({ providerId: bookings.providerId, rating: bookings.rating })
      .from(bookings)
      .where(eq(bookings.id, bookingId));

    const [updatedBooking] = await db
      .update(bookings)
      .set({
        rating,
        ratingComment: comment
      })
      .where(eq(bookings.id, bookingId))
      .returning();

    // Update provider's running average rating (idempotent: handle re-rating)
    if (existing?.providerId) {
      const [provider] = await db
        .select({ rating: users.rating, ratingCount: users.ratingCount })
        .from(users)
        .where(eq(users.id, existing.providerId));
      if (provider) {
        const currentCount = provider.ratingCount || 0;
        const currentAvg = provider.rating || 5;

        let newCount: number;
        let newAvg: number;

        if (existing.rating !== null && existing.rating !== undefined) {
          // Booking already rated — replace old rating in the running average
          if (currentCount <= 1) {
            newCount = 1;
            newAvg = rating;
          } else {
            newCount = currentCount;
            newAvg = ((currentAvg * currentCount) - existing.rating + rating) / currentCount;
          }
        } else {
          // New rating — increment count
          newCount = currentCount + 1;
          newAvg = ((currentAvg * currentCount) + rating) / newCount;
        }

        await db
          .update(users)
          .set({ rating: newAvg, ratingCount: newCount })
          .where(eq(users.id, existing.providerId));
      }
    }

    return updatedBooking;
  }

  async updateBookingTip(bookingId: number, tipAmount: number): Promise<Booking> {
    const [booking] = await db
      .update(bookings)
      .set({ tipAmount, pendingTipSessionId: null, pendingTipCents: null })
      .where(eq(bookings.id, bookingId))
      .returning();
    return booking;
  }

  async updatePendingTipReference(bookingId: number, sessionId: string, tipCents: number): Promise<Booking> {
    const [booking] = await db
      .update(bookings)
      .set({ pendingTipSessionId: sessionId, pendingTipCents: tipCents })
      .where(eq(bookings.id, bookingId))
      .returning();
    return booking;
  }

  async claimPaidTransition(bookingId: number): Promise<boolean> {
    const claimed = await db
      .update(bookings)
      .set({ isPaid: true })
      .where(and(eq(bookings.id, bookingId), eq(bookings.isPaid, false), ne(bookings.status, "cancelled"), isNull(bookings.slotReservationReleasedAt)))
      .returning({ id: bookings.id });
    return claimed.length > 0;
  }

  async updateBookingPaymentInfo(
    bookingId: number,
    paymentInfo: {
      paymentStatus?: string;
      paymentId?: string;
      paymentDate?: string;
      paymentUrl?: string;
      stripeSessionId?: string;
      isPaid?: boolean;
      paymentMethod?: string;
    }
  ): Promise<Booking> {
    const booking = await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(${bookingId})`);
      const [existing] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1).for("update");
      if (!existing) throw new Error("Booking not found");
      assertBookingPaymentOpen(existing);
      const [updated] = await tx.update(bookings).set(paymentInfo).where(eq(bookings.id, bookingId)).returning();
      return updated;
    });
    if (paymentInfo.isPaid === true && booking.status === 'completed') {
      await this.awardReferralForCompletedBooking(booking.id);
    }
    return booking;
  }

  async getPendingPaymentBookings(): Promise<Booking[]> {
    return await db
      .select()
      .from(bookings)
      .where(
        or(
          eq(bookings.isPaid, false),
          eq(bookings.paymentStatus, 'pending')
        )
      );
  }

  async generateRebookingSuggestions(
    userId: number,
    userBookings: Booking[],
    services: Service[],
    timeSlots: TimeSlot[]
  ): Promise<any[]> {
    // This is a simplified implementation for the database version
    // In a real implementation, you might want to use more sophisticated algorithms
    const completedBookings = userBookings.filter(b => b.status === 'completed');
    
    if (completedBookings.length === 0) {
      return [];
    }

    const lastBooking = completedBookings[completedBookings.length - 1];
    const preferredService = services.find(s => s.id === lastBooking.serviceId);
    const availableSlots = timeSlots.filter(t => t.isAvailable);

    return [{
      type: 'repeat_service',
      service: preferredService,
      suggestedTimeSlots: availableSlots.slice(0, 3),
      reason: 'Based on your last booking',
      confidence: 0.8
    }];
  }

  // GPS Tracking methods
  async updateProviderLocationForBooking(
    bookingId: number, providerId: number, latitude: number, longitude: number, at: string
  ): Promise<Booking> {
    const original = await this.getBookingById(bookingId);
    const origin = point(latitude,longitude);
    const unavailable = () => new NativeContractError(409,"TRACKING_INACTIVE","Location is unavailable for this trip.");
    if (!original || !origin || providerId !== original.providerId || !traveling(original) || !validFix(at)) throw unavailable();
    const target = point(original.serviceLatitude,original.serviceLongitude);
    const route = target ? await drivingRoute(origin,target) : null;
    if (!validFix(at)) throw unavailable();
    // The provider can arrive, get reassigned or publish a newer fix while routing is in flight.
    const [booking] = await db.update(bookings).set({
      providerLatitude:latitude, providerLongitude:longitude, lastLocationUpdate:at,
      distanceToCustomer:route?.distanceMiles ?? null,
      estimatedArrival:route ? new Date(Date.parse(at) + route.durationSeconds * 1000).toISOString() : null
    }).where(and(eq(bookings.id,bookingId),eq(bookings.providerId,providerId),eq(bookings.isPaid,true),
      eq(bookings.trackingEnabled,true),eq(bookings.status,"on_the_way"),isNull(bookings.arrivalTime),
      isNull(bookings.slotReservationReleasedAt),inArray(bookings.paymentStatus,paidBookingStates),
      or(isNull(bookings.lastLocationUpdate),lt(bookings.lastLocationUpdate,at)))).returning();
    if (!booking) throw unavailable();
    retainRoute(booking,route);
    return booking;
  }

  async getActiveTrackingBookings(userId: number): Promise<Booking[]> {
    return db.select().from(bookings).where(and(eq(bookings.userId,userId),eq(bookings.isPaid,true),
      inArray(bookings.status,["assigned","confirmed","on_the_way","arrived","in_progress"])));
  }

  async enableTrackingForBooking(bookingId: number): Promise<Booking> {
    const [updatedBooking] = await db
      .update(bookings)
      .set({ trackingEnabled: true })
      .where(and(eq(bookings.id, bookingId),eq(bookings.isPaid,true),isNotNull(bookings.providerId),
        isNull(bookings.arrivalTime),isNull(bookings.slotReservationReleasedAt),
        inArray(bookings.status,["confirmed","assigned","on_the_way"]),
        inArray(bookings.paymentStatus,paidBookingStates)))
      .returning();

    return updatedBooking;
  }

  async getTrackingInfo(bookingId: number) {
    const booking = await this.getBookingById(bookingId);
    return booking ? trackingSnapshot(booking) : null;
  }

  async markOnTheWay(bookingId: number): Promise<Booking> {
    const [booking] = await db.update(bookings)
      .set({ status: 'on_the_way', currentStage: 'on_the_way', trackingEnabled: true,
        providerLatitude:null, providerLongitude:null, lastLocationUpdate:null, estimatedArrival:null, distanceToCustomer:null })
      .where(and(
        eq(bookings.id, bookingId),
        isNotNull(bookings.providerId),
        inArray(bookings.status, ['assigned', 'confirmed']),
      ))
      .returning();
    if (booking) return booking;
    const current = await this.getBookingById(bookingId);
    if (current?.status === 'on_the_way' && current.providerId) return current;
    throw new Error("Booking is not ready to be marked on the way");
  }
  async markArrived(bookingId: number, _legacyDuration?: number): Promise<Booking> {
    const arrivalTime = new Date().toISOString();
    const [booking] = await db
      .update(bookings)
      .set({
        arrivalTime: sql`COALESCE(${bookings.arrivalTime}, ${arrivalTime})`,
        trackingEnabled:false, providerLatitude:null, providerLongitude:null, lastLocationUpdate:null,
        estimatedArrival:null, distanceToCustomer:null,

        estimatedCompletionTime: null,
        extraTimeMinutes: 0,
        timeAdjustments: [],
        status: 'arrived',
        currentStage: 'arrived',
      })
      .where(and(eq(bookings.id, bookingId), inArray(bookings.status, ["assigned", "confirmed", "on_the_way", "arrived"])))
      .returning();
    if (!booking) throw new Error("Booking is not ready for arrival");
    forgetRoute(bookingId);
    return booking;
  }

  async updateBookingStage(bookingId: number, stage: string): Promise<Booking> {
    const [booking] = await db
      .update(bookings)
      .set({ currentStage: stage })
      .where(eq(bookings.id, bookingId))
      .returning();
    if (!booking) throw new Error('Booking not found');
    return booking;
  }

  async updateTimeAdjustments(bookingId: number, adjustments: any[], providerNotes?: string): Promise<Booking> {
    const [existing] = await db.select().from(bookings).where(eq(bookings.id, bookingId));
    if (!existing || !existing.startTime) throw new Error('Booking not found or service not yet started');

    const extraTimeMinutes = adjustments
      .filter((a) => a.selected)
      .reduce((sum: number, a: any) => sum + a.minutes, 0);

    const baseMinutes = (await bookingDurations([bookingId], false)).get(bookingId);
    const estimatedCompletionTime = baseMinutes
      ? new Date(Date.parse(existing.startTime) + (baseMinutes + extraTimeMinutes) * 60_000).toISOString() : null;

    const updates: any = { timeAdjustments: adjustments, extraTimeMinutes, estimatedCompletionTime };
    if (providerNotes !== undefined) updates.providerNotes = providerNotes;

    const [booking] = await db.update(bookings).set(updates).where(eq(bookings.id, bookingId)).returning();
    return booking;
  }

  async getClerkStripeMapping(clerkUserId: string): Promise<ClerkStripeMapping | undefined> {
    const [mapping] = await db
      .select()
      .from(clerkStripeMapping)
      .where(eq(clerkStripeMapping.clerkUserId, clerkUserId));
    return mapping || undefined;
  }

  async createClerkStripeMapping(mapping: InsertClerkStripeMapping): Promise<ClerkStripeMapping> {
    const [newMapping] = await db
      .insert(clerkStripeMapping)
      .values(mapping)
      .returning();
    return newMapping;
  }

  async upsertClerkStripeMapping(clerkUserId: string, stripeCustomerId: string): Promise<void> {
    await db
      .insert(clerkStripeMapping)
      .values({ clerkUserId, stripeCustomerId, createdAt: new Date().toISOString() })
      .onConflictDoUpdate({
        target: clerkStripeMapping.clerkUserId,
        set: { stripeCustomerId },
      });
  }

  async deleteClerkStripeMapping(clerkUserId: string): Promise<void> {
    await db.delete(clerkStripeMapping).where(eq(clerkStripeMapping.clerkUserId, clerkUserId));
  }

  async addBookingPhoto(bookingId: number, photoType: string, dataUrl: string, caption?: string): Promise<BookingPhoto> {
    const [photo] = await db
      .insert(bookingPhotos)
      .values({ bookingId, photoType, dataUrl, caption: caption ?? null, uploadedAt: new Date().toISOString() })
      .returning();
    return photo;
  }

  async getBookingPhotos(bookingId: number): Promise<BookingPhoto[]> {
    return db.select().from(bookingPhotos).where(eq(bookingPhotos.bookingId, bookingId));
  }

  async deleteBookingPhoto(photoId: number): Promise<void> {
    await db.delete(bookingPhotos).where(eq(bookingPhotos.id, photoId));
  }

  async createContactMessage(message: InsertContactMessage): Promise<ContactMessage> {
    const [created] = await db.insert(contactMessages).values(message).returning();
    return created;
  }

  async getContactMessages(): Promise<ContactMessage[]> {
    return db.select().from(contactMessages).orderBy(desc(contactMessages.id));
  }

  async resolveContactMessage(id: number): Promise<ContactMessage> {
    const [updated] = await db
      .update(contactMessages)
      .set({ resolved: true, resolvedAt: new Date().toISOString() })
      .where(eq(contactMessages.id, id))
      .returning();
    if (!updated) throw new Error("Contact message not found");
    return updated;
  }

  async reopenContactMessage(id: number): Promise<ContactMessage> {
    const [updated] = await db
      .update(contactMessages)
      .set({ resolved: false, resolvedAt: null })
      .where(eq(contactMessages.id, id))
      .returning();
    if (!updated) throw new Error("Contact message not found");
    return updated;
  }

  async initialize(): Promise<void> {
    // Identity creation and role approval are explicit authenticated workflows.
    // Startup must never create an administrator or a known login credential.

    // Sync only the three current definitions. Retired Interior and duplicate
    // service rows remain unchanged so historical booking references stay intact.
    for (const tier of TIER_SEEDS) {
      const matches = await db
        .select()
        .from(services)
        .where(eq(services.category, tier.category))
        .orderBy(asc(services.id));
      if (matches.length === 0) {
        await db.insert(services).values(tier);
        console.log(`[storage] Seeded service tier: ${tier.name}`);
        continue;
      }

      const [primary] = matches;
      if (
        primary.name !== tier.name ||
        primary.description !== tier.description ||
        primary.price !== tier.price ||
        primary.duration !== tier.duration
      ) {
        await db.update(services).set(tier).where(eq(services.id, primary.id));
        console.log(`[storage] Updated service tier ${primary.id} → ${tier.name}`);
      }
    }
  }

  async getUserByReferralCode(code: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.referralCode, code.toUpperCase()));
    return user;
  }

  async ensureReferralCode(userId: number): Promise<string> {
    const existing = await this.getUser(userId);
    if (!existing) throw new Error('User not found.');
    if (existing.referralCode) return existing.referralCode;

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const code = generateReferralCode();
        const [updated] = await db
          .update(users)
          .set({ referralCode: code })
          .where(and(eq(users.id, userId), isNull(users.referralCode)))
          .returning({ referralCode: users.referralCode });
        if (updated?.referralCode) return updated.referralCode;
        const refreshed = await this.getUser(userId);
        if (refreshed?.referralCode) return refreshed.referralCode;
      } catch (error: any) {
        if (error?.code !== '23505' || attempt === 4) throw error;
      }
    }
    throw new Error('Unable to generate a unique referral code.');
  }

  async applyReferralCode(newUserId: number, rawCode: string): Promise<Referral> {
    const code = rawCode.trim().toUpperCase();
    return await db.transaction(async (tx) => {
      const [newUser] = await tx.select().from(users).where(eq(users.id, newUserId));
      if (!newUser) throw new ReferralError('INVALID_REFERRAL_CODE', 'Customer account not found.');

      const [existingReferral] = await tx.select().from(referrals).where(eq(referrals.referredUserId, newUserId));
      if (newUser.referredByCode || existingReferral) {
        throw new ReferralError('ALREADY_REFERRED', 'You have already applied a referral code.');
      }

      const [referrer] = await tx.select().from(users).where(eq(users.referralCode, code));
      if (!referrer || referrer.isProvider) {
        throw new ReferralError('INVALID_REFERRAL_CODE', 'Referral code not found.');
      }
      if (referrer.id === newUserId) {
        throw new ReferralError('SELF_REFERRAL_NOT_ALLOWED', 'You cannot use your own referral code.');
      }

      await tx.execute(sql`select pg_advisory_xact_lock(${referrer.id})`);
      const rewarded = await tx.select({ id: referrals.id }).from(referrals).where(and(
        eq(referrals.referrerId, referrer.id),
        eq(referrals.rewardStatus, 'rewarded')
      ));
      if (rewarded.length >= REFERRAL_MAX_REWARDS) {
        throw new ReferralError('REFERRAL_LIMIT_REACHED', 'This customer has reached the referral reward limit.');
      }

      const now = new Date().toISOString();
      const [referral] = await tx.insert(referrals).values({
        referrerId: referrer.id,
        referredUserId: newUserId,
        referralCodeUsed: code,
        rewardStatus: 'pending',
        discountStatus: 'available',
        discountAmountCents: REFERRAL_DISCOUNT_CENTS,
        rewardAmountCents: REFERRAL_REWARD_CENTS,
        referrerCredited: false,
        createdAt: now,
      }).returning();
      await tx.update(users).set({ referredByCode: code }).where(eq(users.id, newUserId));
      return referral;
    });
  }

  async getReferralInfo(userId: number): Promise<ReferralSummary> {
    const referralCode = await this.ensureReferralCode(userId);
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) throw new Error('User not found.');

    const history = await db.select().from(referrals)
      .where(or(eq(referrals.referrerId, userId), eq(referrals.referredUserId, userId)))
      .orderBy(desc(referrals.id));
    const successfulReferralCount = history.filter(r => r.referrerId === userId && r.rewardStatus === 'rewarded').length;
    const hasPendingReferralDiscount = history.some(r =>
      r.referredUserId === userId && r.discountStatus === 'available'
    );

    return {
      referralCode,
      creditBalanceCents: user.referralCreditBalanceCents,
      successfulReferralCount,
      maxRemainingReferrals: Math.max(0, REFERRAL_MAX_REWARDS - successfulReferralCount),
      totalCreditsEarnedCents: successfulReferralCount * REFERRAL_REWARD_CENTS,
      hasPendingReferralDiscount,
      history,
    };
  }

  async consumeFreeWashCredit(userId: number): Promise<boolean> {
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user || (user.freeWashCredits ?? 0) < 1) return false;
    await db.update(users).set({ freeWashCredits: (user.freeWashCredits ?? 1) - 1 }).where(eq(users.id, userId));
    return true;
  }

  async awardReferralForCompletedBooking(bookingId: number): Promise<boolean> {
    return await db.transaction(async (tx) => {
      const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId));
      if (!booking || booking.status !== 'completed' || !booking.isPaid) return false;

      const [referral] = await tx.select().from(referrals).where(and(
        eq(referrals.referredUserId, booking.userId),
        eq(referrals.relatedBookingId, booking.id),
        eq(referrals.rewardStatus, 'pending')
      ));
      if (!referral) return false;

      await tx.execute(sql`select pg_advisory_xact_lock(${referral.referrerId})`);
      const priorPaidCompletions = await tx.select({ id: bookings.id }).from(bookings).where(and(
        eq(bookings.userId, booking.userId),
        eq(bookings.status, 'completed'),
        eq(bookings.isPaid, true),
        sql`${bookings.id} <> ${booking.id}`
      ));
      if (priorPaidCompletions.length > 0) return false;

      const rewarded = await tx.select({ id: referrals.id }).from(referrals).where(and(
        eq(referrals.referrerId, referral.referrerId),
        eq(referrals.rewardStatus, 'rewarded')
      ));
      const now = new Date().toISOString();
      if (rewarded.length >= REFERRAL_MAX_REWARDS) {
        await tx.update(referrals).set({
          rewardStatus: 'limit_reached',
          discountStatus: 'redeemed',
          completedAt: now,
        }).where(and(eq(referrals.id, referral.id), eq(referrals.rewardStatus, 'pending')));
        return false;
      }

      const [awarded] = await tx.update(referrals).set({
        rewardStatus: 'rewarded',
        discountStatus: 'redeemed',
        referrerCredited: true,
        completedAt: now,
        rewardedAt: now,
      }).where(and(eq(referrals.id, referral.id), eq(referrals.rewardStatus, 'pending'))).returning();
      if (!awarded) return false;

      await tx.update(users).set({
        referralCreditBalanceCents: sql`${users.referralCreditBalanceCents} + ${REFERRAL_REWARD_CENTS}`,
      }).where(eq(users.id, referral.referrerId));
      return true;
    });
  }

  // ── Provider Applications ─────────────────────────────────────────────────

  async createProviderApplication(data: Omit<InsertProviderApplication, 'createdAt' | 'updatedAt'>): Promise<ProviderApplication> {
    const now = new Date().toISOString();
    const [app] = await db.insert(providerApplications).values({
      ...data,
      createdAt: now,
      updatedAt: now,
    }).returning();
    return app;
  }

  async getProviderApplicationById(id: number): Promise<ProviderApplication | undefined> {
    const [app] = await db.select().from(providerApplications).where(eq(providerApplications.id, id));
    return app;
  }

  async getProviderApplicationByUserId(userId: number): Promise<ProviderApplication | undefined> {
    const [app] = await db.select().from(providerApplications)
      .where(eq(providerApplications.userId, userId))
      .orderBy(desc(providerApplications.createdAt))
      .limit(1);
    return app;
  }

  async getProviderApplicationByNormalizedEmail(normalizedEmail: string): Promise<ProviderApplication | undefined> {
    const [app] = await db.select().from(providerApplications)
      .where(eq(providerApplications.normalizedEmail, normalizedEmail))
      .orderBy(desc(providerApplications.createdAt))
      .limit(1);
    return app;
  }

  async getProviderApplicationByNormalizedPhone(normalizedPhone: string): Promise<ProviderApplication | undefined> {
    const [app] = await db.select().from(providerApplications)
      .where(eq(providerApplications.normalizedPhoneNumber, normalizedPhone))
      .orderBy(desc(providerApplications.createdAt))
      .limit(1);
    return app;
  }

  async updateProviderApplication(id: number, data: Partial<InsertProviderApplication>): Promise<ProviderApplication> {
    const now = new Date().toISOString();
    const [app] = await db.update(providerApplications)
      .set({ ...data, updatedAt: now })
      .where(eq(providerApplications.id, id))
      .returning();
    if (!app) throw new Error("Provider application not found");
    return app;
  }

  async getAllProviderApplications(filters?: { status?: string }): Promise<ProviderApplication[]> {
    if (filters?.status) {
      return db.select().from(providerApplications)
        .where(eq(providerApplications.applicationStatus, filters.status))
        .orderBy(desc(providerApplications.createdAt));
    }
    return db.select().from(providerApplications)
      .orderBy(desc(providerApplications.createdAt));
  }
}

export const storage = new DatabaseStorage();
