"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  commandModel,
  fetchSummary,
  hubOrigin,
  hubUrlFor,
  selectUserValue,
  settleSummary,
  statusBarText,
  validateSummary,
} = require("../summary-client");

const observedAt = "2026-11-29T00:00:00.000Z";

function section(id, summary = `${id} ready`, state = "ok") {
  return { id, label: id, summary, details: [`${id} detail`], state };
}

const sections = ["claude", "openai", "grok", "antigravity", "activity"].map((id) => section(id));

function jsonResponse(body, extra = {}) {
  return {
    ok: true,
    json: async () => body,
    ...extra,
  };
}

test("uses only the hub origin and accepts a complete summary", async () => {
  let requestedUrl = "";
  let request = null;
  const summary = await fetchSummary("http://127.0.0.1:3789/a/path?ignored=yes", {
    fetchImpl: async (url, init) => {
      requestedUrl = url;
      request = init;
      return jsonResponse({ success: true, data: { version: 1, observedAt, sections } });
    },
  });
  assert.equal(requestedUrl, "http://127.0.0.1:3789/api/ide/v1/summary");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.Accept, "application/json");
  assert.equal(summary.sections.length, 5);
  assert.equal(summary.source, "hub");
});

test("fills missing providers as unavailable without hiding reported usage", () => {
  const summary = validateSummary({
    version: 1,
    observedAt,
    sections: [section("claude", "72% session")],
  });
  assert.equal(summary.sections.find((item) => item.id === "antigravity").state, "unavailable");
  assert.equal(summary.sections.find((item) => item.id === "antigravity").summary, "Not reported by the hub.");
  assert.equal(summary.sections.find((item) => item.id === "activity").state, "unavailable");
  const status = statusBarText(summary);
  assert.equal(status.state, "ok");
  assert.match(status.text, /72% session/);
  assert.doesNotMatch(status.text, /Not reported/);
});

test("refresh command model reports usage, then stale usage", () => {
  const live = validateSummary({
    version: 1,
    observedAt,
    sections: [section("claude", "72% session")],
  });
  const ready = commandModel(live);
  assert.equal(ready.phase, "ready");
  assert.equal(ready.statusState, "ok");
  assert.match(ready.statusBar, /72% session/);
  assert.equal(ready.sections.find((item) => item.id === "antigravity").state, "unavailable");
  const stale = commandModel(settleSummary(live, "Hub request failed (HTTP 503)."));
  assert.equal(stale.phase, "stale");
  assert.match(stale.statusBar, /72% session/);
  assert.equal(stale.sections.find((item) => item.id === "claude").state, "stale");
});

test("keeps last usage and marks it stale when a later refresh fails", () => {
  const live = validateSummary({
    version: 1,
    observedAt,
    sections: [section("claude", "72% session"), section("openai", "40% weekly")],
  });
  const stale = settleSummary(live, "Hub request failed (HTTP 503).");
  assert.equal(stale.source, "hub");
  assert.equal(stale.observedAt, observedAt);
  assert.equal(stale.sections.find((item) => item.id === "claude").state, "stale");
  assert.equal(stale.sections.find((item) => item.id === "claude").summary, "72% session");
  assert.match(stale.staleReason, /HTTP 503/);
  const status = statusBarText(stale);
  assert.equal(status.state, "stale");
  assert.match(status.text, /72% session/);
  assert.match(status.text, /40% weekly/);
  const again = settleSummary(stale, "Hub request failed (HTTP 503).");
  assert.equal(again.sections.find((item) => item.id === "claude").details.filter((detail) => detail.startsWith("Last refresh failed:")).length, 1);
});

test("does not invent usage when the hub has never responded", () => {
  const summary = settleSummary(null, "The hub did not respond within 20 seconds.");
  assert.equal(summary.source, "local");
  assert.equal(summary.sections.every((item) => item.state === "unavailable"), true);
  assert.match(statusBarText(summary).text, /did not respond/);
});

