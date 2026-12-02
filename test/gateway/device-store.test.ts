import { describe } from "bun:test";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { deviceStoreContract } from "./device-store-contract.ts";

describe("MemoryGatewayStore device contract", () => {
  deviceStoreContract(async () => new MemoryGatewayStore());
});
