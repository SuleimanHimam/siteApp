#!/usr/bin/env python3
"""
Hand the APK to a phone.

Serves the newest dist/*.apk on this machine's LAN address and prints a QR code
for it, so the phone downloads it directly instead of going through a cable or
a cloud account.

    python mobile/serve-apk.py            # port 8777
    python mobile/serve-apk.py --port 9000

The phone must be on the same network as this machine. Ctrl+C stops the server;
nothing is left running.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import http.server
import socket
import sys
import webbrowser
from pathlib import Path

try:
    import qrcode
except ImportError:
    sys.exit("qrcode is not installed. Run: python -m pip install qrcode")

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


def newest_apk() -> Path:
    apks = sorted(DIST.glob("*.apk"), key=lambda p: p.stat().st_mtime, reverse=True)
    if not apks:
        sys.exit(f"No APK in {DIST}. Build one first: npm run apk")
    return apks[0]


def lan_address() -> str:
    """The address this machine uses to reach the local network.

    Opening a UDP socket to an outside address picks the interface the OS would
    actually route through, without sending anything - which beats guessing
    among VPN and virtual adapters.
    """
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(("8.8.8.8", 80))
        return probe.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        probe.close()


def qr_svg(text: str, scale: int = 8, quiet: int = 3) -> str:
    """A QR code as inline SVG - no image files, no external requests."""
    code = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, border=quiet)
    code.add_data(text)
    code.make(fit=True)
    matrix = code.get_matrix()
    side = len(matrix) * scale

    rects = []
    for y, row in enumerate(matrix):
        run_start = None
        for x, dark in enumerate(row + [False]):
            if dark and run_start is None:
                run_start = x
            elif not dark and run_start is not None:
                rects.append(
                    f'<rect x="{run_start * scale}" y="{y * scale}" '
                    f'width="{(x - run_start) * scale}" height="{scale}"/>'
                )
                run_start = None

    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {side} {side}" '
        f'width="{side}" height="{side}" shape-rendering="crispEdges" role="img" '
        f'aria-label="QR code for the download link">'
        f'<rect width="{side}" height="{side}" fill="#ffffff"/>'
        f'<g fill="#000000">{"".join(rects)}</g></svg>'
    )


def page(apk: Path, url: str, digest: str) -> bytes:
    size_mb = apk.stat().st_size / (1024 * 1024)
    body = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Install SiteApp</title>
<style>
  :root {{ color-scheme: light dark; --bg:#f6f7fb; --card:#ffffff; --text:#1f2330;
           --muted:#5c6478; --line:#e2e5ee; --accent:#6366f1; }}
  @media (prefers-color-scheme: dark) {{
    :root {{ --bg:#14161d; --card:#1b1e28; --text:#e8eaf2; --muted:#9aa2b8; --line:#2a2e3b; }}
  }}
  * {{ box-sizing: border-box; }}
  body {{ margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
          padding:24px; background:var(--bg); color:var(--text);
          font:15px/1.6 'Segoe UI', system-ui, -apple-system, sans-serif; }}
  .card {{ width:100%; max-width:420px; background:var(--card); border:1px solid var(--line);
           border-radius:16px; padding:28px; text-align:center; }}
  h1 {{ margin:0 0 4px; font-size:1.3rem; }}
  .sub {{ color:var(--muted); margin:0 0 20px; font-size:.9rem; }}
  .qr {{ background:#fff; padding:12px; border-radius:12px; display:inline-block; line-height:0; }}
  .qr svg {{ width:100%; max-width:260px; height:auto; }}
  .btn {{ display:block; margin:20px 0 0; padding:14px; border-radius:10px; background:var(--accent);
          color:#fff; text-decoration:none; font-weight:600; }}
  .meta {{ margin-top:14px; color:var(--muted); font-size:.8rem; word-break:break-all; }}
  code {{ font-family: ui-monospace, Consolas, monospace; font-size:.75rem; }}
  ol {{ text-align:start; color:var(--muted); font-size:.85rem; padding-inline-start:1.2em; margin:18px 0 0; }}
</style>
</head>
<body>
  <div class="card">
    <h1>Install SiteApp</h1>
    <p class="sub">Scan with the phone's camera, or tap Download if you are already on it.</p>
    <div class="qr">{qr_svg(url + 'apk')}</div>
    <a class="btn" href="/apk">Download the APK</a>
    <ol>
      <li>Open the file when the download finishes.</li>
      <li>Android will ask to allow installs from your browser or file manager &mdash; that
          permission is per app, and worth switching off again afterwards.</li>
      <li>Open SiteApp, tap <strong>+</strong>, and paste a web address.</li>
    </ol>
    <p class="meta">{html.escape(apk.name)} &middot; {size_mb:.1f} MB<br>
       <code>SHA-256 {digest[:32]}<br>{digest[32:]}</code></p>
  </div>
</body>
</html>"""
    return body.encode("utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the APK with a QR code.")
    parser.add_argument("--port", type=int, default=8777)
    parser.add_argument("--no-browser", action="store_true", help="do not open the page here")
    args = parser.parse_args()

    apk = newest_apk()
    digest = hashlib.sha256(apk.read_bytes()).hexdigest()
    host = lan_address()
    url = f"http://{host}:{args.port}/"

    # Also write the page to disk, so the QR can be scanned off this screen even
    # after the server stops.
    local = DIST / "install-on-phone.html"
    local.write_bytes(page(apk, url, digest))

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - the stdlib spells it this way
            if self.path in ("/", "/index.html"):
                self.send_bytes(page(apk, url, digest), "text/html; charset=utf-8")
            elif self.path == "/apk":
                self.send_file()
            else:
                self.send_error(404)

        def send_bytes(self, payload: bytes, content_type: str) -> None:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def send_file(self) -> None:
            data = apk.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.android.package-archive")
            self.send_header("Content-Disposition", f'attachment; filename="{apk.name}"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, fmt, *fmt_args):
            print(f"  {self.address_string()} {fmt % fmt_args}")

    print(f"\n  {apk.name}  ({apk.stat().st_size / (1024 * 1024):.1f} MB)")
    print(f"  sha256 {digest}\n")
    print(f"  On the phone:  {url}")
    print(f"  QR page here:  {local}\n")
    print("  Ctrl+C to stop.\n")

    if not args.no_browser:
        webbrowser.open(local.as_uri())

    server = http.server.ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  stopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
