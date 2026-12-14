#!/usr/bin/env python3
"""Archive the public/basic Tankers International VLCC fixture feed."""
from __future__ import annotations

import datetime as dt
import json
import os
from pathlib import Path
import sys
import tempfile

import requests

ROOT = Path(__file__).resolve().parent.parent
API = "https://fixturesappfunctionsproduction.azurewebsites.net/api/v1/fixtures"
APP = "https://app.tankersinternational.com/"
FIELDS = {
    "Id": "id", "FixtureId": "fixture_id", "Vessel": "vessel",
    "VesselAge": "vessel_age", "VesselCategory": "vessel_category",
    "Status": "status", "Operator": "operator", "Charterer": "charterer",
    "ReportedTime": "reported_time", "PublicationTimestamp": "publication_timestamp",
    "Trade": "trade", "LoadArea": "load_area", "SubLoadArea": "sub_load_area",
    "SubDischargeArea": "sub_discharge_area", "Rate": "rate", "RateType": "rate_type",
    "EquivalentWSRate": "equivalent_ws_rate", "RateDetail": "rate_detail",
    "ActualTCEPerDay": "actual_tce_per_day", "ActTcPerDayIncIdle": "tce_per_day_inc_idle",
    "RvTcPerDayExIdle": "tce_per_day_ex_idle", "TotalDays": "total_days",
    "RVDays": "rv_days", "IdleDays": "idle_days", "CargoSize": "cargo_size",
    "LCDates": "laycan_dates", "ComingFrom": "coming_from", "OpenDate": "open_date",
    "RateIsEstimated": "rate_is_estimated", "TradeIsEstimated": "trade_is_estimated",
    "ChartererIsEstimated": "charterer_is_estimated", "VesselIsEstimated": "vessel_is_estimated",
    "LayCanIsEstimated": "laycan_is_estimated",
}
COMPARE = (
    "status", "charterer", "operator", "load_area", "sub_load_area",
    "sub_discharge_area", "rate", "rate_type", "equivalent_ws_rate",
    "actual_tce_per_day", "tce_per_day_inc_idle", "total_days", "cargo_size",
)


def fixture_date(record: dict) -> dt.date | None:
    # ReportedTime is the fixture's market timestamp. PublicationTimestamp can
    # refresh later than the deal (e.g. a Dec 11 fixture republished on Dec 14).
    raw = record.get("ReportedTime")
    if isinstance(raw, str):
        for fmt in ("%d %b %Y %H:%M", "%d %b %Y"):
            try:
                return dt.datetime.strptime(raw, fmt).date()
            except ValueError:
                pass
    raw = record.get("PublicationTimestamp")
    if not isinstance(raw, str) or len(raw) < 10:
        return None
    try:
        return dt.date.fromisoformat(raw[:10])
    except ValueError:
        return None


def project(record: dict) -> dict:
    return {dest: record.get(src) for src, dest in FIELDS.items()}


def select_records(records: list[dict], today: dt.date) -> list[dict]:
    """Keep recent fixtures plus still-open subjects, not the full 4-month feed."""
    kept = []
    for source in records:
        published = fixture_date(source)
        if published is None:
            continue
        age = (today - published).days
        if age < -1:  # allow minor upstream timezone skew; reject future-dated rows
            continue
        if age <= 30 or (source.get("Status") == "On Subs" and age <= 90):
            row = project(source)
            if row["id"] and row["vessel"] and row["status"]:
                kept.append(row)
    kept.sort(key=lambda x: (x.get("publication_timestamp") or "", str(x.get("id"))), reverse=True)
    return kept


def diff_records(current: list[dict], previous: list[dict] | None) -> dict:
    if previous is None:
        return {"baseline_available": False, "new": [], "updated": [], "status_changes": []}
    old = {str(x.get("id")): x for x in previous}
    new_ids, updated, status_changes = [], [], []
    for row in current:
        key = str(row["id"])
        before = old.get(key)
        if before is None:
            new_ids.append(key)
            continue
        changes = {k: {"from": before.get(k), "to": row.get(k)} for k in COMPARE
                   if before.get(k) != row.get(k)}
        if changes:
            updated.append({"id": key, "vessel": row.get("vessel"), "changes": changes})
        if before.get("status") != row.get("status"):
            status_changes.append({"id": key, "vessel": row.get("vessel"),
                                   "from": before.get("status"), "to": row.get("status")})
    return {"baseline_available": True, "new": new_ids, "updated": updated,
            "status_changes": status_changes}


