// Bewusst OHNE Express/Framework gebaut, nur mit Node.js-Bordmitteln
// (Node 24.22.1 kann alles Nötige schon selbst: eingebauter http-Server,
// eingebautes fetch() für Resend, eingebautes process.loadEnvFile() statt
// dem "dotenv"-Paket). Vorteil: kein "npm install" nötig, nichts, was beim
// Hosting-Anbieter mal fehlschlagen oder veralten kann – einfach `node
// src/server.js` starten, fertig.

try {
  process.loadEnvFile(); // lädt .env, falls vorhanden; sonst einfach ignorieren
} catch (err) {
  if (err.code !== "ENOENT") throw err;
  console.log("[server] Keine .env-Datei gefunden – laufe mit Standardwerten/Platzhaltern.");
}

const http = require("http");
const crypto = require("crypto");

const store = require("./store");
const {
  sendCustomerConfirmation,
  sendOwnerNotification,
  sendContactNotification,
  sendContactConfirmation,
  sendBookingNotification,
  sendBookingConfirmation,
  computeAbholzeit,
  sendDailyDigest,
  slotForDay,
  isoDay,
  formatGermanDate,
  getEmailRuntimeConfig,
} = require("./email");
const { generateReservationPdf } = require("./invoice");
const { getProduct } = require("./catalog");
const { pickupOptions, PICKUP_FIRST_DAY, TIME_ZONE, calendarDate, viennaDateOnly } = require("./pickup");
const { renderOrdersPage } = require("./admin-orders-page");
const adminAuth = require("./admin-auth");
const { createSalesInvoiceHandler } = require("./sales-invoice-api");

const PORT = process.env.PORT || 4000;
const handleSalesInvoice = createSalesInvoiceHandler({ store, authorize: adminAuthorized, sendJson, readJsonBody });

// ---------------------------------------------------------------------------
// Verkaufsfenster
//
// Reservierungen sind standardmäßig sofort offen. Der Abholbeginn ist davon
// getrennt im Abholkalender geregelt. Eine explizite ORDERS_OPEN_FROM-Sperre
// bleibt für den Betrieb möglich; zur Vorbestellöffnung muss sie leer sein.
//
// Umstellen ohne Code-Änderung über die Umgebungsvariable ORDERS_OPEN_FROM
// (Format JJJJ-MM-TT, Ortszeit Österreich). Beispiele:
//   ORDERS_OPEN_FROM=2026-11-01   -> ab 1. November 2026, 00:00 Uhr
//   ORDERS_OPEN_FROM=              -> sofort offen (leerer Wert = keine Sperre)
// Optional lässt sich mit ORDERS_OPEN_UNTIL auch ein Ende setzen, z.B. nach
// Silvester: ORDERS_OPEN_UNTIL=2027-01-01
// ---------------------------------------------------------------------------
const ORDERS_OPEN_FROM = (process.env.ORDERS_OPEN_FROM ?? "").trim();
const ORDERS_OPEN_UNTIL = (process.env.ORDERS_OPEN_UNTIL ?? "2027-01-01").trim();
const ORDER_TEST_KEY = (process.env.ORDER_TEST_KEY || "").trim();
const ORDER_TEST_EMAIL = (process.env.ORDER_TEST_EMAIL || "").trim().toLowerCase();
const ORDER_TEST_MAX_VALUE = Number(process.env.ORDER_TEST_MAX || 2);
const ORDER_TEST_MAX = Number.isInteger(ORDER_TEST_MAX_VALUE) && ORDER_TEST_MAX_VALUE >= 1 && ORDER_TEST_MAX_VALUE <= 10
  ? ORDER_TEST_MAX_VALUE
  : 0;
const ORDER_TEST_UNTIL = (process.env.ORDER_TEST_UNTIL || "").trim();

/**
 * Wandelt "2026-11-01" in einen Zeitpunkt um, der Mitternacht österreichischer
 * Zeit entspricht, mit dem jeweiligen Sommer-/Winterzeitoffset. Ungültige
 * Kalenderdaten liefern null und führen in shopStatus zu einer Sperre.
 */
function parseViennaDate(value) {
  if (!calendarDate(value)) return null;
  // Derive the UTC offset for Austrian midnight, including summer time.
  const utcMidnight = Date.parse(`${value}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE,
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(utcMidnight));
  const hours = Number(parts.find(part => part.type === "hour").value);
  const minutes = Number(parts.find(part => part.type === "minute").value);
  return utcMidnight - (hours * 60 + minutes) * 60000;
}

/** Ist der Shop gerade für Reservierungen offen? */
function shopStatus(now = Date.now()) {
  const from = parseViennaDate(ORDERS_OPEN_FROM);
  const until = parseViennaDate(ORDERS_OPEN_UNTIL);

  if ((ORDERS_OPEN_FROM && from === null) || (ORDERS_OPEN_UNTIL && until === null)) {
    return { open: false, reason: "configuration_error" };
  }

  if (from !== null && now < from) {
    return { open: false, reason: "not_yet", opensAt: ORDERS_OPEN_FROM };
  }
  if (until !== null && now >= until) {
    return { open: false, reason: "season_over", closedSince: ORDERS_OPEN_UNTIL };
  }
  return { open: true, opensAt: from !== null ? ORDERS_OPEN_FROM : null };
}

// Nur diese Herkünfte dürfen das Backend aufrufen. Weitere (z.B. eine eigene
// Domain) über die Umgebungsvariable ALLOWED_ORIGINS ergänzen, kommagetrennt.
const DEFAULT_ORIGINS = [
  "https://lindner-fireworks.netlify.app",
  "https://feuerwerk-lindner.at",
  "https://www.feuerwerk-lindner.at",
  "http://localhost:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:5501",
  "http://127.0.0.1:5501",
];

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean)
    .concat(DEFAULT_ORIGINS)
);

function setCorsHeaders(req, res) {
  const origin = (req.headers.origin || "").replace(/\/$/, "");
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Lindner-Test-Key");
}

// ---------------------------------------------------------------------------
// Einfaches Rate Limiting im Arbeitsspeicher. Verhindert, dass jemand per
// Skript den ganzen Lagerbestand leerbestellt oder das Kontaktformular als
// Mail-Schleuder missbraucht. Reicht für einen Shop dieser Größe völlig; bei
// einem Neustart des Servers werden die Zähler zurückgesetzt, was unkritisch ist.
// ---------------------------------------------------------------------------
const rateBuckets = new Map();

function clientIp(req) {
  // This relies on the deployment's HTTP ingress sanitizing X-Forwarded-For.
  // Do not expose this server through a direct TCP proxy.
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress || "unbekannt";
}

/** Gibt true zurück, wenn die Anfrage erlaubt ist. */
function rateLimitOk(req, bucket, maxRequests, windowMs) {
  const key = `${bucket}:${clientIp(req)}`;
  const now = Date.now();
  const entry = rateBuckets.get(key);

  if (!entry || now > entry.resetAt) {
    if (!entry && rateBuckets.size >= 5000) return false;
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxRequests) return false;
  entry.count += 1;
  return true;
}

// Alte Einträge gelegentlich aufräumen, damit die Map nicht unbegrenzt wächst.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateBuckets) {
    if (now > entry.resetAt) rateBuckets.delete(key);
  }
}, 10 * 60 * 1000).unref();

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function adminAuthorized(req) {
  // The URL never supplies credentials. Browser sessions and explicit Bearer
  // credentials are both supported; sessions require same-origin mutations.
  return adminAuth.authorize(req);
}

function adminHtml(res, html) {
  // Native form POSTs send Origin:null under no-referrer. Keep the real
  // same-origin header for login/logout while suppressing off-site referrers.
  res.setHeader("Referrer-Policy", "same-origin");
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => "'sha256-" + crypto.createHash("sha256").update(match[1]).digest("base64") + "'");
  res.setHeader("Content-Security-Policy", `default-src 'none'; script-src ${hashes.join(" ") || "'none'"}; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  res.end(html);
}

async function handleAdminLogin(req, res, url) {
  if (req.method === "GET") return adminHtml(res, adminAuth.loginPage(url.searchParams.get("next")));
  if (!adminAuth.sameOrigin(req)) return sendJson(res, 403, { ok: false, error: "origin_forbidden" });
  if (!rateLimitOk(req, "admin-login", 10, 15 * 60 * 1000)) return sendJson(res, 429, { ok: false, error: "rate_limited" });
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
    return sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
  }
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > 4096) return sendJson(res, 413, { ok: false, error: "payload_too_large" });
  }
  const fields = new URLSearchParams(body);
  const keys = fields.getAll("key");
  if (keys.length !== 1 || !adminAuth.issueSession(req, res, keys[0])) return sendJson(res, 401, { ok: false, error: "unauthorized" });
  res.writeHead(303, { Location: adminAuth.safeNext(fields.get("next")), "Cache-Control": "no-store" });
  res.end();
}

