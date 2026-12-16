# -*- coding: utf-8 -*-
"""
Fetch official SEC EDGAR XBRL companyfacts + ticker directory and build clean multi-year
audited financial datasets for the software pricing-transition forensics platform.
"""
import json
import os
import time
import urllib.request
from datetime import datetime

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)

HEADERS = {"User-Agent": "UniversityFinanceResearchProject student@edu.tw"}


def fetch_json(url, timeout=15):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _days_between(s, e):
    return (datetime.strptime(e, "%Y-%m-%d") - datetime.strptime(s, "%Y-%m-%d")).days


def _year_bucket(end_str):
    # Handle 52/53-week fiscal calendars ending early Jan (e.g., 2024-01-31 -> FY2023 or FY2024 label)
    dt = datetime.strptime(end_str, "%Y-%m-%d")
    if dt.month == 1 and dt.day <= 15:
        return dt.year - 1
    return dt.year


def extract_annual_series(companyfacts_json, max_years=8):
    facts = companyfacts_json.get("facts", {}).get("us-gaap", {})
    annual_forms = {"10-K", "10-K/A", "20-F", "20-F/A"}

    def collect_flow(tag_list):
        # Returns dict[end_date] = (val, filed, form, tag_rank, tag_name)
        best = {}
        for rank, tag in enumerate(tag_list):
            if tag not in facts:
                continue
            units = facts[tag].get("units", {}).get("USD", [])
            for u in units:
                if u.get("form") not in annual_forms:
                    continue
                s, e = u.get("start"), u.get("end")
                if not s or not e:
                    continue
                days = _days_between(s, e)
                if not (340 <= days <= 385):
                    continue
                val = u.get("val")
                if val is None:
                    continue
                filed = u.get("filed", "")
                cand = (val, filed, u.get("form"), rank, tag, u.get("accn", ""))
                prev = best.get(e)
                if not prev:
                    best[e] = cand
                else:
                    # Prefer lower rank only if same fiscal period and filed >= prev;
                    # or strictly newer filing
                    if filed > prev[1] or (filed == prev[1] and rank < prev[3]):
                        best[e] = cand
        return best

    def collect_instant(tag_list):
        best = {}
        for rank, tag in enumerate(tag_list):
            if tag not in facts:
                continue
            units = facts[tag].get("units", {}).get("USD", [])
            for u in units:
                if u.get("form") not in annual_forms:
                    continue
                if u.get("start"):
                    continue
                e = u.get("end")
                val = u.get("val")
                if not e or val is None:
                    continue
                filed = u.get("filed", "")
                cand = (val, filed, rank, tag)
                prev = best.get(e)
                if not prev or filed > prev[1] or (filed == prev[1] and rank < prev[2]):
                    best[e] = cand
        return best

    rev_map = collect_flow([
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "Revenues",
        "SalesRevenueNet",
        "SalesRevenueServicesNet",
    ])
    opinc_map = collect_flow(["OperatingIncomeLoss"])
    ni_map = collect_flow(["NetIncomeLoss", "ProfitLoss"])
    ocf_map = collect_flow([
        "NetCashProvidedByUsedInOperatingActivities",
        "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
    ])

    cash_comb = collect_instant(["CashCashEquivalentsAndShortTermInvestments"])
    cash_only = collect_instant([
        "CashAndCashEquivalentsAtCarryingValue",
        "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents",
    ])
    sti_only = collect_instant([
        "MarketableSecuritiesCurrent",
        "ShortTermInvestments",
        "AvailableForSaleSecuritiesDebtSecuritiesCurrent",
        "AvailableForSaleSecuritiesCurrent",
    ])
    curr_liab_map = collect_instant(["LiabilitiesCurrent"])
    def_rev_map = collect_instant([
        "ContractWithCustomerLiabilityCurrent",
        "DeferredRevenueCurrent",
        "ContractWithCustomerLiability",
    ])

    all_ends = sorted(rev_map.keys())
    if not all_ends:
        return []

    def match_instant(imap, target_end):
        if target_end in imap:
            return imap[target_end][0]
        t_dt = datetime.strptime(target_end, "%Y-%m-%d")
        for k, v in imap.items():
            if abs((datetime.strptime(k, "%Y-%m-%d") - t_dt).days) <= 6:
                return v[0]
        return None

    rows = []
    for end in all_ends[-max_years:]:
        rev = rev_map[end][0]
        opinc = opinc_map[end][0] if end in opinc_map else None
        ni = ni_map[end][0] if end in ni_map else None
        ocf = ocf_map[end][0] if end in ocf_map else None

        cash_val = match_instant(cash_comb, end)
        if cash_val is None:
            c0 = match_instant(cash_only, end)
            s0 = match_instant(sti_only, end) or 0
            if c0 is not None:
                cash_val = c0 + s0
        cl_val = match_instant(curr_liab_map, end)
        dr_val = match_instant(def_rev_map, end)

        rows.append({
            "period_end": end,
            "fy": f"FY{str(_year_bucket(end))[-2:]}",
            "accn": rev_map[end][5],
            "filed": rev_map[end][1],
            "revenue_m": round(rev / 1e6, 1),
            "op_income_m": round(opinc / 1e6, 1) if opinc is not None else None,
            "net_income_m": round(ni / 1e6, 1) if ni is not None else None,
            "ocf_m": round(ocf / 1e6, 1) if ocf is not None else None,
            "cash_m": round(cash_val / 1e6, 1) if cash_val is not None else None,
            "curr_liab_m": round(cl_val / 1e6, 1) if cl_val is not None else None,
            "def_rev_m": round(dr_val / 1e6, 1) if dr_val is not None else None,
        })
    return rows


