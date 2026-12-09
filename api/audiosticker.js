/* Audio Sticker: simpan stiker .webp + audio .wav hasil proses web selama
   30 menit di Redis, lalu bot vanXone mengambilnya SEKALI lewat GET ?id=...
   (GETDEL, jadi link langsung hangus setelah dipakai). */
const crypto = require("crypto");
const R = require("./_redis");

const TTL = 1800; // 30 menit
const MAX_STICKER_B64 = 1400000; // ~1 MB webp
const MAX_AUDIO_B64 = 4000000; // ~3 MB wav
const ID_RE = /^[A-Za-z0-9_-]{20,64}$/;

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function magic(b64, a, b) {
  try {
    const buf = Buffer.from(String(b64).slice(0, 64), "base64");
    return buf.length >= 12 &&
      buf.toString("ascii", 0, 4) === a &&
      buf.toString("ascii", 8, 12) === b;
  } catch (e) { return false; }
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) return JSON.parse(req.body);
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 8600000) throw new Error("Payload terlalu besar");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (!R.cfg()) return send(res, 503, { ok: false, error: "Penyimpanan belum diatur di server" });

  try {
    if (req.method === "GET") {
      const id = new URL(req.url, "https://x").searchParams.get("id") || "";
      if (!ID_RE.test(id)) return send(res, 400, { ok: false, error: "Link tidak valid" });
      // WhatsApp mengambil URL ini untuk pratinjau link saat perintah dikirim.
      // GET biasa TIDAK boleh menghanguskan link; klaim hanya lewat POST dari
      // plugin, atau GET plugin lama yang User-Agent-nya vanXone-AudioSticker.
      const ua = String(req.headers["user-agent"] || "");
      if (!ua.includes("vanXone-AudioSticker")) {
        const ex = await R.redis([["EXISTS", "as:" + id]]);
        if (!ex[0]) return send(res, 404, { ok: false, error: "Link sudah dipakai atau kedaluwarsa" });
        return send(res, 200, { ok: true, info: "Link Audio Sticker aktif. Kirim perintah .audiosticker ke bot vanXone untuk memakainya." });
      }
      const r = await R.redis([["GETDEL", "as:" + id]]);
      if (!r[0]) return send(res, 404, { ok: false, error: "Link sudah dipakai atau kedaluwarsa" });
      const data = JSON.parse(r[0]);
      return send(res, 200, Object.assign({ ok: true }, data));
    }

    if (req.method !== "POST") return send(res, 405, { ok: false, error: "Method tidak didukung" });

    const body = await readBody(req);
    if (body.claim || (body.id && !body.sticker)) {
      const id = String(body.id || "");
      if (!ID_RE.test(id)) return send(res, 400, { ok: false, error: "Link tidak valid" });
      const r = await R.redis([["GETDEL", "as:" + id]]);
      if (!r[0]) return send(res, 404, { ok: false, error: "Link sudah dipakai atau kedaluwarsa" });
      const data = JSON.parse(r[0]);
      return send(res, 200, Object.assign({ ok: true }, data));
    }
    if (body.chunk) {
      const c = body.chunk;
      const uid = String(c.uploadId || "");
      const idx = Number(c.index), total = Number(c.total);
      const data = String(c.data || "");
      if (!/^[A-Za-z0-9]{8,40}$/.test(uid) || !Number.isInteger(idx) || !Number.isInteger(total) ||
          idx < 0 || total < 1 || total > 20 || idx >= total || !data || data.length > 1600000) {
        return send(res, 400, { ok: false, error: "Chunk upload tidak valid" });
      }
      await R.redis([["SET", "as:up:" + uid + ":" + idx, data, "EX", TTL]]);
      return send(res, 200, { ok: true, index: idx });
    }
    // Rate limit sederhana per IP: maks 20 link / 10 menit.
    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
    const rlKey = "as:rl:" + crypto.createHash("sha256").update(ip).digest("hex").slice(0, 24);
    const rl = await R.redis([["INCR", rlKey], ["EXPIRE", rlKey, 600]]);
    if (Number(rl[0]) > 20) return send(res, 429, { ok: false, error: "Terlalu sering membuat link, coba lagi nanti" });

    const sticker = String(body.sticker || "");
    let media = String(body.media || "");
    if (!media && body.mediaRef) {
      const uid = String(body.mediaRef.uploadId || "");
      const total = Number(body.mediaRef.total);
      if (!/^[A-Za-z0-9]{8,40}$/.test(uid) || !Number.isInteger(total) || total < 1 || total > 20) {
        return send(res, 400, { ok: false, error: "Referensi upload tidak valid" });
      }
      const parts = [];
      for (let i = 0; i < total; i++) {
        const r = await R.redis([["GETDEL", "as:up:" + uid + ":" + i]]);
        if (!r[0]) return send(res, 400, { ok: false, error: "Upload video tidak lengkap, coba lagi" });
        parts.push(r[0]);
      }
      media = parts.join("");
    }
    const mediaKind = body.mediaKind === "video" ? "video" : body.mediaKind === "gif" ? "gif" : "";
    const audio = String(body.audio || "");
    if (media) {
      const head = Buffer.from(media.slice(0, 64), "base64");
      const isGif = head.toString("ascii", 0, 3) === "GIF";
      const isMp4 = head.toString("ascii", 4, 8) === "ftyp";
      const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
      if (!mediaKind || media.length > 21000000 || !(isGif || isMp4 || isWebm)) {
        return send(res, 400, { ok: false, error: "Video/GIF tidak valid atau lebih dari 15 MB" });
      }
    } else if (!sticker || sticker.length > MAX_STICKER_B64 || !magic(sticker, "RIFF", "WEBP")) {
      return send(res, 400, { ok: false, error: "Stiker tidak valid atau terlalu besar (maks ~1 MB)" });
    }
    if (!audio || audio.length > MAX_AUDIO_B64 || !magic(audio, "RIFF", "WAVE")) {
      return send(res, 400, { ok: false, error: "Audio tidak valid atau terlalu besar" });
    }
    const seconds = Math.max(1, Math.min(60, Math.round(Number(body.seconds) || 0) || 1));
    const data = {
      sticker: sticker,
      media: media,
      mediaKind: mediaKind,
      audio: audio,
      pack: String(body.pack || "Audio Sticker").slice(0, 64),
      author: String(body.author || "vanXone").slice(0, 64),
      name: String(body.name || "").replace(/[\r\n*`_~]/g, " ").trim().slice(0, 64),
      seconds: seconds,
      animated: Boolean(body.animated),
      crop: body.crop && typeof body.crop === "object" ? {
        fit: body.crop.fit === "contain" ? "contain" : "cover",
        zoom: Math.max(50, Math.min(250, Number(body.crop.zoom) || 100)),
        posX: Math.max(-100, Math.min(100, Number(body.crop.posX) || 0)),
        posY: Math.max(-100, Math.min(100, Number(body.crop.posY) || 0))
      } : null
    };
    const id = crypto.randomBytes(24).toString("base64url");
    await R.redis([["SET", "as:" + id, JSON.stringify(data), "EX", TTL, "NX"]]);
    const host = String(req.headers.host || "fiona.rayzstore.web.id").replace(/[^A-Za-z0-9.\-:]/g, "");
    const url = "https://" + host + "/api/audiosticker?id=" + id;
    return send(res, 200, {
      ok: true,
      id: id,
      url: url,
      command: ".audiosticker " + url,
      expiresIn: TTL
    });
  } catch (e) {
    return send(res, 500, { ok: false, error: "Gagal memproses: " + (e && e.message ? e.message : "error") });
  }
};
