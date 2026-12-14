// Cloudflare Pages Function — gift reservations ("Tempah Hadiah")
// Route: /api/gift   (uses the same RSVP_KV binding as /api/rsvp)
// Each reserved gift is stored as its own key: gift:<id>
// To cancel a reservation, delete that key in KV → wedding-rsvp → KV Pairs.

const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: HEADERS });

const ID = /^[a-z0-9-]{1,40}$/;

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: HEADERS });
}

// GET /api/gift → { taken: { "<id>": true, ... } }  (names are never shown to guests)
export async function onRequestGet({ env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);
  const taken = {};
  let cursor;
  do {
    const page = await env.RSVP_KV.list({ prefix: "gift:", cursor });
    for (const k of page.keys) taken[k.name.slice(5)] = true;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return json({ taken });
}

// POST /api/gift  body: { id, item, n } → { ok } or 409 if already reserved
export async function onRequestPost({ request, env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "invalid json" }, 400);

  const id = String(body.id || "").trim();
  const item = String(body.item || id).trim().slice(0, 120);
  const n = String(body.n || "").trim().slice(0, 80);
  if (!ID.test(id)) return json({ error: "invalid id" }, 400);
  if (!n) return json({ error: "name required" }, 400);

  const key = `gift:${id}`;
  if (await env.RSVP_KV.get(key)) return json({ error: "taken" }, 409);
  await env.RSVP_KV.put(key, JSON.stringify({ item, n, t: Date.now() }));

  // Telegram (same settings as the RSVP notifications)
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    try {
      const token = String(env.TELEGRAM_BOT_TOKEN).trim().replace(/^bot/i, "");
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: String(env.TELEGRAM_CHAT_ID).trim(),
          parse_mode: "HTML",
          text: `<b>🎁 Hadiah Ditempah</b>\n\n👤 <b>${esc(n)}</b>\n🛍️ ${esc(item)}`,
        }),
      });
    } catch (e) { /* never block the reservation on a notification */ }
  }

  return json({ ok: true });
}
