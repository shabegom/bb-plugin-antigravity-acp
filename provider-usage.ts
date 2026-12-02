import type { ProviderUsageResult } from "@get-bb/plugin-sdk/provider-bridge";

export function getAntigravityProviderUsage(): ProviderUsageResult {
  // The usage CLI can open a login prompt. There is no verified passive quota source.
  return {
    supported: true,
    usage: {
      status: "error",
      message: "Antigravity quota is unavailable through background checks.",
      planLabel: null,
      accountEmail: null,
    },
  };
}