function testAccessAuthorized(req) {
  if (!ORDER_TEST_KEY || !ORDER_TEST_EMAIL || ORDER_TEST_MAX < 1) return false;
  const until = Date.parse(ORDER_TEST_UNTIL);
  if (!ORDER_TEST_UNTIL || Number.isNaN(until) || Date.now() >= until) return false;
  const supplied = String(req.headers["x-lindner-test-key"] || "");
  const expected = Buffer.from(ORDER_TEST_KEY);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function inquiryHash(kind, payload) {
  return crypto.createHash("sha256").update(JSON.stringify({ kind, payload })).digest("hex");
}

async function dispatchInquiryEmails(inquiry) {
  inquiry = (await store.getInquiries()).find((entry) => entry.id === inquiry.id) || inquiry;
  const data = inquiry.payload;
  const isBooking = inquiry.kind === "booking";
  let emails = inquiry.emails;

  if (emails.ownerMailResult.state !== "accepted") {
    const result = await (isBooking
      ? sendBookingNotification({ ...data, requestId: inquiry.id, idempotencyKey: emails.ownerMailResult.idempotencyKey })
      : sendContactNotification({ ...data, requestId: inquiry.id, idempotencyKey: emails.ownerMailResult.idempotencyKey })
    ).catch((err) => ({ ok: false, state: "unknown", error: err?.name || "mail_error" }));
    emails = {
      ...emails,
      ownerMailResult: { ...emails.ownerMailResult, ...publicMailResult(result), updatedAt: new Date().toISOString() },
    };
    inquiry = await store.updateInquiry(inquiry.id, { emails });
  }

  if (emails.ownerMailResult.state === "accepted" && emails.customerMailResult.state !== "accepted") {
    const result = await (isBooking
      ? sendBookingConfirmation({ ...data, requestId: inquiry.id, idempotencyKey: emails.customerMailResult.idempotencyKey })
      : sendContactConfirmation({ ...data, requestId: inquiry.id, idempotencyKey: emails.customerMailResult.idempotencyKey })
    ).catch((err) => ({ ok: false, state: "unknown", error: err?.name || "mail_error" }));
    emails = {
      ...emails,
      customerMailResult: { ...emails.customerMailResult, ...publicMailResult(result), updatedAt: new Date().toISOString() },
    };
    inquiry = await store.updateInquiry(inquiry.id, { emails });
  }
  return { inquiry, emails };
}

function hasPickupRoute() {
  try {
    const url = new URL(process.env.ABHOL_ANFAHRT_URL || "");
    return url.protocol === "https:" && ["maps.app.goo.gl", "www.google.com", "maps.google.com", "maps.apple.com"].includes(url.hostname);
  } catch {
    return false;
  }
}

function emailServiceReady({ requirePickup = false } = {}) {
  const mailReady = Boolean(
    process.env.RESEND_API_KEY
    && process.env.RESEND_FROM
    && !/@resend\.dev/i.test(process.env.RESEND_FROM)
    && process.env.OWNER_EMAIL
  );
  if (!mailReady) return false;
  return !requirePickup || Boolean(process.env.ABHOL_ADRESSE?.trim() && hasPickupRoute());
}

function publicMailResult(result) {
  return {
    ok: result?.ok === true,
    state: result?.state || (result?.ok ? "accepted" : "failed"),
    providerId: result?.providerId || null,
    status: result?.status || null,
    error: result?.error || null,
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error("payload_too_large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function handleGetProducts(req, res) {
  const products = await store.getProducts();
  // Das Volume bewahrt auch Bestandsdaten ausgelisteter Artikel fuer Historie
  // und Rueckbuchungen. Oeffentlich erscheinen nur Artikel im aktiven Katalog.
  sendJson(res, 200, products.filter((product) => getProduct(product.id)));
}

async function dispatchReservationEmails(order) {
  order = await store.getOrderById(order.id) || order;
  let emails = {
    customerMailResult: {
      ok: false,
      state: "pending",
      idempotencyKey: `reservation/customer/${order.id}`,
      ...(order.emails?.customerMailResult || {}),
    },
    ownerMailResult: {
      ok: false,
      state: "pending",
      idempotencyKey: `reservation/owner/${order.id}`,
      ...(order.emails?.ownerMailResult || {}),
    },
  };

  if ((order.status || "reserved") === "cancelled" || order.stockRelease) {
    return { order, emails, cancelled: true };
  }

  const publicBaseUrl = process.env.PUBLIC_BASE_URL || "";
  const abholscheinUrl = publicBaseUrl ? `${publicBaseUrl.replace(/\/$/, "")}/api/abholschein/${order.id}` : null;
  let abholscheinPdf = null;
  try {
    abholscheinPdf = await generateReservationPdf(order);
  } catch (err) {
    console.error("[order] Abholschein konnte nicht erzeugt werden, Mail geht ohne Anhang raus:", err);
  }

  if (emails.customerMailResult.state !== "accepted") {
    const result = await sendCustomerConfirmation({
      ...order,
      idempotencyKey: emails.customerMailResult.idempotencyKey,
      abholscheinPdf,
    }).catch((err) => ({ ok: false, state: "unknown", error: err?.name || "mail_error" }));
    emails.customerMailResult = {
      ...emails.customerMailResult,
      ok: result.ok === true,
      state: result.state || (result.ok ? "accepted" : "failed"),
      providerId: result.providerId || null,
      status: result.status || null,
      error: result.error || null,
      updatedAt: new Date().toISOString(),
    };
    try { order = await store.updateOrder(order.id, { emails }); }
    catch (err) { console.error("[order] Kunden-Mailstatus konnte nicht gespeichert werden:", err); }
  }

  if (emails.ownerMailResult.state !== "accepted") {
    order = await store.getOrderById(order.id) || order;
    if ((order.status || "reserved") === "cancelled" || order.stockRelease) {
      return { order, emails, cancelled: true };
    }
    const result = await sendOwnerNotification({
      ...order,
      abholscheinUrl,
      abholscheinPdf,
      occurredAt: order.createdAt,
      idempotencyKey: emails.ownerMailResult.idempotencyKey,
    }).catch((err) => ({ ok: false, state: "unknown", error: err?.name || "mail_error" }));
    emails.ownerMailResult = {
      ...emails.ownerMailResult,
      ok: result.ok === true,
      state: result.state || (result.ok ? "accepted" : "failed"),
      providerId: result.providerId || null,
      status: result.status || null,
      error: result.error || null,
      updatedAt: new Date().toISOString(),
    };
    try { order = await store.updateOrder(order.id, { emails }); }
    catch (err) { console.error("[order] Betreiber-Mailstatus konnte nicht gespeichert werden:", err); }
  }

  return { order, emails };
}

// Erwarteter Body:
// {
//   customerName: "Max Mustermann",
//   customerEmail: "max@example.com",
//   customerPhone: "+43 660 1234567",   // optional
//   ageConfirmed: true,                 // Pflicht (Kategorie F2, ab 16)
//   pickupDate: "2026-11-20",           // aus /api/pickup-options
//   pickupTime: "14:20",               // Beginn des gewählten 10-Minuten-Fensters
//   items: [{ id: "aidos", qty: 2 }, ...]
// }
//
// Preis und Artikelname werden bewusst NICHT vom Frontend übernommen, sondern
// serverseitig aus src/catalog.js nachgeschlagen. Alles andere ließe sich über
// die Entwicklertools des Browsers manipulieren.
async function handlePostOrder(req, res, { testMode = false, receivedAt = new Date() } = {}) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "invalid_json" });
  }

  const { customerName, customerEmail, customerPhone, items: rawItems, ageConfirmed } = body || {};

  const requestId = body?.requestId;
  if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    return sendJson(res, 400, { ok: false, error: "invalid_request_id" });
  }
  const hashPayload = {customerName, customerEmail, customerPhone, rawItems, ageConfirmed};
  if (Object.prototype.hasOwnProperty.call(body, "pickupDate")) hashPayload.pickupDate = body.pickupDate;
  // Omit the new field entirely for legacy requests so their saved hash stays valid.
  if (Object.prototype.hasOwnProperty.call(body, "pickupTime")) hashPayload.pickupTime = body.pickupTime;
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex");
  if (!emailServiceReady({ requirePickup: true })) {
    return sendJson(res, 503, {ok: false, error: "service_not_ready"});
  }

  if (testMode) {
    if (String(customerEmail || "").trim().toLowerCase() !== ORDER_TEST_EMAIL) {
      return sendJson(res, 403, { ok: false, error: "test_email_mismatch" });
    }
    const orders = await store.getOrders();
    const isRetry = orders.some((entry) => entry.requestId === requestId);
    const testCount = orders.filter((entry) => entry.testMode === true && String(entry.customerEmail || "").toLowerCase() === ORDER_TEST_EMAIL).length;
    if (!isRetry && testCount >= ORDER_TEST_MAX) {
      return sendJson(res, 403, { ok: false, error: "test_limit_reached" });
    }
  }

  if (!customerName || !customerEmail || !Array.isArray(rawItems) || rawItems.length === 0) {
    return sendJson(res, 400, { ok: false, error: "invalid_request" });
  }

  if (typeof customerName !== "string" || !customerName.trim() || typeof customerEmail !== "string" || customerName.length > 100 || customerEmail.length > 200) {
    return sendJson(res, 400, { ok: false, error: "invalid_request" });
  }

  // Einfache Plausibilitätsprüfung der E-Mail-Adresse.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(customerEmail))) {
    return sendJson(res, 400, { ok: false, error: "invalid_email" });
  }

  // Altersbestätigung (Kategorie F2 darf nicht an unter 16-Jährige überlassen
  // werden, § 30 Abs. 1 PyroTG 2010 iVm § 15 Z 2).
  if (ageConfirmed !== true) {
    return sendJson(res, 400, { ok: false, error: "age_not_confirmed" });
  }

  if (rawItems.length > 50) {
    return sendJson(res, 400, { ok: false, error: "too_many_items" });
  }

  // ---------------------------------------------------------------------
  // Preise und Namen kommen AUSSCHLIESSLICH aus dem Katalog des Servers.
  // Was der Browser mitschickt, wird bis auf id und qty verworfen – sonst
  // könnte jeder über die Entwicklertools seinen eigenen Preis bestimmen.
  // ---------------------------------------------------------------------
  const items = [];
  const seen = new Set();

  for (const raw of rawItems) {
    const id = raw && typeof raw.id === "string" ? raw.id : null;
    const qty = raw ? Number(raw.qty) : NaN;

    if (!id || !Number.isInteger(qty) || qty < 1 || qty > 99) {
      return sendJson(res, 400, { ok: false, error: "invalid_item", productId: id });
    }
    if (seen.has(id)) {
      return sendJson(res, 400, { ok: false, error: "duplicate_item", productId: id });
    }
    seen.add(id);

    const product = getProduct(id);
    if (!product) {
      return sendJson(res, 400, { ok: false, error: "unknown_product", productId: id });
    }

    items.push({ id: product.id, name: product.name, price: product.price, qty });
  }

  // Bestand, Reservierung und Nummernzaehler werden gemeinsam ueber ein
  // wiederanlaufbares Journal gespeichert. Erst danach beginnt der Mailversand.
  // A retry uses the original stored appointment, even after a later cutoff.
  const previousOrder = (await store.getOrders()).find(order => order.requestId === requestId);
  if (previousOrder && previousOrder.requestHash !== requestHash) {
    return sendJson(res, 409, { ok: false, error: "request_conflict" });
  }
  const options = previousOrder ? [] : pickupOptions(receivedAt);
  const selected = options.find(option => option.date === body.pickupDate);
  if (!previousOrder && !selected) {
    return sendJson(res, 400, { ok: false,
      error: options.length ? "invalid_pickup_date" : "no_pickup_available" });
  }
  const selectedTime = selected?.timeSlots.find(slot => slot.time === body.pickupTime);
  if (!previousOrder && !selectedTime) {
    return sendJson(res, 400, { ok: false, error: "invalid_pickup_time",
      message: "Bitte lade die Abholzeiten neu und wähle ein gültiges 10-Minuten-Zeitfenster für deinen Abholtag." });
  }
  const abholtermin = previousOrder ? previousOrder.abholtermin
    : `${formatGermanDate(calendarDate(selected.date))}, ${selectedTime.label}`;
  const total = Math.round(items.reduce((sum, it) => sum + it.price * it.qty, 0) * 100) / 100;
  const createdAt = receivedAt;
  const transaction = await store.createReservation({
    requestId,
    requestHash,
    items,
    date: createdAt,
    orderBase: {
    id: crypto.randomUUID(),
    createdAt: createdAt.toISOString(),
    customerName,
    customerEmail,
    customerPhone: customerPhone ? String(customerPhone).slice(0, 40) : "",
    ageConfirmed: true,
    items,
    total,
    abholtermin,
    pickupDate: previousOrder ? previousOrder.pickupDate : selected.date,
    pickupTime: previousOrder ? previousOrder.pickupTime : selectedTime.time,
    pickupTimeWindow: previousOrder ? previousOrder.pickupTimeWindow : selectedTime.label,
    reservationDate: createdAt.toLocaleDateString("de-AT", { timeZone: "Europe/Vienna" }),
    testMode: testMode === true,
    },
  });
  if (!transaction.ok) {
    const status = transaction.reason === "request_conflict" ? 409
      : transaction.reason === "out_of_stock" ? 409 : 400;
    return sendJson(res, status, {
      ok: false,
      error: transaction.reason,
      productId: transaction.id,
      available: transaction.available,
    });
  }

  if ((transaction.order.status || "reserved") === "cancelled" || transaction.order.stockRelease) {
    return sendJson(res, 409, {
      ok: false,
      error: "reservation_cancelled",
      order: {
        id: transaction.order.id,
        reservationNumber: transaction.order.reservationNumber || null,
        status: "cancelled",
      },
      stockRelease: transaction.order.stockRelease || null,
    });
  }

  const dispatched = await dispatchReservationEmails(transaction.order);
  if (dispatched.cancelled) {
    return sendJson(res, 409, {
      ok: false,
      error: "reservation_cancelled",
      order: {
        id: dispatched.order.id,
        reservationNumber: dispatched.order.reservationNumber || null,
        status: "cancelled",
      },
      stockRelease: dispatched.order.stockRelease || null,
    });
  }
  sendJson(res, 200, {
    ok: true,
    duplicate: transaction.duplicate,
    order: dispatched.order,
    emails: dispatched.emails,
  });
}

