import { NativeContractError } from "./native-contract-error";

export type CustomerMarket = { city: string; state: string; stateName: string; zipCodes: string[] };

// Add a market here when its street addresses are bookable. The native home,
// checkout checks and launch email dispatcher all use this list.
export const customerMarkets: CustomerMarket[] = [
  { city: "Gilbert", state: "AZ", stateName: "Arizona", zipCodes: ["85233", "85234", "85295", "85296", "85297", "85298"] },
];

export function marketForZIP(zip: string, markets = customerMarkets) {
  return markets.find(market => market.zipCodes.includes(zip));
}

export function serviceStreetZIP(address: string | null | undefined, markets = customerMarkets): string | undefined {
  if (!address || /\b(?:p\.?\s*o\.?|post\s+office)\s*box\b/i.test(address)) return;
  const match = address.trim().match(/^(?=[^,]*[0-9])(.+?)\s+([0-9]{5})(?:-[0-9]{4})?(?:,?\s+(?:US|USA|United States(?: of America)?))?$/i);
  if (!match) return;
  const [, streetAndLocality, zip] = match;
  const market = marketForZIP(zip, markets);
  if (!market) return;
  const parts = streetAndLocality.toLowerCase().split(/\s*,\s*/);
  const city = market.city.toLowerCase();
  const last = parts.at(-1);
  if ([market.state, market.stateName].some(value => {
    const state = value.toLowerCase();
    return (parts.length >= 3 && parts.at(-2) === city && last === state)
      || (parts.length >= 2 && last === city + " " + state);
  })) return zip;
}

export function requireServiceAddress(address: string | null | undefined): string {
  const zip = serviceStreetZIP(address);
  if (!zip) throw new NativeContractError(422, "OUTSIDE_SERVICE_AREA", "Choose a street address in a city and ZIP where Dapr is available.");
  return zip;
}
