// Cloudflare Pages Function — RSVP + Ucapan storage
// Route: /api/rsvp   (this file must live at functions/api/rsvp.js in your repo root)
// Requires a KV namespace bound as: RSVP_KV  (Pages project → Settings → Bindings → KV)

const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: HEADERS });

// Which invitation the guest used: ?s=en (English page) or ?s=ms (Malay page).
// RSVPs without a site count as "ms".
const siteOf = (v) => (v === "en" ? "en" : "ms");
const SITE_LABEL = { ms: "BM", en: "EN (Pakistan)" };
const SITE_FLAG = { ms: "🇲🇾", en: "🇵🇰" };

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: HEADERS });
}

// GET /api/rsvp?s=en → { entries: [...] } for that site only (single cheap KV read)
// GET /api/rsvp?s=all → every RSVP from both sites
export async function onRequestGet({ request, env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);
  const q = new URL(request.url).searchParams.get("s");
  const all = await env.RSVP_KV.get("all");
  const list = all ? JSON.parse(all) : [];
  return json({ entries: q === "all" ? list : list.filter((e) => siteOf(e.s) === siteOf(q)) });
}

// POST /api/rsvp  body: { n, m, a }  → { ok, entries }
export async function onRequestPost({ request, env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);

  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "invalid json" }, 400);

  const n = String(body.n || "").trim().slice(0, 80);
  const m = String(body.m || "").trim().slice(0, 500);
  const a = body.a === "no" ? "no" : "yes";
  const p = a === "yes" ? Math.min(6, Math.max(1, parseInt(body.p) || 1)) : 0;
  if (!n) return json({ error: "name required" }, 400);

  const s = siteOf(new URL(request.url).searchParams.get("s") || body.s);
  const entry = { n, m, a, p, s, t: Date.now() };

  // Each submission gets its own key — concurrent guests can never
  // overwrite each other (no read-modify-write race).
  const key = `entry:${entry.t}:${Math.random().toString(36).slice(2, 8)}`;
  await env.RSVP_KV.put(key, JSON.stringify(entry));

  // Rebuild the cached aggregate (writes are rare; reads stay one KV get).
  const entries = [];
  let cursor;
  do {
    const page = await env.RSVP_KV.list({ prefix: "entry:", cursor });
    for (const k of page.keys) {
      if (k.name === key) continue; // added below, so it is never missing or doubled
      const v = await env.RSVP_KV.get(k.name);
      if (v) entries.push(JSON.parse(v));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  // KV listing can lag a few seconds behind a write, so add this RSVP ourselves.
  entries.push(entry);

  entries.sort((x, y) => y.t - x.t);
  await env.RSVP_KV.put("all", JSON.stringify(entries.slice(0, 2000)));

  // Each site only sees its own RSVPs (counts and wishes wall).
  const siteEntries = entries.filter((e) => siteOf(e.s) === s);

  // ---- Optional instant notifications (set the env vars to activate) ----
  const tally = (list) => {
    const hadirPax = list.reduce((sum, e) => sum + (e.a === "yes" ? e.p || 1 : 0), 0);
    const tidak = list.filter((e) => e.a === "no").length;
    return `${list.length} RSVP · ${hadirPax} pax hadir · ${tidak} tidak hadir`;
  };
  const other = s === "en" ? "ms" : "en";
  const ofSite = (k) => entries.filter((e) => siteOf(e.s) === k);

  // Telegram message: bold header, guest details, then one line of totals per side.
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const line = (icon, label, list) => `${icon} <b>${label}:</b> ${tally(list)}`;
  const tgText =
    `<b>💌 RSVP Baru · ${SITE_FLAG[s]} ${SITE_LABEL[s]}</b>\n\n` +
    `👤 <b>${esc(entry.n)}</b>\n` +
    (entry.a === "yes" ? `✅ Hadir · ${entry.p} pax` : `❌ Tidak Hadir`) + `\n` +
    (entry.m ? `💬 <i>${esc(entry.m)}</i>\n` : "") +
    `\n<b>📊 Jumlah Setakat Ini</b>\n` +
    `${line(SITE_FLAG.ms, "BM", ofSite("ms"))}\n` +
    `${line(SITE_FLAG.en, "EN", ofSite("en"))}\n` +
    `${line("🎉", "Semua", entries)}`;

  // Plain-text version for email.
  const summary =
    `RSVP baru [${SITE_LABEL[s]}]: ${entry.n}\n` +
    `Kehadiran: ${entry.a === "yes" ? `Hadir (${entry.p} pax)` : "Tidak Hadir"}\n` +
    (entry.m ? `Ucapan: ${entry.m}\n` : "") +
    `\n${SITE_LABEL[s]}: ${tally(siteEntries)}` +
    `\n${SITE_LABEL[other]}: ${tally(entries.filter((e) => siteOf(e.s) === other))}` +
    `\nJumlah semua: ${tally(entries)}`;

  // Telegram: create a bot with @BotFather, then bind TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
  // `tg` reports what happened (never the token) so problems are visible in the response.
  let tg = { token: !!env.TELEGRAM_BOT_TOKEN, chat: !!env.TELEGRAM_CHAT_ID };
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    try {
      const token = String(env.TELEGRAM_BOT_TOKEN).trim().replace(/^bot/i, "");
      const chatId = String(env.TELEGRAM_CHAT_ID).trim();
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: tgText, parse_mode: "HTML" }),
      });
      const j = await r.json().catch(() => ({}));
      tg.status = r.status;
      tg.ok = !!j.ok;
      if (!j.ok) tg.error = j.description || "unknown";
    } catch (e) { tg.error = String(e && e.message || e); /* never block the RSVP */ }
  }

  // Email via Resend (resend.com, free tier): bind RESEND_API_KEY + NOTIFY_EMAIL
  if (env.RESEND_API_KEY && env.NOTIFY_EMAIL) {
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
        },
        body: JSON.stringify({
          from: "RSVP <onboarding@resend.dev>",
          to: [env.NOTIFY_EMAIL],
          subject: `RSVP baru [${SITE_LABEL[s]}]: ${entry.n} (${entry.a === "yes" ? "Hadir" : "Tidak Hadir"})`,
          text: summary,
        }),
      });
    } catch (e) { /* never block the RSVP on a notification */ }
  }

  return json({ ok: true, entries: siteEntries, tg });
}
