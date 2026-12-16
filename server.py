# -*- coding: utf-8 -*-
"""
Cloud-ready web server for the Software Pricing-Transition Financial Forensics & Stress-Test Platform.
Zero external pip dependencies (Python stdlib http.server only).
Supports Render, Railway, Fly.io, Google Cloud Run, and local development.
"""
import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
sys.path.insert(0, BASE_DIR)

from forensics import call_gemini_grounded, enrich_company_data
from prefetch_cache import extract_annual_series, fetch_json

CACHE_PATH = os.path.join(DATA_DIR, "sec_cache.json")
TICKERS_PATH = os.path.join(DATA_DIR, "tickers_map.json")

with open(CACHE_PATH, "r", encoding="utf-8") as f:
    RAW_PRESETS = json.load(f)

if os.path.exists(TICKERS_PATH):
    with open(TICKERS_PATH, "r", encoding="utf-8") as f:
        TICKERS_MAP = json.load(f)
else:
    TICKERS_MAP = {}

PRESET_ORDER = [
    "CELSYS_3663",
    "ADBE_2013_CASE",
    "MSFT",
    "ADSK",
    "U",
    "EA",
    "TTWO",
    "ADBE",
    "CRM",
    "DBX",
    "ZM",
]

# Explicit allowlist for public frontend files (blocks access to server.py, config.json, secrets, etc.)
STATIC_ALLOWLIST = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}

MAX_POST_BYTES = 1_048_576  # 1 MB safety cap
MAX_LIVE_CACHE = 200
LIVE_MEM_CACHE = {}


