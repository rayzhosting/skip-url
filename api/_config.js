/* Konfigurasi runtime (key provider, base URL, urutan, notifikasi) yang bisa diubah lewat bot Telegram.
   Disimpan di Redis; key provider dienkripsi AES-256-GCM dengan CONFIG_SECRET.
   Base URL disimpan apa adanya (bukan rahasia) setelah divalidasi. Berawalan "_" agar bukan endpoint. */
const crypto = require("crypto");
const R = require("./_redis");

const CFG_KEY = "skip:cfg";
const TTL_MS = 30000;
const empty = function () { return { keys: {}, bases: {}, order: "", off: [], notif: "", warn: "" }; };

// Base URL bawaan tiap provider (sama dengan api/skip.js). Path-nya dipakai
// bila pemilik hanya memasukkan origin, mis. /setbase theresav https://api-baru.example.com
const DEFAULT_BASES = {
  theresav: "https://api.theresav.com/api/bypass/",
  theresav_eu: "https://api.theresav.eu/api/bypass/",
  fgsi: "https://fgsi.dpdns.org/api/tools/skip/"
};

// Validasi + rapikan base URL dari bot. Mengembalikan "" bila tidak aman/tidak valid:
// wajib https (key dikirim ke alamat ini), tanpa userinfo/query/hash, dan bukan
// alamat lokal/privat supaya server tidak diarahkan ke jaringan internal.
function normalizeBase(id, raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch (e) { return ""; }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return "";
  if (u.href.length > 300) return "";
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return "";
  const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ip) {
    const a = Number(ip[1]), b = Number(ip[2]);
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224) return "";
  }
  if (host.includes(":")) return ""; // IPv6 tidak diterima
  if ((u.pathname === "/" || u.pathname === "") && DEFAULT_BASES[id]) {
    u.pathname = new URL(DEFAULT_BASES[id]).pathname;
  }
  if (!u.pathname.endsWith("/")) u.pathname += "/";
  return u.href;
}
let cache = { t: 0, v: empty() };

const secret = function () { return process.env.CONFIG_SECRET || ""; };
const kdf = function () { return crypto.createHash("sha256").update("skipurl-cfg:" + secret()).digest(); };

function enc(txt) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", kdf(), iv);
  const ct = Buffer.concat([c.update(String(txt), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
function dec(b64) {
  const b = Buffer.from(b64, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", kdf(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
}

// Muat dari Redis (di-cache 30 detik per instance). Tidak pernah melempar error.
async function load(force) {
  if (!R.cfg()) return cache.v;
  if (!force && Date.now() - cache.t < TTL_MS) return cache.v;
  try {
    const r = await R.redis([["HGETALL", CFG_KEY]]);
    const flat = r[0] || [], h = {};
    if (Array.isArray(flat)) { for (let i = 0; i + 1 < flat.length; i += 2) h[flat[i]] = flat[i + 1]; }
    else Object.assign(h, flat);
    const v = empty();
    Object.keys(h).forEach(function (f) {
      if (f.indexOf("b:") === 0) {
        const b = normalizeBase(f.slice(2), h[f]); // abaikan base tersimpan yang tidak valid
        if (b) v.bases[f.slice(2)] = b;
        return;
      }
      if (f.indexOf("k:") !== 0) return;
      if (!secret()) { v.warn = "CONFIG_SECRET belum diatur"; return; }
      try { v.keys[f.slice(2)] = dec(h[f]); } catch (e) { v.warn = "Key tersimpan tidak bisa dibuka (CONFIG_SECRET berubah?)"; }
    });
    v.order = h.order || "";
    v.off = (h.off || "").split(",").filter(Boolean);
    v.notif = h.notif || "";
    cache = { t: Date.now(), v: v };
  } catch (e) {
    cache.t = Date.now() - TTL_MS + 5000; // gagal: pakai data lama, coba lagi 5 detik lagi
  }
  return cache.v;
}
function current() { return cache.v; }
const bump = function () { cache.t = 0; };

async function set(field, value) { await R.redis([["HSET", CFG_KEY, field, value]]); bump(); }
async function del(field) { await R.redis([["HDEL", CFG_KEY, field]]); bump(); }

async function setKey(id, key) {
  if (!secret()) throw new Error("CONFIG_SECRET belum diatur di Vercel");
  await set("k:" + id, enc(key));
}
const delKey = function (id) { return del("k:" + id); };
async function setBase(id, raw) {
  const b = normalizeBase(id, raw);
  if (!b) throw new Error("Base URL tidak valid. Wajib https://, tanpa ?query, contoh: https://api.theresav.com");
  await set("b:" + id, b);
  return b;
}
const delBase = function (id) { return del("b:" + id); };
const setOrder = function (s) { return s ? set("order", s) : del("order"); };
const setOff = function (list) { return list.length ? set("off", list.join(",")) : del("off"); };
const setNotif = function (m) { return m ? set("notif", m) : del("notif"); };

module.exports = { load: load, current: current, setKey: setKey, delKey: delKey, setBase: setBase, delBase: delBase, normalizeBase: normalizeBase, DEFAULT_BASES: DEFAULT_BASES, setOrder: setOrder, setOff: setOff, setNotif: setNotif };
