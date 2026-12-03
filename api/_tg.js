/* Helper Telegram: kirim pesan dan notifikasi aktivitas bypass ke grup. Berawalan "_" agar bukan endpoint. */
const R = require("./_redis");
const Cfg = require("./_config");

const token = function () { return process.env.TELEGRAM_BOT_TOKEN || ""; };

async function call(method, body) {
  if (!token()) return null;
  try {
    const r = await fetch("https://api.telegram.org/bot" + token() + "/" + method, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
    });
    return await r.json().catch(function () { return null; });
  } catch (e) { return null; }
}
const send = function (chat, text) { return call("sendMessage", { chat_id: chat, text: String(text).slice(0, 4000), disable_web_page_preview: true }); };
const del = function (chat, id) { return call("deleteMessage", { chat_id: chat, message_id: id }); };

// IP disamarkan secara bawaan; isi TG_SHOW_IP=1 untuk menampilkan penuh.
function maskIp(ip) {
  if (!ip) return "";
  if (process.env.TG_SHOW_IP === "1") return ip;
  if (ip.indexOf(":") !== -1) return ip.split(":").slice(0, 3).join(":") + ":*";
  const p = ip.split(".");
  return p.length === 4 ? p[0] + "." + p[1] + ".*.*" : "*";
}

// Kirim ringkasan satu percobaan ke grup. Tidak pernah melempar error.
async function notify(ev) {
  try {
    const chat = process.env.TELEGRAM_CHAT_ID;
    if (!token() || !chat) return;
    const mode = String(Cfg.current().notif || process.env.TG_NOTIFY || "all").toLowerCase();
    if (mode === "off" || (mode === "fail" && ev.ok)) return;

    // Maksimal 15 pesan per menit supaya tidak kena batas grup Telegram.
    // Bila Redis tidak terpasang/bermasalah, pesan tetap dikirim tanpa hitungan batas.
    let dropped = 0;
    if (R.cfg()) {
      try {
        const k = "skip:tg:" + Math.floor(ev.t / 60000);
        const r = await R.redis([["INCR", k], ["EXPIRE", k, 120], ["GET", "skip:tg:drop"]]);
        if (Number(r[0]) > 15) { await R.redis([["INCR", "skip:tg:drop"], ["EXPIRE", "skip:tg:drop", 3600]]); return; }
        dropped = Number(r[2]) || 0;
      } catch (e) { /* lanjut kirim tanpa batas hitungan */ }
    }

    const w = ev.who || {};
    const showUrl = process.env.LOG_URLS !== "0";
    const L = [ev.ok ? "✅ Bypass berhasil" : "❌ Bypass gagal"];
    L.push("Waktu: " + new Date(ev.t).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) + " WIB");
    L.push("Layanan: " + ev.service + (ev.provider ? " via " + ev.provider : "") + ", " + ev.ms + " ms");
    L.push("Asal: " + String(showUrl ? ev.url : ev.host).slice(0, 300));
    if (ev.ok && ev.link && process.env.LOG_RESULT !== "0" && process.env.TG_SHOW_RESULT !== "0") L.push("Hasil: " + String(ev.link).slice(0, 300));
    if (!ev.ok && ev.err) L.push("Error: " + String(ev.err).slice(0, 200));
    if (w.d) L.push("Perangkat: " + w.d);
    if (process.env.LOG_IP !== "0") {
      if (w.g) L.push("Lokasi: " + w.g);
      if (w.ip) L.push("IP: " + maskIp(w.ip));
    }
    if (dropped > 0) {
      L.push("(+" + dropped + " pesan sebelumnya tidak dikirim karena batas)");
      try { await R.redis([["DEL", "skip:tg:drop"]]); } catch (e) {}
    }
    await send(chat, L.join("\n"));
  } catch (e) { /* notifikasi tidak boleh mengganggu hasil */ }
}

module.exports = { send: send, del: del, notify: notify };
