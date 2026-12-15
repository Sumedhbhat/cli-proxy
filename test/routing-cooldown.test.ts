import assert from "node:assert/strict";
import test from "node:test";
import { quotaReplenished } from "../src/routing-cooldown.ts";
import { quota } from "./application-fixture.ts";
import { dashboard as renderDashboard } from "./dashboard-fixture.ts";
import { startGateway } from "./server-fixture.ts";
import { dashboard } from "./test-helpers.ts";

test("replenishment requires a balance increase with evidence of a reset", () => {
  const before = { ...quota(45), availableResets: 3 };
  assert.equal(quotaReplenished(null, quota(100)), false);
  assert.equal(quotaReplenished(before, quota(100)), true);
  assert.equal(quotaReplenished(quota(0), quota(96)), true);
  assert.equal(quotaReplenished(before, quota(46)), false);
  assert.equal(
    quotaReplenished(before, { ...quota(45), availableResets: 2 }),
    false,
  );
  assert.equal(
    quotaReplenished(before, { ...quota(96), availableResets: 2 }),
    true,
  );
});

test(
  "Claude quota and local cooldown are visible together and recovery is scoped to one credential",
  { timeout: 30000 },
  async (t) => {
    const retryAt = new Date(Date.now() + 86400000).toISOString();
    const opus = {
      scope: "model",
      model_key: "claude-opus-5-5",
      reason: "credential_quota",
      retry_at: retryAt,
      raw_error: "private upstream error",
    };
    const file = (id: string) => ({
      id: `engine-${id}`,
      auth_index: id,
      name: `${id}.json`,
      provider: "claude",
      supports_quota: true,
      status: "error",
      disabled: false,
      runtime_only: false,
      cooldowns: [opus],
    });
    const files = [
      file("cooled"),
      file("also-cooled"),
      file("stale-observation"),
      { ...file("disabled"), disabled: true },
      { ...file("runtime"), runtime_only: true },
      { ...file("fallback"), auth_index: undefined },
      {
        ...file("expired"),
        cooldowns: [
          { ...opus, retry_at: new Date(Date.now() - 60_000).toISOString() },
        ],
      },
      {
        ...file("mixed"),
        cooldowns: [opus, { ...opus, reason: "unauthorized" }],
      },
    ];
    const resets: unknown[] = [];
    const unexpected: string[] = [];
    let usageExhausted = false;
    const { base } = await startGateway(t, async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      const path = req.url;
      if (path === "/v0/management/auth-files") {
        res.end(JSON.stringify({ files }));
      } else if (path === "/v0/management/config") {
        res.end('{"routing":{}}');
      } else if (path === "/v0/management/quota/fetch") {
        res.end(
          JSON.stringify({
            five_hour: { utilization: 3, resets_at: retryAt },
            seven_day: { utilization: 0, resets_at: retryAt },
            seven_day_opus: {
              utilization: usageExhausted ? 100 : 0,
              resets_at: retryAt,
            },
          }),
        );
      } else if (path === "/v8/management/routing/cooldown/reset") {
        resets.push({
          method: req.method,
          authorization: req.headers.authorization,
          body,
        });
        files.find((entry) => entry.auth_index === body.auth_index)!.cooldowns =
          [];
        res.end(JSON.stringify({ status: "ok", auth_index: body.auth_index }));
      } else {
        unexpected.push(String(path));
        res.writeHead(404).end("{}");
      }
    });
    const state = async () => dashboard(await fetch(base + "/api/state"));
    const clear = (payload: unknown, origin = base) =>
      fetch(base + "/api/account/cooldown/reset", {
        method: "POST",
        headers: { origin, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    const refresh = await fetch(base + "/api/refresh", { method: "POST" });
    assert.deepEqual(await refresh.json(), { ok: true, error: null });
    const before = await state();
    assert.doesNotMatch(
      JSON.stringify(before),
      /private upstream error|management-test/,
    );
    const { main } = await renderDashboard(t, before);
    const row = main.innerHTML
      .match(/<article class="account-row">[^]*?<\/article>/g)
      ?.find((row) => row.includes('data-id="cooled"'));
    assert.ok(row);
    assert.match(
      row,
      /Local routing cooldown.*claude-opus-5-5.*credential quota.*until/,
    );
    assert.match(row, /Claude reports quota remaining/);
    assert.match(row, /Clear local cooldown/);
    assert.match(row, /97%/);
    assert.match(row, /100%/);

    assert.equal((await clear({})).status, 400);
    assert.equal(
      (await clear({ id: "cooled" }, "https://other.example")).status,
      403,
    );
    for (const id of [
      "unknown",
      "disabled",
      "runtime",
      "engine-fallback",
      "expired",
      "mixed",
    ]) {
      assert.equal((await clear({ id })).status, 409, id);
    }
    files.find((entry) => entry.auth_index === "stale-observation")!.cooldowns =
      [];
    assert.equal((await clear({ id: "stale-observation" })).status, 409);
    usageExhausted = true;
    assert.equal((await clear({ id: "cooled" })).status, 409);
    assert.deepEqual(resets, []);
    const { main: exhaustedDashboard } = await renderDashboard(
      t,
      await state(),
    );
    const exhaustedRow = exhaustedDashboard.innerHTML
      .match(/<article class="account-row">[^]*?<\/article>/g)
      ?.find((row) => row.includes('data-id="cooled"'));
    assert.ok(exhaustedRow);
    assert.match(exhaustedRow, /Local routing cooldown/);
    assert.doesNotMatch(
      exhaustedRow,
      /Claude reports quota remaining|Clear local cooldown/,
    );

    usageExhausted = false;
    const results = await Promise.all([
      clear({ id: "cooled", auth_index: "also-cooled" }),
      clear({ id: "cooled" }),
    ]);
    assert.deepEqual(
      results.map((response) => response.status).sort(),
      [200, 409],
    );
    assert.deepEqual(await results.find((response) => response.ok)?.json(), {
      ok: true,
    });
    assert.deepEqual(resets, [
      {
        method: "POST",
        authorization: "Bearer management-test",
        body: { auth_index: "cooled" },
      },
    ]);
    const after = await state();
    assert.deepEqual(
      after.accounts.find((a) => a.id === "cooled")?.routingCooldowns,
      [],
    );
    assert.equal(
      after.accounts.find((a) => a.id === "also-cooled")?.routingCooldowns
        ?.length,
      1,
    );
    assert.deepEqual(
      after.accounts.find((a) => a.id === "cooled")?.quota?.windows,
      before.accounts.find((a) => a.id === "cooled")?.quota?.windows,
    );
    assert.deepEqual(unexpected, []);
  },
);

test(
  "Claude recovery uses one fresh quota read and never replays a clear against a new limit",
  { timeout: 30000 },
  async (t) => {
    const file = {
      name: "claude.json",
      auth_index: "claude",
      provider: "claude",
      status: "error",
      cooldowns: [
        {
          scope: "credential",
          reason: "credential_quota",
          retry_at: new Date(Date.now() + 3600000).toISOString(),
        },
      ],
    };
    let weeklyUsed = 55;
    let shortUsed = 100;
    let opusUsed = 0;
    let throttled = false;
    let replaceDuringCheck = false;
    let reads = 0;
    let clears = 0;
    const newCooldown = () => {
      file.cooldowns = [
        {
          scope: "credential",
          reason: "credential_quota",
          retry_at: new Date(Date.now() + (reads + 1) * 3600000).toISOString(),
        },
      ];
    };
    const { base } = await startGateway(t, async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      switch (req.url) {
        case "/v0/management/auth-files":
          return void res.end(JSON.stringify({ files: [file] }));
        case "/v0/management/config":
          return void res.end('{"routing":{}}');
        case "/v0/management/api-call":
          reads++;
          if (replaceDuringCheck) newCooldown();
          return void res.end(
            JSON.stringify({
              status_code: throttled ? 429 : 200,
              body: {
                five_hour: { utilization: shortUsed, resets_at: null },
                seven_day: { utilization: weeklyUsed },
                seven_day_opus: { utilization: opusUsed },
              },
            }),
          );
        case "/v8/management/routing/cooldown/reset":
          assert.deepEqual(JSON.parse(raw), { auth_index: "claude" });
          clears++;
          file.cooldowns = [];
          return void res.end('{"status":"ok","auth_index":"claude"}');
        default:
          res.writeHead(404).end("{}");
      }
    });
    const refresh = async () => {
      const r = await fetch(base + "/api/refresh", { method: "POST" });
      assert.deepEqual(await r.json(), { ok: true, error: null });
      return dashboard(await fetch(base + "/api/state"));
    };
    const clear = () =>
      fetch(base + "/api/account/cooldown/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "claude" }),
      });
    await refresh();
    throttled = true;
    shortUsed = weeklyUsed = 0;
    await refresh();
    assert.equal(clears, 0);
    throttled = false;
    const before = reads;
    assert.deepEqual((await refresh()).accounts[0].routingCooldowns, []);
    assert.equal(reads, before + 1);
    assert.equal(clears, 1);

    // A later upstream refusal with the same healthy balance must stick.
    newCooldown();
    await refresh();
    assert.equal(clears, 1);
    throttled = true;
    const queued = await clear();
    assert.equal(queued.status, 202);
    assert.deepEqual(await queued.json(), { ok: true, pending: true });
    const pending = await refresh();
    assert.equal(pending.accounts[0].cooldownCheckPending, true);
    const { main } = await renderDashboard(t, pending);
    assert.match(main.innerHTML, /Cooldown still active/);
    assert.doesNotMatch(main.innerHTML, /Clear local cooldown/);
    assert.equal(clears, 1);
    throttled = false;
    assert.equal((await refresh()).accounts[0].cooldownCheckPending, false);
    assert.equal(clears, 2);

    newCooldown();
    await refresh();
    throttled = true;
    assert.equal((await clear()).status, 202);
    newCooldown();
    throttled = false;
    await refresh();
    assert.equal(clears, 2);

    shortUsed = 100;
    await refresh();
    shortUsed = 0;
    opusUsed = 100;
    await refresh();
    assert.equal(clears, 2);
    opusUsed = 0;
    replaceDuringCheck = true;
    await refresh();
    replaceDuringCheck = false;
    await refresh();
    assert.equal(clears, 2);

    // A new cooldown already present at the start of a refresh must not
    // inherit the exhausted balance observed under the previous one.
    for (const missedRead of [false, true]) {
      shortUsed = 100;
      await refresh();
      newCooldown();
      shortUsed = 0;
      if (missedRead) {
        throttled = true;
        await refresh();
        throttled = false;
      }
      const replacement = await refresh();
      assert.equal(clears, 2);
      assert.equal(
        replacement.accounts[0].routingCooldowns?.[0].retryAt,
        file.cooldowns[0].retry_at,
      );
    }
    assert.equal((await clear()).status, 200);
    assert.equal(clears, 3);
  },
);
