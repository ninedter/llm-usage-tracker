"use strict";

const SECTION_IDS = ["claude", "openai", "grok", "antigravity", "activity"];
const SECTION_STATES = new Set(["ok", "stale", "unavailable"]);
const HUB_LINKS = {
  dashboard: { pathname: "/", search: "" },
  monitor: { pathname: "/monitor", search: "" },
  antigravityAnalytics: { pathname: "/analytics", search: "tab=antigravity" },
};
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_HUB = "http://127.0.0.1:3789";

function isLoopback(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
}

function hubOrigin(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("The hub URL is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The hub URL must use http or https.");
  }
  if (url.username || url.password) {
    throw new Error("The hub URL must not contain credentials.");
  }
  if (!url.hostname) {
    throw new Error("The hub URL must include a host.");
  }
  // Cleartext is trusted only on loopback. Any other host has to be https so a
  // browser opening the dashboard cannot mix an https page with an http hub.
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new Error("Cleartext http hubs are limited to loopback. Use https for any other host.");
  }
  return url.origin;
}

function hubUrlFor(rawUrl, kind) {
  const link = HUB_LINKS[kind];
  if (!link) throw new Error("That hub destination is not available from the IDE.");
  const url = new URL(hubOrigin(rawUrl));
  url.username = "";
  url.password = "";
  url.pathname = link.pathname;
  url.search = link.search;
  url.hash = "";
  const expectedSearch = link.search ? `?${link.search}` : "";
  if (url.pathname !== link.pathname || url.search !== expectedSearch || url.hash) {
    throw new Error("That hub destination is not available from the IDE.");
  }
  return url.href;
}

