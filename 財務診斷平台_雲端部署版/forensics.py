# -*- coding: utf-8 -*-
"""
Two-layer anti-hallucination quantitative forensics engine for software pricing transitions.
Layer 1 computes exact ratios and accounting-divergence alerts from audited SEC XBRL / TSE data.
Layer 2 optionally invokes Gemini with Google Search Grounding anchored strictly to Layer 1 facts.
"""
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")


def load_config():
    defaults = {
        "gemini_models": [
            "gemini-3.5-flash-lite",
            "gemini-2.5-flash-lite",
            "gemini-3.5-flash",
            "gemini-3-flash",
            "gemini-4-hydrogen",
            "gemini-2.5-flash",
        ],
        "software_sic_prefixes": ["737"],
        "software_sic_exact": ["7841", "7997", "4813"],
    }
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            defaults.update({k: v for k, v in data.items() if v})
        except Exception:
            pass
    return defaults


def _pct_change(curr, prev):
    if curr is None or prev is None or abs(prev) < 1e-6:
        return None
    if prev < 0 and curr > prev:
        # Avoid misleading % signs when flipping from negative base
        return round(((curr - prev) / abs(prev)) * 100.0, 1)
    return round(((curr - prev) / abs(prev)) * 100.0, 1)


def enrich_company_data(raw_entry):
    rows = sorted(raw_entry.get("rows", []), key=lambda r: r.get("period_end", ""))
    enriched = []
    for i, r in enumerate(rows):
        rev = r.get("revenue_m")
        op = r.get("op_income_m")
        ni = r.get("net_income_m")
        ocf = r.get("ocf_m")
        cash = r.get("cash_m")
        cl = r.get("curr_liab_m")
        dr = r.get("def_rev_m")

        prev = rows[i - 1] if i > 0 else {}
        item = dict(r)
        item["op_margin_pct"] = round(op / rev * 100.0, 1) if (op is not None and rev) else None
        item["ni_margin_pct"] = round(ni / rev * 100.0, 1) if (ni is not None and rev) else None
        item["ocf_margin_pct"] = round(ocf / rev * 100.0, 1) if (ocf is not None and rev) else None
        item["cash_buffer_x"] = round(cash / cl, 2) if (cash is not None and cl and cl > 0) else None
        item["def_rev_ratio_pct"] = round(dr / rev * 100.0, 1) if (dr is not None and rev) else None
        item["ocf_to_ni"] = round(ocf / ni, 2) if (ocf is not None and ni and ni > 0) else None

        item["rev_yoy"] = _pct_change(rev, prev.get("revenue_m"))
        item["op_yoy"] = _pct_change(op, prev.get("op_income_m"))
        item["ni_yoy"] = _pct_change(ni, prev.get("net_income_m"))
        item["ocf_yoy"] = _pct_change(ocf, prev.get("ocf_m"))
        item["def_rev_yoy"] = _pct_change(dr, prev.get("def_rev_m"))
        enriched.append(item)

    if not enriched:
        return {**raw_entry, "rows": [], "summary": {}, "alerts": [], "quadrant_info": {}}

    latest = enriched[-1]
    rev_latest = latest.get("revenue_m") or 0.0
    op_latest = latest.get("op_income_m")
    cash_latest = latest.get("cash_m") or 0.0
    cl_latest = latest.get("curr_liab_m") or 0.0

    # Real monthly operating expense outflow implied from audited income statement
    if op_latest is not None:
        annual_cost = max(rev_latest - op_latest, rev_latest * 0.18)
    else:
        annual_cost = max(rev_latest * 0.78, 1.0)
    monthly_rev = round(rev_latest / 12.0, 2)
    monthly_cost = round(annual_cost / 12.0, 2)
    runway_months = round(cash_latest / monthly_cost, 1) if monthly_cost > 0 else 0.0
    buffer_x = latest.get("cash_buffer_x")

    # Objective cash-buffer score (0..10) anchored to audited balance sheet
    if raw_entry.get("buffer_override") is not None:
        buffer_score = float(raw_entry["buffer_override"])
    else:
        bx = buffer_x if buffer_x is not None else (runway_months / 10.0)
        # Scale cash/CL (0.5 -> 2.8, 1.5 -> 6.0, 3.0+ -> 9.2) & runway (3m -> 2.0, 12m -> 6.2, 24m+ -> 9.4)
        s_liab = min(9.8, max(1.0, 1.5 + bx * 2.8))
        s_run = min(9.8, max(1.0, 1.2 + runway_months * 0.34))
        buffer_score = round(0.55 * s_liab + 0.45 * s_run, 1)

    necessity_score = float(raw_entry.get("necessity_score") or estimate_necessity(enriched, latest))

    if necessity_score >= 5.5 and buffer_score >= 5.5:
        q_code = "top_right"
        q_name = "高黏著度 × 高現金緩衝"
        q_desc = "核心產品具高轉換成本且帳上現金充裕，足以吸收轉為純訂閱初期遞延認列造成的損益低谷。"
    elif necessity_score >= 5.5 and buffer_score < 5.5:
        q_code = "bottom_right"
        q_name = "高黏著度 × 中低現金緩衝"
        q_desc = "產品具高使用頻率，但現金水位不宜單獨承受全面改訂閱的初期營收落差，較適合買斷與訂閱並行。"
    elif necessity_score < 5.5 and buffer_score >= 5.5:
        q_code = "top_left"
        q_name = "低黏著度 × 高現金緩衝"
        q_desc = "雖現金儲備充裕，但產品替代性較高或使用頻率較低，強制改訂閱或大幅調漲易引發用戶流失。"
    else:
        q_code = "bottom_left"
        q_name = "低黏著度 × 中低現金緩衝"
        q_desc = "使用頻率較低且現金緩衝有限，宜維持買斷搭配擴充內容降低新客門檻，不宜強推經常性訂閱。"

    alerts = detect_anomalies(raw_entry, enriched)

    cfg = load_config()
    sic_code = str(raw_entry.get("sic") or "").strip()
    sic_desc = str(raw_entry.get("sic_desc") or "").strip()
    if raw_entry.get("pricing_mode") in ("pure_sub", "dual_track", "b2p_dlc"):
        is_sw = True
    elif sic_code:
        is_sw = any(sic_code.startswith(px) for px in cfg["software_sic_prefixes"]) or (
            sic_code in cfg["software_sic_exact"]
        )
    else:
        is_sw = True

    summary = {
        "latest_fy": latest.get("fy"),
        "latest_period": latest.get("period_end"),
        "revenue_m": rev_latest,
        "op_income_m": op_latest,
        "net_income_m": latest.get("net_income_m"),
        "ocf_m": latest.get("ocf_m"),
        "cash_m": cash_latest,
        "curr_liab_m": cl_latest,
        "def_rev_m": latest.get("def_rev_m"),
        "monthly_rev_m": monthly_rev,
        "monthly_cost_m": monthly_cost,
        "runway_months": runway_months,
        "cash_buffer_x": buffer_x,
        "def_rev_ratio_pct": latest.get("def_rev_ratio_pct"),
        "op_margin_pct": latest.get("op_margin_pct"),
        "ocf_margin_pct": latest.get("ocf_margin_pct"),
        "necessity_score": round(necessity_score, 1),
        "buffer_score": round(buffer_score, 1),
        "recommended_quadrant": q_code,
        "quadrant_name": q_name,
        "quadrant_desc": q_desc,
        "sic": sic_code,
        "sic_desc": sic_desc,
        "is_software_industry": is_sw,
    }

    return {
        **raw_entry,
        "rows": enriched,
        "summary": summary,
        "alerts": alerts,
    }


