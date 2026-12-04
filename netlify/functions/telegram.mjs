/**
 * Telegram attendance bot. Netlify Function.
 * Sheet stays in Google Sheets. This only replaces Apps Script.
 *
 * Env: TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, SPREADSHEET_ID,
 *      GOOGLE_SERVICE_ACCOUNT_JSON (the service-account key, one line)
 * Share the spreadsheet with the service-account email as Editor.
 * Webhook: https://<site>/.netlify/functions/telegram?secret=<WEBHOOK_SECRET>
 */

import { google } from "googleapis";

const DEFAULT_TZ = "Asia/Jakarta";
const SCAN_WINDOW = 400;
const BYPASS_HEADER = "bypass";
const FLAG_TRUE = ["true", "yes", "1", "y", "x"];
const SHEETS = { workers: "WORKERS", attendance: "ATTENDANCE", config: "CONFIG", payroll: "PAYROLL" };

const json = (status, body) => ({
  statusCode: status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export async function handler(event) {
  if (event.httpMethod !== "POST") return json(200, { ok: true });

  const secret = process.env.WEBHOOK_SECRET;
  const got = event.queryStringParameters && event.queryStringParameters.secret;
  if (secret && got !== secret) {
    console.warn("webhook secret mismatch - check ?secret= in the webhook URL vs WEBHOOK_SECRET env");
    return json(200, { ok: true });
  }

  let update;
  try { update = JSON.parse(event.body || "{}"); }
  catch { return json(200, { ok: true }); }

  console.log("update", update.update_id, update.message ? (update.message.text || (update.message.location ? "location" : "other")) : Object.keys(update).join(","));
  try {
    await handleUpdate(update);
  } catch (err) {
    console.error("bot", err && err.stack || err);
    const m = update.message || (update.callback_query && update.callback_query.message);
    if (m) await trySend(m.chat.id, "⚠️ Something went wrong. Please try again.");
  }
  return json(200, { ok: true });
}

async function handleUpdate(update) {
  if (update.callback_query) return handleCallback(update.callback_query);
  const msg = update.message;
  if (!msg || msg.chat.type !== "private") return;

  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const text = (msg.text || "").trim();
  const book = await openBook();
  const user = findWorker(book.workers, userId);
  if (!user) {
    return send(chatId, `⛔ Access Denied.\nYour Telegram ID: <code>${userId}</code>\nAsk the admin to register your ID.`);
  }

  if (msg.location) {
    const loc = msg.location;
    if (msg.forward_date || msg.forward_from || msg.forward_origin) {
      return send(chatId, "⚠️ Forwarded locations are not allowed. Tap the button to send your live GPS.");
    }
    if (loc.live_period) {
      return send(chatId, "⚠️ Please use the <b>Send Location</b> button (not Live Location).");
    }
    return handleAttendance(book, chatId, user, loc, new Date(msg.date * 1000), false);
  }

  const cfg = book.config;
  if (text === "/start" || text === "Menu" || text === "🔄 Refresh Menu") return sendMenu(chatId, user, cfg);
  if (text === "📊 My Status Today" || text === "/status") return can(user, cfg, "MY_STATUS") ? sendStatus(book, chatId, user, cfg) : deny(chatId);
  if (text === "📋 Daily Report" || text === "/report") return can(user, cfg, "DAILY_REPORT") ? sendDaily(book, chatId, cfg) : deny(chatId);
  if (text === "💰 Payroll Report" || text === "/payroll") return can(user, cfg, "PAYROLL") ? sendPayroll(book, chatId) : deny(chatId);
  if (text === "🆔 My ID" || text === "/id") return send(chatId, `👤 <b>${esc(user.name)}</b>\nID: <code>${user.id}</code>\nRole: <code>${esc(user.role)}</code>`);
  return sendMenu(chatId, user, cfg);
}

async function handleAttendance(book, chatId, user, loc, eventDate, force) {
  const cfg = book.config;
  const tz = cfg.TIMEZONE || DEFAULT_TZ;
  if (!can(user, cfg, "CHECK_IN") && !can(user, cfg, "CHECK_OUT")) return deny(chatId);

  const maxAge = num(cfg.MAX_LOCATION_AGE_SECS, 120);
  if (!force && (Date.now() - eventDate.getTime()) / 1000 > maxAge) {
    return send(chatId, "⌛ That location is too old to use. Please tap <b>Send Location</b> again.");
  }
  const maxAcc = num(cfg.MAX_GPS_ACCURACY_M, 0);
  if (maxAcc > 0 && loc.horizontal_accuracy && loc.horizontal_accuracy > maxAcc) {
    return send(chatId, `📡 GPS signal too weak (±${Math.round(loc.horizontal_accuracy)}m). Move to an open area and try again.`);
  }

  const officeLat = Number(cfg.OFFICE_LAT);
  const officeLng = Number(cfg.OFFICE_LNG);
  if (Number.isNaN(officeLat) || Number.isNaN(officeLng)) throw new Error("CONFIG OFFICE_LAT/OFFICE_LNG invalid");
  const dist = Math.round(meters(loc.latitude, loc.longitude, officeLat, officeLng));
  const maxRadius = num(cfg.MAX_RADIUS_METERS, 100);
  console.log("geo", user.id, "bypass=" + user.bypass, "dist=" + dist, "radius=" + maxRadius, "cfgRadius=" + cfg.MAX_RADIUS_METERS);
  if (!user.bypass && dist > maxRadius) {
    return send(chatId, `❌ <b>Outside Work Zone</b>\nDistance: <b>${dist}m</b> (Max allowed: ${maxRadius}m).\nMove closer to the site and try again.`);
  }

  const today = fmt(eventDate, tz, "yyyy-MM-dd");
  const time = fmt(eventDate, tz, "HH:mm:ss");
  const rec = findToday(book.attendance, user.id, today);

  if (!rec.row) {
    if (!can(user, cfg, "CHECK_IN")) return deny(chatId);
    const lateMins = user.bypass ? 0 : lateMinutes(time, cfg.WORK_START_TIME, num(cfg.GRACE_PERIOD_MINS, 0));
    const penalty = lateMins > 0 ? num(cfg.LATE_PENALTY_FLAT, 0) + lateMins * num(cfg.LATE_PENALTY_PER_MIN, 0) : 0;
    const status = lateMins > 0 ? "Late" : "On Time";
    await writeRow(book, rec.nextRow, [
      today, user.id, user.name, time, "",
      loc.latitude, loc.longitude, dist,
      lateMins, penalty, status,
      "", "", "", 0, 0,
    ]);
    let reply = `✅ <b>Check-In Recorded</b>\n👤 ${esc(user.name)}\n🕒 Time: <b>${time}</b>\n📍 Distance: ${dist}m`;
    if (lateMins > 0) reply += `\n⚠️ Late: <b>${lateMins} mins</b> (Penalty: Rp ${rp(penalty)})`;
    return send(chatId, reply);
  }

  if (rec.checkOut) {
    return send(chatId, `ℹ️ <b>Already Completed Today</b>\nIn: <b>${rec.checkIn}</b>  |  Out: <b>${rec.checkOut}</b>`);
  }
  if (!can(user, cfg, "CHECK_OUT")) return deny(chatId);

  const sinceIn = (toSeconds(time) - toSeconds(rec.checkIn)) / 60;
  const minGap = num(cfg.MIN_CHECKOUT_GAP_MINS, 30);
  if (!force && sinceIn < minGap) {
    const data = `CO_YES:${loc.latitude}:${loc.longitude}`;
    return send(chatId, `⚠️ You checked in only <b>${Math.max(0, Math.floor(sinceIn))} min</b> ago (${rec.checkIn}).\nDo you really want to <b>check out now</b>?`, {
      inline_keyboard: [[
        { text: "✅ Yes, check out", callback_data: data },
        { text: "❌ Cancel", callback_data: "CO_NO" },
      ]],
    });
  }

  const tick = num(cfg.OVERTIME_TICK, 10);
  const otMins = user.bypass ? 0 : overtimeMinutes(time, cfg.WORK_END_TIME, tick);
  const otPay = user.bypass ? 0 : Math.floor(otMins / (tick || 1)) * num(cfg.OVERTIME_FEE, 0);
  await patchCheckout(book, rec.row, time, loc, dist, otMins, otPay);
  let reply = `🏁 <b>Check-Out Recorded</b>\n👤 ${esc(user.name)}\n🕒 Out: <b>${time}</b>\n📍 Distance: ${dist}m`;
  if (otPay > 0) reply += `\n🔥 Overtime: <b>${otMins} mins</b> (+Rp ${rp(otPay)})`;
  return send(chatId, reply);
}

async function handleCallback(cb) {
  const chatId = cb.message.chat.id;
  await callTelegram("answerCallbackQuery", { callback_query_id: cb.id });
  await callTelegram("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (cb.data === "CO_NO") return send(chatId, "👍 Cancelled. You are still checked in.");
  if (!cb.data.startsWith("CO_YES:")) return;
  const [, lat, lng] = cb.data.split(":");
  const book = await openBook();
  const user = findWorker(book.workers, String(cb.from.id));
  if (!user) return;
  return handleAttendance(book, chatId, user, { latitude: Number(lat), longitude: Number(lng) }, new Date(), true);
}

function sendMenu(chatId, user, cfg) {
  const keyboard = [[{ text: "📍 Send Location (Check-In / Out)", request_location: true }]];
  const row2 = [];
  if (can(user, cfg, "MY_STATUS")) row2.push({ text: "📊 My Status Today" });
  row2.push({ text: "🆔 My ID" });
  keyboard.push(row2);
  const row3 = [];
  if (can(user, cfg, "DAILY_REPORT")) row3.push({ text: "📋 Daily Report" });
  if (can(user, cfg, "PAYROLL")) row3.push({ text: "💰 Payroll Report" });
  if (row3.length) keyboard.push(row3);
  return send(chatId, `👋 Halo <b>${esc(user.name)}</b>!\nRole: <code>${esc(user.role)}</code>\n\nTap <b>Send Location</b> below to log your Check-In or Check-Out:`, { keyboard, resize_keyboard: true });
}

function sendStatus(book, chatId, user, cfg) {
  const today = fmt(new Date(), cfg.TIMEZONE || DEFAULT_TZ, "yyyy-MM-dd");
  const rec = findToday(book.attendance, user.id, today);
  if (!rec.row) return send(chatId, `📅 <b>Today (${today})</b>\nNo attendance logged yet.`);
  return send(chatId, `📅 <b>Today (${today})</b>\nIn: <b>${rec.checkIn}</b>\nOut: <b>${rec.checkOut || "Not yet"}</b>\nStatus: <b>${esc(rec.status)}</b>`);
}

function sendDaily(book, chatId, cfg) {
  const today = fmt(new Date(), cfg.TIMEZONE || DEFAULT_TZ, "yyyy-MM-dd");
  const lines = [`📋 <b>DAILY REPORT ${today}</b>\n`];
  const present = {};
  for (const r of book.attendance.rows) {
    if (r.date === today && r.id) {
      present[r.id] = true;
      lines.push(`• <b>${esc(r.name)}</b>: ${r.checkIn} → ${r.checkOut || "—"} (${esc(r.status)})`);
    }
  }
  const absent = book.workers.rows
    .filter((w) => w.id && w.status === "active" && !present[w.id])
    .map((w) => esc(w.name));
  if (absent.length) lines.push(`\n❔ <b>Not yet in:</b> ${absent.join(", ")}`);
  return sendLong(chatId, lines);
}

function sendPayroll(book, chatId) {
  const lines = ["💰 <b>PAYROLL SUMMARY (Admin Only)</b>\n"];
  for (const r of book.payroll) {
    if (!r[0]) continue;
    lines.push(`• <b>${esc(r[1])}</b>: ${r[3]} days | Net: <b>Rp ${rp(r[8])}</b>`);
  }
  return sendLong(chatId, lines);
}

function findWorker(workers, userId) {
  const row = workers.rows.find((w) => w.id === userId && w.status === "active");
  return row ? { id: row.id, name: row.name, role: row.role, rate: row.rate, bypass: row.bypass } : null;
}

function findToday(attendance, userId, today) {
  const rows = attendance.rows;
  let last = 1;
  let found = null;
  for (let i = rows.length - 1; i >= 0 && rows.length - i <= SCAN_WINDOW; i--) {
    if (!rows[i].id) continue;
    if (last === 1) last = rows[i].sheetRow;
    if (!found && rows[i].date === today && rows[i].id === userId) found = rows[i];
    if (found) break;
  }
  if (found) return { row: found.sheetRow, checkIn: found.checkIn, checkOut: found.checkOut, nextRow: last + 1 };
  return { row: 0, checkIn: "", checkOut: "", nextRow: last + 1 };
}

function can(user, cfg, perm) {
  if (user.role === "*") return true;
  const perms = String(cfg["ROLE_" + user.role] || "").split(",").map((s) => s.trim().toUpperCase());
  return perms.includes("*") || perms.includes(perm);
}

function lateMinutes(actual, start, grace) {
  const diff = toSeconds(actual) - (toSeconds(start) + grace * 60);
  return diff > 0 ? Math.ceil(diff / 60) : 0;
}

function overtimeMinutes(actual, end, tick) {
  const diff = toSeconds(actual) - toSeconds(end);
  if (diff <= 0) return 0;
  const raw = Math.floor(diff / 60);
  return raw >= tick ? raw : 0;
}

function toSeconds(t) {
  if (typeof t === "number") return Math.round(t * 86400) % 86400; // sheet time cell = fraction of a day
  const m = String(t).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/);
  if (!m) throw new Error("Invalid time value: " + t);
  let h = +m[1];
  const ap = m[4] && m[4].toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  return h * 3600 + +m[2] * 60 + +(m[3] || 0);
}

function meters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function fmt(date, tz, pattern) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  const g = (type) => parts.find((p) => p.type === type).value;
  if (pattern === "yyyy-MM-dd") return `${g("year")}-${g("month")}-${g("day")}`;
  return `${g("hour") === "24" ? "00" : g("hour")}:${g("minute")}:${g("second")}`;
}

function num(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function rp(n) { return Number(n || 0).toLocaleString("id-ID"); }
function deny(chatId) { return send(chatId, "⛔ You don't have permission for this action."); }

async function openBook() {
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const sheets = google.sheets({ version: "v4", auth });
  const id = process.env.SPREADSHEET_ID;
  const [cfg, workers, attendance, payroll] = await Promise.all([
    read(sheets, id, `${SHEETS.config}!A:B`, true),
    read(sheets, id, `${SHEETS.workers}!A:Z`),
    read(sheets, id, `${SHEETS.attendance}!A:P`),
    read(sheets, id, `${SHEETS.payroll}!A:J`, true),
  ]);
  return {
    sheets, id,
    config: toConfig(cfg),
    workers: toWorkers(workers),
    attendance: toAttendance(attendance),
    payroll: payroll.slice(1),
  };
}

async function read(sheets, spreadsheetId, range, raw = false) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId, range,
    ...(raw ? { valueRenderOption: "UNFORMATTED_VALUE" } : {}),
  });
  return res.data.values || [];
}