function sanitizeText(value, max) {
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\$\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function sectionLabel(id) {
  return id === "activity" ? "Agent activity" : id[0].toUpperCase() + id.slice(1);
}

function emptySection(id, message) {
  return {
    id,
    label: sectionLabel(id),
    summary: message,
    details: [],
    state: "unavailable",
  };
}

function unavailableSummary(message, observedAt = new Date().toISOString()) {
  const summary = sanitizeText(message, 240) || "Hub unavailable.";
  return {
    version: 1,
    source: "local",
    observedAt,
    sections: SECTION_IDS.map((id) => emptySection(id, summary)),
  };
}

function validateSummary(data) {
  if (!data || data.version !== 1 || typeof data.observedAt !== "string" || !Array.isArray(data.sections)) {
    throw new Error("The hub returned an unsupported IDE summary.");
  }
  const sections = new Map();
  for (const section of data.sections) {
    if (!section || !SECTION_IDS.includes(section.id) || sections.has(section.id)) continue;
    if (typeof section.label !== "string" || typeof section.summary !== "string" ||
        !Array.isArray(section.details) || !SECTION_STATES.has(section.state) ||
        section.details.some((detail) => typeof detail !== "string")) continue;
    sections.set(section.id, {
      id: section.id,
      label: sanitizeText(section.label, 80) || sectionLabel(section.id),
      summary: sanitizeText(section.summary, 240) || "No summary received.",
      details: section.details.slice(0, 12).map((detail) => sanitizeText(detail, 240)).filter(Boolean),
      state: section.state,
    });
  }
  return {
    version: 1,
    source: "hub",
    observedAt: data.observedAt,
    sections: SECTION_IDS.map((id) => sections.get(id) || emptySection(id, "Not reported by the hub.")),
  };
}

function markStale(summary, message) {
  const reason = `Last refresh failed: ${sanitizeText(message, 180) || "Hub unavailable."}`;
  return {
    version: 1,
    source: "hub",
    observedAt: summary.observedAt,
    staleReason: reason,
    sections: summary.sections.map((section) => {
      const details = section.details.filter((detail) => !detail.startsWith("Last refresh failed:"));
      if (section.state === "unavailable") return { ...section, details };
      return { ...section, state: "stale", details: [...details, reason].slice(-12) };
    }),
  };
}

function settleSummary(previous, message) {
  if (previous && previous.source === "hub") return markStale(previous, message);
  return unavailableSummary(message);
}

function commandModel(summary) {
  const status = statusBarText(summary);
  return {
    phase: summary.source !== "hub" ? "unavailable" : summary.staleReason ? "stale" : "ready",
    statusBar: status.text,
    statusState: status.state,
    observedAt: summary.observedAt,
    staleReason: summary.staleReason || null,
    sections: summary.sections.map((section) => ({
      id: section.id,
      label: section.label,
      summary: section.summary,
      state: section.state,
      details: section.details.slice(),
    })),
  };
}

function statusBarText(summary) {
  const usable = (summary?.sections || []).filter((section) => section.state !== "unavailable" && section.summary);
  if (usable.length === 0) {
    const reason = sanitizeText(summary?.staleReason || summary?.sections?.[0]?.summary || "Unavailable", 96);
    return { state: "unavailable", text: reason || "Unavailable" };
  }
  const state = usable.some((section) => section.state === "stale") ? "stale" : "ok";
  const parts = usable.map((section) => {
    const name = section.id === "activity" ? "Agents" : section.label;
    return `${name} ${section.summary}`;
  });
  let text = parts.join(" · ");
  if (text.length > 96) text = `${text.slice(0, 95).trimEnd()}…`;
  return { state, text };
}

function summaryAge(observedAt, now = Date.now()) {
  const time = Date.parse(observedAt);
  if (Number.isNaN(time)) return "unknown age";
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return "just updated";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m old`;
  return `${Math.floor(minutes / 60)}h old`;
}

function statusTooltip(summary, now = Date.now()) {
  const lines = [
    `LLM Usage Tracker · ${summaryAge(summary.observedAt, now)}`,
    ...summary.sections.map((section) => `${section.label} (${section.state}): ${section.summary}`),
  ];
  if (summary.staleReason) lines.push(summary.staleReason);
  lines.push("Click for refresh, dashboard, monitor, and Antigravity analytics.");
  return lines.join("\n");
}

function selectUserValue(inspected, fallback) {
  if (!inspected || typeof inspected !== "object") return fallback;
  if (inspected.globalValue !== undefined && inspected.globalValue !== null) return inspected.globalValue;
  if (inspected.defaultValue !== undefined && inspected.defaultValue !== null) return inspected.defaultValue;
  return fallback;
}

function assertJsonContent(response) {
  const header = response.headers && typeof response.headers.get === "function"
    ? response.headers.get("content-type")
    : "";
  if (!header) return;
  if (!/(?:^|\/)json\b|\+json\b/i.test(header)) {
    throw new Error("The hub returned a non-JSON summary.");
  }
}

function assertFinalUrl(response, expected) {
  if (!response || typeof response.url !== "string" || response.url.length === 0) return;
  let finalUrl;
  try {
    finalUrl = new URL(response.url);
  } catch {
    throw new Error("The hub returned an untrusted summary URL.");
  }
  const expectedUrl = new URL(expected);
  if (finalUrl.username || finalUrl.password || finalUrl.origin !== expectedUrl.origin ||
      finalUrl.pathname !== expectedUrl.pathname || finalUrl.search || finalUrl.hash) {
    throw new Error("The hub redirected the summary request. Redirects are not trusted.");
  }
}

async function readSummaryBody(response) {
  const reader = response.body && typeof response.body.getReader === "function"
    ? response.body.getReader()
    : null;
  if (!reader) {
    if (typeof response.text === "function") {
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new Error("The hub response is larger than 256 KiB.");
      return JSON.parse(text);
    }
    if (typeof response.json === "function") return response.json();
    throw new Error("The hub returned an unreadable summary.");
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      try { await reader.cancel(); } catch { /* already over the cap */ }
      throw new Error("The hub response is larger than 256 KiB.");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(merged));
}

async function fetchSummary(rawUrl, { fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("This IDE does not provide a fetch implementation.");
  const origin = hubOrigin(rawUrl);
  const target = `${origin}/api/ide/v1/summary`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(target, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    assertFinalUrl(response, target);
    if (!response.ok) throw new Error(`Hub request failed (HTTP ${response.status}).`);
    assertJsonContent(response);
    let body;
    try {
      body = await readSummaryBody(response);
    } catch (error) {
      if (error instanceof Error && /256 KiB/.test(error.message)) throw error;
      throw new Error("The hub returned an unsupported IDE summary.");
    }
    if (!body || body.success !== true) throw new Error("The hub did not accept the IDE summary request.");
    return validateSummary(body.data);
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error("The hub did not respond within 20 seconds.");
    if (error instanceof Error && /redirect/i.test(error.message) && !/not trusted/.test(error.message)) {
      throw new Error("The hub redirected the summary request. Redirects are not trusted.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  DEFAULT_HUB,
  HUB_LINKS,
  MAX_BODY_BYTES,
  SECTION_IDS,
  commandModel,
  fetchSummary,
  hubOrigin,
  hubUrlFor,
  sanitizeText,
  selectUserValue,
  settleSummary,
  statusBarText,
  statusTooltip,
  summaryAge,
  unavailableSummary,
  validateSummary,
};