def estimate_necessity(enriched, latest):
    """Heuristic fallback when user queries an arbitrary uncached US ticker on the fly."""
    score = 5.2
    op_m = latest.get("op_margin_pct")
    dr_r = latest.get("def_rev_ratio_pct")
    if dr_r is not None:
        if dr_r >= 35:
            score += 2.2
        elif dr_r >= 18:
            score += 1.3
        elif dr_r >= 8:
            score += 0.5
    if op_m is not None:
        if op_m >= 28:
            score += 1.4
        elif op_m >= 15:
            score += 0.7
        elif op_m < 0:
            score -= 0.8
    return round(min(9.4, max(2.2, score)), 1)


def detect_anomalies(raw_entry, enriched):
    alerts = []

    # 1. Special / Non-operating NI shock vs healthy OCF (e.g. CELSYS FY23 -40.2% NI vs +51.4% OCF)
    for r in enriched:
        ni_y = r.get("ni_yoy")
        ocf_y = r.get("ocf_yoy")
        op_y = r.get("op_yoy")
        if ni_y is not None and ni_y <= -18.0:
            if (ocf_y is not None and ocf_y >= 5.0) or (op_y is not None and (op_y - ni_y) >= 20.0):
                alerts.append({
                    "severity": "warn",
                    "fy": r["fy"],
                    "title": f"{r['fy']} 稅後淨利與本業營業現金流顯著背離",
                    "detail": (
                        f"該年度稅後淨利 YoY {ni_y:+.1f}%，但同期營業利益 YoY 為 "
                        f"{(f'{op_y:+.1f}%' if op_y is not None else 'N/A')}、"
                        f"本業營業現金流 (OCF) YoY 為 {(f'{ocf_y:+.1f}%' if ocf_y is not None else 'N/A')}。"
                        f"此類帳面淨利下修而營業現金流維持成長之結構，多反映業外一次性處分損失、資產減損或稅務調整，"
                        f"而非核心產品營運惡化；建議開啟右側「AI 分析」查證財報附註。"
                    ),
                })

    # 2. Accounting J-Curve Trough (OpInc drops steeply while Deferred Revenue expands)
    for i in range(1, len(enriched)):
        r = enriched[i]
        op_y = r.get("op_yoy")
        dr_y = r.get("def_rev_yoy")
        if op_y is not None and op_y <= -22.0 and dr_y is not None and dr_y >= 15.0:
            alerts.append({
                "severity": "danger",
                "fy": r["fy"],
                "title": f"{r['fy']} 營業利益下滑伴隨遞延收入擴張（訂閱轉型遞延效應）",
                "detail": (
                    f"營業利益同年變動 {op_y:+.1f}%，但資產負債表遞延收入（預收訂閱款）同步增加 "
                    f"{dr_y:+.1f}%（佔營收比重達 {r.get('def_rev_ratio_pct')}%）。"
                    f"此現象符合營收由單次入帳改為分期認列之會計認列時間差特徵，短期損益表獲利承壓，同時累積經常性預收基礎。"
                ),
            })

    # 3. Thin Cash Buffer or Negative OpInc Runway Alert
    latest = enriched[-1]
    bx = latest.get("cash_buffer_x")
    op_latest = latest.get("op_income_m")
    thin_buf = bx is not None and bx < 1.1
    neg_op = op_latest is not None and op_latest < 0
    if thin_buf or neg_op:
        if thin_buf and neg_op:
            reason_title = "現金緩衝偏緊且營業利益為負"
        elif thin_buf:
            reason_title = f"現金緩衝偏緊（流動負債覆蓋僅 {bx:.2f} 倍）"
        else:
            reason_title = "本業營業利益為負"
        alerts.append({
            "severity": "danger",
            "fy": latest["fy"],
            "title": f"{latest['fy']} {reason_title}，全面改純訂閱之流動性風險偏高",
            "detail": (
                f"最新財報顯示流動現金對流動負債比為 {bx if bx is not None else 'N/A'} 倍、"
                f"營業利益 {op_latest:,.1f} {raw_entry.get('currency','USD')} M。"
                f"若全面取消買斷改為純訂閱，可能面臨 12–24 個月營收遞延認列空窗期而壓迫短期償債能力；"
                f"建議優先評估買斷與訂閱並行以維持現金流穩定。"
            ),
        })

    # 4. Excess Precautionary Cash Hoarding (Pure B2P defense cost)
    if bx is not None and bx >= 2.8:
        alerts.append({
            "severity": "ok",
            "fy": latest["fy"],
            "title": f"{latest['fy']} 高現金儲備水位（流動負債覆蓋達 {bx:.2f} 倍）",
            "detail": (
                f"帳上現金及約當現金達流動負債之 {bx:.2f} 倍。"
                f"充裕現金可支應產品轉型期間之營運緩衝，同時亦可能反映單次買斷營收集中於特定時點（例如 CELSYS FY22 為 4.56 倍）、"
                f"需保留較高營運週轉準備金之資金結構。"
            ),
        })

    # 5. Earnings vs Cash Divergence (Accrual warning)
    for r in enriched:
        ni = r.get("net_income_m")
        ocf = r.get("ocf_m")
        if ni and ocf is not None and ni > 0 and ocf < ni * 0.65:
            alerts.append({
                "severity": "warn",
                "fy": r["fy"],
                "title": f"{r['fy']} 淨利現金轉換率偏低（OCF / 淨利 = {ocf/ni:.2f}x）",
                "detail": (
                    f"帳面稅後淨利為正 ({ni:,.1f})，但實際營業現金流入 ({ocf:,.1f}) 不及淨利七成，"
                    f"需留意應收帳款天期拉長或預收款動能減弱對短期營運資金的影響。"
                ),
            })

    if not alerts:
        alerts.append({
            "severity": "ok",
            "fy": latest["fy"],
            "title": f"{latest['fy']} 現金流與帳面獲利結構穩健，無顯著背離訊號",
            "detail": (
                f"最新年度營業利益率 {latest.get('op_margin_pct')}% 、營業現金流對淨利比率為 "
                f"{latest.get('ocf_to_ni') if latest.get('ocf_to_ni') is not None else 'N/A'} 倍，"
                f"可進一步於「現金流壓力模擬」測試不同定價路徑下的流動性安全邊際。"
            ),
        })
    return alerts


