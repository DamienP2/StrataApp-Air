# Un faux Core pour essayer Air seul (web/e2e/air.e2e.mjs) : le runtime (profils, serveurs de
# fichiers pour la lecture et pour l'envoi, deux listes), les sources, les sorties, la lecture d'un
# serveur (dossiers, rapatriement) et les envois. Usage : python3 fakecore.py <port> <dossier-du-serveur>
import json, os, shutil, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

ROOT = os.path.abspath(sys.argv[2])
H = lambda free, total: {"reachable": True, "free": int(free), "total": int(total), "at": int(time.time() * 1000), "error": None}
RUNTIME = {
    "app": "air",
    "storage": {},
    # Où l'on envoie (les recorders) et où l'on lit (les players) : deux listes.
    "sends": [
        {"id": "nas1", "name": "NAS 01 · Production", "kind": "smb", "address": "//nas1/prod", "health": H(3160e9, 8000e9)},
        {"id": "san2", "name": "SAN 02 · Régie", "kind": "smb", "address": "//san2/regie", "health": H(12240e9, 24000e9)},
    ],
    "reads": [
        {"id": "nas1", "name": "NAS 01 · Production", "kind": "smb", "address": "//nas1/prod", "health": H(3160e9, 8000e9)},
        {"id": "pad", "name": "NAS 03 · PAD", "kind": "nfs", "address": "nas3:/pad", "health": H(2210e9, 6000e9)},
    ],
    "profiles": [
        {"id": "xdcam", "kind": "video", "name": "XDCAM HD 50", "codec": "MPEG-2 4:2:2", "rate": 50, "container": "mxf", "size": "1920×1080", "fps": "50i", "audio": "pcm8"},
        {"id": "prores-hq", "kind": "video", "name": "ProRes 422 HQ", "codec": "ProRes 422 HQ", "rate": 184, "container": "mov", "size": "1920×1080", "fps": "50i", "audio": "pcm2"},
        {"id": "proxy", "kind": "video", "name": "Proxy H.264", "codec": "H.264", "rate": 5, "container": "mp4", "size": "1280×720", "fps": "50p", "audio": "aac"},
        {"id": "pcm8", "kind": "audio", "name": "PCM 8", "summary": "PCM 24 bits · 8 canaux"},
        {"id": "pcm2", "kind": "audio", "name": "PCM 2", "summary": "PCM 24 bits · 2 canaux"},
        {"id": "aac", "kind": "audio", "name": "AAC", "summary": "AAC · 256 kb/s"},
    ],
}
# L'aperçu d'une source (un flux qu'Air lit pour l'image d'un recorder) : FAKE_PROXY_1, FAKE_PROXY_2
# (ex. udp://127.0.0.1:5001) ; le domaine MXL : FAKE_MXL.
SOURCES = [
    {"key": "sdi/c0/1", "label": "SDI 01 · Plateau", "kind": "sdi", "way": "in"},
    {"key": "sdi/c0/2", "label": "SDI 02 · Concert", "kind": "sdi", "way": "in"},
    {"key": "sdi/c0/3", "label": "SDI 03 · Duplex Lyon", "kind": "sdi", "way": "in"},
]
for i, src in enumerate(SOURCES):
    if os.environ.get("FAKE_PROXY_%d" % (i + 1)):
        src["proxy"] = os.environ["FAKE_PROXY_%d" % (i + 1)]
JOBS = {}
LOG = []

def entries(server, d):
    base = os.path.join(ROOT, server, d)
    if not os.path.isdir(base):
        return {"exists": False, "dir": d, "entries": []}
    out = []
    for n in sorted(os.listdir(base), key=str.lower):
        p = os.path.join(base, n)
        out.append({"name": n, "dir": os.path.isdir(p), "size": None if os.path.isdir(p) else os.path.getsize(p)})
    return {"exists": True, "dir": d, "entries": out}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, v):
        b = json.dumps(v).encode()
        self.send_response(code); self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def body(self):
        n = int(self.headers.get("content-length", 0))
        return json.loads(self.rfile.read(n) or b"{}")
    def do_GET(self):
        u = urlparse(self.path); p = u.path; q = parse_qs(u.query)
        LOG.append("GET " + self.path)
        if p == "/api/sources": return self.send(200, {"sources": SOURCES, "mxl": os.environ.get("FAKE_MXL") or None})
        if p == "/api/apps/air/runtime": return self.send(200, RUNTIME)
        if p == "/api/apps/air/outputs": return self.send(200, {"declared": True, "answers": True, "channels": [], "outputs": []})
        if p == "/api/apps/air/destinations": return self.send(200, {"destinations": []})
        if p == "/api/sources/status": return self.send(200, {"relayStatus": {"format": "1080i50"}})
        if p == "/api/hardware/shared": return self.send(200, {})
        if p == "/api/guard": return self.send(200, {"ok": True})
        if p.startswith("/api/apps/air/reads/"):
            srv = unquote(p.split("/")[5])
            if srv not in [x["id"] for x in RUNTIME["reads"]]: return self.send(400, {"error": "not allowed"})
            return self.send(200, entries(srv, q.get("dir", [""])[0].strip("/")))
        if p.startswith("/api/apps/air/sends/"):
            j = JOBS.get(p.rsplit("/", 1)[1])
            return self.send(200, j) if j else self.send(404, {"error": "no such send"})
        if p == "/log": return self.send(200, LOG)
        return self.send(404, {"error": "no"})
    def do_PUT(self):
        self.body(); return self.send(200, {"ok": True})
    def do_POST(self):
        p = urlparse(self.path).path; b = self.body()
        LOG.append("POST " + p + " " + json.dumps(b))
        if p.startswith("/api/apps/air/reads/") and p.endswith("/get"):
            srv = unquote(p.split("/")[5])
            src = os.path.join(ROOT, srv, b.get("dir", "").strip("/"), b["name"])
            jid = "job%d" % len(JOBS); JOBS[jid] = {"state": "running", "error": None, "bytes": 0}
            def go():
                time.sleep(0.3)
                try:
                    part = os.path.join(os.path.dirname(b["to"]), "." + os.path.basename(b["to"]) + ".part")
                    shutil.copy(src, part); os.rename(part, b["to"])
                    JOBS[jid] = {"state": "done", "error": None, "bytes": os.path.getsize(b["to"])}
                except Exception as e:
                    JOBS[jid] = {"state": "error", "error": str(e), "bytes": 0}
            threading.Thread(target=go).start()
            return self.send(200, {"id": jid})
        if p == "/api/apps/air/sends":
            jid = "job%d" % len(JOBS); JOBS[jid] = {"state": "done", "error": None, "bytes": 1}
            return self.send(200, {"id": jid})
        return self.send(200, {})

ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
