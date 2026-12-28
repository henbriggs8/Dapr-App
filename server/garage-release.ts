import { NativeContractError } from "./native-contract-error";

// Advertise the contract installed on this server, independent of the pause switch.
// Older v4 clients also use this value to open existing receipts and check payments.
export function garageCapabilities(env: NodeJS.ProcessEnv = process.env) {
  if (env.APP_ENV !== "staging") return { garageVersion: 3 } as const;
  const flag = env.GARAGE_NEW_BOOKINGS_ENABLED;
  return { garageVersion: 4, garageBookingsEnabled: flag === undefined || flag === "true" } as const;
}

// A Garage quote is backed by an owned saved address. Repeat quotes may initially
// identify that address in their rebooking context. Keep legacy direct quotes intact.
export function requireGarageIntake(savedAddressId: number | null | undefined, repeat: boolean) {
  if (savedAddressId == null && !repeat) return;
  if (garageCapabilities().garageBookingsEnabled === false) {
    throw new NativeContractError(409, "GARAGE_BOOKINGS_PAUSED",
      "New bookings are temporarily paused. You can still manage existing visits in Bookings.");
  }
}
