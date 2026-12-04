import assert from "node:assert/strict";
import test from "node:test";
import { dashboard as renderDashboard } from "./dashboard-fixture.ts";
import { startGateway } from "./server-fixture.ts";
import { dashboard } from "./test-helpers.ts";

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
