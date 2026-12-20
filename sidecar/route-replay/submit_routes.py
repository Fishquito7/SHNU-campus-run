#!/usr/bin/env python3
"""Submit generated route groups through the live SHNU-CampusRun mini-program.

Safety properties for this side-feature:
* Dry-run is the default; a network write happens only with --submit.
* Each selected group is sent exactly once by this process.
* An ambiguous transport timeout is never retried automatically.
* Evidence written to disk contains counters and route metadata, never userId,
  runningRecordId, login tickets, or other account credentials.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

try:
    import websocket
except ImportError:  # pragma: no cover - friendly CLI message
    websocket = None  # type: ignore[assignment]

DEFAULT_WS_URL = "ws://127.0.0.1:62000/browser"
DEFAULT_OUTPUT_ROOT = Path(__file__).resolve().parent / "out"
BASE_URL = "https://cpapp.1lesson.cn"
ROUTE_MIN_POINTS = 450
ROUTE_MAX_POINTS = 650


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds")


def evaluate(ws: Any, expression: str, request_id: int, timeout: float = 45.0) -> Any:
    ws.settimeout(timeout)
    ws.send(
        json.dumps(
            {
                "id": request_id,
                "method": "Runtime.evaluate",
                "params": {
                    "expression": expression,
                    "returnByValue": True,
                    "awaitPromise": True,
                },
            },
            ensure_ascii=False,
        )
    )
    while True:
        message = json.loads(ws.recv())
        if message.get("id") != request_id:
            continue
        if "error" in message:
            raise RuntimeError(json.dumps(message["error"], ensure_ascii=False))
        result = message["result"]
        if "exceptionDetails" in result:
            raise RuntimeError(json.dumps(result["exceptionDetails"], ensure_ascii=False))
        return result["result"].get("value")


# All account identifiers stay inside the browser-side expression. The returned
# object and everything subsequently persisted contain aggregate data only.
READ_STATE_JS = r"""
(async function () {
  var aw = document.querySelector('iframe[name="appContext"]').contentWindow;
  if (!aw) return {error: 'appContext unavailable'};
  function call(method, url, data) {
    return new Promise(function (resolve) {
      aw.wx.request({
        url: 'https://cpapp.1lesson.cn/' + url,
        method: method,
        data: data,
        header: {'Content-type': 'application/x-www-form-urlencoded'},
        success: function (r) { resolve({http: r.statusCode, body: r.data}); },
        fail: function (e) { resolve({fail: String(e && e.errMsg || e)}); }
      });
    });
  }
  var id = aw.wx.getStorageSync('id');
  var recordId = aw.wx.getStorageSync('recordId');
  var count = await call('POST', 'api/student/selectStudentRunningRecord', {userId: id, projectId: '1'});
  var list = await call('POST', 'api/student/selectProjectAllRunningRecord', {
    userId: id, projectId: '1', nowPage: 1, pageSize: 100
  });
  var rows = (list.body && list.body.data && list.body.data.list) || [];
  var successful = rows.filter(function (x) { return x.kinestate === 2 && Number(x.mileage) > 0; });
  var failed = rows.filter(function (x) { return x.kinestate === 3; });
  var first = rows[0] || null;
  return {
    at: new Date().toISOString(),
    local: {hasUserId: !!id, hasRecordId: !!recordId},
    runCount: {
      http: count.http,
      status: count.body && count.body.status,
      data: count.body && count.body.data
    },
    history: {
      http: list.http,
      status: list.body && list.body.status,
      totalRows: rows.length,
      successfulRows: successful.length,
      failedRows: failed.length,
      newest: first ? {
        createDate: first.createDate, startTime: first.startTime, endTime: first.endTime,
        mileage: first.mileage, totalTime: first.totalTime,
        kinestate: first.kinestate, dateState: first.dateState
      } : null
    }
  };
})()
"""


SUBMIT_TEMPLATE = r"""
(async function () {
  var aw = document.querySelector('iframe[name="appContext"]').contentWindow;
  if (!aw) return {sent: false, error: 'appContext unavailable'};
  var id = aw.wx.getStorageSync('id');
  var rid = aw.wx.getStorageSync('recordId');
  if (!id || !rid) return {sent: false, error: 'missing id or recordId in mini-program storage'};
  var payload = {
    userId: id,
    runningRecordId: rid,
    mileage: __MILEAGE__,
    speedAllocation: __SPEED_ALLOCATION__,
    totalTime: __TOTAL_TIME__,
    data: __POINTS__
  };
  var raw = JSON.stringify(payload);
  return await new Promise(function (resolve) {
    var started = new Date().toISOString();
    try {
      aw.wx.request({
        url: 'https://cpapp.1lesson.cn/api/route/insertFinishRunning',
        method: 'POST',
        data: raw,
        header: {'content-type': 'application/json;charset=UTF-8'},
        success: function (r) {
          resolve({sent: true, started: started, ended: new Date().toISOString(),
            statusCode: r.statusCode, response: r.data,
            payloadChars: raw.length, pointCount: payload.data.length});
        },
        fail: function (e) {
          resolve({sent: true, started: started, ended: new Date().toISOString(),
            transportFail: e, payloadChars: raw.length, pointCount: payload.data.length});
        }
      });
    } catch (e) {
      resolve({sent: false, started: started, error: String(e)});
    }
  });
})()
"""


READ_STORED_PATH_JS = r"""
(async function () {
  var aw = document.querySelector('iframe[name="appContext"]').contentWindow;
  if (!aw) return {error: 'appContext unavailable'};
  var rid = aw.wx.getStorageSync('recordId');
  if (!rid) return {error: 'missing recordId'};
  return await new Promise(function (resolve) {
    aw.wx.request({
      url: 'https://cpapp.1lesson.cn/api/route/selectRunningPath',
      method: 'GET',
      data: {runningRecordId: rid},
      header: {'Content-type': 'application/x-www-form-urlencoded'},
      success: function (r) { resolve({statusCode: r.statusCode, body: r.data}); },
      fail: function (e) { resolve({fail: String(e && e.errMsg || e)}) }
    });
  });
})()
"""


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Submit generated route groups through the live mini-program (dry-run by default)."
    )
    parser.add_argument("--groups", required=True, help="groups.json produced by generate_routes.js")
    parser.add_argument("--url", default=DEFAULT_WS_URL, help=f"local CDP WebSocket URL (default: {DEFAULT_WS_URL})")
    parser.add_argument("--submit", action="store_true", help="actually POST; without this flag only validate and print the plan")
    parser.add_argument("--limit", type=int, default=None, help="submit only the first N groups (default: all)")
    parser.add_argument("--start-at", type=int, default=1, help="1-based first group to submit (default: 1)")
    parser.add_argument("--mileage", type=float, default=3.3, help="mileage field per accepted request (default: 3.3)")
    parser.add_argument("--speed-allocation", type=int, default=0, help="speedAllocation field (default: 0)")
    parser.add_argument("--total-time", type=int, default=19, help="totalTime field (default: 19)")
    parser.add_argument("--interval", type=float, default=0.8, help="seconds between accepted requests (default: 0.8)")
    parser.add_argument("--output", default=None, help="evidence directory (default: sidecar/route-replay/out/submissions-<UTC timestamp>)")
    return parser.parse_args(argv)


def load_groups(path: Path, start_at: int, limit: int | None) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    manifest = json.loads(path.read_text(encoding="utf-8"))
    groups = manifest.get("groups")
    if not isinstance(groups, list) or not groups:
        raise ValueError("groups file has no groups")
    if start_at < 1 or start_at > len(groups):
        raise ValueError(f"--start-at must be in 1..{len(groups)}")
    selected = groups[start_at - 1 :]
    if limit is not None:
        if limit < 1:
            raise ValueError("--limit must be at least 1")
        selected = selected[:limit]
    for position, group in enumerate(selected, start=start_at):
        points = group.get("points")
        if not isinstance(points, list) or not (ROUTE_MIN_POINTS <= len(points) <= ROUTE_MAX_POINTS):
            raise ValueError(f"group {position}: unexpected point count")
        if len(points) != group.get("pointCount"):
            raise ValueError(f"group {position}: pointCount does not match points length")
        for point in points:
            lat, lon = point.get("latitude"), point.get("longitude")
            if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
                raise ValueError(f"group {position}: non-numeric coordinate")
            if not (math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError(f"group {position}: invalid coordinate")
    return manifest, selected


def print_plan(selected: list[dict[str, Any]], args: argparse.Namespace) -> None:
    print("DRY RUN — no CDP connection and no network write. Add --submit to send.")
    for group in selected:
        summary = group.get("summary", {})
        print(
            f"  group {group.get('index')}: seed={group.get('seed')} points={group.get('pointCount')} "
            f"totalKm={summary.get('totalKm')} appCountedKm={summary.get('appCountedKm')} "
            f"maxStep={summary.get('maxStepMeters')} dropped={summary.get('appDroppedOver7m')}"
        )
    print(
        f"plan: {len(selected)} POST request(s) when --submit is present; "
        f"mileage={args.mileage} speedAllocation={args.speed_allocation} totalTime={args.total_time}"
    )


def make_submit_expression(group: dict[str, Any], args: argparse.Namespace) -> str:
    start = group.get("index")
    if not isinstance(start, int):
        start = 1
    expr = (
        SUBMIT_TEMPLATE.replace("__MILEAGE__", json.dumps(args.mileage))
        .replace("__SPEED_ALLOCATION__", json.dumps(args.speed_allocation))
        .replace("__TOTAL_TIME__", json.dumps(args.total_time))
        .replace("__POINTS__", json.dumps(group["points"], separators=(",", ":")))
    )
    return expr


def compare_stored_path(stored: list[dict[str, Any]], groups: list[dict[str, Any]]) -> list[dict[str, Any]]:
    comparisons = []
    for group in groups:
        expected = group["points"]
        exact = len(stored) == len(expected) and all(
            stored[i].get("latitude") == expected[i]["latitude"]
            and stored[i].get("longitude") == expected[i]["longitude"]
            for i in range(len(expected))
        )
        comparisons.append(
            {
                "index": group.get("index"),
                "seed": group.get("seed"),
                "generatedPointCount": len(expected),
                "storedPointCount": len(stored),
                "exact": exact,
            }
        )
    return comparisons


def run_submission(
    ws: Any,
    selected: list[dict[str, Any]],
    all_groups: list[dict[str, Any]],
    args: argparse.Namespace,
    out_dir: Path,
) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    request_id = 1

    def next_id() -> int:
        nonlocal request_id
        value = request_id
        request_id += 1
        return value

    baseline = evaluate(ws, READ_STATE_JS, next_id())
    (out_dir / "baseline.json").write_text(json.dumps(baseline, ensure_ascii=False, indent=2), encoding="utf-8")
    before = (baseline.get("runCount", {}).get("data") or {})
    print(f"baseline at {baseline.get('at')}: {json.dumps(before, ensure_ascii=False)}, historyRows={baseline.get('history', {}).get('totalRows')}")

    results: list[dict[str, Any]] = []
    for position, group in enumerate(selected, start=1):
        (out_dir / "progress.json").write_text(
            json.dumps({"state": "sending", "position": position, "total": len(selected), "seed": group.get("seed"), "at": utc_now()}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        result = evaluate(ws, make_submit_expression(group, args), next_id())
        result.update({"index": group.get("index"), "seed": group.get("seed"), "recordedAt": utc_now()})
        results.append(result)
        (out_dir / "results.partial.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        response = result.get("response") if isinstance(result.get("response"), dict) else {}
        ok = result.get("sent") is True and not result.get("transportFail") and result.get("statusCode") == 200 and response.get("status") == "success"
        print(
            f"submit {position}/{len(selected)} seed={group.get('seed')} points={result.get('pointCount')} "
            f"http={result.get('statusCode')} response={json.dumps(response, ensure_ascii=False)}"
        )
        if not ok:
            (out_dir / "progress.json").write_text(
                json.dumps({"state": "stopped_on_non_success", "stoppedAt": position, "total": len(selected), "at": utc_now()}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            print(f"STOPPED at group {group.get('index')}: non-success or ambiguous write; no automatic retry.", file=sys.stderr)
            return 2
        # Read-only confirmation after each accepted request.
        state = evaluate(ws, READ_STATE_JS, next_id())
        result["countersAfter"] = (state.get("runCount", {}).get("data") or {})
        result["historyRowsAfter"] = state.get("history", {}).get("totalRows")
        (out_dir / "results.partial.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"  countersAfter={json.dumps(result['countersAfter'], ensure_ascii=False)} historyRows={result['historyRowsAfter']}")
        if position < len(selected) and args.interval > 0:
            time.sleep(args.interval)

    time.sleep(1.5)
    after = evaluate(ws, READ_STATE_JS, next_id())
    (out_dir / "after.json").write_text(json.dumps(after, ensure_ascii=False, indent=2), encoding="utf-8")
    after_count = after.get("runCount", {}).get("data") or {}
    delta = after_count.get("runningAccomplishNumber", 0) - before.get("runningAccomplishNumber", 0)
    print(f"final at {after.get('at')}: {json.dumps(after_count, ensure_ascii=False)}, historyRows={after.get('history', {}).get('totalRows')}, delta={delta}")

    path_response = evaluate(ws, READ_STORED_PATH_JS, next_id())
    stored_data = (path_response.get("body") or {}).get("data") if isinstance(path_response.get("body"), dict) else {}
    stored_data = stored_data if isinstance(stored_data, dict) else {}
    stored_tests = stored_data.get("tests") if isinstance(stored_data.get("tests"), list) else []
    comparisons = compare_stored_path(stored_tests, all_groups)
    summary = {
        "schemaVersion": 1,
        "generatedBy": "sidecar/route-replay/submit_routes.py",
        "selectedGroupCount": len(selected),
        "baselineAt": baseline.get("at"),
        "finalAt": after.get("at"),
        "baseline": baseline,
        "final": after,
        "delta": delta,
        "results": results,
        "storedPath": {
            "status": (path_response.get("body") or {}).get("status"),
            "mileage": stored_data.get("mileage"),
            "speedAllocation": stored_data.get("speedAllocation"),
            "totalTime": stored_data.get("totalTime"),
            "pointCount": len(stored_tests),
            "comparison": comparisons,
        },
    }
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"storedPath: {json.dumps(summary['storedPath'], ensure_ascii=False)}")
    complete = delta == len(selected)
    (out_dir / "progress.json").write_text(
        json.dumps({"state": "completed" if complete else "completed_with_count_mismatch", "submitted": len(results), "expectedDelta": len(selected), "actualDelta": delta, "at": utc_now()}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return 0 if complete else 3


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.interval < 0:
        print("error: --interval must be non-negative", file=sys.stderr)
        return 2
    try:
        manifest, selected = load_groups(Path(args.groups).expanduser().resolve(), args.start_at, args.limit)
    except Exception as err:
        print(f"error: {err}", file=sys.stderr)
        return 2

    if not args.submit:
        print_plan(selected, args)
        return 0

    if websocket is None:
        print("error: missing Python package; run: python -m pip install -r sidecar/route-replay/requirements.txt", file=sys.stderr)
        return 2
    all_groups = manifest["groups"]
    if args.output:
        out_dir = Path(args.output).expanduser().resolve()
    else:
        out_dir = DEFAULT_OUTPUT_ROOT / ("submissions-" + dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ"))
    print(f"connecting to local CDP: {args.url}")
    try:
        ws = websocket.create_connection(args.url, timeout=15, suppress_origin=True)
    except Exception as err:
        print(f"error: cannot connect to the live mini-program: {err}", file=sys.stderr)
        return 2
    try:
        return run_submission(ws, selected, all_groups, args, out_dir)
    except Exception as err:
        # Deliberately no retry: the request may have reached the server. The
        # evidence directory retains progress.json and any partial results.
        print(f"error: {err}; stopped without retry; inspect {out_dir}", file=sys.stderr)
        return 1
    finally:
        ws.close()


if __name__ == "__main__":
    raise SystemExit(main())
