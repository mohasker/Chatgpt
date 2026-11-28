"""Build the two deliverables from src/app.html, inlining the brand images
and the embedded cheque system (src/cheques.html).

  dist/artifact.html  page body published as the Claude Artifact (cloud database)
  dist/index.html     standalone copy that runs from any web host or a local
                      file (data kept in that browser; direct printing works)

Usage:  python3 build.py
"""
import json
from pathlib import Path

root = Path(__file__).parent
html = (root / "src" / "app.html").read_text(encoding="utf-8")
for key in ("logo", "strip", "sign", "stamp"):
    data = (root / "assets" / f"{key}.b64").read_text().strip()
    html = html.replace("{{%s}}" % key.upper(), data)

cheques = root / "src" / "cheques.html"
if cheques.exists():
    import sys
    sys.path.insert(0, str(root / "tools"))
    from embed_cheques import transform
    css, body, js = transform(cheques.read_text(encoding="utf-8"))
    esc = lambda v: json.dumps(v, ensure_ascii=False).replace("</", "<\\/")
    assert "</script" not in js.lower().replace("<\\/script", ""), "cheque code contains a closing script tag"
    # styles/markup as data, code inline (no eval: the artifact frame may forbid it)
    html = html.replace("{{CHEQUE_HTML}}", "{css:%s,html:%s};\n%s" % (esc(css), esc(body), js))

dist = root / "dist"
dist.mkdir(exist_ok=True)
(dist / "artifact.html").write_text(html, encoding="utf-8")
standalone = (
    '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
    "<style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}"
    "body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style>"
    "</head><body>" + html + "</body></html>"
)
(dist / "index.html").write_text(standalone, encoding="utf-8")
for f in ("artifact.html", "index.html"):
    print(f"wrote dist/{f} ({(dist / f).stat().st_size // 1024} KB)")

# ---- self-hosted server build (../alharam-server/public/index.html) ----
import re
server = root.parent / "alharam-server"
if server.exists():
    pub = server / "public"
    pub.mkdir(exist_ok=True)
    shim = (root / "src" / "server-shim.js").read_text(encoding="utf-8")
    shtml = re.sub(r'const APP_VERSION = "[^"]*";', 'const APP_VERSION = "V.1.0.0";', html)
    page = (
        '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        '<title>نظام فواتير الحرم</title><meta name="theme-color" content="#16213B">'
        '<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon-192.png">'
        '<link rel="apple-touch-icon" href="/icon-192.png"><meta name="apple-mobile-web-app-capable" content="yes">'
        "<style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}"
        "body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style>"
        "</head><body><script>" + shim + "</script>" + shtml + "</body></html>"
    )
    (pub / "index.html").write_text(page, encoding="utf-8")
    m = re.search(r"const DEFAULT_USERS = (\[.*?\]);", html)
    (server / "default-users.json").write_text(m.group(1), encoding="utf-8")
    print(f"wrote alharam-server/public/index.html ({(pub / 'index.html').stat().st_size // 1024} KB)")