def previous_snapshot(out_dir: Path, date: str) -> tuple[Path | None, dict | None]:
    candidates = sorted(p for p in out_dir.glob("????-??-??.json") if p.stem <= date)
    if not candidates:
        return None, None
    p = candidates[-1]
    try:
        return p, json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        raise RuntimeError(f"先前快照损坏，停止覆盖：{p.name}")


def fetch_feed() -> dict:
    proxy = os.environ.get("TI_HTTP_PROXY", "http://127.0.0.1:2080")
    proxies = {"http": proxy, "https": proxy} if proxy else None
    response = requests.get(API, headers={
        "Origin": "https://app.tankersinternational.com",
        "Referer": APP,
        "User-Agent": "OpenCode-TI-Fixture-Tracker/1.0",
        "Accept": "application/json",
        "Cache-Control": "no-cache",
    }, proxies=proxies, timeout=(12, 30))
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict) or not isinstance(data.get("Results"), list):
        raise RuntimeError("TI API 响应结构变化，未保存")
    if not data["Results"]:
        raise RuntimeError("TI API 返回 0 笔，未将其误记为无成交")
    if data.get("HasMoreResults"):
        raise RuntimeError("TI API 返回分页未完成；本版不宣称已覆盖完整列表")
    for row in data["Results"]:
        if not isinstance(row, dict) or not row.get("Id") or not row.get("Status"):
            raise RuntimeError("TI API 某行缺少记录ID/状态，未保存不完整快照")
    return data


def run(date: str) -> dict:
    today = dt.date.fromisoformat(date)
    out_dir = ROOT / "data/shipping/ti"
    out_dir.mkdir(parents=True, exist_ok=True)
    file = out_dir / f"{date}.json"
    same_day = json.loads(file.read_text(encoding="utf-8")) if file.exists() else None
    if same_day and same_day.get("date") != date:
        raise RuntimeError("同日快照日期冲突，保留旧文件")
    base_path, base = previous_snapshot(out_dir, date)
    # On a second run, compare with the prior run today; otherwise compare to
    # the latest previous Beijing-day snapshot.
    if same_day:
        base_path, base = file, same_day

    data = fetch_feed()
    records = select_records(data["Results"], today)
    if not records:
        raise RuntimeError("保留窗口内 0 笔记录，未保存快照")
    delta = diff_records(records, (base or {}).get("records") if base else None)
    checked = dt.datetime.now(dt.timezone.utc).astimezone(
        dt.timezone(dt.timedelta(hours=8))).isoformat(timespec="seconds")
    counts = {status: sum(1 for x in records if x["status"] == status)
              for status in ("On Subs", "Fixed", "Failed")}
    run_info = {
        "checked_at_bj": checked,
        "api_count": data.get("Count", len(data["Results"])),
        "api_has_more": bool(data.get("HasMoreResults")),
        "retained_count": len(records),
        "status_counts": counts,
        "latest_publication_timestamp": max(
            (x.get("publication_timestamp") or "" for x in records), default=None),
        "comparison_file": base_path.name if base_path else None,
        "delta": delta,
    }
    runs = list((same_day or {}).get("runs", [])) + [run_info]
    result = {
        "date": date,
        "source": "Tankers International VLCC Fixture App — public/basic feed",
        "app_url": APP,
        "api_url": API,
        "access_note": "Unauthenticated basic feed; official TI says basic data is delayed. Only fields returned by the public app are archived; this is not a complete broker feed.",
        "retention": "All reported fixtures in the last 30 days, plus On Subs in the last 90 days; no deletion/failed/hidden record is inferred from absence.",
        "record_count": len(records),
        "status_counts": counts,
        "runs": runs[-12:],
        "records": records,
    }
    fd, tmp = tempfile.mkstemp(prefix=file.name + ".", suffix=".tmp", dir=out_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp, file)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    delta = run_info["delta"]
    summary = {"file": str(file.relative_to(ROOT)), "checked_at_bj": checked,
               "api_count": run_info["api_count"], "retained_count": len(records),
               "status_counts": counts, "baseline_available": delta["baseline_available"],
               "new": len(delta["new"]), "updated": len(delta["updated"]),
               "status_changes": delta["status_changes"]}
    print(json.dumps(summary, ensure_ascii=False))
    return result


if __name__ == "__main__":
    date_arg = sys.argv[1] if len(sys.argv) > 1 else dt.datetime.now(
        dt.timezone(dt.timedelta(hours=8))).date().isoformat()
    try:
        dt.date.fromisoformat(date_arg)
        run(date_arg)
    except Exception as exc:
        print(f"TI fixture fetch failed (no zero-data substitution): {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
