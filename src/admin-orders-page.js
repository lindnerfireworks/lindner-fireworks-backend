"use strict";

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[character]));
}

function euro(value) {
  const amount = Number(value || 0);
  return (Number.isFinite(amount) ? amount : 0).toFixed(2).replace(".", ",") + " €";
}

function fulfilmentEvidence(order) {
  return order.partiallyFulfilled === true || order.fulfilled === true || order.pickedUp === true
    || Boolean(order.partiallyFulfilledAt || order.fulfilledAt || order.pickupCompletedAt)
    || Boolean(order.fulfillmentStatus && !["unfulfilled", "reserved", "pending"].includes(order.fulfillmentStatus))
    || (order.items || []).some(item => [item.fulfilledQty, item.pickedUpQty, item.soldQty].some(quantity => Number(quantity) > 0));
}

function orderState(order) {
  const status = order.status || "reserved";
  if (status === "cancelled" || order.cancelledAt) return { label: "Storniert", packable: false, className: "cancelled" };
  if (["collected", "picked_up"].includes(status) || order.pickedUp === true || order.pickupCompletedAt) return { label: "Abgeholt", packable: false, className: "closed" };
  if (status === "purchased" || order.purchaseCompletedAt) return { label: "Gekauft", packable: false, className: "closed" };
  if (order.partiallyFulfilled === true || order.partiallyFulfilledAt) return { label: "Teilweise abgeholt", packable: false, className: "closed" };
  if (["fulfilled", "completed"].includes(status) || fulfilmentEvidence(order)) return { label: "Abgeschlossen / bereits übergeben", packable: false, className: "closed" };
  if (order.stockRelease) return { label: "Freigegeben", packable: false, className: "cancelled" };
  return { label: status === "reserved" ? "Reserviert" : `Status: ${status}`, packable: true, className: "reserved" };
}

function packingTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("de-AT", { timeZone: "Europe/Vienna" });
}

function isCancelled(order) {
  return order.status === "cancelled" || Boolean(order.cancelledAt);
}

function ordersFilterClient() {
  const toggle = document.querySelector("#show-cancelled");
  if (!toggle) return;
  const groups = document.querySelectorAll(".day");
  const summary = document.querySelector("#orders-summary");
  const empty = document.querySelector("#orders-empty");
  const formatSummary = (count, sum) => `${count} ${count === 1 ? "Reservierung" : "Reservierungen"} · ${sum.toFixed(2).replace(".", ",")} €`;
  const applyFilter = () => {
    const includeCancelled = toggle.checked;
    let total = 0;
    let sum = 0;
    groups.forEach(group => {
      group.querySelectorAll(".order").forEach(row => {
        row.hidden = !includeCancelled && row.dataset.cancelled === "true";
      });
      const count = Number(includeCancelled ? group.dataset.allCount : group.dataset.activeCount);
      const groupSum = Number(includeCancelled ? group.dataset.allSum : group.dataset.activeSum);
      group.hidden = count === 0;
      group.querySelector(".daymeta").textContent = formatSummary(count, groupSum);
      total += count;
      sum += groupSum;
    });
    summary.textContent = `${formatSummary(total, sum)} gesamt`;
    empty.hidden = total > 0;
    empty.textContent = includeCancelled ? "Noch keine Reservierungen." : "Keine nicht stornierten Reservierungen vorhanden.";
  };
  // Always start with the compact view, including after a browser restores form state.
  toggle.checked = false;
  toggle.disabled = false;
  applyFilter();
  toggle.addEventListener("change", applyFilter);
}

