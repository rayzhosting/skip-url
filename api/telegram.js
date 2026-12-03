/*
  Webhook bot Telegram untuk pemilik situs: atur key + base URL provider dan pantau riwayat semua pengguna.

  Hanya pemilik (TELEGRAM_OWNER_IDS) lewat CHAT PRIBADI dengan bot yang bisa memberi perintah.
  Pesan dari orang lain atau dari grup diabaikan (kecuali /id yang hanya membalas nomor ID).

  Environment variable:
    TELEGRAM_BOT_TOKEN       token dari @BotFather
    TELEGRAM_WEBHOOK_SECRET  rahasia webhook (huruf, angka, _ atau -), sama dengan secret_token saat setWebhook
    TELEGRAM_OWNER_IDS       ID Telegram pemilik, pisahkan koma bila lebih dari satu
    TELEGRAM_CHAT_ID         ID grup tujuan notifikasi (diawali minus)
    CONFIG_SECRET            kata sandi panjang untuk mengenkripsi key yang disimpan lewat bot
*/
const crypto = require("crypto");
const R = require("./_redis");
const Cfg = require("./_config");
const Tg = require("./_tg");

const IDS = ["theresav", "theresav_eu", "fgsi"];
const ENV_OF = { theresav: ["THERESAV_API_KEY"], theresav_eu: ["THERESAV_EU_API_KEY", "THERESAVEU_API_KEY"], fgsi: ["FGSI_API_KEY"] };
const BASE_ENV_OF = { theresav: "THERESAV_BASE_URL", theresav_eu: "THERESAV_EU_BASE_URL", fgsi: "FGSI_BASE_URL" };
const DEFAULT_ORDER = "theresav,theresav_eu,fgsi";

const tail = function (k) { return k ? "…" + k.slice(-4) : "-"; };
const hash = function (s) { return crypto.createHash("sha256").update(String(s)).digest(); };
const same = function (a, b) { return crypto.timingSafeEqual(hash(a), hash(b)); };
const dayKey = function (o) { return new Date(Date.now() + 7 * 3600e3 - o * 86400e3).toISOString().slice(0, 10); };
function envKey(id) { for (const n of ENV_OF[id]) { if (process.env[n]) return process.env[n]; } return ""; }
// Base URL yang sedang dipakai: dari bot, lalu env, lalu bawaan (sama seperti api/skip.js).
function baseOf(c, id) {
  const fromBot = Cfg.normalizeBase(id, (c.bases || {})[id] || "");
  if (fromBot) return { url: fromBot, src: "bot" };
  const fromEnv = process.env[BASE_ENV_OF[id]];
  if (fromEnv) return { url: String(fromEnv).split(",")[0].trim(), src: "env" };
  return { url: Cfg.DEFAULT_BASES[id], src: "bawaan" };
}
function maskIp(ip) {
  if (!ip) return "";
  if (process.env.TG_SHOW_IP === "1") return ip;
  if (ip.indexOf(":") !== -1) return ip.split(":").slice(0, 3).join(":") + ":*";
  const q = ip.split(".");
  return q.length === 4 ? q[0] + "." + q[1] + ".*.*" : "*";
}
function toObj(flat) {
  const o = {};
  if (Array.isArray(flat)) { for (let i = 0; i + 1 < flat.length; i += 2) o[flat[i]] = Number(flat[i + 1]); }
  else if (flat && typeof flat === "object") { Object.keys(flat).forEach(function (k) { o[k] = Number(flat[k]); }); }
  return o;
}

const HELP = [
  "Perintah (hanya di chat pribadi ini):",
  "/status  - kondisi server, urutan, sumber key + base URL",
  "/setkey <provider> <key>  - simpan key (pesan Anda otomatis dihapus)",
  "/delkey <provider>  - hapus key dari bot (kembali ke env)",
  "/setbase <provider> <https://...>  - ganti base URL provider",
  "/delbase <provider>  - hapus base URL dari bot (kembali ke env/bawaan)",
  "/order a,b,c  atau  /order reset  - atur urutan provider",
  "/off <provider>  /on <provider>  - matikan atau nyalakan provider",
  "/notif all|fail|off  - notifikasi ke grup",
  "/stats [hari]  - ringkasan penggunaan (1-30 hari)",
  "/recent [n]  - aktivitas terbaru ringkas (maks 20)",
  "/riwayat [n]  - riwayat semua pengguna, detail asal + hasil (maks 10)",
  "/id  - tampilkan ID chat ini",
  "Provider: " + IDS.join(", ")
].join("\n");