// Liefert den PDF-Abholschein zu einer gespeicherten Reservierung aus (per
// Bestellungs-ID). Wird aus der internen Besitzer-Benachrichtigung heraus
// verlinkt, damit Lukas sie zu Hause direkt öffnen/ausdrucken kann.
async function handleGetAbholschein(req, res, orderId) {
  const auth = adminAuthorized(req);
  if (!auth.ok && auth.status === 401 && !req.headers.authorization) {
    const next = adminAuth.safeNext(`/api/abholschein/${orderId}`);
    res.writeHead(303, { Location: "/api/admin/login?next=" + encodeURIComponent(next), "Cache-Control": "no-store" });
    return res.end();
  }
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
  const order = await store.getOrderById(orderId);
  if (!order) {
    return sendJson(res, 404, { ok: false, error: "not_found" });
  }

  let pdfBuffer;
  try {
    pdfBuffer = await generateReservationPdf(order);
  } catch (err) {
    console.error("[abholschein] Fehler beim Erzeugen des PDF-Abholscheins:", err);
    return sendJson(res, 500, { ok: false, error: "pdf_generation_failed" });
  }

  res.writeHead(200, {
    "Content-Type": "application/pdf",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Disposition": `inline; filename="Abholschein-${order.reservationNumber || order.id}.pdf"`,
    "Content-Length": pdfBuffer.length,
  });
  res.end(pdfBuffer);
}