async function writeRow(book, row, values) {
  await book.sheets.spreadsheets.values.update({
    spreadsheetId: book.id,
    range: `${SHEETS.attendance}!A${row}:P${row}`,
    valueInputOption: "RAW",
    requestBody: { values: [values] },
  });
}

async function patchCheckout(book, row, time, loc, dist, otMins, otPay) {
  await book.sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: book.id,
    requestBody: {
      valueInputOption: "RAW",
      data: [
        { range: `${SHEETS.attendance}!E${row}`, values: [[time]] },
        { range: `${SHEETS.attendance}!L${row}:P${row}`, values: [[loc.latitude, loc.longitude, dist, otMins, otPay]] },
      ],
    },
  });
}

function toConfig(rows) {
  const map = {};
  for (const r of rows) {
    const key = String(r[0] || "").trim();
    if (!key || key.toLowerCase() === "key") continue;
    map[key] = r[1];
    map[key.toUpperCase()] = r[1];
  }
  return map;
}

function toWorkers(rows) {
  const headers = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
  const bypassCol = headers.findIndex((h) => h === "bypass" || h === "baypass" || h.includes("bypass") || h.includes("baypass"));
  console.log("workers header", headers.join("|"), "bypassCol=" + bypassCol);
  return {
    rows: rows.slice(1).map((r) => ({
      id: String(r[0] || "").trim(),
      name: String(r[1] || "").trim(),
      role: String(r[2] || "").trim(),
      rate: Number(r[3] || 0),
      status: String(r[4] || "").trim().toLowerCase(),
      bypass: bypassCol !== -1 && isOn(r[bypassCol]),
    })),
  };
}

function isOn(value) {
  if (value === true) return true;
  return FLAG_TRUE.includes(String(value || "").trim().toLowerCase());
}

function toAttendance(rows) {
  return {
    rows: rows.slice(1).map((r, i) => ({
      sheetRow: i + 2,
      date: String(r[0] || "").trim(),
      id: String(r[1] || "").trim(),
      name: String(r[2] || "").trim(),
      checkIn: String(r[3] || "").trim(),
      checkOut: String(r[4] || "").trim(),
      status: String(r[10] || "").trim(),
    })),
  };
}

async function send(chatId, html, markup) {
  return callTelegram("sendMessage", {
    chat_id: chatId, text: html, parse_mode: "HTML",
    ...(markup ? { reply_markup: markup } : {}),
  });
}
async function trySend(chatId, html) { try { await send(chatId, html); } catch { /* ignore */ } }
async function sendLong(chatId, lines) {
  let buf = "";
  for (const l of lines) {
    if ((buf + "\n" + l).length > 3800) { await send(chatId, buf); buf = l; }
    else buf = buf ? buf + "\n" + l : l;
  }
  if (buf) await send(chatId, buf);
}
async function callTelegram(method, payload) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error(method, res.status, await res.text());
  return res;
}