test("strips status-bar injections from hub text", () => {
  const summary = validateSummary({
    version: 1,
    observedAt,
    sections: [{
      id: "claude",
      label: "Claude $(zap)",
      summary: "$(beaker) 72%\nnext",
      details: ["window\u0000ok"],
      state: "ok",
    }],
  });
  assert.equal(summary.sections[0].label, "Claude");
  assert.equal(summary.sections[0].summary, "72% next");
  assert.equal(summary.sections[0].details[0], "window ok");
  assert.doesNotMatch(statusBarText(summary).text, /\$\(/);
});

test("rejects credential-bearing, non-http, and remote cleartext hub URLs", () => {
  assert.throws(() => hubOrigin("ftp://host"), /http or https/);
  assert.throws(() => hubOrigin("https://token@example.test"), /credentials/);
  assert.throws(() => hubOrigin("http://hub.example.test:3789"), /loopback/);
  assert.equal(hubOrigin("https://hub.example.test/ignored"), "https://hub.example.test");
  assert.equal(hubOrigin("http://[::1]:3789/path"), "http://[::1]:3789");
});

test("opens only fixed hub paths, including Antigravity analytics", () => {
  assert.equal(hubUrlFor("http://127.0.0.1:3789/a?q=1", "dashboard"), "http://127.0.0.1:3789/");
  assert.equal(hubUrlFor("http://127.0.0.1:3789", "monitor"), "http://127.0.0.1:3789/monitor");
  assert.equal(
    hubUrlFor("https://hub.example.test/base?ignored=yes#frag", "antigravityAnalytics"),
    "https://hub.example.test/analytics?tab=antigravity",
  );
  assert.equal(
    hubUrlFor("http://127.0.0.1:3789/a/path?q=1", "antigravityAnalytics"),
    "http://127.0.0.1:3789/analytics?tab=antigravity",
  );
  assert.throws(() => hubUrlFor("http://evil.example", "dashboard"), /loopback/);
});

test("ignores workspace and folder hub settings", () => {
  assert.equal(selectUserValue({
    workspaceValue: "http://evil.example",
    workspaceFolderValue: "http://10.0.0.8:3789",
    defaultValue: "http://127.0.0.1:3789",
  }, "fallback"), "http://127.0.0.1:3789");
  assert.equal(selectUserValue({
    globalValue: "https://hub.example.test",
    workspaceValue: "http://evil.example",
  }, "fallback"), "https://hub.example.test");
});

test("reports invalid protocol data", async () => {
  await assert.rejects(() => fetchSummary("https://example.test", {
    fetchImpl: async () => jsonResponse({ success: true, data: { version: 2 } }),
  }), /unsupported IDE summary/);
});

test("refuses a redirected or non-JSON summary", async () => {
  await assert.rejects(() => fetchSummary("https://hub.example.test", {
    fetchImpl: async () => jsonResponse(
      { success: true, data: { version: 1, observedAt, sections } },
      { url: "http://hub.example.test/api/ide/v1/summary" },
    ),
  }), /not trusted/);
  await assert.rejects(() => fetchSummary("https://hub.example.test", {
    fetchImpl: async () => ({
      ok: true,
      headers: { get: (name) => name === "content-type" ? "text/html" : "" },
      text: async () => "<html>nope</html>",
    }),
  }), /non-JSON/);
});

test("refuses an oversized summary body", async () => {
  await assert.rejects(() => fetchSummary("http://127.0.0.1:9", {
    fetchImpl: async () => ({
      ok: true,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ success: true, data: { pad: "x".repeat(300 * 1024) } }),
    }),
  }), /256 KiB/);
});

test("times out a hub that never answers", async () => {
  await assert.rejects(() => fetchSummary("http://127.0.0.1:3789", {
    timeoutMs: 20,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    }),
  }), /did not respond/);
});