def fetch_live_web_context(company_data, user_question="", tavily_key=""):
    """
    Quota-independent live web search via Tavily (optional free key) or Google News RSS + SEC EDGAR submissions.
    """
    name = (company_data.get("name") or "").split("(")[0].strip()
    ticker = (company_data.get("ticker") or "").split(" ")[0].strip()
    cik = company_data.get("cik")
    sources = []
    snippets = []

    # 0. Optional Tavily Search API (rich full-text snippets, zero credit card free tier)
    if tavily_key:
        try:
            t_body = {
                "api_key": tavily_key,
                "query": f"{name} {ticker} business model pricing subscription B2B B2C financial results",
                "search_depth": "basic",
                "max_results": 5,
            }
            t_req = urllib.request.Request(
                "https://api.tavily.com/search",
                data=json.dumps(t_body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(t_req, timeout=10) as resp:
                td = json.loads(resp.read().decode("utf-8"))
            for item in td.get("results", []):
                t_title = (item.get("title") or "").strip()
                t_url = (item.get("url") or "").strip()
                t_snip = (item.get("content") or "").strip()[:260]
                if t_title and t_url:
                    snippets.append(f"- [Tavily 網頁摘要] {t_title}: {t_snip}")
                    sources.append({"title": t_title[:72], "url": t_url})
        except Exception:
            pass

    # 1. Google News RSS (English pricing/earnings/controversy + Chinese query)
    queries = [
        (f"{name} {ticker} pricing OR subscription OR earnings OR lawsuit", "en-US", "US", "US:en"),
        (f"{name} 訂閱 OR 財報 OR 漲價", "zh-TW", "TW", "TW:zh-Hant"),
    ]
    seen_titles = set()
    for q_str, hl, gl, ceid in queries:
        try:
            q_enc = urllib.parse.quote(q_str)
            rss_url = f"https://news.google.com/rss/search?q={q_enc}&hl={hl}&gl={gl}&ceid={ceid}"
            req = urllib.request.Request(rss_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=7) as resp:
                root = ET.fromstring(resp.read())
            for it in root.findall(".//item")[:5]:
                title = (it.findtext("title") or "").strip()
                pub = (it.findtext("pubDate") or "").strip()
                link = (it.findtext("link") or "").strip()
                if title and title not in seen_titles:
                    seen_titles.add(title)
                    snippets.append(f"- [{pub}] {title}")
                    if link:
                        sources.append({"title": title[:72], "url": link})
        except Exception:
            pass

    # 2. Official SEC EDGAR latest 10-K / 8-K filings metadata if CIK exists
    if cik:
        try:
            sub_url = f"https://data.sec.gov/submissions/CIK{cik}.json"
            req = urllib.request.Request(
                sub_url, headers={"User-Agent": "UniversityFinanceResearchProject student@edu.tw"}
            )
            with urllib.request.urlopen(req, timeout=7) as resp:
                sub = json.loads(resp.read().decode("utf-8"))
            recent = sub.get("filings", {}).get("recent", {})
            forms = recent.get("form", [])
            dates = recent.get("filingDate", [])
            accns = recent.get("accessionNumber", [])
            docs = recent.get("primaryDocument", [])
            cik_num = str(int(cik))
            added_sec = 0
            for fm, dt, ac, doc in zip(forms, dates, accns, docs):
                if fm in ("10-K", "10-K/A", "8-K") and added_sec < 3:
                    ac_nodash = ac.replace("-", "")
                    sec_link = f"https://www.sec.gov/Archives/edgar/data/{cik_num}/{ac_nodash}/{doc}"
                    lbl = f"SEC {fm} 官方申報 ({dt})"
                    snippets.append(f"- [SEC 官方申報 {dt}] Form {fm}: {sec_link}")
                    sources.append({"title": lbl, "url": sec_link})
                    added_sec += 1
        except Exception:
            pass

    return snippets, sources[:8]


def call_gemini_grounded(api_key, company_data, user_question, sim_params=None, tavily_key="", mode="explain"):
    """
    Call Gemini as an objective senior financial & pricing-strategy analyst.
    Locks audited Layer 1 metrics and injects platform formulas + current screen state + SIC industry.
    """
    cfg = load_config()
    s = company_data.get("summary", {})
    rows = company_data.get("rows", [])[-5:]
    alerts = company_data.get("alerts", [])
    suggest = mode == "suggest"
    sp = {} if suggest else (sim_params or {})
    compact_rows = [
        {
            "FY": r.get("fy"),
            "PeriodEnd": r.get("period_end"),
            "Revenue_M": r.get("revenue_m"),
            "OpIncome_M": r.get("op_income_m"),
            "NetIncome_M": r.get("net_income_m"),
            "OCF_M": r.get("ocf_m"),
            "CashAndSTI_M": r.get("cash_m"),
            "CurrLiab_M": r.get("curr_liab_m"),
            "DeferredRev_M": r.get("def_rev_m"),
            "NI_YoY_pct": r.get("ni_yoy"),
            "OCF_YoY_pct": r.get("ocf_yoy"),
        }
        for r in rows
    ]

    sic_txt = f"SIC {s.get('sic')} ({s.get('sic_desc')})" if s.get("sic") else "預載基準案例（未標記 SEC SIC 代碼）"
    sw_txt = "是（軟體／數位服務業）" if s.get("is_software_industry", True) else "否（非傳統軟體／訂閱產業，模擬參數僅供參考）"

    if suggest:
        format_rule = (
            "- 【重要格式】請獨立依公司資料與文獻評估參數，並在整段回覆的**最後一行**單獨加上一行 JSON 標籤，格式為 "
            "SUGGESTED_PARAMS:{...}。可用鍵：necessity(1-10)、fatigue(0-45)、silentChurn(0-45)、toll(0-30)，"
            "每個建議值都要附上對應的理由鍵（如 necessity_reason），40 字內，註明依據是財報、文獻或假設，理由中不可使用大括號。"
            "沒有依據的參數請整個省略。B2B 企業或非 App 業的 toll 應為 0。"
        )
    else:
        format_rule = "- 本次只做解讀，不要提出新的參數建議，也不要輸出 SUGGESTED_PARAMS。"

    prompt = f"""你是一位專精軟體與科技產業定價策略及財報分析的資深財務分析師，負責依據下方鎖定的官方審計數據與網站模型公式，提供客觀、嚴謹、易懂的財務診斷與指標解讀。
【語氣規範】請全程使用專業財務分析師的客觀第三人稱或分析報告語氣；嚴禁出現「上台可以這樣講」、「如果教授問你可以這樣回」、「幫助你不卡詞」等口頭小抄或教學教練口吻。

【絕對鎖定之 Layer 1 官方審計數據（禁止自行編造或修改數字）】
公司：{company_data.get('name')} ({company_data.get('ticker')})
SEC 產業分類：{sic_txt}｜是否屬軟體／數位服務業：{sw_txt}
資料來源：{company_data.get('source_label')}｜貨幣單位：{company_data.get('unit_label')}
系統推算落點：{s.get('quadrant_name')}（剛需基準 {s.get('necessity_score')}/10，現金緩衝 {s.get('buffer_score')}/10，現金/流動負債 {s.get('cash_buffer_x')}x，零營收週轉可撐 {s.get('runway_months')} 個月）
近五年核心財報序列：
{json.dumps(compact_rows, ensure_ascii=False, indent=2)}

系統自動偵測之異常 signals：
{json.dumps([a['title'] for a in alerts], ensure_ascii=False)}

【本網站當前畫面狀態 ＆ 內部計算邏輯（供你回答操作與數字由來問題）】
- 目前壓力測試滑桿停在：{"（本次為獨立建議，不提供使用者的滑桿值）" if suggest else json.dumps(sp, ensure_ascii=False)}
- 網站公式透明說明：
  1. 零營收支撐月數 Runway = 現金儲備 ÷ [(最近年營收 - 最近營業利益) ÷ 12]（即實質月營運成本）
  2. 償債安全紅線 = max(月營運成本 × 3 個月, 流動負債 × 0.30)
  3. 陌生美股剛需基準分由遞延收入佔比與營業利益率粗估（非財報原數），預期疲勞與沈默扣款流失是依四篇碩論轉化的敏感度分級假設，App Store 抽成在純 B2B 或非軟體業應調為 0%。

【定價轉型實證文獻框架】
- 姚柏宏 (2025)：台灣退訂首因 75% 為「使用效率太低，浪費錢」、長期費用太高僅 19.7%。
- 范羽忻 (2025)：平台腐化與選擇超載導致 34 歲以下客群訂閱疲勞（獨特性 β=0.530）。
- 黎昆汀 (2026)：預期性訂閱疲勞 (Anticipatory Fatigue) 與訂閱組合瘦身推升前端 CAC。
- 呂理靖 (2025)／MIC (2024)：買斷 (19%) 與 DLC 擴充仍是低防備入口。

使用者目前提問：
「{user_question}」

請用繁體中文條理分明地回答（控制在 350–550 字以內，善用 Markdown `###` 小標題、`-` 條列與 `**粗體**` 提升可讀性）：
- 若使用者問的是**公司財報、商業模式或定價策略評估**：清楚說明真實營收結構（純買斷/純訂閱/B2B+B2C/或非軟體業）、近年關鍵歷史事件與財報背離真相，並對應實證文獻給出客觀定價策略結論；查無揭露則誠實說明。
- 若使用者問的是**網站指標、計算公式、安全紅線或反白選取的名詞**：清楚說明其計算口徑、數學公式與數值背後的財務意義。
{format_rule}
"""

    def _post_model(model_name, prompt_text, with_search=True):
        req_body = {
            "contents": [{"parts": [{"text": prompt_text}]}],
            "generationConfig": {"temperature": 0.2},
        }
        if with_search:
            req_body["tools"] = [{"google_search": {}}]
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent?key={api_key}"
        req = urllib.request.Request(
            url,
            data=json.dumps(req_body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=35) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _discover_flash_models():
        try:
            list_url = f"https://generativelanguage.googleapis.com/v1beta/models?key={api_key}"
            with urllib.request.urlopen(urllib.request.Request(list_url), timeout=10) as resp:
                models = json.loads(resp.read().decode("utf-8")).get("models", [])
            cands = [
                m["name"].replace("models/", "")
                for m in models
                if "generateContent" in m.get("supportedGenerationMethods", [])
                and "flash" in m.get("name", "").lower()
                and "tts" not in m.get("name", "").lower()
                and "image" not in m.get("name", "").lower()
            ]
            cands.sort(reverse=True)
            return cands
        except Exception:
            return []

    res = None
    used_search = True
    python_sources = []
    last_err = None
    tried = []
    candidates = list(cfg["gemini_models"])
    discovered = False
    idx = 0
    while idx < len(candidates):
        m_name = candidates[idx]
        idx += 1
        if m_name in tried:
            continue
        tried.append(m_name)
        try:
            res = _post_model(m_name, prompt, with_search=True)
            break
        except urllib.error.HTTPError as e:
            err_txt = e.read().decode("utf-8", errors="ignore")
            last_err = f"Gemini API HTTP {e.code} ({m_name}): {err_txt[:300]}"
            if e.code in (404, 429, 500, 502, 503, 504):
                if e.code in (500, 502, 503, 504):
                    time.sleep(1.0)
                if not discovered:
                    discovered = True
                    for dm in _discover_flash_models():
                        if dm not in candidates:
                            candidates.append(dm)
                continue
            raise RuntimeError(last_err)

    # If Gemini native google_search grounding hit Free-tier 429/404, run Tavily / Google News RSS + SEC submissions
    if res is None:
        snippets, python_sources = fetch_live_web_context(company_data, user_question, tavily_key=tavily_key)
        augmented_prompt = prompt
        if snippets:
            augmented_prompt += (
                "\n\n【即時聯網檢索到的最新公開新聞與官方紀錄（請優先引用查核並勿編造）】\n"
                + "\n".join(snippets)
            )
        for m_name in tried[:4]:
            try:
                res = _post_model(m_name, augmented_prompt, with_search=False)
                used_search = False
                break
            except urllib.error.HTTPError as e:
                err_txt = e.read().decode("utf-8", errors="ignore")
                last_err = f"Gemini API HTTP {e.code} ({m_name}): {err_txt[:300]}"
                if e.code in (500, 502, 503, 504):
                    time.sleep(1.0)
                if e.code not in (404, 429, 500, 502, 503, 504):
                    raise RuntimeError(last_err)

    if res is None:
        if last_err and "503" in last_err:
            raise RuntimeError(
                "Google Gemini 伺服器目前暫時尖峰壅塞（HTTP 503 High Demand），請稍等 10–20 秒後再點一次。"
            )
        if last_err and "429" in last_err:
            raise RuntimeError(
                "您的 Google Gemini API Key 目前沒有可用免費額度（HTTP 429 Quota Exceeded）。"
            )
        raise RuntimeError(last_err or "找不到可用的 Gemini 模型，請確認 API Key。")

    cands = res.get("candidates", [])
    if not cands:
        raise RuntimeError("Gemini 未回傳候選內容，請檢查 API Key 額度或提問。")

    cand = cands[0]
    parts = cand.get("content", {}).get("parts", [])
    answer_text = "\n".join(p.get("text", "") for p in parts if p.get("text")).strip()

    # Extract optional SUGGESTED_PARAMS:{...} JSON cleanly
    suggested_params = None
    m_sp = re.search(r"SUGGESTED_PARAMS:\s*(\{[^\n}]+\})", answer_text)
    if m_sp:
        try:
            parsed_sp = json.loads(m_sp.group(1))
            if isinstance(parsed_sp, dict):
                limits = {"necessity": (1, 10), "fatigue": (0, 45), "silentChurn": (0, 45), "toll": (0, 30)}
                out, reasons = {}, {}
                for k, (lo, hi) in limits.items():
                    if parsed_sp.get(k) is None:
                        continue
                    v = min(hi, max(lo, float(parsed_sp[k])))
                    out[k] = round(v, 1) if k == "necessity" else int(round(v))
                    reasons[k] = str(parsed_sp.get(k + "_reason") or "AI 未提供理由")
                if suggest and out:
                    suggested_params = {**out, "reasons": reasons}
        except Exception:
            pass
        answer_text = re.sub(r"\n?`?SUGGESTED_PARAMS:\s*\{[^\n}]+\}`?", "", answer_text).strip()

    grounding = cand.get("groundingMetadata", {})
    chunks = grounding.get("groundingChunks", [])
    sources = []
    seen_urls = set()
    for ch in chunks:
        web = ch.get("web") or {}
        u = web.get("uri")
        t = web.get("title") or u
        if u and u not in seen_urls:
            seen_urls.add(u)
            sources.append({"title": t, "url": u})

    if not used_search:
        if python_sources:
            for ps in python_sources:
                if ps["url"] not in seen_urls:
                    seen_urls.add(ps["url"])
                    sources.append(ps)
            src_mode = "Tavily 全網檢索 ＋ SEC 申報" if tavily_key else "Python 即時 Google News ＋ SEC 官方申報"
            answer_text = (
                f"（註：Gemini 內建搜尋受免費層額度限制，系統已自動改用 **{src_mode}** 提供即時背景與出處。）\n\n"
                + answer_text
            )
        else:
            answer_text = (
                "（註：此 API Key 未能啟用 Google Search 額度且暫無外部檢索結果，以下係鎖定左側審計數據與系統規則推演。）\n\n"
                + answer_text
            )

    return {
        "answer": answer_text,
        "web_queries": grounding.get("webSearchQueries", []),
        "sources": sources[:8],
        "suggested_params": suggested_params,
    }