// Erwarteter Body: { requestId, name, email, subject, message }
async function handlePostContact(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "invalid_json" });
  }

  const { requestId, name, email, subject, message } = body || {};
  if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    return sendJson(res, 400, { ok: false, error: "invalid_request_id" });
  }
  if (!emailServiceReady()) return sendJson(res, 503, { ok: false, error: "service_not_ready" });
  if (!validContact(name, email) || typeof message !== "string" || !message.trim() || message.length > 10000 || (subject && (typeof subject !== "string" || subject.length > 200))) {
    return sendJson(res, 400, { ok: false, error: "invalid_request" });
  }

  const payload = { name, email, subject: subject || "", message };
  const created = await store.createInquiry({
    requestId,
    requestHash: inquiryHash("contact", payload),
    kind: "contact",
    payload,
    testMode: testAccessAuthorized(req) && String(email).trim().toLowerCase() === ORDER_TEST_EMAIL,
  });
  if (!created.ok) return sendJson(res, 409, { ok: false, error: created.reason, requestId });
  const dispatched = await dispatchInquiryEmails(created.inquiry);
  const ownerMailResult = dispatched.emails.ownerMailResult;
  const customerMailResult = dispatched.emails.customerMailResult;
  const pending = ownerMailResult.state === "unknown" || customerMailResult.state === "unknown";
  const status = ownerMailResult.ok ? 200 : pending ? 202 : 502;
  sendJson(res, status, {
    ok: ownerMailResult.ok === true,
    duplicate: created.duplicate,
    pending,
    requestId,
    confirmationSent: customerMailResult.ok === true,
    emails: {
      ownerMailResult: publicMailResult(ownerMailResult),
      customerMailResult: publicMailResult(customerMailResult),
    },
  });
}

// Erwarteter Body: { requestId, name, email, phone, occasion, date, location, message }
async function handlePostBooking(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "invalid_json" });
  }

  const { requestId, name, email, phone, occasion, date, location, message } = body || {};
  if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestId)) {
    return sendJson(res, 400, { ok: false, error: "invalid_request_id" });
  }
  if (!emailServiceReady()) return sendJson(res, 503, { ok: false, error: "service_not_ready" });
  if (!validContact(name, email) || typeof occasion !== "string" || !occasion.trim() || occasion.length > 200 || [phone, date, location, message].some(v => v != null && (typeof v !== "string" || v.length > 10000))) {
    return sendJson(res, 400, { ok: false, error: "invalid_request" });
  }

  const payload = {
    name, email, phone: phone || "", occasion, date: date || "", location: location || "", message: message || "",
  };
  const created = await store.createInquiry({
    requestId,
    requestHash: inquiryHash("booking", payload),
    kind: "booking",
    payload,
    testMode: testAccessAuthorized(req) && String(email).trim().toLowerCase() === ORDER_TEST_EMAIL,
  });
  if (!created.ok) return sendJson(res, 409, { ok: false, error: created.reason, requestId });
  const dispatched = await dispatchInquiryEmails(created.inquiry);
  const ownerMailResult = dispatched.emails.ownerMailResult;
  const customerMailResult = dispatched.emails.customerMailResult;
  const pending = ownerMailResult.state === "unknown" || customerMailResult.state === "unknown";
  const status = ownerMailResult.ok ? 200 : pending ? 202 : 502;
  sendJson(res, status, {
    ok: ownerMailResult.ok === true,
    duplicate: created.duplicate,
    pending,
    requestId,
    confirmationSent: customerMailResult.ok === true,
    emails: {
      ownerMailResult: publicMailResult(ownerMailResult),
      customerMailResult: publicMailResult(customerMailResult),
    },
  });
}