// Static client source: no customer data or server credential is embedded here.
function packingClient() {
  const rows = document.querySelectorAll(".order");
  const formatTime = value => {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("de-AT", { timeZone: "Europe/Vienna" });
  };
  const validState = (data, id) => data && data.id === id && typeof data.packed === "boolean"
    && Number.isSafeInteger(data.packingVersion) && data.packingVersion >= 0;

  rows.forEach(row => {
    const input = row.querySelector(".packed-input");
    const details = row.querySelector("details");
    const feedback = row.querySelector(".packing-feedback");
    const packedAt = row.querySelector(".packed-at");
    const changedAt = row.querySelector(".packing-updated-at");
    const announce = (message, state) => {
      feedback.textContent = message;
      feedback.dataset.state = state;
    };
    const applyState = data => {
      input.checked = data.packed;
      input.dataset.confirmedPacked = String(data.packed);
      input.dataset.version = String(data.packingVersion);
      packedAt.textContent = formatTime(data.packedAt);
      changedAt.textContent = formatTime(data.packingUpdatedAt);
    };

    input.disabled = input.dataset.packable !== "true";

    input.addEventListener("change", async () => {
      const previous = input.dataset.confirmedPacked === "true";
      const desired = input.checked;
      const restoreFocus = document.activeElement === input;
      input.checked = previous;
      if (row.dataset.saving === "true" || input.dataset.packable !== "true") return;
      row.dataset.saving = "true";
      input.disabled = true;
      details.inert = true;
      details.setAttribute("aria-busy", "true");
      announce("Wird gespeichert …", "saving");
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch("/api/admin/order-packed", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
          body: JSON.stringify({ id: input.dataset.orderId, packed: desired, expectedVersion: Number(input.dataset.version) }),
        });
        const data = await response.json();
        if (response.ok && data.ok === true && validState(data, input.dataset.orderId)) {
          applyState(data);
          announce(data.packed ? "Gepackt · gespeichert" : "Nicht gepackt · gespeichert", "saved");
        } else if (response.status === 409 && data.error === "packing_conflict" && validState(data, input.dataset.orderId)) {
          applyState(data);
          announce("Zwischenzeitlich geändert. Serverstand übernommen; bitte prüfen.", "error");
        } else if (response.status === 409 && data.error === "order_not_packable") {
          if (validState(data, input.dataset.orderId)) applyState(data);
          input.dataset.packable = "false";
          announce("Reservierung inzwischen abgeschlossen oder storniert. Bitte neu laden.", "error");
        } else {
          input.checked = previous;
          announce(response.status === 401 || response.status === 403
            ? "Nicht gespeichert. Bitte erneut anmelden."
            : "Speicherung nicht bestätigt. Zuletzt bestätigter Stand angezeigt; bitte neu laden.", "error");
        }
      } catch {
        input.checked = previous;
        announce("Speicherung nicht bestätigt. Zuletzt bestätigter Stand angezeigt; bitte neu laden.", "error");
      } finally {
        clearTimeout(timeout);
        row.dataset.saving = "false";
        details.inert = false;
        details.removeAttribute("aria-busy");
        input.disabled = input.dataset.packable !== "true";
        if (restoreFocus && !input.disabled && document.activeElement === document.body) input.focus({ preventScroll: true });
      }
    });
  });
}

