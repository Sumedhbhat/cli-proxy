import type { Account, Quota } from "./domain.ts";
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

// A positive balance alone can coexist with an upstream rate limit. Only
// react to replenishment once, never to repeated polls of the same balance.
export function quotaReplenished(before: Quota | null, after: Quota) {
  if (!before) return false;
  const full = after.windows.every((window) => window.remaining === 100);
  const fewerResets =
    before.availableResets != null &&
    after.availableResets != null &&
    after.availableResets < before.availableResets;
  return after.windows.some(({ id, remaining }) => {
    const prior = before.windows.find((window) => window.id === id);
    return (
      prior !== undefined &&
      remaining > prior.remaining &&
      (prior.remaining === 0 || full || fewerResets)
    );
  });
}

// An older verification must never clear a replacement cooldown.
export function sameCooldown(before: Account, after: Account) {
  const key = (a: Account) =>
    activeRoutingCooldowns(a)
      .map(({ scope, model, reason, retryAt }) =>
        JSON.stringify([scope, model, reason, retryAt]),
      )
      .sort()
      .join("\n");
  return (
    before.id === after.id &&
    before.name === after.name &&
    hasRecoverableCooldown(before) &&
    hasRecoverableCooldown(after) &&
    key(before) === key(after)
  );
}