function validContact(name, email) {
  return typeof name === "string" && name.trim().length > 0 && name.length <= 100 && typeof email === "string" && email.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Serialise complete reservations, including persisted retry lookup and stock rollback.
// This store must run in ONE server process on ONE persistent volume.
let orderQueue = Promise.resolve();
function queueOrder(req, res, options) {
  const run = orderQueue.then(() => handlePostOrder(req, res, options));
  orderQueue = run.catch(() => {});
  return run;
}

let inquiryQueue = Promise.resolve();
function queueInquiry(handler, req, res) {
  const run = inquiryQueue.then(() => handler(req, res));
  inquiryQueue = run.catch(() => {});
  return run;
}

// ---------- Admin: manuelle Bestandskorrektur (z.B. bei Stornierung) ----------
// Nur per JSON-POST aufrufbar und nur
// mit dem geheimen ADMIN_KEY (als Umgebungsvariable in Railway gesetzt, nicht
// im Code). Ohne gesetzten ADMIN_KEY ist dieser Endpunkt komplett deaktiviert.
// ---------------------------------------------------------------------------
// Reservierungsübersicht fürs Handy
//
// Im Browser /api/admin/orders öffnen und mit dem ADMIN_KEY anmelden.
// Automationen verwenden Authorization: Bearer; kein Schlüssel in URLs.
//
// Zeigt alle Reservierungen nach Abholtag gruppiert, mit Name, Telefon,
// Artikeln und Summe. Bewusst als fertige HTML-Seite statt JSON, damit sie
// unterwegs ohne Hilfsmittel lesbar ist.
//
// Optional: &tag=2026-12-27 zeigt nur diesen einen Abholtag.
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function euro(n) {
  return Number(n || 0).toFixed(2).replace(".", ",") + " €";
}

/**
 * Sortierschlüssel aus dem Termin-Text ("Freitag, 04.12.2026, 13:00–16:00 Uhr")
 * -> "2026-12-04". Ohne erkennbares Datum kommt der Eintrag ans Ende.
 */
function terminSortKey(abholtermin) {
  const m = String(abholtermin || "").match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "9999-99-99";
}

function pickupTimeSortKey(order) {
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(order.pickupTime || "")) return order.pickupTime;
  // Historical broad time windows retain their stored start time; never recalculate them.
  const match = String(order.pickupTimeWindow || order.abholtermin || "").match(/\b([01]\d|2[0-3]):([0-5]\d)\b/);
  return match ? `${match[1]}:${match[2]}` : "99:99";
}

function comparePickupOrders(a, b) {
  return terminSortKey(a.abholtermin).localeCompare(terminSortKey(b.abholtermin))
    || pickupTimeSortKey(a).localeCompare(pickupTimeSortKey(b));
}

function groupOrdersByPickup(orders) {
  const groups = new Map();
  for (const o of orders) {
    const key = terminSortKey(o.abholtermin);
    if (!groups.has(key)) {
      const date = calendarDate(key);
      groups.set(key, { key, label: date ? formatGermanDate(date) : (o.abholtermin || "Termin noch offen"), orders: [] });
    }
    groups.get(key).orders.push(o);
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key))
    .map(group => ({ ...group, orders: group.orders.sort(comparePickupOrders) }));
}

// ---------------------------------------------------------------------------
// Tagesübersicht am Vorabend
//
// Prüft stündlich, ob es in Österreich gerade nach DIGEST_HOUR Uhr ist und ob
// morgen ein Abholtag mit mindestens einer Reservierung ansteht. Wenn ja, geht
// eine Übersichtsmail an OWNER_EMAIL.
//
// Bewusst kein Cron-Dienst: Der Server läuft ohnehin durch, und ein stündlicher
// Timer ist eine Abhängigkeit weniger. Damit ein Neustart nicht zu einer
// zweiten Mail führt, wird der zuletzt verschickte Tag auf dem Volume vermerkt.
//
//   DIGEST_HOUR=18       Uhrzeit (Ortszeit Österreich), Standard 18
//   DIGEST_ENABLED=false schaltet die Funktion ab
// ---------------------------------------------------------------------------
const DIGEST_HOUR = Number(process.env.DIGEST_HOUR || 18);
const DIGEST_ENABLED = (process.env.DIGEST_ENABLED || "true") !== "false";

function runtimeConfigEntry(name, effectiveValue, sourceWhenConfigured = "environment") {
  const configured = Object.prototype.hasOwnProperty.call(process.env, name);
  return {
    configuredValue: configured ? String(process.env[name]) : null,
    effectiveValue,
    source: configured ? sourceWhenConfigured : "code-default",
  };
}

function createRuntimeConfigSnapshot() {
  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    description: "Allowlisted effective runtime configuration. Credential secrets are deliberately excluded.",
    values: {
      ...getEmailRuntimeConfig(),
      ORDERS_OPEN_FROM: runtimeConfigEntry("ORDERS_OPEN_FROM", ORDERS_OPEN_FROM),
      ORDERS_OPEN_UNTIL: runtimeConfigEntry("ORDERS_OPEN_UNTIL", ORDERS_OPEN_UNTIL),
      ORDER_TEST_ENABLED: { configuredValue: null, effectiveValue: Boolean(ORDER_TEST_KEY && ORDER_TEST_EMAIL && ORDER_TEST_MAX && ORDER_TEST_UNTIL), source: "derived" },
      ORDER_TEST_MAX: runtimeConfigEntry("ORDER_TEST_MAX", ORDER_TEST_MAX),
      ORDER_TEST_UNTIL: runtimeConfigEntry("ORDER_TEST_UNTIL", ORDER_TEST_UNTIL),
      ALLOWED_ORIGINS: runtimeConfigEntry(
        "ALLOWED_ORIGINS",
        Array.from(ALLOWED_ORIGINS),
        "environment-plus-code-defaults",
      ),
      PUBLIC_BASE_URL: runtimeConfigEntry("PUBLIC_BASE_URL", process.env.PUBLIC_BASE_URL || ""),
      DIGEST_HOUR: runtimeConfigEntry("DIGEST_HOUR", DIGEST_HOUR),
      DIGEST_ENABLED: runtimeConfigEntry("DIGEST_ENABLED", DIGEST_ENABLED),
      DATA_DIR: runtimeConfigEntry("DATA_DIR", process.env.DATA_DIR || "backend/data (code-relative)"),
    },
    excludedCredentialNames: ["ADMIN_KEY", "RESEND_API_KEY", "ORDER_TEST_KEY", "ORDER_TEST_EMAIL"],
  };
}

/** Stunde und Datum in österreichischer Zeit. */
function viennaNowParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Vienna",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour === "24" ? "0" : parts.hour),
  };
}

async function readDigestState() {
  try {
    return await store.getDigestState();
  } catch (err) {
    return { lastSentFor: null };
  }
}

async function writeDigestState(state) {
  try {
    await store.updateDigestState(state);
  } catch (err) {
    console.error("[digest] Konnte Status nicht speichern:", err.message);
  }
}

/**
 * Ein Durchlauf. Gibt zurück, was passiert ist – erleichtert das Testen.
 * force=true ignoriert Uhrzeit und Doppelsende-Schutz.
 */
