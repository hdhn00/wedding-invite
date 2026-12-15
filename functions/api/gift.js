// Cloudflare Pages Function — gift reservations ("Tempah Hadiah")
// Route: /api/gift   (uses the same RSVP_KV binding as /api/rsvp)
// Each reserved gift is stored as its own key: gift:<id>
// The guest's phone keeps a secret code, so only the same phone can cancel ("Batal").
// You can still cancel any reservation by deleting that key in KV → wedding-rsvp.

const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: HEADERS });

const ID = /^[a-z0-9-]{1,40}$/;
const CODE = /^[a-z0-9]{16,64}$/;

async function telegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    const token = String(env.TELEGRAM_BOT_TOKEN).trim().replace(/^bot/i, "");
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: String(env.TELEGRAM_CHAT_ID).trim(), parse_mode: "HTML", text }),
    });
  } catch (e) { /* never block a reservation on a notification */ }
}
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: HEADERS });
}

// GET /api/gift → { taken: { "<id>": true, ... } }
export async function onRequestGet({ env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);
  const names = [];
  let cursor;
  do {
    const page = await env.RSVP_KV.list({ prefix: "gift:", cursor });
    for (const k of page.keys) names.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  // KV's list can lag after a delete, so confirm each key still exists
  const taken = {};
  const vals = await Promise.all(names.map((n) => env.RSVP_KV.get(n)));
  names.forEach((n, i) => { if (vals[i] !== null) taken[n.slice(5)] = true; });
  return json({ taken });
}

// POST /api/gift  body: { id, item, k } → { ok } or 409 if already reserved
export async function onRequestPost({ request, env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "invalid json" }, 400);

  const id = String(body.id || "").trim();
  const item = String(body.item || id).trim().slice(0, 120);
  const k = String(body.k || "").trim();
  if (!ID.test(id)) return json({ error: "invalid id" }, 400);

  const key = `gift:${id}`;
  if (await env.RSVP_KV.get(key)) return json({ error: "taken" }, 409);
  await env.RSVP_KV.put(key, JSON.stringify({ item, t: Date.now(), k: CODE.test(k) ? k : "" }));

  await telegram(env, `<b>🎁 Hadiah Ditempah</b>\n\n🛍️ ${esc(item)}`);
  return json({ ok: true });
}

// DELETE /api/gift  body: { id, k } → { ok }  (only with the same code used to reserve)
export async function onRequestDelete({ request, env }) {
  if (!env.RSVP_KV) return json({ error: "RSVP_KV binding missing" }, 500);
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: "invalid json" }, 400);

  const id = String(body.id || "").trim();
  const k = String(body.k || "").trim();
  if (!ID.test(id) || !CODE.test(k)) return json({ error: "invalid" }, 400);

  const key = `gift:${id}`;
  const raw = await env.RSVP_KV.get(key);
  if (!raw) return json({ ok: true }); // already free
  let rec = {};
  try { rec = JSON.parse(raw); } catch (e) {}
  if (!rec.k || rec.k !== k) return json({ error: "not yours" }, 403);

  await env.RSVP_KV.delete(key);
  await telegram(env, `<b>↩️ Tempahan Dibatalkan</b>\n\n🛍️ ${esc(rec.item || id)}`);
  return json({ ok: true });
}