PRESET_META = [
    {
        "id": "CELSYS_3663",
        "ticker": "3663.T",
        "name": "CELSYS, Inc. (CLIP STUDIO PAINT)",
        "category": "買斷＋訂閱雙軌標竿",
        "pricing_mode": "dual_track",
        "currency": "JPY",
        "unit_label": "百萬日圓 (JPY M)",
        "necessity_score": 8.4,
        "buffer_override": None,
        "quadrant": "bottom_right",
        "source_type": "official_tdnet",
        "source_label": "東京證交所決算短信 ＆ 專題報告表 3 (FY2022–FY2025)",
        "source_url": "https://www.celsys.com/irinfo/",
        "note_context": (
            "電腦端保留一次性買斷＋升級授權，平板與智慧型手機推跨裝置訂閱。"
            "FY2023 帳面淨利 -40.2%（1,047 → 626 百萬日圓）係因處分舊 UI/UX 事業認列 ¥914M 一次性特別損失；"
            "繪圖本業營業現金流同年逆勢成長 +51.4%（1,548 → 2,345 百萬日圓）。雙軌制讓經常性訂閱比重過半 (58.5%) 後，"
            "庫存避險現金從 FY22 的 ¥6,753M（流動負債 4.56 倍）安全釋放至 FY25 的 ¥4,090M，四年買回 ¥65 億庫藏股。"
        ),
        "rows": [
            {
                "period_end": "2022-12-31", "fy": "FY22", "accn": "TSE-3663-FY22", "filed": "2023-02-10",
                "revenue_m": 7543.0, "op_income_m": 1465.0, "net_income_m": 1047.0,
                "ocf_m": 1548.0, "cash_m": 6753.0, "curr_liab_m": 1481.0, "def_rev_m": 707.0
            },
            {
                "period_end": "2023-12-31", "fy": "FY23", "accn": "TSE-3663-FY23", "filed": "2024-02-09",
                "revenue_m": 8091.0, "op_income_m": 1352.0, "net_income_m": 626.0,
                "ocf_m": 2345.0, "cash_m": None, "curr_liab_m": None, "def_rev_m": 830.0
            },
            {
                "period_end": "2024-12-31", "fy": "FY24", "accn": "TSE-3663-FY24", "filed": "2025-02-14",
                "revenue_m": 8204.0, "op_income_m": 2146.0, "net_income_m": 1399.0,
                "ocf_m": 3732.0, "cash_m": None, "curr_liab_m": None, "def_rev_m": None
            },
            {
                "period_end": "2025-12-31", "fy": "FY25", "accn": "TSE-3663-FY25", "filed": "2026-02-13",
                "revenue_m": 9471.0, "op_income_m": 2967.0, "net_income_m": 1681.0,
                "ocf_m": 2616.0, "cash_m": 4090.0, "curr_liab_m": None, "def_rev_m": None
            },
        ]
    },
    {
        "id": "ADBE_2013_CASE",
        "ticker": "ADBE (2011–2016 轉型期)",
        "name": "Adobe Inc. (Creative Cloud 轉型實證)",
        "category": "純訂閱一刀切・高緩衝扛陣痛",
        "pricing_mode": "pure_sub",
        "currency": "USD",
        "unit_label": "百萬美元 (USD M)",
        "necessity_score": 8.9,
        "buffer_override": None,
        "quadrant": "top_right",
        "source_type": "official_sec_hist",
        "source_label": "SEC EDGAR 歷史 10-K XBRL (FY2011–FY2016)",
        "source_url": "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0000796343&type=10-K",
        "note_context": (
            "2013/05 Adobe 宣布停賣 Creative Suite 永久授權、全面轉向 Creative Cloud 純訂閱。"
            "因營收從一次認列改為遞延分攤，營業利益在 FY12→FY14 暴跌（$1,180.2M → $412.7M），"
            "靠帳上超過 $3.1B 現金儲備與產業壟斷護城河挺過兩年 J-Curve 死亡谷。"
        ),
        "rows": [
            {
                "period_end": "2011-12-02", "fy": "FY11", "accn": "ADBE-10K-2011", "filed": "2012-01-26",
                "revenue_m": 4216.3, "op_income_m": 1099.3, "net_income_m": 832.8,
                "ocf_m": 1543.3, "cash_m": 2911.7, "curr_liab_m": 1250.8, "def_rev_m": 476.4
            },
            {
                "period_end": "2012-11-30", "fy": "FY12", "accn": "ADBE-10K-2012", "filed": "2013-01-22",
                "revenue_m": 4403.7, "op_income_m": 1180.2, "net_income_m": 832.8,
                "ocf_m": 1499.6, "cash_m": 3538.4, "curr_liab_m": 1271.8, "def_rev_m": 561.5
            },
            {
                "period_end": "2013-11-29", "fy": "FY13", "accn": "ADBE-10K-2013", "filed": "2014-01-21",
                "revenue_m": 4055.2, "op_income_m": 422.7, "net_income_m": 290.0,
                "ocf_m": 1151.7, "cash_m": 3173.8, "curr_liab_m": 1525.6, "def_rev_m": 775.5
            },
            {
                "period_end": "2014-11-28", "fy": "FY14", "accn": "ADBE-10K-2014", "filed": "2015-01-20",
                "revenue_m": 4147.1, "op_income_m": 412.7, "net_income_m": 268.4,
                "ocf_m": 1287.5, "cash_m": 3739.5, "curr_liab_m": 2494.4, "def_rev_m": 1097.9
            },
            {
                "period_end": "2015-11-27", "fy": "FY15", "accn": "ADBE-10K-2015", "filed": "2016-01-19",
                "revenue_m": 4795.5, "op_income_m": 903.1, "net_income_m": 629.6,
                "ocf_m": 1469.5, "cash_m": 3988.1, "curr_liab_m": 2213.6, "def_rev_m": 1434.2
            },
            {
                "period_end": "2016-12-02", "fy": "FY16", "accn": "ADBE-10K-2016", "filed": "2017-01-20",
                "revenue_m": 5854.4, "op_income_m": 1493.6, "net_income_m": 1168.8,
                "ocf_m": 2199.7, "cash_m": 4761.3, "curr_liab_m": 2811.6, "def_rev_m": 1945.6
            },
        ]
    },
    {
        "id": "ADBE", "cik": "0000796343", "ticker": "ADBE", "name": "Adobe Inc. (最新 10-K)",
        "category": "純訂閱成熟期", "pricing_mode": "pure_sub", "necessity_score": 8.9,
        "note_context": "Creative Cloud 純訂閱成熟期，高毛利經常性現金流極穩；近年因退訂罰金爭議與價格調漲面臨輿論與 FTC 監管審查。"
    },
    {
        "id": "MSFT", "cik": "0000789019", "ticker": "MSFT", "name": "Microsoft Corp. (B2B/B2C 雙實驗)",
        "category": "雲端＋辦公雙軌", "pricing_mode": "dual_track", "necessity_score": 8.6,
        "note_context": "B2B 企業訂閱與 Azure 憑剛需漲價暢行；但 B2C 個人版 Microsoft 365 強綁 Copilot 調漲卻在 2025/10 遭澳洲 ACCC 起訴誤導消費者並於 2025/11 致歉退讓。"
    },
    {
        "id": "ADSK", "cik": "0000769397", "ticker": "ADSK", "name": "Autodesk, Inc. (工程製圖 SaaS)",
        "category": "B2B 工業純訂閱", "pricing_mode": "pure_sub", "necessity_score": 8.7,
        "note_context": "建築與工程 CAD 標準，當年仿效 Adobe 停賣永久授權全面轉訂閱，同樣歷經 2–3 年帳面虧損與負營業現金流陣痛，靠工程高切換成本度過轉型谷底。"
    },
    {
        "id": "EA", "cik": "0000712515", "ticker": "EA", "name": "Electronic Arts Inc. (買斷＋DLC/課金)",
        "category": "買斷＋DLC＋輕訂閱", "pricing_mode": "b2p_dlc", "necessity_score": 4.2,
        "note_context": "典型遊戲軟體大廠，保留買斷與免費/課金擴充包守住 19% 買斷主市場（資策會 MIC 2024 冠軍），未強制單押 100% 純訂閱。"
    },
    {
        "id": "TTWO", "cik": "0000946581", "ticker": "TTWO", "name": "Take-Two Interactive (買斷大作週期)",
        "category": "3A 純買斷高波動", "pricing_mode": "b2p_dlc", "necessity_score": 4.0,
        "note_context": "高度依賴 GTA／RDR 等買斷大作上市時間點，大作空窗期營業利益與現金流劇烈震盪，展現純買斷「上市一次定生死 (Payback 風險)」的財務代價。"
    },
    {
        "id": "U", "cik": "0001810806", "ticker": "U", "name": "Unity Software Inc. (漲價反彈慘案)",
        "category": "開發引擎訂閱・信任反撲", "pricing_mode": "pure_sub", "necessity_score": 6.4,
        "note_context": "2023 年強推 Runtime Fee 按安裝次數收費引發開發者集體抵制，執行長下台撤回方案；顯示不具絕對壟斷權與現金緩衝時硬推強制收費會遭嚴重反噬。"
    },
    {
        "id": "CRM", "cik": "0001108524", "ticker": "CRM", "name": "Salesforce, Inc. (B2B SaaS 原生)",
        "category": "企業級純訂閱", "pricing_mode": "pure_sub", "necessity_score": 8.2,
        "note_context": "原生 B2B CRM 訂閱模式，沒有買斷轉型包袱，但高度依賴高銷售費用（S&M / CAC）維持 ARR 成長，近年大幅轉向控費保營業利益率。"
    },
    {
        "id": "DBX", "cik": "0001467623", "ticker": "DBX", "name": "Dropbox, Inc. (遭遇訂閱疲勞)",
        "category": "消費/輕商訂閱飽和", "pricing_mode": "pure_sub", "necessity_score": 4.6,
        "note_context": "面臨 Google Drive 與 OneDrive 替代競爭，產品差異化下降後付費增速放緩，呈現高獲客成本與平台疲勞下的營收平台期。"
    },
    {
        "id": "ZM", "cik": "0001585521", "ticker": "ZM", "name": "Zoom Communications (高現金緩衝)",
        "category": "工具訂閱・囤現金案例", "pricing_mode": "pure_sub", "necessity_score": 5.8,
        "note_context": "疫情紅利後成長放緩，但帳上持有超額現金儲備，展現高現金緩衝能力讓公司有本錢抗衡同業微軟 Teams 競爭。"
    },
]