async function runDailyDigest({ now = new Date(), force = false } = {}) {
  if (!DIGEST_ENABLED && !force) return { skipped: "disabled" };

  const { day, hour } = viennaNowParts(now);
  if (!force && hour < DIGEST_HOUR) return { skipped: "zu_frueh" };

  // Der Abholtag von morgen
  const morgen = new Date(`${day}T12:00:00Z`);
  morgen.setUTCDate(morgen.getUTCDate() + 1);
  const morgenIso = isoDay(morgen);

  if (!slotForDay(morgen)) return { skipped: "morgen_kein_abholtag", morgenIso };

  const state = await readDigestState();
  if (!force && state.lastSentFor === morgenIso) return { skipped: "schon_verschickt", morgenIso };

  const alle = await store.getOrders();
  const orders = alle.filter((o) =>
    o.testMode !== true
    && (o.status || "reserved") === "reserved"
    && !o.stockRelease
    && terminSortKey(o.abholtermin) === morgenIso
  ).sort(comparePickupOrders);
  if (orders.length === 0) {
    await writeDigestState({ lastSentFor: morgenIso });
    return { skipped: "keine_abholungen", morgenIso };
  }

  const base = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  const adminUrl =
    base ? `${base}/api/admin/orders?tag=${morgenIso}` : null;

  const result = await sendDailyDigest({
    datumLabel: formatGermanDate(morgen),
    orders,
    adminUrl,
  });

  if (!result.ok) return { sent: false, morgenIso, result };
  await writeDigestState({ lastSentFor: morgenIso });
  console.log(`[digest] Tagesübersicht für ${morgenIso} verschickt (${orders.length} Abholungen).`);
  return { sent: true, morgenIso, count: orders.length, result };
}

function scheduleDailyDigest() {
  if (!DIGEST_ENABLED) {
    console.log("[digest] Tagesübersicht ist per DIGEST_ENABLED=false abgeschaltet.");
    return;
  }
  const tick = () => {
    runDailyDigest().catch((err) => console.error("[digest] Fehler:", err));
  };
  tick(); // einmal direkt nach dem Start
  setInterval(tick, 60 * 60 * 1000).unref();
  console.log(`[digest] Tagesübersicht aktiv, Versand ab ${DIGEST_HOUR}:00 Uhr am Vorabend.`);
}

// ---------------------------------------------------------------------------
// Statistik: Welche Artikel kommen wie an?
//
// /api/track          nimmt Ereignisse vom Shop entgegen (Aufruf, Warenkorb)
// /api/admin/stats    zeigt die Auswertung als Seite fuers Handy
//
// Datenschutz: es wird KEINE Kennung des Besuchers gespeichert, keine IP, kein
// Cookie - nur Zaehler je Artikel und Tag. Damit ist kein Banner noetig.
// ---------------------------------------------------------------------------

const TRACK_ARTEN = new Set(["view", "cart"]);

function heuteWien(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

async function handleTrack(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "invalid_json" });
  }

  const { id, art } = body || {};
  if (!id || !TRACK_ARTEN.has(art) || !getProduct(String(id))) {
    // Still ablehnen - der Shop soll deswegen keine Fehlermeldung zeigen
    return sendJson(res, 204, { ok: true });
  }

  try {
    await store.trackEvent(String(id), art, heuteWien());
  } catch (err) {
    console.error("[stats] Konnte Ereignis nicht speichern:", err.message);
  }
  return sendJson(res, 200, { ok: true });
}

/** Fasst Rohzaehler, Bestellungen und Katalog zu einer Tabelle zusammen. */
function baueStatistik(stats, orders, tageZurueck) {
  const grenze = tageZurueck
    ? new Date(Date.now() - tageZurueck * 864e5).toISOString().slice(0, 10)
    : null;

  const zeilen = new Map();
  const zeile = (id) => {
    if (!zeilen.has(id)) {
      const p = getProduct(id);
      zeilen.set(id, {
        id,
        name: p ? p.name : id,
        preis: p ? p.price : 0,
        view: 0, cart: 0, reserviert: 0, umsatz: 0,
      });
    }
    return zeilen.get(id);
  };

  for (const [tag, produkte] of Object.entries(stats)) {
    if (grenze && tag < grenze) continue;
    for (const [id, z] of Object.entries(produkte)) {
      const r = zeile(id);
      r.view += z.view || 0;
      r.cart += z.cart || 0;
    }
  }

  for (const o of orders) {
    const tag = (o.createdAt || "").slice(0, 10);
    if (grenze && tag && tag < grenze) continue;
    for (const it of o.items || []) {
      const r = zeile(it.id);
      r.reserviert += it.qty || 0;
      r.umsatz += (it.qty || 0) * (it.price || 0);
    }
  }

  const liste = [...zeilen.values()];
  for (const r of liste) {
    r.quoteWarenkorb = r.view ? (r.cart / r.view) * 100 : null;
    r.quoteKauf = r.cart ? (r.reserviert / r.cart) * 100 : null;
  }
  liste.sort((a, b) => b.umsatz - a.umsatz || b.view - a.view);
  return liste;
}

