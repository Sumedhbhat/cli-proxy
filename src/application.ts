import { recordQuota } from "./quota-history.ts";
import { appendDiagnostic, reasonCode } from "./diagnostics.ts";
import { Context, Effect, Layer, Ref, Semaphore } from "effect";
import { AppConfig } from "./config.ts";
import { Engine } from "./engine.ts";
import { Storage } from "./storage.ts";
import { demoAccounts } from "./demo.ts";
import { rankAccounts } from "./quota.ts";
import { codexUsageLimit } from "./codex-limit.ts";
import {
  hasRecoverableCooldown,
  hasReportedClaudeQuota,
  quotaReplenished,
  sameCooldown,
} from "./routing-cooldown.ts";
import { EngineError, InputError, message, record } from "./domain.ts";
import type {
  Account,
  DashboardState,
  Event,
  JsonObject,
  Quota,
} from "./domain.ts";

export const makeApplication = Effect.gen(function* () {
  const config = yield* AppConfig;
  const engine = yield* Engine;
  const storage = yield* Storage;
  const settings = yield* storage.loadSettings;
  const cached = config.demo ? [] : yield* storage.loadQuota;
  const initial: DashboardState = {
    demo: config.demo,
    settings,
    accounts: config.demo
      ? demoAccounts()
      : cached.map((a) => ({
          ...a,
          name: a.id,
          provider: "unknown",
          email: "",
          disabled: false,
          runtimeOnly: false,
          status: "unknown",
          priority: 0,
          supportsQuota: false,
          accountId: null,
          plan: "",
          success: 0,
          failed: 0,
        })),
    connected: config.demo,
    routing: { strategy: "fill-first", affinity: true },
    refreshing: false,
    lastRefresh: null,
    refreshError: null,
    schedulerError: null,
    ranks: [],
    events: [],
  };
  const state = yield* Ref.make(initial);
  const mutations = yield* Semaphore.make(1);
  const completedRefresh = yield* Ref.make<{
    generation: number;
    scope: { readonly accountID?: string } | null;
  }>({ generation: 0, scope: null });
  const invalidateRefreshCoverage = Ref.update(
    completedRefresh,
    ({ generation }) => ({ generation, scope: null }),
  );
  const update = (f: (s: DashboardState) => DashboardState) =>
    Ref.update(state, f);
  const snapshot = Ref.get(state).pipe(
    Effect.map((s) => ({ ...s, ranks: rankAccounts(s.accounts) })),
  );
  const log = (
    type: string,
    message: string,
    details: Omit<Partial<Event>, "type" | "message" | "at"> = {},
  ) =>
    update((s) => ({
      ...s,
      events: [
        { at: new Date().toISOString(), type, message, ...details },
        ...s.events,
      ].slice(0, 200),
    }));
  const backupPriorities = Effect.gen(function* () {
    const backup = yield* storage.readBackup;
    const names = new Set(backup.map((a) => a.name));
    const accounts = (yield* Ref.get(state)).accounts.filter(
      (a) => !a.disabled && !a.runtimeOnly && !names.has(a.name),
    );
    yield* storage.saveBackup([
      ...backup,
      ...accounts.map(({ name, priority }) => ({ name, priority })),
    ]);
  });
  const applyPriorities = Effect.gen(function* () {
    yield* update((s) => ({ ...s, schedulerError: null }));
    const s = yield* Ref.get(state);
    if (!s.settings.scheduler || config.demo) return;
    if (s.routing.strategy !== "fill-first" || !s.routing.affinity) {
      yield* update((s) => ({
        ...s,
        schedulerError:
          "Engine needs routing.strategy: fill-first and routing.session-affinity: true. See Quick start.",
      }));
      return;
    }
    yield* backupPriorities;
    for (const rank of rankAccounts(s.accounts)) {
      const account = s.accounts.find((a) => a.id === rank.id)!;
      if (account.priority !== rank.priority) {
        yield* engine.patch(account, { priority: rank.priority });
        yield* update((s) => ({
          ...s,
          accounts: s.accounts.map((a) =>
            a.id === rank.id ? { ...a, priority: rank.priority } : a,
          ),
        }));
      }
    }
  });
  const inactive = () =>
    new InputError({
      status: 409,
      message:
        "No eligible local quota cooldown for this account. Refresh quota and try again.",
    });

  // Both callers hold the mutation permit. Use the successful provider read
  // directly: a second, immediate usage request can itself be rate limited.
  const resetVerifiedCooldown = Effect.fn("Application.resetVerifiedCooldown")(
    function* (account: Account) {
      if (account.quotaError !== null || !hasReportedClaudeQuota(account))
        return yield* new InputError({
          status: 409,
          message:
            "Claude must report remaining short-window and weekly quota to clear the local cooldown.",
        });
      const [current, other] = (yield* engine.accounts()).filter(
        (a) => a.id === account.id,
      );
      if (!current || other || !sameCooldown(account, current))
        return yield* inactive();
      yield* invalidateRefreshCoverage;
      const result = record(
        yield* engine.request("routing/cooldown/reset", {
          version: "v8",
          method: "POST",
          body: { auth_index: current.id },
        }),
      );
      if (result.status !== "ok" || result.auth_index !== current.id)
        return yield* new EngineError({
          message: "Unexpected routing cooldown reset response",
        });

      yield* log(
        "routing",
        "Cleared local routing cooldown for one Claude credential",
      );
      return { ...account, routingCooldowns: [], cooldownCheckPending: false };
    },
  );
  // A failed or skipped poll can carry an old quota into a new cooldown.
  // Bind the observation to the snapshot itself. Disk cache has no such evidence.
  const quotaObservations = new WeakMap<Quota, Account>();
  const verifyQuota = (
    account: Account,
    pending = account.cooldownCheckPending,
  ) =>
    engine.quota(account).pipe(
      Effect.map((quota): Account => {
        const verified = {
          ...account,
          quota,
          quotaError: null,
          cooldownCheckPending: false,
        };
        if (hasRecoverableCooldown(verified))
          quotaObservations.set(quota, verified);
        return verified;
      }),
      Effect.catch((error) =>
        Effect.succeed({
          ...account,
          quotaError: message(error),
          cooldownCheckPending: pending,
        }),
      ),
    );
  const refreshQuota = Effect.fn("Application.refreshQuota")(function* (
    account: Account,
  ) {
    const verified = yield* verifyQuota(account);
    if (
      verified.quotaError !== null ||
      !verified.quota ||
      !hasRecoverableCooldown(verified)
    )
      return verified;
    const baseline = account.quota && quotaObservations.get(account.quota);
    const shouldClear =
      account.cooldownCheckPending ||
      (baseline &&
        sameCooldown(baseline, verified) &&
        quotaReplenished(baseline.quota, verified.quota));
    if (!shouldClear || !hasReportedClaudeQuota(verified)) return verified;
    return yield* resetVerifiedCooldown(verified).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* log("error", "Local cooldown recovery skipped", {
            detail: message(error),
          });
          return {
            ...verified,
            cooldownCheckPending: error._tag === "EngineError",
          };
        }),
      ),
    );
  });
  const refreshOnce = Effect.fn("Application.refreshOnce")(function* (
    accountID?: string,
  ) {
    if (config.demo) {
      const now = new Date().toISOString();
      yield* update((s) => ({
        ...s,
        lastRefresh: now,
        accounts: s.accounts.map((a) => ({
          ...a,
          quota: a.quota && { ...a.quota, fetchedAt: now },
        })),
      }));
      yield* log("quota", "Demo snapshot refreshed");
      return;
    }
    const previous = new Map(
      (yield* Ref.get(state)).accounts.map((a) => [a.id, a]),
    );
    const [latest, configuration] = yield* Effect.all(
      [engine.accounts(), engine.request("config")],
      { concurrency: 2 },
    );
    const routing = record(record(configuration).routing);
    const accounts = latest.map((a) => {
      const prior = previous.get(a.id);
      return {
        ...a,
        quota: prior?.quota ?? null,
        quotaError: prior?.quotaError ?? null,
        cooldownCheckPending:
          !!prior?.cooldownCheckPending && sameCooldown(prior, a),
      };
    });
    yield* update((s) => ({
      ...s,
      accounts,
      connected: true,
      refreshError: null,
      routing: {
        strategy:
          typeof routing.strategy === "string" ? routing.strategy : undefined,
        affinity: routing["session-affinity"] === true,
      },
    }));
    const refreshed = yield* Effect.forEach(
      accounts,
      (a) =>
        a.disabled || (accountID && a.id !== accountID)
          ? Effect.succeed(a)
          : refreshQuota(a),
      { concurrency: 3 },
    );
    if (config.dataDir && !config.demo)
      yield* Effect.try(() => recordQuota(config.dataDir, refreshed)).pipe(
        Effect.catch((error) =>
          Effect.tryPromise(() =>
            appendDiagnostic(config.dataDir, "app", {
              kind: "quota_history",
              status: "error",
              reason: reasonCode(error),
            }),
          ).pipe(Effect.catch(() => Effect.void)),
        ),
      );
    yield* update((s) => ({ ...s, accounts: refreshed }));
    yield* storage.saveQuota(
      refreshed.map(({ id, quota, quotaError }) => ({ id, quota, quotaError })),
    );
    yield* update((s) => ({ ...s, lastRefresh: new Date().toISOString() }));
    yield* applyPriorities.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* update((s) => ({ ...s, schedulerError: message(error) }));
          yield* log("error", "Priority update failed", {
            detail: message(error),
          });
        }),
      ),
    );
    yield* log(
      "quota",
      `Refreshed ${accounts.filter((a) => !a.disabled && (!accountID || a.id === accountID)).length} credentials`,
    );
  });
  const refresh = Effect.fn("Application.refresh")(function* (
    accountID?: string,
  ) {
    const observed = (yield* Ref.get(completedRefresh)).generation;
    yield* mutations.withPermit(
      Effect.gen(function* () {
        const completed = yield* Ref.get(completedRefresh);
        // A full refresh covers every account; a targeted refresh only covers itself.
        if (
          completed.generation !== observed &&
          completed.scope &&
          (!completed.scope.accountID ||
            completed.scope.accountID === accountID)
        )
          return;
        yield* update((s) => ({ ...s, refreshing: true }));
        yield* refreshOnce(accountID).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* update((s) => ({
                ...s,
                connected: false,
                refreshError: message(error),
              }));
              yield* log("error", "Engine unavailable", {
                detail: message(error),
              });
            }),
          ),
          Effect.ensuring(update((s) => ({ ...s, refreshing: false }))),
        );
        // Interruption has no result to share. A queued caller must do the refresh.
        yield* Ref.update(completedRefresh, (previous) => ({
          generation: previous.generation + 1,
          scope: { accountID },
        }));
      }),
    );
  });
  const setScheduler = (scheduler: boolean) =>
    mutations.withPermit(
      Effect.gen(function* () {
        const s = yield* Ref.get(state);
        if (!config.demo) {
          if (scheduler && !s.settings.scheduler) yield* backupPriorities;
          yield* storage.saveSettings({ ...s.settings, scheduler });
        }
        yield* update((s) => ({
          ...s,
          settings: { ...s.settings, scheduler },
        }));
        if (!config.demo) yield* applyPriorities;
        yield* log(
          "routing",
          `Reset-first scheduling ${scheduler ? "enabled" : "paused"}`,
        );
      }),
    );
  const setDisabled = (id: string, disabled: boolean) =>
    mutations.withPermit(
      Effect.gen(function* () {
        const account = (yield* Ref.get(state)).accounts.find(
          (a) => a.id === id,
        );
        if (!account)
          return yield* new InputError({
            status: 400,
            message: "Valid account id and disabled boolean required",
          });
        // A resumed account may have been skipped by an older full refresh.
        // Invalidate before the mutation: interruption can leave its outcome unknown.
        yield* invalidateRefreshCoverage;
        if (!config.demo) yield* engine.status(account, disabled);
        yield* update((s) => ({
          ...s,
          accounts: s.accounts.map((a) =>
            a.id === id ? { ...a, disabled } : a,
          ),
        }));
        yield* log(
          "account",
          `${account.provider} credential ${disabled ? "paused" : "resumed"}`,
        );
      }),
    );
  const clearRoutingCooldown = (id: string) =>
    mutations.withPermit(
      Effect.gen(function* () {
        const s = yield* Ref.get(state);
        const [account, duplicate] = s.accounts.filter((a) => a.id === id);
        if (
          config.demo ||
          !s.connected ||
          !account ||
          duplicate ||
          !hasRecoverableCooldown(account)
        )
          return yield* inactive();

        const verified = yield* verifyQuota(account, true);
        yield* update((s) => ({
          ...s,
          accounts: s.accounts.map((a) => (a.id === id ? verified : a)),
        }));
        if (verified.quotaError !== null) {
          yield* log(
            "routing",
            "Local cooldown unchanged. Waiting for Claude quota verification.",
          );
          return "pending" as const;
        }
        const cleared = yield* resetVerifiedCooldown(verified);
        yield* update((s) => ({
          ...s,
          accounts: s.accounts.map((a) => (a.id === id ? cleared : a)),
        }));
        return "cleared" as const;
      }),
    );
  const importAccount = Effect.fn("Application.importAccount")(function* (
    name: string,
    credential: JsonObject,
  ) {
    yield* mutations.withPermit(
      Effect.gen(function* () {
        yield* invalidateRefreshCoverage;
        yield* engine.request(`auth-files?name=${encodeURIComponent(name)}`, {
          method: "POST",
          body: credential,
        });
      }),
    );
    yield* refresh();
  });
  const oauthStatus = Effect.fn("Application.oauthStatus")(function* (
    state: string,
  ) {
    const status = yield* engine.request(
      `get-auth-status?state=${encodeURIComponent(state)}`,
    );
    if (record(status).status === "ok") {
      // Wait for any older refresh to finish before invalidating its account list.
      yield* mutations.withPermit(invalidateRefreshCoverage);
    }
    return status;
  });
  const [files, invalidate] = yield* Effect.cachedInvalidateWithTTL(
    engine.authFiles(3000),
    5000,
  );
  const codexLimit = (model?: string) =>
    files.pipe(
      Effect.map((files) => codexUsageLimit(files, model)),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* invalidate;
          yield* log("error", "Codex cooldown lookup failed", {
            detail: message(error),
          });
          return null;
        }),
      ),
    );
  return {
    snapshot,
    log,
    refresh,
    setScheduler,
    setDisabled,
    clearRoutingCooldown,
    importAccount,
    oauthStatus,
    codexLimit,
  };
});
export type ApplicationService = Effect.Success<typeof makeApplication>;
export class Application extends Context.Service<
  Application,
  ApplicationService
>()("cli-proxy/Application") {}
export const ApplicationLive = Layer.effect(Application, makeApplication);
