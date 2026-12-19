#!/usr/bin/env python3
"""Start Minecraft 26.3 Rust Webport from this folder on a local web server."""

import argparse
import functools
import http.server
import json
import os
import shutil
import tempfile
import threading
import urllib.parse
import webbrowser
from pathlib import Path

GAME_DIR = Path(__file__).resolve().parent
SAVES_DIR = (GAME_DIR / "saves").resolve()
API = "/__horizon"


class ApiError(Exception):
    def __init__(self, status, name):
        super().__init__(name)
        self.status = status
        self.name = name


def save_path(raw):
    if not raw:
        raise ApiError(400, "BadPath")
    parts = raw.split("/")
    if any(part in ("", ".", "..") or "\\" in part or "\x00" in part for part in parts):
        raise ApiError(400, "BadPath")
    if parts[0] != SAVES_DIR.name:
        raise ApiError(403, "Forbidden")
    target = (GAME_DIR / Path(*parts)).resolve()
    try:
        target.relative_to(SAVES_DIR)
    except ValueError:
        raise ApiError(403, "Forbidden")
    return target


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".json": "application/json",
        ".gz": "application/gzip",
    }

    def end_headers(self):
        # The game shares memory between its threads, so its page must be
        # cross-origin isolated.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def local_request(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
        return host in ("localhost", "127.0.0.1", "::1")

    def is_api(self, path):
        return path == API or path.startswith(API + "/")

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if self.is_api(parsed.path):
            self.api("GET", parsed)
        elif parsed.path == "/serve.py":
            self.send_error(404)
        else:
            super().do_GET()

    def do_POST(self):
        self.handle_write("POST")

    def do_PUT(self):
        self.handle_write("PUT")

    def do_DELETE(self):
        self.handle_write("DELETE")

    def handle_write(self, method):
        parsed = urllib.parse.urlsplit(self.path)
        if self.is_api(parsed.path):
            self.api(method, parsed)
        else:
            self.send_error(405)

    def api(self, method, parsed):
        route = parsed.path[len(API):].lstrip("/")
        try:
            if not self.local_request():
                raise ApiError(403, "Forbidden")
            query = urllib.parse.parse_qs(parsed.query)
            raw = query.get("path", [""])[0]
            if route == "info" and method == "GET":
                self.send_json(200, {"name": GAME_DIR.name})
            elif route == "stat" and method == "GET":
                target = save_path(raw)
                self.send_json(200, {"kind": self.kind_or_404(target)})
            elif route == "list" and method == "GET":
                target = save_path(raw)
                if self.kind_or_404(target) != "directory":
                    raise ApiError(409, "TypeMismatchError")
                entries = [{"name": p.name, "kind": "directory" if p.is_dir() else "file"}
                           for p in sorted(target.iterdir(), key=lambda p: p.name)]
                self.send_json(200, {"entries": entries})
            elif route == "file" and method == "GET":
                self.send_file(save_path(raw))
            elif route == "file" and method == "PUT":
                self.receive_file(save_path(raw))
            elif route in ("dir", "touch") and method == "POST":
                target = save_path(raw)
                if route == "dir":
                    if target.is_file():
                        raise ApiError(409, "TypeMismatchError")
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    if target.is_dir():
                        raise ApiError(409, "TypeMismatchError")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.touch(exist_ok=True)
                self.send_empty()
            elif route == "entry" and method == "DELETE":
                target = save_path(raw)
                if target == SAVES_DIR:
                    raise ApiError(403, "Forbidden")
                if not target.exists():
                    raise ApiError(404, "NotFoundError")
                if target.is_dir():
                    shutil.rmtree(target)
                else:
                    target.unlink()
                self.send_empty()
            else:
                raise ApiError(404, "NotFound")
        except ApiError as e:
            self.send_json(e.status, {"error": e.name})
        except OSError as e:
            self.send_json(500, {"error": "Error", "message": str(e)})

    def kind_or_404(self, target):
        if not target.exists():
            raise ApiError(404, "NotFoundError")
        return "directory" if target.is_dir() else "file"

    def send_file(self, target):
        if self.kind_or_404(target) != "file":
            raise ApiError(409, "TypeMismatchError")
        with target.open("rb") as f:
            info = os.fstat(f.fileno())
            size = info.st_size
            modified = int(info.st_mtime * 1000)
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.send_header("X-Last-Modified", str(modified))
            self.end_headers()
            shutil.copyfileobj(f, self.wfile)

    def receive_file(self, target):
        if target.is_dir():
            raise ApiError(409, "TypeMismatchError")
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise ApiError(411, "LengthRequired")
        try:
            length = int(raw_length)
        except ValueError:
            raise ApiError(400, "BadLength")
        if length < 0:
            raise ApiError(400, "BadLength")
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".horizon-")
        try:
            with os.fdopen(fd, "wb") as f:
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    f.write(chunk)
                    remaining -= len(chunk)
            if remaining:
                raise ApiError(400, "ShortBody")
            os.replace(temp_name, target)
        except Exception:
            try:
                os.unlink(temp_name)
            except OSError:
                pass
            raise
        self.send_empty()

    def send_json(self, status, obj):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_empty(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()


def main():
    parser = argparse.ArgumentParser(description="Serve the game on localhost.")
    parser.add_argument("--port", type=int, default=8000, help="port to use (default: 8000)")
    parser.add_argument("--no-open", action="store_true", help="do not open the browser")
    args = parser.parse_args()

    SAVES_DIR.mkdir(parents=True, exist_ok=True)
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), functools.partial(Handler, directory=str(GAME_DIR)))
    except OSError as e:
        raise SystemExit(f"Could not use port {args.port}: {e}. Try --port with another port.")
    url = f"http://localhost:{server.server_port}/"
    print(f"Serving {GAME_DIR}")
    print(f"Open {url}")
    print("Press Ctrl+C to stop.")
    if not args.no_open:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