function renderStatsPage(liste, { tageZurueck }) {
  const summe = (f) => liste.reduce((s, r) => s + (r[f] || 0), 0);
  const zahl = (n) => Number(n || 0).toLocaleString("de-AT");
  const euro = (n) => Number(n || 0).toFixed(2).replace(".", ",") + " €";
  const proz = (n) => (n === null ? "–" : n.toFixed(0) + " %");

  const zeilen = liste
    .map((r, i) => `<tr>
      <td class="rang">${i + 1}</td>
      <td class="name">${esc(r.name)}</td>
      <td class="z">${zahl(r.view)}</td>
      <td class="z">${zahl(r.cart)}</td>
      <td class="z">${proz(r.quoteWarenkorb)}</td>
      <td class="z stark">${zahl(r.reserviert)}</td>
      <td class="z stark">${euro(r.umsatz)}</td>
    </tr>`)
    .join("");

  const filter = [
    ["7", "7 Tage"], ["30", "30 Tage"], ["", "Gesamt"],
  ].map(([w, t]) =>
    `<a href="?${w ? "tage=" + w : ""}"
        class="${String(tageZurueck || "") === w ? "an" : ""}">${t}</a>`).join("");

  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Artikel-Statistik — Feuerwerk Lindner</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;padding:16px;background:#141f47;color:#eef1fb;
       font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:15px}
  h1{font-size:20px;margin:0 0 2px}
  .meta{color:#cdd3f2;font-size:13px;margin-bottom:14px}
  .filter{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
  .filter a{background:#22336b;border:1px solid rgba(255,255,255,.16);border-radius:999px;
            padding:7px 15px;color:#cdd3f2;text-decoration:none;font-size:14px}
  .filter a.an{border-color:#ff2f9e;color:#fff}
  .karten{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:9px;margin-bottom:18px}
  .karte{background:#22336b;border:1px solid rgba(255,255,255,.16);border-radius:12px;padding:12px 14px}
  .karte b{display:block;font-size:21px;color:#72f2bf}
  .karte span{font-size:12px;color:#cdd3f2}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th{text-align:left;font-size:11px;letter-spacing:.7px;text-transform:uppercase;color:#6adfff;
     padding:0 6px 8px;font-weight:700;white-space:nowrap}
  td{padding:9px 6px;border-top:1px solid rgba(255,255,255,.10);vertical-align:top}
  td.z{text-align:right;white-space:nowrap}
  td.rang{color:#9aa0b4;width:22px}
  td.name{font-weight:600}
  td.stark{color:#ff6fc4;font-weight:700}
  .leer{background:#22336b;border-radius:12px;padding:22px;text-align:center;color:#cdd3f2}
  .hinweis{margin-top:18px;font-size:12px;color:#9aa0b4;line-height:1.5}
</style>
</head>
<body>
  <h1>Artikel-Statistik</h1>
  <p class="meta">Stand ${esc(new Date().toLocaleString("de-AT", { timeZone: "Europe/Vienna" }))}</p>
  <div class="filter">${filter}</div>
  <div class="karten">
    <div class="karte"><b>${zahl(summe("view"))}</b><span>Artikel angesehen</span></div>
    <div class="karte"><b>${zahl(summe("cart"))}</b><span>in den Warenkorb</span></div>
    <div class="karte"><b>${zahl(summe("reserviert"))}</b><span>Stück reserviert</span></div>
    <div class="karte"><b>${euro(summe("umsatz"))}</b><span>Umsatz reserviert</span></div>
  </div>
  ${liste.length ? `<table>
    <tr><th></th><th>Artikel</th><th>Ansicht</th><th>Korb</th><th>Quote</th><th>Res.</th><th>Umsatz</th></tr>
    ${zeilen}
  </table>` : '<div class="leer">Noch keine Daten. Sobald jemand den Shop nutzt, füllt sich diese Seite.</div>'}
  <p class="hinweis">
    <b>Ansicht</b> = Produktdetails geöffnet. <b>Korb</b> = in den Warenkorb gelegt.
    <b>Quote</b> = wie viele der Ansichten im Warenkorb landen — der beste Hinweis darauf,
    ob ein Artikel überzeugt. <b>Res.</b> = tatsächlich reservierte Stück.<br>
    Es werden keine Besucherdaten gespeichert, nur Zähler je Artikel und Tag.
  </p>
</body>
</html>`;
}

async function handleAdminStats(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  const tage = parseInt(url.searchParams.get("tage"), 10);
  const tageZurueck = Number.isFinite(tage) && tage > 0 ? tage : null;

  const [stats, orders] = await Promise.all([store.getStats(), store.getOrders()]);
  const liste = baueStatistik(stats, orders, tageZurueck);

  if (url.searchParams.get("format") === "json") {
    return sendJson(res, 200, { ok: true, tageZurueck, artikel: liste });
  }

  adminHtml(res, renderStatsPage(liste, { tageZurueck }));
}

async function handleAdminOrders(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  let orders = await store.getOrders();
  const filterTag = url.searchParams.get("tag");
  if (filterTag) {
    orders = orders.filter((o) => terminSortKey(o.abholtermin) === filterTag);
  }
  orders = [...orders].sort(comparePickupOrders);

  // JSON statt HTML, falls jemand die Daten weiterverarbeiten will
  if (url.searchParams.get("format") === "json") {
    return sendJson(res, 200, { ok: true, count: orders.length, orders });
  }

  const groups = groupOrdersByPickup(orders);
  const umsatz = orders.reduce((s, o) => s + Number(o.total || 0), 0);
  const billing = await store.getSalesBilling();
  const html = renderOrdersPage(groups, { total: orders.length, umsatz, filterTag, billing });

  adminHtml(res, html);
}

async function handleAdminAdjustStock(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
    return sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
  }
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { ok: false, error: "invalid_json" }); }
  const id = body?.id;
  const delta = body?.delta;
  if (typeof id !== "string" || !id || !Number.isSafeInteger(delta) || delta === 0) {
    return sendJson(res, 400, { ok: false, error: "invalid_request" });
  }

  const result =
    delta > 0
      ? await store.incrementStock(id, delta)
      : await store.decrementStock(id, -delta);

  if (!result.ok) return sendJson(res, 409, result);
  sendJson(res, 200, { ok: true, id, remaining: result.remaining });
}

async function handleAdminBackup(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
  const snapshot = await store.createBackupSnapshot(createRuntimeConfigSnapshot());
  sendJson(res, 200, snapshot);
}

async function handleAdminPrivacyCleanup(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
  const body = await readJsonBody(req);
  const apply = body.apply === true;
  if (apply && body.confirm !== "APPLY-PRIVACY-CLEANUP") {
    return sendJson(res, 400, { ok: false, error: "confirmation_required" });
  }
  const now = body.now ? new Date(body.now) : new Date();
  if (Number.isNaN(now.valueOf())) return sendJson(res, 400, { ok: false, error: "invalid_now" });
  const report = await store.privacyCleanup({ now, apply });
  sendJson(res, 200, { ok: true, ...report });
}

async function handleAdminOrderStatus(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
  const body = await readJsonBody(req);
  if (typeof body.id !== "string" || !/^[a-f0-9-]{36}$/i.test(body.id)) {
    return sendJson(res, 400, { ok: false, error: "invalid_order_id" });
  }
  const when = body.when ? new Date(body.when) : new Date();
  if (Number.isNaN(when.valueOf())) return sendJson(res, 400, { ok: false, error: "invalid_when" });
  try {
    const order = await store.setOrderStatus(body.id, body.status, when);
    return sendJson(res, 200, {
      ok: true,
      order: {
        id: order.id,
        reservationNumber: order.reservationNumber,
        status: order.status,
        purchaseCompletedAt: order.purchaseCompletedAt || null,
        cancelledAt: order.cancelledAt || null,
      },
    });
  } catch (err) {
    const status = err.message === "order_not_found" ? 404
      : ["use_cancel_reservation_endpoint", "cancelled_reservation_locked", "issued_invoice_locked"].includes(err.message) ? 409
        : 400;
    return sendJson(res, status, { ok: false, error: err.message });
  }
}

async function handleAdminOrderPacked(req, res, url) {
  const auth = adminAuthorized(req);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] || ""))) {
    return sendJson(res, 415, { ok: false, error: "unsupported_media_type" });
  }
  let body;
  try { body = await readJsonBody(req); }
  catch { return sendJson(res, 400, { ok: false, error: "invalid_json" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)
    || Object.keys(body).some(key => !["id", "packed", "expectedVersion"].includes(key))
    || typeof body.id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.id)
    || typeof body.packed !== "boolean" || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) {
    return sendJson(res, 400, { ok: false, error: "invalid_packing_request" });
  }
  const result = await store.setOrderPacked(body);
  if (!result.ok) {
    const { reason, ...current } = result;
    return sendJson(res, reason === "order_not_found" ? 404 : 409, { ...current, error: reason });
  }
  return sendJson(res, 200, result);
}

async function handleAdminCancelReservation(req, res, url) {
  const auth = adminAuthorized(req, url);
  if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });

  const body = await readJsonBody(req);
  const hasId = typeof body.id === "string" && body.id.trim() !== "";
  const hasReservationNumber = typeof body.reservationNumber === "string"
    && body.reservationNumber.trim() !== "";
  if (hasId === hasReservationNumber) {
    return sendJson(res, 400, { ok: false, error: "exactly_one_reference_required" });
  }
  if (hasId && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(body.id.trim())) {
    return sendJson(res, 400, { ok: false, error: "invalid_order_id" });
  }
  if (hasReservationNumber && (body.reservationNumber.trim().length > 64
    || !/^RES-\d{4}-\d{4,}$/i.test(body.reservationNumber.trim()))) {
    return sendJson(res, 400, { ok: false, error: "invalid_reservation_number" });
  }
  if (body.apply !== undefined && typeof body.apply !== "boolean") {
    return sendJson(res, 400, { ok: false, error: "invalid_apply" });
  }
  try {
    const result = await store.cancelReservation({
      id: hasId ? body.id.trim() : undefined,
      reservationNumber: hasReservationNumber ? body.reservationNumber.trim() : undefined,
      apply: body.apply === true,
      confirm: body.confirm,
    });
    return sendJson(res, 200, {
      ok: true,
      mode: result.mode,
      alreadyCancelled: result.alreadyCancelled,
      addedTotal: result.addedTotal,
      requiredConfirmation: result.requiredConfirmation,
      order: {
        id: result.order.id,
        reservationNumber: result.order.reservationNumber || null,
        status: result.order.status || "reserved",
        cancelledAt: result.order.cancelledAt || null,
      },
      items: result.items,
      stockRelease: result.stockRelease,
    });
  } catch (err) {
    const status = err.message === "order_not_found" ? 404
      : err.message === "confirmation_required" ? 400
        : 409;
    return sendJson(res, status, { ok: false, error: err.message });
  }
}

const server = http.createServer(async (req, res) => {
  const receivedAt = new Date();
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  if (process.env.RAILWAY_SERVICE_ID) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  setCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith("/api/admin/invoices/")) {
      if (!["GET", "POST"].includes(req.method)) return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return await handleSalesInvoice(req, res, url);
    }

    if (url.pathname === "/api/admin/login" && ["GET", "POST"].includes(req.method)) return await handleAdminLogin(req, res, url);
    if (url.pathname === "/api/admin/logout" && req.method === "POST") {
      const auth = adminAuthorized(req, url);
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.error });
      adminAuth.logout(req, res);
      res.writeHead(303, { Location: "/api/admin/login", "Cache-Control": "no-store" });
      return res.end();
    }
    if (req.method === "GET" && ["/api/admin/orders", "/api/admin/stats"].includes(url.pathname)
      && url.searchParams.get("format") !== "json" && !req.headers.authorization && !adminAuthorized(req, url).ok) {
      res.writeHead(303, { Location: "/api/admin/login", "Cache-Control": "no-store" });
      return res.end();
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
    }

    if (req.method === "GET" && url.pathname === "/api/products") {
      return await handleGetProducts(req, res);
    }

    if (req.method === "GET" && url.pathname === "/api/pickup-options") {
      const status = shopStatus(receivedAt.valueOf());
      return sendJson(res, 200, { ok: true, serverTime: receivedAt.toISOString(),
        timeZone: TIME_ZONE, ...status, firstPickupDay: PICKUP_FIRST_DAY,
        regularCutoff: "Mittwoch Tagesende (Europe/Vienna)", options: pickupOptions(receivedAt) });
    }

    // Die Website fragt hier ab, ob der Shop schon Reservierungen annimmt,
    // und blendet danach den Hinweis ein bzw. sperrt den Absende-Button.
    if (req.method === "GET" && url.pathname === "/api/shop-status") {
      const status = shopStatus(receivedAt.valueOf());
      if (!status.open && testAccessAuthorized(req)) {
        return sendJson(res, 200, { ok: true, open: true, testMode: true, publicStatus: status });
      }
      return sendJson(res, 200, { ok: true, ...status });
    }

    if (req.method === "POST" && url.pathname === "/api/order") {
      // Verkaufsfenster prüfen, BEVOR irgendetwas abgebucht oder gemailt wird.
      const status = shopStatus(receivedAt.valueOf());
      const testMode = !status.open && testAccessAuthorized(req);
      if (!status.open && !testMode) {
        return sendJson(res, 403, { ok: false, error: "shop_closed", ...status });
      }

      // Max. 5 Bestellungen pro IP und Stunde.
      if (!rateLimitOk(req, "order", 5, 60 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: "rate_limited" });
      }
      return await queueOrder(req, res, { testMode, receivedAt });
    }

    if (req.method === "POST" && url.pathname === "/api/contact") {
      // Max. 3 Nachrichten pro IP und Stunde.
      if (!rateLimitOk(req, "contact", 3, 60 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: "rate_limited" });
      }
      return await queueInquiry(handlePostContact, req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/booking") {
      // Max. 3 Anfragen pro IP und Stunde.
      if (!rateLimitOk(req, "booking", 3, 60 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: "rate_limited" });
      }
      return await queueInquiry(handlePostBooking, req, res);
    }

    // Zaehlt Produktaufrufe und Warenkorb-Zugaben. 200 Ereignisse pro IP und
    // Stunde reichen fuer echtes Stoebern und bremsen Skripte aus.
    if (req.method === "POST" && url.pathname === "/api/track") {
      if (!rateLimitOk(req, "track", 200, 60 * 60 * 1000)) {
        return sendJson(res, 429, { ok: false, error: "rate_limited" });
      }
      return await handleTrack(req, res);
    }

    if (req.method === "GET" && url.pathname === "/api/admin/stats") {
      return await handleAdminStats(req, res, url);
    }

    if (req.method === "GET" && url.pathname === "/api/admin/orders") {
      return await handleAdminOrders(req, res, url);
    }

    if (req.method === "GET" && url.pathname === "/api/admin/backup") {
      return await handleAdminBackup(req, res, url);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/privacy-cleanup") {
      return await handleAdminPrivacyCleanup(req, res, url);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/order-status") {
      return await handleAdminOrderStatus(req, res, url);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/order-packed") {
      return await handleAdminOrderPacked(req, res, url);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/cancel-reservation") {
      return await handleAdminCancelReservation(req, res, url);
    }

    // Nur fuer unabhaengige manuelle Bestandskorrekturen. Reservierungsabsagen
    // laufen ausschliesslich ueber cancel-reservation, damit sie atomar und
    // wiederholbar mit dem Reservierungsstatus verknuepft bleiben.
    if (req.method === "GET" && url.pathname === "/api/admin/adjust-stock") {
      res.setHeader("Allow", "POST");
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    }
    if (req.method === "POST" && url.pathname === "/api/admin/adjust-stock") {
      return await handleAdminAdjustStock(req, res, url);
    }

    const abholscheinMatch = url.pathname.match(/^\/api\/abholschein\/([a-f0-9-]{36})$/i);
    if (req.method === "GET" && abholscheinMatch) {
      return await handleGetAbholschein(req, res, abholscheinMatch[1]);
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  } catch (err) {
    console.error("[server] Unerwarteter Fehler:", err);
    sendJson(res, 500, { ok: false, error: "internal_error" });
  }
});

async function startServer() {
  const recovery = await store.initialize();
  if (recovery.recovered) {
    console.warn(`[store] Unvollstaendige Reservierungstransaktion ${recovery.transactionId || ""} wiederhergestellt.`);
  }
  server.listen(PORT, () => {
    console.log(`Feuerwerk Lindner Backend läuft auf Port ${PORT}`);
    scheduleDailyDigest();
  });
}

startServer().catch((err) => {
  console.error("[server] Start abgebrochen; Datenspeicher konnte nicht sicher initialisiert werden:", err);
  process.exitCode = 1;
});
