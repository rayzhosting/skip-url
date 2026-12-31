/* Antrian kerja .saudio: bot panel membuat job, worker di VM Devsky
   mengambilnya (polling keluar, VM tidak perlu IP publik), mengonversi
   dengan ffmpeg, lalu mengembalikan WebP animasi + OGG Opus.
   Semua aksi wajib header x-saudio-key yang sama dengan env
   SAUDIO_WORKER_KEY. Media besar dikirim per chunk base64. */
const crypto = require("crypto");
const R = require("./_redis");

const TTL = 900;
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const UP_RE = /^[A-Za-z0-9]{8,40}$/;

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) return JSON.parse(req.body);
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2600000) throw new Error("Payload terlalu besar");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function authed(req) {
  const key = process.env.SAUDIO_WORKER_KEY || "";
  const given = String(req.headers["x-saudio-key"] || "");
  if (!key || given.length !== key.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { ok: false, error: "Method tidak didukung" });
  if (!R.cfg()) return send(res, 503, { ok: false, error: "Penyimpanan belum diatur" });
  if (!authed(req)) return send(res, 401, { ok: false, error: "Kunci tidak valid" });

  try {
    const body = await readBody(req);
    const action = String(body.action || "");

    if (action === "chunk") {
      const uid = String(body.uploadId || "");
      const idx = Number(body.index), total = Number(body.total);
      const data = String(body.data || "");
      if (!UP_RE.test(uid) || !Number.isInteger(idx) || !Number.isInteger(total) ||
          idx < 0 || total < 1 || total > 24 || idx >= total || !data || data.length > 1600000) {
        return send(res, 400, { ok: false, error: "Chunk tidak valid" });
      }
      await R.redis([["SET", "asjob:up:" + uid + ":" + idx, data, "EX", TTL]]);
      return send(res, 200, { ok: true, index: idx });
    }

    if (action === "create") {
      const uid = String(body.uploadId || "");
      const total = Number(body.total);
      if (!UP_RE.test(uid) || !Number.isInteger(total) || total < 1 || total > 24) {
        return send(res, 400, { ok: false, error: "Job tidak valid" });
      }
      const id = crypto.randomBytes(18).toString("base64url");
      const job = {
        status: "queued",
        uploadId: uid,
        total: total,
        kind: body.kind === "image" ? "image" : "video",
        crop: body.crop && typeof body.crop === "object" ? {
          fit: body.crop.fit === "contain" ? "contain" : "cover",
          zoom: Math.max(50, Math.min(250, Number(body.crop.zoom) || 100)),
          posX: Math.max(-100, Math.min(100, Number(body.crop.posX) || 0)),
          posY: Math.max(-100, Math.min(100, Number(body.crop.posY) || 0))
        } : null,
        createdAt: Date.now()
      };
      const r = await R.redis([
        ["SET", "asjob:" + id, JSON.stringify(job), "EX", TTL, "NX"],
        ["LPUSH", "asjob:queue", id],
        ["EXPIRE", "asjob:queue", TTL],
        ["EXISTS", "asjob:worker"]
      ]);
      return send(res, 200, { ok: true, id: id, workerOnline: Boolean(r[3]) });
    }

    if (action === "claim") {
      await R.redis([["SET", "asjob:worker", String(Date.now()), "EX", 120]]);
      const popped = await R.redis([["RPOP", "asjob:queue"]]);
      const id = popped[0];
      if (!id) return send(res, 200, { ok: true, job: null });
      const got = await R.redis([["GET", "asjob:" + id]]);
      if (!got[0]) return send(res, 200, { ok: true, job: null });
      const job = JSON.parse(got[0]);
      job.status = "processing";
      await R.redis([["SET", "asjob:" + id, JSON.stringify(job), "EX", TTL]]);
      return send(res, 200, {
        ok: true,
        job: { id: id, uploadId: job.uploadId, total: job.total, kind: job.kind, crop: job.crop || null }
      });
    }

    if (action === "get-chunk") {
      const uid = String(body.uploadId || "");
      const idx = Number(body.index);
      if (!UP_RE.test(uid) || !Number.isInteger(idx) || idx < 0 || idx > 23) {
        return send(res, 400, { ok: false, error: "Chunk tidak valid" });
      }
      const r = await R.redis([["GETDEL", "asjob:up:" + uid + ":" + idx]]);
      if (!r[0]) return send(res, 404, { ok: false, error: "Chunk hilang" });
      return send(res, 200, { ok: true, data: r[0] });
    }

    if (action === "result-chunk") {
      const id = String(body.id || "");
      const idx = Number(body.index), total = Number(body.total);
      const data = String(body.data || "");
      if (!ID_RE.test(id) || !Number.isInteger(idx) || !Number.isInteger(total) ||
          idx < 0 || total < 1 || total > 24 || idx >= total || !data || data.length > 1600000) {
        return send(res, 400, { ok: false, error: "Chunk hasil tidak valid" });
      }
      const prefix = body.kind === "webp" ? "asjob:webp:" : "asjob:out:";
      await R.redis([["SET", prefix + id + ":" + idx, data, "EX", TTL]]);
      return send(res, 200, { ok: true, index: idx });
    }

    if (action === "complete") {
      const id = String(body.id || "");
      const webp = String(body.webp || "");
      const webpTotal = Number(body.webpTotal || 0);
      const oggTotal = Number(body.oggTotal);
      if (!ID_RE.test(id) || (!webp && !webpTotal) || webp.length > 1600000 ||
          !Number.isInteger(webpTotal) || webpTotal < 0 || webpTotal > 24 ||
          !Number.isInteger(oggTotal) || oggTotal < 0 || oggTotal > 24) {
        return send(res, 400, { ok: false, error: "Hasil tidak valid" });
      }
      const job = {
        status: "done",
        webp: webp,
        webpTotal: webpTotal,
        oggTotal: oggTotal,
        seconds: Math.max(1, Math.min(600, Math.round(Number(body.seconds) || 1))),
        doneAt: Date.now()
      };
      await R.redis([["SET", "asjob:" + id, JSON.stringify(job), "EX", TTL]]);
      return send(res, 200, { ok: true });
    }

    if (action === "fail") {
      const id = String(body.id || "");
      if (!ID_RE.test(id)) return send(res, 400, { ok: false, error: "Job tidak valid" });
      const job = { status: "failed", error: String(body.error || "Worker gagal").slice(0, 200) };
      await R.redis([["SET", "asjob:" + id, JSON.stringify(job), "EX", TTL]]);
      return send(res, 200, { ok: true });
    }

    if (action === "result") {
      const id = String(body.id || "");
      if (!ID_RE.test(id)) return send(res, 400, { ok: false, error: "Job tidak valid" });
      const r = await R.redis([["GET", "asjob:" + id], ["EXISTS", "asjob:worker"]]);
      if (!r[0]) return send(res, 404, { ok: false, error: "Job tidak ditemukan" });
      const job = JSON.parse(r[0]);
      if (job.status !== "done") {
        return send(res, 200, {
          ok: true, status: job.status, error: job.error || "",
          workerOnline: Boolean(r[1])
        });
      }
      await R.redis([["DEL", "asjob:" + id]]);
      return send(res, 200, {
        ok: true, status: "done", webp: job.webp, webpTotal: job.webpTotal || 0,
        oggTotal: job.oggTotal, seconds: job.seconds
      });
    }

    if (action === "get-result-chunk") {
      const id = String(body.id || "");
      const idx = Number(body.index);
      if (!ID_RE.test(id) || !Number.isInteger(idx) || idx < 0 || idx > 23) {
        return send(res, 400, { ok: false, error: "Chunk tidak valid" });
      }
      const prefix = body.kind === "webp" ? "asjob:webp:" : "asjob:out:";
      const r = await R.redis([["GETDEL", prefix + id + ":" + idx]]);
      if (!r[0]) return send(res, 404, { ok: false, error: "Chunk hasil hilang" });
      return send(res, 200, { ok: true, data: r[0] });
    }

    return send(res, 400, { ok: false, error: "Aksi tidak dikenal" });
  } catch (e) {
    return send(res, 500, { ok: false, error: "Gagal: " + (e && e.message ? e.message : "error") });
  }
};
