"use strict";

const TIME_ZONE = "Europe/Vienna";
const ORDERS_OPEN_FROM = (process.env.ORDERS_OPEN_FROM ?? "").trim();
const ORDERS_OPEN_UNTIL = (process.env.ORDERS_OPEN_UNTIL ?? "2026-12-31T09:00:00+01:00").trim();

function validDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function parseOrderBoundary(value) {
  if (!value) return null;
  if (validDay(value)) {
    // Historical date-only configuration means midnight in Austria, rather
    // than midnight on whichever host happens to run the process.
    const utcMidnight = Date.parse(`${value}T00:00:00Z`);
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE,
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(utcMidnight));
    const hour = Number(parts.find(part => part.type === "hour").value);
    const minute = Number(parts.find(part => part.type === "minute").value);
    return utcMidnight - (hour * 60 + minute) * 60000;
  }
  // Precise boundaries require an explicit offset/Z. Reject normalized invalid
  // dates and host-dependent strings such as 31/12/2026 09:00.
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value)
    || !validDay(value.slice(0, 10))) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function orderWindowStatus(now = Date.now()) {
  const point = now instanceof Date ? now.valueOf() : Number(now);
  const from = parseOrderBoundary(ORDERS_OPEN_FROM), until = parseOrderBoundary(ORDERS_OPEN_UNTIL);
  if (!Number.isFinite(point) || (ORDERS_OPEN_FROM && from === null) || (ORDERS_OPEN_UNTIL && until === null)) {
    return { open: false, reason: "configuration_error", closesAt: null };
  }
  const closesAt = until === null ? null : new Date(until).toISOString();
  if (from !== null && point < from) return { open: false, reason: "not_yet", opensAt: ORDERS_OPEN_FROM, closesAt };
  if (until !== null && point >= until) return { open: false, reason: "season_over", closedSince: ORDERS_OPEN_UNTIL, closesAt };
  return { open: true, opensAt: from === null ? null : ORDERS_OPEN_FROM, closesAt };
}

module.exports = { ORDERS_OPEN_FROM, ORDERS_OPEN_UNTIL, parseOrderBoundary, orderWindowStatus };