function invoicesClient() {
  const root = document.querySelector("#invoice-tools");
  if (!root) return;
  const errorText = (response, data) => {
    if (response.status === 401 || response.status === 403) return "Nicht gespeichert. Bitte erneut anmelden.";
    if (["no_invoice_candidates", "no_invoices_for_day"].includes(data?.error)) return "Keine offenen Bestellungen für diesen Tag vorhanden.";
    if (data?.error === "manual_invoice_period") return "Für diesen Tag wurden die Rechnungen bereits manuell geschrieben.";
    if (data?.error === "invoice_order_changed") return "Die Bestellung hat sich geändert. Bitte neu laden und prüfen.";
    return "Nicht bestätigt. Bitte neu laden und den gespeicherten Stand prüfen.";
  };
  const request = async (endpoint, body) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(endpoint, { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, signal: controller.signal, body: JSON.stringify(body) });
      const data = await response.json();
      return { response, data };
    } finally { clearTimeout(timeout); }
  };
  document.querySelectorAll(".invoice-prepare").forEach(button => {
    const section = button.closest(".day");
    const feedback = section.querySelector(".invoice-day-feedback");
    const printLink = section.querySelector(".invoice-day-print");
    button.disabled = false;
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      feedback.dataset.state = "saving";
      feedback.textContent = "Rechnungen werden vorbereitet …";
      try {
        const { response, data } = await request("/api/admin/invoices/prepare", { day: button.dataset.day });
        const expectedUrl = "/api/admin/invoices/print?tag=" + button.dataset.day;
        if (!response.ok || data?.ok !== true || data.day !== button.dataset.day
          || !Number.isSafeInteger(data.preparedCount) || data.preparedCount < 1 || data.printUrl !== expectedUrl) {
          feedback.dataset.state = "error";
          feedback.textContent = errorText(response, data);
          return;
        }
        printLink.href = expectedUrl;
        printLink.hidden = false;
        feedback.dataset.state = "saved";
        feedback.textContent = `${data.preparedCount} ${data.preparedCount === 1 ? "Rechnung vorbereitet" : "Rechnungen vorbereitet"}. Zahlung und Abholung bleiben offen. Zum Abschließen die Bestellansicht neu laden.`;
        printLink.focus({ preventScroll: true });
      } catch {
        feedback.dataset.state = "error";
        feedback.textContent = "Vorbereitung nicht bestätigt. Bitte neu laden; ein erneuter Versuch verwendet bereits gespeicherte Nummern.";
      } finally {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    });
  });
  document.querySelectorAll(".invoice-complete").forEach(button => {
    const row = button.closest(".order");
    const feedback = row.querySelector(".invoice-order-feedback");
    const packing = row.querySelector(".packed-input");
    button.disabled = false;
    button.addEventListener("click", async () => {
      if (button.disabled || row.dataset.saving === "true") return;
      if (!confirm(`${button.dataset.customer}: Wurden alle angeführten Artikel übergeben und ${button.dataset.amount} vollständig bar erhalten?`)) return;
      button.disabled = true;
      row.dataset.saving = "true";
      button.setAttribute("aria-busy", "true");
      const packingWasDisabled = packing.disabled;
      packing.disabled = true;
      feedback.dataset.state = "saving";
      feedback.textContent = "Abholung und Zahlung werden gespeichert …";
      try {
        const { response, data } = await request("/api/admin/invoices/complete", {
          id: button.dataset.orderId, expectedNumber: Number(button.dataset.number), confirm: "CASH-RECEIVED",
        });
        if (!response.ok || data?.ok !== true || data.record?.orderId !== button.dataset.orderId
          || data.record?.number !== Number(button.dataset.number) || data.record?.state !== "issued") {
          feedback.dataset.state = "error";
          feedback.textContent = errorText(response, data);
          return;
        }
        feedback.dataset.state = "saved";
        feedback.textContent = "Abholung und Barzahlung bestätigt. Rechnung gespeichert.";
        location.reload();
      } catch {
        feedback.dataset.state = "error";
        feedback.textContent = "Abschluss nicht bestätigt. Bitte neu laden und den gespeicherten Stand prüfen.";
      } finally {
        row.dataset.saving = "false";
        button.disabled = false;
        packing.disabled = packingWasDisabled;
        button.removeAttribute("aria-busy");
      }
    });
  });
}

