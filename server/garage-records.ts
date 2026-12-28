import { z } from "zod";
import type { Booking, SavedAddress, Vehicle } from "@shared/schema";
import { NativeContractError } from "./native-contract-error";
import { requireServiceAddress } from "./customer-service-area";

const vehicleFields = z.object({
  make: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(100),
  year: z.number().int().min(1900).max(new Date().getFullYear() + 1),
  color: z.string().trim().max(64).nullish(),
  bodyStyle: z.enum(["sedan", "truck", "midsize", "fullsize"]).nullish(),
  licensePlate: z.string().max(60).nullish(),
  notes: z.string().max(4000).nullish(),
});

export const createCar = vehicleFields;
export const editCar = vehicleFields.partial().refine(value => Object.keys(value).length > 0);
export const vehicleSummary = (car: Pick<Vehicle, "year" | "make" | "model" | "color">) =>
  [car.year, car.make, car.model, car.color].filter(Boolean).join(" ");

const terminal = new Set(["completed", "complete", "finished", "done", "cancelled", "canceled", "refunded",
  "failed", "payment_failed", "payment_cancelled", "payment_canceled", "payment_expired", "expired"]);
const closedPayments = new Set(["cancelled", "canceled", "refunded", "failed", "payment_failed",
  "payment_cancelled", "payment_canceled", "payment_expired", "expired"]);
const normalized = (s: string | null) => (s ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");

export function checkCarIsIdle(rows: Pick<Booking, "status" | "paymentStatus">[]) {
  // A clock timeout alone does not close a pending payment. Wait for reconciliation.
  if (rows.some(row => !terminal.has(normalized(row.status)) && !closedPayments.has(normalized(row.paymentStatus)))) {
    throw new NativeContractError(409, "VEHICLE_IN_USE", "This vehicle has an active or pending booking. Finish or cancel it first.");
  }
}

export type AddressInput = Omit<SavedAddress, "id" | "userId">;
export type AddressChanges = Partial<AddressInput>;
const addressFields = z.object({
  label: z.string().trim().min(1).max(60),
  address: z.string().trim().min(1).max(350),
  isDefault: z.boolean(),
  latitude: z.number().finite().min(-90).max(90).nullable(),
  longitude: z.number().finite().min(-180).max(180).nullable(),
}).partial();

export function readAddress(body: unknown, previous?: SavedAddress): AddressInput {
  const patch = addressFields.parse(body);
  if (!Object.keys(patch).length) throw new NativeContractError(400, "INVALID_ADDRESS", "Enter an address.");
  const label = patch.label ?? previous?.label;
  const address = patch.address ?? previous?.address;
  if (!label || !address) throw new NativeContractError(400, "INVALID_ADDRESS", "Enter a label and address.");
  requireServiceAddress(address);
  const moved = address !== previous?.address;
  const hasPoint = patch.latitude !== undefined || patch.longitude !== undefined;
  const latitude = hasPoint || moved ? patch.latitude ?? null : previous?.latitude ?? null;
  const longitude = hasPoint || moved ? patch.longitude ?? null : previous?.longitude ?? null;
  if ((latitude == null) !== (longitude == null) || (latitude === 0 && longitude === 0)
      || (patch.latitude === undefined) !== (patch.longitude === undefined)) {
    throw new NativeContractError(400, "INVALID_COORDINATES", "Choose a street address and verify its location.");
  }
  return {
    label: /^(home|work)$/i.test(label) ? label.toLowerCase() : label,
    address, isDefault: patch.isDefault ?? previous?.isDefault ?? false, latitude, longitude,
  };
}

export function requireMatchingAddress(saved: SavedAddress | undefined, userId: number, text: string) {
  if (!saved || saved.userId !== userId || saved.address !== text) {
    throw new NativeContractError(409, "ADDRESS_CHANGED", "Your saved address changed. Select it again.");
  }
  requireServiceAddress(text);
  return saved;
}