async function status() {
  const c = await Cfg.load(true);
  const order = (c.order || process.env.PROVIDER_ORDER || DEFAULT_ORDER).split(",").map(function (s) { return s.trim(); }).filter(function (id) { return IDS.indexOf(id) !== -1; });
  const L = ["Server bypass", "Urutan: " + (order.join(" > ") || "-")];
  IDS.forEach(function (id) {
    let src = "belum ada key", k = c.keys[id] || "";
    if (k) src = "key bot " + tail(k);
    else if ((k = envKey(id))) src = "key env " + tail(k);
    else if (id === "theresav_eu" && (c.keys.theresav || envKey("theresav"))) src = "memakai key theresav";
    const st = c.off.indexOf(id) !== -1 ? "NONAKTIF" : (order.indexOf(id) !== -1 ? "aktif" : "tidak di urutan");
    L.push("- " + id + ": " + st + ", " + src);
    const b = baseOf(c, id);
    L.push("  base: " + b.url + " (" + b.src + ")");
  });
  L.push("Notifikasi grup: " + (c.notif || process.env.TG_NOTIFY || "all") + (process.env.TELEGRAM_CHAT_ID ? "" : " (TELEGRAM_CHAT_ID belum diatur)"));
  L.push("CONFIG_SECRET: " + (process.env.CONFIG_SECRET ? "terpasang" : "BELUM diatur (/setkey tidak bisa dipakai)"));
  if (c.warn) L.push("Peringatan: " + c.warn);
  return L.join("\n");
}

async function stats(days) {
  const cmds = [];
  for (let i = 0; i < days; i++) cmds.push(["HGETALL", "skip:stat:" + dayKey(i)]);
  const r = await R.redis(cmds);
  let all = 0, ok = 0; const svc = {}, prov = {};
  r.forEach(function (flat) {
    const d = toObj(flat); all += d.all || 0; ok += d.ok || 0;
    Object.keys(d).forEach(function (k) {
      if (k.indexOf("s:") === 0) svc[k.slice(2)] = (svc[k.slice(2)] || 0) + d[k];
      else if (k.indexOf("p:") === 0) prov[k.slice(2)] = (prov[k.slice(2)] || 0) + d[k];
    });
  });
  const top = Object.keys(svc).sort(function (a, b) { return svc[b] - svc[a]; }).slice(0, 5).map(function (k) { return k + " " + svc[k]; });
  const pv = Object.keys(prov).map(function (k) { return k + " " + prov[k]; });
  return ["Statistik " + days + " hari", "Percobaan: " + all + ", berhasil: " + ok + (all ? " (" + Math.round(ok / all * 100) + "%)" : ""),
    "Layanan teratas: " + (top.join(", ") || "-"), "Server (berhasil): " + (pv.join(", ") || "-")].join("\n");
}

