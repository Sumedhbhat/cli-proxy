import type { Account } from "./domain.ts";
import { shortWindow, weeklyWindow } from "./quota.ts";

export function activeRoutingCooldowns(account: Account, now = Date.now()) {
  return (account.routingCooldowns ?? []).filter(
    (cooldown) => Date.parse(cooldown.retryAt) > now,
  );
}

export function hasRecoverableCooldown(account: Account) {
  const cooldowns = activeRoutingCooldowns(account);
  return (
    account.provider === "claude" &&
    !account.disabled &&
    !account.runtimeOnly &&
    account.status !== "disabled" &&
    cooldowns.length > 0 &&
    // The engine clears all routing cooldowns for the credential.
    cooldowns.every(
      ({ reason }) => reason === "credential_quota" || reason === "quota",
    )
  );
}

export function hasReportedClaudeQuota(account: Account) {
  const weekly = weeklyWindow(account);
  return (
    account.provider === "claude" &&
    !!weekly &&
    !!shortWindow(account, weekly) &&
    account.quota?.windows.every((window) => window.remaining > 0) === true
  );
}