def main():
    print("Fetching SEC company_tickers.json ...")
    raw_tickers = fetch_json("https://www.sec.gov/files/company_tickers.json")
    tickers_map = {}
    for _, item in raw_tickers.items():
        tk = str(item.get("ticker", "")).upper().strip()
        if tk:
            tickers_map[tk] = {
                "cik": f"{int(item['cik_str']):010d}",
                "title": item.get("title", tk),
            }
    with open(os.path.join(DATA_DIR, "tickers_map.json"), "w", encoding="utf-8") as f:
        json.dump(tickers_map, f, ensure_ascii=False)
    print(f"Saved {len(tickers_map)} US ticker mappings.")

    cache = {}
    for meta in PRESET_META:
        pid = meta["id"]
        entry = dict(meta)
        if "cik" in meta:
            cik = meta["cik"]
            url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
            print(f"Fetching SEC XBRL for {pid} (CIK {cik}) ...")
            cf = fetch_json(url, timeout=20)
            rows = extract_annual_series(cf, max_years=7)
            entry["entity_name"] = cf.get("entityName", meta["name"])
            entry["source_type"] = "official_sec_xbrl"
            entry["source_label"] = f"SEC EDGAR XBRL CompanyFacts (CIK {cik})"
            entry["source_url"] = f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={cik}&type=10-K"
            entry["currency"] = "USD"
            entry["unit_label"] = "百萬美元 (USD M)"
            entry["rows"] = rows
            print(f"  -> Extracted {len(rows)} annual 10-K rows: {[r['fy'] for r in rows]}")
            if rows:
                print(f"     Latest {rows[-1]}")
            time.sleep(0.25)
        cache[pid] = entry

    with open(os.path.join(DATA_DIR, "sec_cache.json"), "w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False, indent=2)
    print("Saved sec_cache.json with", len(cache), "benchmarks.")


if __name__ == "__main__":
    main()
