import { requireServiceAddress } from "./customer-service-area";
import { requireBookableService } from "./service-catalog";
import { coveringProviderIDs } from "./provider-coverage";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { ADD_ONS_BY_ID } from "@shared/add-ons";
import { providerApplicationSetup, savedAddresses, services, users, vehicles } from "@shared/schema";
import { NativeContractError } from "./native-contract-error";

export const asapAvailabilityRequestSchema = z.object({
  addressId: z.number().int().positive(),
  serviceId: z.number().int().positive(),
  vehicleId: z.number().int().positive(),
  addOnIds: z.array(z.string()).default([]),
});

export function liveProviderAvailability(onlineProviderCount: number) {
  if (onlineProviderCount > 0) {
    return {
      available: true as const,
      mode: "asap" as const,
      etaText: "Dapr Pros are online. We’ll confirm arrival after matching.",
      reason: null,
      onlineProviderCount,
    };
  }
  return {
    // Customers may request ASAP service before a pro comes online.
    // Supply informs the ETA; it does not close the booking flow.
    available: true as const,
    mode: "asap" as const,
    etaText: "Next available Dapr Pro — arrival time confirmed after matching",
    reason: null,
    onlineProviderCount: 0,
  };
}

async function getEligibleOnlineProviderCount(
  executor: typeof import("./db").db, zip: string, userId: number,
  address: {latitude: number | null; longitude: number | null},
): Promise<number> {
  const { providerPresenceTtlMs } = await import("./provider-eligibility");
  const { travelRange } = await import("./garage-routing");
  const today = sql`(statement_timestamp() at time zone 'America/Phoenix')::date`;
  const providers = await executor.select({
    latitude: users.latitude, longitude: users.longitude, lastLocationUpdate: users.lastLocationUpdate,
    radius: providerApplicationSetup.maxTravelRadius,
  }).from(users).innerJoin(providerApplicationSetup, eq(providerApplicationSetup.userId, users.id)).where(and(
    ne(users.id, userId),
    sql`${users.id} in ${coveringProviderIDs(zip, today)}`,
    eq(users.currentStatus, "online"),
    sql`${users.lastHeartbeatAt} BETWEEN statement_timestamp() - (${providerPresenceTtlMs()} * interval '1 millisecond')
      AND statement_timestamp() + interval '5 seconds'`,
  ));
  // Intentionally do not exclude providers with active assignments. MVP providers
  // may accept multiple paid jobs and build a queue.
  const pin = { serviceLatitude: address.latitude, serviceLongitude: address.longitude };
  const now = new Date();
  return providers.filter(provider => travelRange(pin, provider, now) !== null).length;
}

export async function getAsapAvailability(userId: number, raw: unknown) {
  const { db } = await import("./db");
  const input = asapAvailabilityRequestSchema.parse(raw);
  const [address] = await db.select({
    address: savedAddresses.address, latitude: savedAddresses.latitude, longitude: savedAddresses.longitude,
  }).from(savedAddresses).where(and(
    eq(savedAddresses.id, input.addressId),
    eq(savedAddresses.userId, userId),
  )).limit(1);
  if (!address) throw new NativeContractError(404, "ADDRESS_NOT_FOUND", "Saved address not found.");
  const catalog = await db.select().from(services).orderBy(asc(services.id));
  const service = catalog.find(s => s.id === input.serviceId);
  requireBookableService(service, catalog);
  const [vehicle] = await db.select({ id: vehicles.id }).from(vehicles).where(and(
    eq(vehicles.id, input.vehicleId),
    eq(vehicles.userId, userId),
  )).limit(1);
  if (!vehicle) throw new NativeContractError(403, "VEHICLE_ACCESS_DENIED", "Vehicle does not belong to this account.");
  const invalidAddOnIds = Array.from(new Set(input.addOnIds)).filter(id => !ADD_ONS_BY_ID[id]);
  if (invalidAddOnIds.length) throw new NativeContractError(400, "INVALID_ADD_ON", `Unknown add-on IDs: ${invalidAddOnIds.join(", ")}`);

  const zip = requireServiceAddress(address.address);
  return liveProviderAvailability(await getEligibleOnlineProviderCount(db, zip, userId, address));
}