function renderOrdersPage(groups, { total, umsatz, filterTag, billing } = {}) {
  const heute = new Date().toLocaleDateString("de-AT", { timeZone: "Europe/Vienna" });
  const allOrders = groups.flatMap(group => group.orders);
  const activeOrders = allOrders.filter(order => !isCancelled(order));
  const cancelledCount = allOrders.length - activeOrders.length;
  const visibleTotal = activeOrders.length;
  const visibleSum = activeOrders.reduce((amount, order) => amount + Number(order.total || 0), 0);
  const billingEnabled = Boolean(billing && /^\d{4}-\d{2}-\d{2}$/.test(billing.firstPickupDate)
    && Number.isSafeInteger(billing.nextNumber) && billing.nextNumber > 0 && Array.isArray(billing.records));
  const invoiceRecords = new Map((billingEnabled ? billing.records : [])
    .filter(record => record && Number.isSafeInteger(record.number) && record.number > 0
      && ["prepared", "issued"].includes(record.state)).map(record => [record.orderId, record]));
  const validDay = value => /^\d{4}-\d{2}-\d{2}$/.test(value || "") && !Number.isNaN(Date.parse(value + "T12:00:00Z"));
  const printDayUrl = day => `/api/admin/invoices/print?tag=${day}`;
  let index = 0;
  const gruppenHtml = groups.map(group => {
    const ordersHtml = group.orders.map(order => {
      const state = orderState(order);
      const id = `packed-${index++}`;
      const version = Number.isSafeInteger(order.packingVersion) && order.packingVersion >= 0 ? order.packingVersion : 0;
      const packed = order.packed === true;
      const packable = state.packable && Boolean(order.id);
      const articles = (order.items || []).map(item => `${esc(item.name)} <b>×${esc(item.qty)}</b>`).join("<br>");
      const phone = order.customerPhone
        ? `<a href="tel:${esc(String(order.customerPhone).replace(/\s/g, ""))}">${esc(order.customerPhone)}</a>`
        : '<span class="muted">keine Nummer</span>';
      const feedback = !packable ? `${state.label} · gesperrt` : packed ? "Gepackt" : "Noch nicht gepackt";
      const record = invoiceRecords.get(order.id);
      const printableRecord = record && /^[a-f0-9-]{36}$/i.test(order.id || "");
      const invoiceHtml = printableRecord ? `<div class="invoice-order">
              <p class="invoice-order-state">${record.state === "issued" ? "Rechnung" : "Vorgesehene Rechnungsnummer"} <strong>${esc(record.number)}</strong> · ${record.state === "issued" ? "Abholung und Barzahlung bestätigt" : "Zahlung und Abholung offen"}</p>
              <div class="invoice-actions"><a class="invoice-button secondary" href="/api/admin/invoices/${esc(order.id)}.pdf" target="_blank" rel="noopener">${record.state === "issued" ? "Rechnung öffnen" : "Ausdruck öffnen"}</a>
              ${record.state === "prepared" && packable && Number.isSafeInteger(record.totalCents) && record.totalCents > 0 ? `<button type="button" class="invoice-button invoice-complete" data-order-id="${esc(order.id)}" data-number="${esc(record.number)}" data-customer="${esc(order.customerName || "Ohne Namen")}" data-amount="${esc(euro(record.totalCents / 100))}" disabled>Abholung &amp; Barzahlung bestätigen</button>` : ""}</div>
              <p class="invoice-order-feedback" role="status" aria-live="polite" aria-atomic="true"></p>
            </div>` : "";
      return `<article class="order ${state.className}" data-cancelled="${isCancelled(order)}"${isCancelled(order) ? " hidden" : ""}>
        <details class="order-details">
          <summary><span class="name">${esc(order.customerName || "Ohne Namen")}</span><span class="chevron" aria-hidden="true">›</span></summary>
          <div class="order-content">
            <div class="order-head"><span class="resnr">${esc(order.reservationNumber || "—")}</span><span class="sum">${euro(order.total)}</span></div>
            <p class="reservation-status">Reservierungsstatus: <strong>${esc(state.label)}</strong></p>
            <p class="pickup"><strong>Abholtermin:</strong> ${esc(order.abholtermin || "Termin noch offen")}</p>
            <div class="contact">${phone} · <a href="mailto:${esc(order.customerEmail)}">${esc(order.customerEmail)}</a></div>
            <div class="items">${articles || '<span class="muted">keine Artikel</span>'}</div>
            ${invoiceHtml}
            <div class="packing-times"><span>Gepackt am: <span class="packed-at">${esc(packingTime(order.packedAt))}</span></span><span>Packstatus geändert: <span class="packing-updated-at">${esc(packingTime(order.packingUpdatedAt))}</span></span></div>
          </div>
        </details>
        <div class="packing-control">
          <label class="packing-label" for="${id}"><input type="checkbox" id="${id}" class="packed-input" data-order-id="${esc(order.id)}" data-confirmed-packed="${packed}" data-version="${version}" data-packable="${packable}" aria-label="Ware gepackt für ${esc(order.customerName || "Ohne Namen")}" aria-describedby="${id}-feedback"${packed ? " checked" : ""} disabled><span>Ware gepackt</span></label>
        </div>
        <p class="packing-feedback" id="${id}-feedback" role="status" aria-live="polite" aria-atomic="true">${esc(feedback)}</p>
      </article>`;
    }).join("");
    const sum = group.orders.reduce((amount, order) => amount + Number(order.total || 0), 0);
    const active = group.orders.filter(order => !isCancelled(order));
    const activeSum = active.reduce((amount, order) => amount + Number(order.total || 0), 0);
    const dayRecords = active.filter(order => invoiceRecords.has(order.id));
    const canPrepare = active.some(order => orderState(order).packable);
    const dayActions = !billingEnabled || !validDay(group.key) ? ""
      : group.key < billing.firstPickupDate ? '<p class="invoice-manual muted">Bereits manuell abgerechnet</p>'
        : `<div class="invoice-day-tools"><div class="invoice-actions">${canPrepare ? `<button type="button" class="invoice-button invoice-prepare" data-day="${esc(group.key)}" disabled>Rechnungen vorbereiten</button>` : ""}<a class="invoice-button secondary invoice-day-print" href="${esc(printDayUrl(group.key))}" target="_blank" rel="noopener"${dayRecords.length ? "" : " hidden"}>Tagespaket drucken</a></div>
          <p class="invoice-help">Bereitet nummerierte Ausdrucke vor. Zahlung und Abholung bleiben offen.</p>
          <p class="invoice-day-feedback" role="status" aria-live="polite" aria-atomic="true"></p></div>`;
    return `<section class="day" data-all-count="${group.orders.length}" data-all-sum="${sum}" data-active-count="${active.length}" data-active-sum="${activeSum}"${active.length ? "" : " hidden"}><h2>${esc(group.label)}</h2><p class="daymeta">${active.length} ${active.length === 1 ? "Reservierung" : "Reservierungen"} · ${euro(activeSum)}</p>${dayActions}${ordersHtml}</section>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Reservierungen — Feuerwerk Lindner</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; padding:16px; background:#28418c; color:#eef1fb; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; font-size:16px; }
  h1 { font-size:21px; margin:0 0 2px; }
  .meta { color:#cdd3f2; font-size:14px; margin-bottom:20px; overflow-wrap:anywhere; }
  [hidden] { display:none !important; }
  .orders-filter { display:flex; align-items:center; gap:9px; min-height:44px; margin:0 0 18px; font-size:14px; cursor:pointer; }
  .orders-filter input { width:20px; height:20px; margin:0; accent-color:#72f2bf; }
  .day { margin-bottom:26px; }
  .day h2 { font-size:17px; margin:0 0 2px; color:#72f2bf; overflow-wrap:anywhere; }
  .daymeta { margin:0 0 10px; font-size:13px; color:#cdd3f2; }
  .order { position:relative; background:#3655a6; border:1px solid rgba(255,255,255,0.16); border-radius:12px; margin-bottom:9px; min-width:0; }
  summary { list-style:none; cursor:pointer; min-height:64px; padding:14px 140px 14px 15px; display:flex; align-items:center; gap:8px; touch-action:manipulation; }
  summary::-webkit-details-marker { display:none; }
  .name { font-size:18px; font-weight:600; min-width:0; overflow-wrap:anywhere; }
  .chevron { font-size:26px; line-height:1; flex:0 0 auto; color:#6adfff; }
  details[open] .chevron { transform:rotate(90deg); }
  summary:focus-visible, input:focus-visible, a:focus-visible, button:focus-visible { outline:3px solid #6adfff; outline-offset:3px; border-radius:4px; }
  .order-content { padding:0 15px 15px; overflow-wrap:anywhere; }
  .order-head { display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:10px; }
  .resnr { font-size:12px; letter-spacing:1px; color:#ffd23d; font-weight:700; }
  .sum { font-weight:700; color:#ff6fc4; }
  .reservation-status, .pickup { margin:10px 0; font-size:14px; line-height:1.5; }
  .cancelled .reservation-status { color:#ffd23d; }
  .contact { font-size:14px; margin-bottom:8px; line-height:1.6; }
  .items { font-size:14px; line-height:1.6; color:#cdd3f2; border-top:1px solid rgba(255,255,255,0.13); padding-top:8px; }
  .packing-control { position:absolute; top:10px; right:12px; width:112px; }
  .packing-label { display:flex; align-items:center; gap:8px; min-height:44px; font-size:13px; font-weight:600; cursor:pointer; touch-action:manipulation; }
  .packed-input { margin:0; width:20px; height:20px; flex:0 0 auto; accent-color:#72f2bf; }
  .packing-label:has(input:disabled) { cursor:default; }
  .packing-feedback { font-size:12px; line-height:1.5; color:#cdd3f2; margin:0; padding:0 15px 12px; overflow-wrap:anywhere; }
  .packing-feedback[data-state="saving"] { color:#ffd23d; }
  .packing-feedback[data-state="saved"] { color:#72f2bf; }
  .packing-feedback[data-state="error"] { color:#ffd23d; }
  .order[data-saving="true"] summary { cursor:wait; }
  .packing-times { display:flex; flex-wrap:wrap; gap:5px 18px; font-size:12px; line-height:1.6; color:#cdd3f2; margin-top:10px; }
  .muted { color:#cdd3f2; }
  a { color:#6adfff; }
  .empty { background:#3655a6; border-radius:12px; padding:22px; text-align:center; color:#cdd3f2; }
  .invoice-overview { color:#cdd3f2; font-size:14px; line-height:1.6; margin:0 0 20px; }
  .invoice-day-tools { padding:0 0 12px; }
  .invoice-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .invoice-button { display:inline-flex; align-items:center; justify-content:center; min-height:44px; padding:10px 14px; border:1px solid #ff6fc4; border-radius:8px; background:#ff6fc4; color:#172348; font:600 14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; text-decoration:none; text-align:center; cursor:pointer; }
  .invoice-button.secondary { background:transparent; color:#eef1fb; border-color:#8fa3de; }
  .invoice-button:disabled { opacity:.65; cursor:default; }
  .invoice-help, .invoice-day-feedback, .invoice-order-feedback, .invoice-manual { margin:7px 0 0; font-size:12px; line-height:1.6; color:#cdd3f2; overflow-wrap:anywhere; }
  .invoice-day-feedback[data-state="error"], .invoice-order-feedback[data-state="error"] { color:#ffd23d; }
  .invoice-day-feedback[data-state="saved"], .invoice-order-feedback[data-state="saved"] { color:#72f2bf; }
  .invoice-order { border-top:1px solid rgba(255,255,255,.13); margin-top:12px; padding-top:10px; }
  .invoice-order-state { font-size:13px; line-height:1.6; margin:0 0 8px; }
  @media (max-width:480px) { .invoice-actions { align-items:stretch; } .invoice-button { flex:1 1 190px; } }
  @media (max-width:360px) { body { padding:12px; } summary { padding-left:12px; padding-right:132px; } .packing-control { right:9px; } .order-content { padding-left:12px; padding-right:12px; } }
</style>
</head>
<body>
<main>
  <h1>Reservierungen</h1>
  <form method="post" action="/api/admin/logout"><button type="submit">Abmelden</button></form>
  <p class="meta">Stand ${esc(heute)} · <span id="orders-summary" role="status" aria-live="polite">${visibleTotal} ${visibleTotal === 1 ? "Reservierung" : "Reservierungen"} · ${euro(visibleSum)} gesamt</span>${filterTag ? `<br>Gefiltert auf ${esc(filterTag)}` : ""}</p>
  ${billingEnabled ? `<p class="invoice-overview" id="invoice-tools">Nächste Rechnungsnummer: <strong>${esc(billing.nextNumber)}</strong> · Tagesdruck für Abholungen ab ${esc(billing.firstPickupDate.split("-").reverse().join("."))}</p><noscript><p class="muted">Zum Vorbereiten und Abschließen von Rechnungen bitte JavaScript aktivieren.</p></noscript>` : ""}
  ${cancelledCount ? `<label class="orders-filter"><input type="checkbox" id="show-cancelled" disabled>Stornierte anzeigen (${cancelledCount})</label><noscript><p class="muted">Zum Einblenden stornierter Reservierungen bitte JavaScript aktivieren.</p></noscript>` : ""}
  ${gruppenHtml}
  <div class="empty" id="orders-empty"${visibleTotal ? " hidden" : ""}>${cancelledCount ? "Keine nicht stornierten Reservierungen vorhanden." : "Noch keine Reservierungen."}</div>
</main>
<script>(${ordersFilterClient.toString()})();(${packingClient.toString()})();${billingEnabled ? `(${invoicesClient.toString()})();` : ""}</script>
</body>
</html>`;
}

module.exports = { renderOrdersPage };
