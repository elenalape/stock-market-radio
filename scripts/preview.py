#!/usr/bin/env python3
"""Local preview of the website, straight from web/, playing the public broadcast.

    python3 scripts/preview.py [port]          # default 4173, then open http://localhost:4173

Nothing is built and no transmitter runs: the page reads the same files the live site does (MEDIA_URL, default
https://media.stonksfm.com), so edits to web/ show on reload. There is no /api here, so stations that need the
transmitter (live stock radio) fall back to their replays.
"""
import http.server
import os
import sys

WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web")
MEDIA = os.environ.get("MEDIA_URL", "https://media.stonksfm.com").rstrip("/")
ROOT_FILES = {"favicon.svg", "favicon.ico", "apple-touch-icon.png", "og.png"}


class Handler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        name = path.split("?", 1)[0].split("#", 1)[0].lstrip("/")
        if name.startswith("web/") and ".." not in name:
            return os.path.join(WEB, name[4:])
        if name in ROOT_FILES:
            return os.path.join(WEB, name)
        return os.path.join(WEB, "index.html")      # station addresses such as /live/eth are routes inside the page

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/") or path.startswith("/cdn-cgi/"):
            return self.send_error(404)
        if path == "/web/config.js":
            body = ('window.RADIO_MEDIA = "%s";\n' % MEDIA).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            return self.wfile.write(body)
        super().do_GET()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 4173
    print("Stonks FM preview on http://localhost:%d (broadcast from %s)" % (port, MEDIA))
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