def get_enriched_company(key, live=False):
    k_upper = key.strip().upper()
    if not live:
        for pid in RAW_PRESETS:
            if pid.upper() == k_upper:
                return enrich_company_data(RAW_PRESETS[pid])
        if k_upper in LIVE_MEM_CACHE:
            return LIVE_MEM_CACHE[k_upper]

    # Live lookup on SEC EDGAR via tickers_map
    info = TICKERS_MAP.get(k_upper)
    if not info:
        raw_t = fetch_json("https://www.sec.gov/files/company_tickers.json", timeout=10)
        for _, item in raw_t.items():
            tk = str(item.get("ticker", "")).upper().strip()
            if tk:
                TICKERS_MAP[tk] = {"cik": f"{int(item['cik_str']):010d}", "title": item.get("title", tk)}
        info = TICKERS_MAP.get(k_upper)

    if not info:
        raise KeyError(f"在 SEC 上市公司名錄中找不到美股代號：{k_upper}")

    cik = info["cik"]
    cf = fetch_json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json", timeout=20)
    rows = extract_annual_series(cf, max_years=7)
    if not rows:
        raise ValueError(f"{k_upper} ({info['title']}) 的 XBRL 年報缺少標準 us-gaap 營收與財報欄位。")

    sic_code = ""
    sic_desc = ""
    try:
        sub = fetch_json(f"https://data.sec.gov/submissions/CIK{cik}.json", timeout=8)
        sic_code = str(sub.get("sic") or "").strip()
        sic_desc = str(sub.get("sicDescription") or "").strip()
    except Exception:
        pass

    entry = {
        "id": k_upper,
        "ticker": k_upper,
        "cik": cik,
        "sic": sic_code,
        "sic_desc": sic_desc,
        "name": cf.get("entityName") or info["title"],
        "category": f"SEC {sic_desc}" if sic_desc else "即時抓取 SEC 10-K 官方財報",
        "pricing_mode": "unknown",
        "currency": "USD",
        "unit_label": "百萬美元 (USD M)",
        "necessity_score": None,
        "buffer_override": None,
        "source_type": "official_sec_live",
        "source_label": f"即時連網 SEC EDGAR XBRL (CIK {cik})",
        "source_url": f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={cik}&type=10-K",
        "note_context": (
            f"此筆資料為系統即時向 SEC EDGAR 抓取之 {k_upper} 近 {len(rows)} 年 10-K 官方審計財報"
            + (f"（SEC 產業分類 SIC {sic_code}: {sic_desc}）。" if sic_code else "。")
            + "已自動完成償債緩衝、現金支撐月數與異常背離檢測。"
        ),
        "rows": rows,
    }
    enriched = enrich_company_data(entry)

    if len(LIVE_MEM_CACHE) >= MAX_LIVE_CACHE:
        LIVE_MEM_CACHE.pop(next(iter(LIVE_MEM_CACHE)))
    LIVE_MEM_CACHE[k_upper] = enriched
    return enriched


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class AppHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Keep concise stdout logs for cloud platforms
        sys.stdout.write("%s - %s\n" % (self.address_string(), format % args))
        sys.stdout.flush()

    def _send_security_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")

    def _send_json(self, data, status=200, head_only=False):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self._send_security_headers()
        self.end_headers()
        if not head_only:
            self.wfile.write(payload)

    def _send_static(self, rel_name, content_type, head_only=False):
        full_path = os.path.join(BASE_DIR, rel_name)
        if not os.path.isfile(full_path):
            self._send_json({"ok": False, "error": "Not found"}, status=404, head_only=head_only)
            return
        with open(full_path, "rb") as f:
            payload = f.read()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self._send_security_headers()
        self.end_headers()
        if not head_only:
            self.wfile.write(payload)

    def do_HEAD(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path == "/healthz":
            self._send_json(
                {"ok": True, "presets": len(RAW_PRESETS), "tickers": len(TICKERS_MAP)},
                status=200,
                head_only=True,
            )
            return
        if path in STATIC_ALLOWLIST:
            rel_name, ctype = STATIC_ALLOWLIST[path]
            self._send_static(rel_name, ctype, head_only=True)
            return
        self._send_json({"ok": False, "error": "Not found"}, status=404, head_only=True)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/healthz":
            self._send_json({"ok": True, "presets": len(RAW_PRESETS), "tickers": len(TICKERS_MAP)})
            return

        if path == "/favicon.ico":
            self.send_response(204)
            self._send_security_headers()
            self.end_headers()
            return

        if path == "/api/presets":
            items = []
            for pid in PRESET_ORDER:
                if pid in RAW_PRESETS:
                    enriched = enrich_company_data(RAW_PRESETS[pid])
                    items.append(enriched)
            self._send_json({"presets": items, "ticker_count": len(TICKERS_MAP)})
            return

        if path == "/api/search":
            qs = urllib.parse.parse_qs(parsed.query)
            q = (qs.get("q", [""])[0]).strip().upper()
            matches = []
            if q:
                exact = []
                prefix = []
                name_m = []
                for tk, info in TICKERS_MAP.items():
                    title_up = info["title"].upper()
                    if tk == q:
                        exact.append({"ticker": tk, "title": info["title"], "cik": info["cik"]})
                    elif tk.startswith(q):
                        prefix.append({"ticker": tk, "title": info["title"], "cik": info["cik"]})
                    elif q in title_up:
                        name_m.append({"ticker": tk, "title": info["title"], "cik": info["cik"]})
                matches = (
                    exact
                    + sorted(prefix, key=lambda x: x["ticker"])
                    + sorted(name_m, key=lambda x: x["ticker"])
                )[:12]
            self._send_json({"results": matches})
            return

        if path.startswith("/api/sec/"):
            ticker = urllib.parse.unquote(path[len("/api/sec/"):]).strip()
            qs = urllib.parse.parse_qs(parsed.query)
            live = qs.get("live", ["0"])[0] == "1"
            try:
                data = get_enriched_company(ticker, live=live)
                self._send_json({"ok": True, "company": data})
            except Exception as e:
                self._send_json({"ok": False, "error": str(e)}, status=400)
            return

        if path in STATIC_ALLOWLIST:
            rel_name, ctype = STATIC_ALLOWLIST[path]
            self._send_static(rel_name, ctype)
            return

        self._send_json({"ok": False, "error": "Not found"}, status=404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/ai_verify":
            try:
                length = int(self.headers.get("Content-Length", 0))
            except ValueError:
                self._send_json({"ok": False, "error": "Invalid Content-Length"}, status=400)
                return
            if length > MAX_POST_BYTES:
                self._send_json({"ok": False, "error": "請求內容過大。"}, status=413)
                return

            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
                api_key = (body.get("api_key") or os.environ.get("GEMINI_API_KEY") or "").strip()
                company_data = body.get("company_data")
                question = (body.get("question") or "").strip()
                sim_params = body.get("sim_params") or {}
                tavily_key = (body.get("tavily_key") or os.environ.get("TAVILY_API_KEY") or "").strip()
                if not api_key:
                    self._send_json({"ok": False, "error": "請先輸入 Google Gemini API Key。"}, status=400)
                    return
                if not company_data or not question:
                    self._send_json({"ok": False, "error": "缺少公司財報數據或提問內容。"}, status=400)
                    return
                result = call_gemini_grounded(
                    api_key,
                    company_data,
                    question,
                    sim_params=sim_params,
                    tavily_key=tavily_key,
                    mode=body.get("mode") or "explain",
                )
                self._send_json({"ok": True, **result})
            except Exception as e:
                self._send_json({"ok": False, "error": str(e)}, status=500)
            return

        self._send_json({"ok": False, "error": "Unsupported endpoint"}, status=404)


def run_server(host="0.0.0.0", port=8765):
    server = ReusableThreadingHTTPServer((host, port), AppHandler)
    print("=======================================================")
    print(" 軟體定價轉型：官方財報實證診斷 ＆ 壓力測試系統（雲端部署版）")
    print(f" 伺服器監聽位址：http://{host}:{port}")
    print(f" 預載官方基準：{len(RAW_PRESETS)} 家｜支援即時 SEC XBRL：{len(TICKERS_MAP)} 家")
    print(" 健康檢查端點：/healthz")
    print("=======================================================", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    import argparse

    default_host = os.environ.get("HOST", "0.0.0.0")
    default_port = int(os.environ.get("PORT", "8765"))
    p = argparse.ArgumentParser()
    p.add_argument("--host", type=str, default=default_host)
    p.add_argument("--port", type=int, default=default_port)
    args = p.parse_args()
    run_server(host=args.host, port=args.port)
