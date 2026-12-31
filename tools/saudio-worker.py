#!/usr/bin/env python3
"""Worker .saudio di VM Devsky: polling antrian Fiona, konversi ffmpeg,
kirim balik WebP animasi + OGG Opus. Kunci dibaca dari env SAUDIO_KEY."""
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request

API = os.environ.get("SAUDIO_API", "https://fiona.rayzstore.web.id/api/saudio-job")
KEY = os.environ.get("SAUDIO_KEY", "")
CHUNK = 1200000
TARGET_WEBP = 480 * 1024


def call(payload):
    req = urllib.request.Request(
        API,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "x-saudio-key": KEY},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    if p.returncode != 0:
        raise RuntimeError((p.stderr or "ffmpeg gagal")[-300:])
    return p


def convert(job, media):
    with tempfile.TemporaryDirectory() as td:
        src = os.path.join(td, "in.bin")
        webp_path = os.path.join(td, "out.webp")
        ogg_path = os.path.join(td, "out.ogg")
        with open(src, "wb") as f:
            f.write(media)
        crop = job.get("crop") or {}
        zoom = max(0.5, min(2.5, (crop.get("zoom") or 100) / 100))
        ox = (crop.get("posX") or 0) / 100 * 256
        oy = (crop.get("posY") or 0) / 100 * 256
        base = "min(512/iw\\,512/ih)" if crop.get("fit") == "contain" else "max(512/iw\\,512/ih)"
        sc = f"({base})*{zoom}"
        vf = (f"scale='trunc(iw*{sc}/2)*2':'trunc(ih*{sc}/2)*2',"
              f"crop='min(512\\,iw)':'min(512\\,ih)':'max(0\\,min(iw-512\\,(iw-512)/2-{ox}))':'max(0\\,min(ih-512\\,(ih-512)/2-{oy}))',"
              f"format=rgba,pad=512:512:'max(0\\,(512-iw)/2+{ox})':'max(0\\,(512-ih)/2+{oy})':color=#00000000,setsar=1")
        webp = None
        if job.get("kind") == "image":
            run(["ffmpeg", "-y", "-i", src, "-vf", vf,
                 "-c:v", "libwebp", "-lossless", "0", "-q:v", "80", "-an", webp_path])
            webp = open(webp_path, "rb").read()
        else:
            best = None
            for dur, q in ((25, 25), (25, 12), (15, 8), (10, 4), (7, 4), (5, 4), (3, 4)):
                t0 = time.time()
                run(["ffmpeg", "-y", "-threads", "4", "-i", src, "-t", str(dur), "-vf", "fps=15," + vf,
                     "-c:v", "libwebp", "-lossless", "0", "-compression_level", "4",
                     "-q:v", str(q), "-loop", "0", "-preset", "picture",
                     "-an", "-fps_mode", "passthrough", webp_path])
                webp = open(webp_path, "rb").read()
                print("encode", dur, "q", q, "ukuran", len(webp),
                      "waktu", round(time.time() - t0, 1), flush=True)
                if best is None or len(webp) < len(best):
                    best = webp
                if len(webp) <= TARGET_WEBP:
                    break
            webp = best
        ogg = b""
        seconds = 1
        try:
            p = run(["ffmpeg", "-y", "-i", src, "-vn", "-map", "0:a:0", "-t", "600",
                     "-af", "aresample=48000:async=1:first_pts=0",
                     "-c:a", "libopus", "-b:a", "48k", "-vbr", "on",
                     "-compression_level", "10", "-ac", "1", "-ar", "48000",
                     "-application", "audio", "-f", "ogg", ogg_path])
            ogg = open(ogg_path, "rb").read()
            for line in (p.stderr or "").splitlines():
                if "time=" in line:
                    t = line.split("time=")[1].split()[0]
                    h, m, s = t.split(":")
                    seconds = max(1, round(int(h) * 3600 + int(m) * 60 + float(s)))
        except Exception:
            ogg = b""
        return webp, ogg, seconds


def handle(job):
    parts = []
    for i in range(job["total"]):
        r = call({"action": "get-chunk", "uploadId": job["uploadId"], "index": i})
        parts.append(r["data"])
    media = base64.b64decode("".join(parts))
    webp, ogg, seconds = convert(job, media)
    ogg_b64 = base64.b64encode(ogg).decode() if ogg else ""
    ogg_chunks = [ogg_b64[i:i + CHUNK] for i in range(0, len(ogg_b64), CHUNK)]
    for i, data in enumerate(ogg_chunks):
        call({"action": "result-chunk", "id": job["id"], "index": i,
              "total": len(ogg_chunks), "data": data})
    webp_b64 = base64.b64encode(webp).decode()
    webp_chunks = [webp_b64[i:i + CHUNK] for i in range(0, len(webp_b64), CHUNK)]
    for i, data in enumerate(webp_chunks):
        call({"action": "result-chunk", "kind": "webp", "id": job["id"], "index": i,
              "total": len(webp_chunks), "data": data})
    call({"action": "complete", "id": job["id"],
          "webpTotal": len(webp_chunks),
          "oggTotal": len(ogg_chunks), "seconds": seconds})
    print("selesai", job["id"], "webp", len(webp), "ogg", len(ogg), flush=True)


def main():
    if not KEY:
        print("SAUDIO_KEY kosong", file=sys.stderr)
        return 1
    print("worker saudio jalan, api", API, flush=True)
    while True:
        try:
            r = call({"action": "claim"})
            job = r.get("job")
            if not job:
                time.sleep(5)
                continue
            print("ambil job", job["id"], job.get("kind"), flush=True)
            try:
                handle(job)
            except Exception as e:
                print("job gagal", job["id"], e, flush=True)
                try:
                    call({"action": "fail", "id": job["id"], "error": str(e)[:200]})
                except Exception:
                    pass
        except Exception as e:
            print("polling gagal:", e, flush=True)
            time.sleep(15)


if __name__ == "__main__":
    sys.exit(main())
