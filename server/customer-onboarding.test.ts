import assert from "node:assert/strict";
import test from "node:test";
import { serviceStreetZIP, customerMarkets, requireServiceAddress } from "./customer-service-area";
import { NativeContractError } from "./native-contract-error";

test("Gilbert coverage uses both the street's postal city and one of six service ZIPs", () => {
  const gilbertZIPs = customerMarkets[0].zipCodes;
  assert.deepEqual([...gilbertZIPs].sort(), ["85233", "85234", "85295", "85296", "85297", "85298"]);
  for (const zip of gilbertZIPs) assert.equal(requireServiceAddress("42 Main St, Gilbert, AZ " + zip), zip);
  assert.equal(requireServiceAddress("42 Main St, Unit 4, gilbert, Arizona 85296-0111, USA"), "85296");
  for (const address of ["42 S Gilbert Rd, Mesa, AZ 85296", "42 Test Rd, Gilbert, CA 85296",
    "42 Test Rd, Gilbert, AZ 85225", "P.O. Box 42, Gilbert, AZ 85296", "Post Office Box 42, Gilbert, AZ 85296", "42 Main St, Gilbert, AZ 85299", "85296"]) {
    assert.equal(serviceStreetZIP(address), undefined);
    assert.throws(() => requireServiceAddress(address), (error: unknown) => error instanceof NativeContractError && error.code === "OUTSIDE_SERVICE_AREA");
  }
});
