# Third-Party Components & License Notices

SHNU-CampusRun (`wmpf-campus-run/`) embeds and builds upon the following open-source projects and runtime components. Original license texts (`UPSTREAM_WMPF_LICENSE`, `UPSTREAM_WMPF_NOTICE`, and root `LICENSE`) must be retained in source and binary redistributions.

## 1. Upstream Runtime Host & Login Architecture

| Project | Author / Link | Usage in SHNU-CampusRun | License |
| --- | --- | --- | --- |
| **WMPFWorkbench-go** | Huo ([yiyihuohuo/WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go)) | Subtracted in-process WMPF host lifecycle, login account store, two-hop launch, CDP bridge (`wmpf-campus-run/internal/*`), and native helper `wmpfhost_integrated.exe` | Apache-2.0 |
| **wx-dump** | Huo ([yiyihuohuo/wx-dump](https://github.com/yiyihuohuo/wx-dump), forked from `RYF5584/wxapkg-dump`) | Local QR authentication sidecar (`wxapkg-dump.exe serve`), embedded at release build time and extracted to `data/bin/versions/<hash>/` on launch | MIT |

## 2. Go Direct Dependencies (`wmpf-campus-run/go.mod`)

| Module | Purpose | License |
| --- | --- | --- |
| `github.com/wailsapp/wails/v2` | Windows WebView2 desktop shell & Go↔JS bindings | MIT |
| `github.com/gorilla/websocket` | Local CDP bridge WebSocket server/client | BSD-3-Clause |
| `golang.org/x/sys` | Windows Win32 API bindings | BSD-3-Clause |

Transitive Go dependencies are recorded in `wmpf-campus-run/go.sum`.

## 3. Native Helpers & Runtime Components (Excluded from Git)

Large binary helpers and proprietary runtime files are **not committed to this Git repository**; they are supplied only when building/packaging a local Windows distribution:

| Component | Source / Version | License & Redistribution Notes |
| --- | --- | --- |
| `wmpf-observer.exe` (links **Frida core / Gum 17.2.17**) | Built from `WMPFWorkbench-go` `native/worker` | **LGPL-2.1-or-later** (Frida statically linked). Binary redistribution triggers LGPL-2.1 obligations (corresponding source & relinking instructions are maintained upstream in `WMPFWorkbench-go` `docs/FRIDA_RELINK.md`). |
| `wxapkg-dump.exe` | [yiyihuohuo/wx-dump](https://github.com/yiyihuohuo/wx-dump) | **MIT** — retain copyright & license notice. |
| `wmpfhost_integrated.exe` | [yiyihuohuo/WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go) `hostcpp/` | **Apache-2.0** — retain `LICENSE` & `NOTICE`. |
| **WMPF Runtime `5.10.7300.414`** (`WeChatAppEx.exe`, `flue.dll`, etc.) | Tencent AppMarket PC (`WmpfRuntime\5.10.7300.414\`), SHA-256 verified by `internal/hostruntime/runtime_manifest.go` | Proprietary software of Tencent; **not included in this Git repository**. Users provide it locally in compliance with applicable terms. |
| **Microsoft Edge WebView2 Runtime** | Windows system component | Microsoft distribution terms; not bundled. |