async function recent(n) {
  const r = await R.redis([["LRANGE", "skip:log", 0, n - 1]]);
  const rows = (r[0] || []).map(function (s) { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
  if (!rows.length) return "Belum ada aktivitas.";
  return rows.map(function (e) {
    const t = new Date(e.t).toLocaleTimeString("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit" });
    return t + " " + (e.ok ? "✅" : "❌") + " " + e.s + (e.p ? " via " + e.p : "") + " " + (e.h || "");
  }).join("\n");
}

// Riwayat detail semua pengguna dari log yang sama dengan notifikasi grup.
async function riwayat(n) {
  const r = await R.redis([["LRANGE", "skip:log", 0, n - 1]]);
  const rows = (r[0] || []).map(function (x) { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  if (!rows.length) return "Belum ada riwayat.";
  return rows.map(function (e) {
    const t = new Date(e.t).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
    const L = [(e.ok ? "✅" : "❌") + " " + t + " WIB, " + e.s + (e.p ? " via " + e.p : "") + (typeof e.ms === "number" ? ", " + e.ms + " ms" : "")];
    if (e.u || e.h) L.push("Asal: " + String(e.u || e.h).slice(0, 300));
    if (e.r) L.push("Hasil: " + String(e.r).slice(0, 300));
    if (e.e) L.push("Error: " + String(e.e).slice(0, 200));
    if (e.d) L.push("Perangkat: " + e.d);
    if (e.g) L.push("Lokasi: " + e.g);
    if (e.ip) L.push("IP: " + maskIp(e.ip));
    return L.join("\n");
  }).join("\n\n");
}

async function handle(text, chatId, msgId) {
  const a = text.trim().split(/\s+/);
  const cmd = a[0].split("@")[0].toLowerCase();
  const prov = (a[1] || "").toLowerCase();
  const needProv = function () { return IDS.indexOf(prov) === -1 ? "Provider tidak dikenal. Pilih: " + IDS.join(", ") : ""; };

  if (cmd === "/start" || cmd === "/help") return HELP;
  if (cmd === "/status") return status();
  if (cmd === "/stats") return stats(Math.min(Math.max(parseInt(a[1], 10) || 1, 1), 30));
  if (cmd === "/recent") return recent(Math.min(Math.max(parseInt(a[1], 10) || 10, 1), 20));
  if (cmd === "/riwayat" || cmd === "/history") return riwayat(Math.min(Math.max(parseInt(a[1], 10) || 5, 1), 10));
  if (cmd === "/setkey") {
    await Tg.del(chatId, msgId); // hapus pesan berisi key dulu, sebelum validasi apa pun
    const bad = needProv(); if (bad) return bad;
    const key = a[2] || "";
    if (key.length < 8 || key.length > 200) return "Format: /setkey " + prov + " <key>";
    try { await Cfg.setKey(prov, key); } catch (e) { return "Gagal menyimpan: " + e.message; }
    return "Key " + prov + " tersimpan (" + tail(key) + "). Pesan Anda sudah dihapus. Berlaku paling lama 30 detik.";
  }
  if (cmd === "/delkey") { const bad = needProv(); if (bad) return bad; await Cfg.delKey(prov); return "Key bot untuk " + prov + " dihapus. Kembali memakai env Vercel."; }
  if (cmd === "/setbase") {
    const bad = needProv(); if (bad) return bad;
    if (!a[2]) return "Format: /setbase " + prov + " https://alamat-baru.example.com";
    try {
      const b = await Cfg.setBase(prov, a[2]);
      return "Base URL " + prov + " diganti ke " + b + " Berlaku paling lama 30 detik.";
    } catch (e) { return "Gagal menyimpan: " + e.message; }
  }
  if (cmd === "/delbase") { const bad = needProv(); if (bad) return bad; await Cfg.delBase(prov); return "Base URL bot untuk " + prov + " dihapus. Kembali memakai env/bawaan."; }
  if (cmd === "/order") {
    if (!a[1]) return "Format: /order theresav,theresav_eu,fgsi atau /order reset";
    if (a[1].toLowerCase() === "reset") { await Cfg.setOrder(""); return "Urutan dikembalikan ke env/bawaan."; }
    const list = a[1].toLowerCase().split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (!list.length || list.some(function (id) { return IDS.indexOf(id) === -1; })) return "Ada provider tidak dikenal. Pilih: " + IDS.join(", ");
    await Cfg.setOrder(list.join(","));
    return "Urutan: " + list.join(" > ");
  }
  if (cmd === "/off" || cmd === "/on") {
    const bad = needProv(); if (bad) return bad;
    const c = await Cfg.load(true);
    const off = c.off.filter(function (id) { return id !== prov; });
    if (cmd === "/off") off.push(prov);
    await Cfg.setOff(off);
    return prov + (cmd === "/off" ? " dinonaktifkan." : " diaktifkan.");
  }
  if (cmd === "/notif") {
    const m = (a[1] || "").toLowerCase();
    if (["all", "fail", "off"].indexOf(m) === -1) return "Format: /notif all|fail|off";
    await Cfg.setNotif(m);
    return "Notifikasi grup: " + m;
  }
  return "Perintah tidak dikenal. Ketik /help";
}

module.exports = async function handler(req, res) {
  const done = function () { res.statusCode = 200; res.end("ok"); };
  const fail = function (s, m) { res.statusCode = s; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ success: false, message: m })); };

  if (req.method !== "POST") return fail(405, "Metode tidak diizinkan");
  const sec = process.env.TELEGRAM_WEBHOOK_SECRET, owners = (process.env.TELEGRAM_OWNER_IDS || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  if (!process.env.TELEGRAM_BOT_TOKEN || !sec || !owners.length || !R.cfg()) return fail(503, "Bot belum dikonfigurasi");
  if (!same(req.headers["x-telegram-bot-api-secret-token"] || "", sec)) return fail(401, "Rahasia webhook salah");

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const msg = body && body.message;
  if (!msg || typeof msg.text !== "string" || !msg.from || !msg.chat) return done();

  try {
    // /id boleh dari siapa saja (untuk mengetahui ID saat pengaturan awal); hanya membalas nomor ID
    if (msg.text.trim().split(/\s+/)[0].split("@")[0].toLowerCase() === "/id") {
      await Tg.send(msg.chat.id, "ID chat: " + msg.chat.id + "\nID Anda: " + msg.from.id);
      return done();
    }
    if (owners.indexOf(String(msg.from.id)) === -1 || msg.chat.type !== "private") return done();
    await Cfg.load();
    const reply = await handle(msg.text, msg.chat.id, msg.message_id);
    if (reply) await Tg.send(msg.chat.id, reply);
  } catch (e) {
    await Tg.send(msg.chat.id, "Terjadi kesalahan: " + String(e && e.message || e).slice(0, 150));
  }
  return done();
};
