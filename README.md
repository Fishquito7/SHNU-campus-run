# SHNU-campus-run

上海师范大学（奉贤校区）2 km 校园跑桌面助手（Windows x64 单进程 Wails v2 + TypeScript）与零依赖本地网页路线配速编辑器。

![SHNU-CampusRun 实测运行与自动打卡效果](docs/demo-run.jpg)

## 项目简介

本项目包含两部分，可配合使用或单独使用：

1. **校园跑桌面助手（`wmpf-campus-run/`）**：单可执行文件 `SHNU-CampusRun.exe`，内置裁切版 WMPF 运行时宿主与扫码授权服务，脱离 PC 微信独立拉起「体锻打卡」小程序，全自动完成 2.05 km 真人配速回放、4 点打卡与达标提交，无需安装 Node.js 或 Python。
2. **本地网页路线与配速编辑器（`route-editor/` & `routes/`）**：纯静态网页工具，浏览器直接打开即可编辑路线、切换底图、生成不同随机种子的真人跑步轨迹并导出 GPX 1.1 / JSON。

## 核心特性

### 校园跑桌面助手（`SHNU-CampusRun`）

- **单进程零外部依赖**：基于 Go + Wails v2 与纯 TypeScript（Vite）前端构建，进程内集成 WMPF 登录服务、二跳拉起与本地 CDP 调试桥，不依赖 Node.js，不再拉起隐藏的外部控制台或额外代理进程。
- **新号登录页零侵入保护**：底层彻底移除启动期 `WeixinJSBridge` 抓包 Hook（`runtimeManager.OnSetup = nil`），前端在进入跑步链路前只读检查当前小程序页面路由，停留在 `pages/login/index` 学号登录页时不注入任何脚本，确保新号输入学号密码可正常登录。
- **纯绿色便携与多微信账号管理**：支持微信扫码登录、保活刷新、多账号切换与删除；所有微信凭据（`data\desktop\remote\`）、运行库数据与 WebView2 缓存（`data\webview2\`）均严格保存在程序目录 `data\` 内，绝不往程序目录外写凭据或扫描 `%APPDATA%` / `%LOCALAPPDATA%`，不上传任何服务器，删掉文件夹即可彻底卸载。
- **全自动回放与打卡闭环**：
  - 进跑步页自动点击开始（`startRun`）；
  - 靠近 4 个打卡点自动触发经过打卡（`pauseRun`），支持实时点位核对；
  - 里程与打卡双达标后自动触发结束提交（`stopRun`）；
  - 面板实时展示有效里程、瞬时速度、耗时/点数、4 点打卡进度与 WMPF / 回放日志终端。
- **随机种子轨迹演算**：内置奉贤 2 km 基准骨架，支持一键「换新随机种子」保持 4 个实测打卡点精确坐标不变，每次生成细节不同的速度微波动、GPS 横向微漂与南操多圈自动分道。

### 网页路线配速编辑器（`route-editor/`）

![上海师范大学奉贤校区 2 km 路线与瞬时速度曲线预览](routes/acceptance_preview.png)

- **零后端本地运行**：直接用浏览器打开 [`route-editor/index.html`](route-editor/index.html) 即可使用。
- **多底图高精度坐标换算**：内置 Esri 卫星图（WGS-84）、腾讯矢量图（GCJ-02）、高德街道图（GCJ-02）与 OpenStreetMap（WGS-84），WGS-84 ↔ GCJ-02 迭代双向转换误差 `< 0.001 m`。
- **真人跑步运动学模拟**：起步 75 m 热身加速、终点前 22 m 收步减速、弯道（`>= 28°`）与打卡点前后自然减速、打卡点 12 m 内横向偏移平滑归零、南操多圈分道，且严格控制 `1 s` 单步距离 `<= 7.0 m` 避免被小程序端过滤丢点。
- **双格式与双坐标系导出**：支持导出标准 **GPX 1.1** 与 **JSON**（可选 WGS-84 或 GCJ-02）。

## 目录结构

```text
SHNU-campus-run/
├── docs/
│   └── demo-run.jpg                       # 桌面助手与「体锻打卡」小程序实测运行截图
├── wmpf-campus-run/                       # Windows x64 单进程桌面助手源码（Go + Wails v2 + TypeScript）
│   ├── cmd/shnu-campus-run/               # Wails v2 入口、Win32 应用图标资源（app_icon.ico / rsrc.syso）
│   ├── internal/                          # 裁切自 WMPFWorkbench-go 的宿主生命周期、账号、二跳启动与 CDP 桥
│   ├── frontend/                          # 纯 TypeScript 控制台界面、运动学引擎、CDP 回放器与单元测试
│   ├── package-dist.ps1                   # Windows x64 完整构建、测试、隐私校验与打包脚本
│   ├── UPSTREAM_WMPF_LICENSE              # 上游 WMPFWorkbench-go Apache-2.0 许可证
│   ├── UPSTREAM_WMPF_NOTICE               # 上游归属与衍生修改说明
│   └── THIRD_PARTY_NOTICES.md             # 第三方依赖与许可清单
├── route-editor/
│   ├── index.html                         # 本地可视化路线与配速编辑器（浏览器直接打开）
│   ├── route-math.js                      # 坐标系换算、真人跑步运动学引擎、里程仿真与 GPX/JSON 编解码
│   └── shnu-preset.js                     # 上师大奉贤校区 103 个 WGS-84 基准路径点预设
├── routes/
│   ├── acceptance_preview.png             # 路线与瞬时速度曲线预览图
│   ├── shnu_fengxian_2km_gcj02.json       # 默认 2.05 km 轨迹（GCJ-02 JSON）
│   ├── shnu_fengxian_waypoints_wgs84.json # 基准路径节点（WGS-84）
│   ├── shnu_server_markers_gcj02.json     # 实测校准的服务端 4 个打卡点坐标
│   └── gpx-presets/
│       ├── shnu_fengxian_2km_wgs84.gpx    # 预设 2.05 km 轨迹（WGS-84 GPX 1.1）
│       └── shnu_fengxian_2km_gcj02.gpx    # 预设 2.05 km 轨迹（GCJ-02 GPX 1.1）
├── sidecar/route-replay/                   # 旁支实验功能：随机种子路线生成、回放提交与核对（独立于主程序构建）
├── LICENSE
└── README.md
```

## 快速上手

### 方式一：运行桌面助手（Windows x64）

1. 前往本仓库 [Releases](https://github.com/Fishquito7/SHNU-campus-run/releases) 下载最新 `SHNU-CampusRun-v<版本>-win-x64.zip`，完整解压到**纯英文、无特殊符号**的本地目录（例如 `D:\SHNU-CampusRun`，避免压缩包内直接双击或 OneDrive 同步目录）。
   > **提示**：Release 压缩包仅包含桌面助手与默认奉贤 2 km 路线，**不包含**网页路线编辑器（`route-editor/`）及 GPX 预设；如需可视化编辑路线，请直接在本仓库获取 `route-editor/`。
2. 双击运行 `SHNU-CampusRun.exe`，等待顶部 **「运行库」** 与 **「授权服务」** 状态灯变绿。
3. 在左侧 **「微信扫码登录」** 点击 **「生成二维码」**，手机微信扫码并在手机端确认授权。
4. 在右侧选择路线（默认已载入奉贤 2 km JSON，可按需点击 **「换新随机种子」** 或调整配速），点击 **「一键拉起小程序并等待登录后开跑」**：
   - 若首次登录停留在学号登录页，程序不会注入任何脚本，正常输入学号密码登录即可；
   - 进入小程序首页后程序自动挂载定位引擎，点进跑步页即可全自动跑完 2.05 km、打卡 4 点并提交。

### 方式二：使用本地网页路线编辑器 / 预设 GPX

1. 直接用现代浏览器打开 [`route-editor/index.html`](route-editor/index.html)，点击 **「载入上师大奉贤 2km 预设」**。
2. 拖动节点微调路线，或点击 **「随机」** 切换随机种子并调整目标里程、平均配速，点击 **「生成 / 刷新模拟轨迹」** 查看仿真里程与 `>7m` 丢点检查。
3. 导出为 **JSON** 放入桌面助手的 `routes\` 目录点「刷新列表」即可选用；若用于手机/模拟器系统级定位模拟，可导出或直接使用 [`routes/gpx-presets/shnu_fengxian_2km_wgs84.gpx`](routes/gpx-presets/shnu_fengxian_2km_wgs84.gpx)。

### 方式三：从源码构建与打包

本 Git 仓库仅包含源码与轻量资源，**不包含**大体积第三方二进制组件和腾讯私有 WMPF 运行库。

**前置环境（Windows x64）**：
- Go `1.23+`
- Node.js `22+` / npm
- 从上游 [WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go) 获取的 3 个本地原生 helper（`wmpfhost_integrated.exe`、`wxapkg-dump.exe`、`wmpf-observer.exe`）
- 本机自备并经 SHA-256 校验的 WMPF Runtime `5.10.7300.414`

**运行单元测试（无需二进制 helper）**：

```powershell
# TypeScript 前端与 CDP 逻辑测试（含登录页零注入守卫测试）
cd wmpf-campus-run\frontend
npm install
npm test

# Go 后端单元测试
cd ..
go test ./internal/app ./internal/bundle ./internal/config ./internal/cdp ./internal/bridge ./internal/core
```

**一键构建并生成独立压缩包**：

```powershell
powershell -ExecutionPolicy Bypass -File wmpf-campus-run\package-dist.ps1 `
  -HelpersDir "D:\path\to\wmpf-helpers" `
  -RuntimeDir "D:\path\to\WmpfRuntime\5.10.7300.414"
```

构建产物将输出到 `dist\SHNU-CampusRun\` 与 `dist\SHNU-CampusRun-v<版本>-win-x64.zip`。

## 预设轨迹参数（Seed: `20261201`）

| 指标 | 数值 |
| --- | --- |
| 采样点数 / 间隔 | `523` 点 / `1 s` |
| 预计总耗时 | `08:42`（`522 s`） |
| 实际路径里程 | `2.0489 km` |
| 仿真有效里程（GCJ-02） | `2.0473 km` |
| 平均配速 | `4'15"/km`（第 1 km `4'24"`，第 2 km `4'04"`） |
| 瞬时速度范围 | `1.24 ~ 4.47 m/s` |
| 最大单步距离 / `>7m` 丢点数 | `4.476 m` / `0` |

### 奉贤校区 4 个服务端实测点位（区域 2）

| 点位 | 服务端名称 / ID | GCJ-02 (纬度, 经度) | WGS-84 (纬度, 经度) |
| --- | --- | --- | --- |
| 经1 | 区域2-起始点2 (`an2`) | `30.8377210, 121.5181810` | `30.8399996, 121.5138322` |
| 经2 | 区域2-经过点1-4 (`bn4`) | `30.8348830, 121.5209280` | `30.8371712, 121.5165891` |
| 经3 | 区域2-经过点2-4 (`cn4`) | `30.8358720, 121.5192610` | `30.8381548, 121.5149161` |
| 终 | 终点2 (`d2`) | `30.8353060, 121.5174980` | `30.8375840, 121.5131470` |

> 以上 4 个坐标已于 2026-12-02 开放时段实测校准（与预设路线偏差 `0.00 m`）。如学校后续调整打卡点位，可将自定义 GPX 1.1 / JSON 放入 `routes\` 目录选用，也欢迎提交 PR 更新预设。

## 旁支功能：种子路线回放提交

仓库另有独立实验目录 [`sidecar/route-replay/`](sidecar/route-replay/README.md)，与桌面主程序构建/发布解耦。它复用 `route-editor/route-math.js` 的真人运动学引擎，用指定种子生成多组奉贤 2 km GCJ-02 路线，并通过已运行的小程序调试上下文逐组提交 `insertFinishRunning`，同时保存每次响应、次数/里程变化和轨迹落库对比。

入口脚本：

```powershell
# 1) 本地生成（无网络）
node sidecar\route-replay\generate_routes.js

# 2) 查看提交计划（默认 dry-run，无网络写）
python sidecar\route-replay\submit_routes.py --groups sidecar\route-replay\out\groups.json

# 3) 确认后逐组提交（需要桌面助手与目标小程序已就绪）
python sidecar\route-replay\submit_routes.py --groups sidecar\route-replay\out\groups.json --submit
```

接口字段、脱敏输出、已实测的重复计数/覆盖路径行为与故障处理见 [`sidecar/route-replay/README.md`](sidecar/route-replay/README.md)；完整逆向记录见 [`REVERSE-NOTES.md`](sidecar/route-replay/REVERSE-NOTES.md)。

## 致谢

由衷感谢 **Huo ([@yiyihuohuo](https://github.com/yiyihuohuo))** 开源的以下优秀项目，没有这些底层基础设施就没有本项目的纯 PC 独立运行方案：

- **[WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go)**（Apache-2.0）：本项目 `wmpf-campus-run/` 的 WMPF 独立宿主生命周期管理、小程序二跳启动流程与本地 CDP 调试桥均基于该项目源码裁切改编而来，保留了核心稳定性并移除了与校园跑无关的逆向分析、动态抓包与 MCP 模块。
- **[wx-dump](https://github.com/yiyihuohuo/wx-dump)**（MIT）：为本地扫码登录与账号票据保活提供轻量 sidecar 支持。

同时感谢 [Wails v2](https://github.com/wailsapp/wails) 与 [gorilla/websocket](https://github.com/gorilla/websocket) 等开源项目。完整的上游版权与第三方组件许可清单请见 [`wmpf-campus-run/UPSTREAM_WMPF_LICENSE`](wmpf-campus-run/UPSTREAM_WMPF_LICENSE)、[`wmpf-campus-run/UPSTREAM_WMPF_NOTICE`](wmpf-campus-run/UPSTREAM_WMPF_NOTICE) 和 [`wmpf-campus-run/THIRD_PARTY_NOTICES.md`](wmpf-campus-run/THIRD_PARTY_NOTICES.md)。

## License

- 本项目原创部分（路线预设、网页编辑器、前端界面与 CDP 回放控制逻辑）采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) 协议（`LicenseRef-MITNC-1.0`，非 OSI 开源协议）。
- `wmpf-campus-run/internal/` 等裁切改编自 [WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go) 的组件继续遵循 [Apache-2.0 License](wmpf-campus-run/UPSTREAM_WMPF_LICENSE)（附 [`UPSTREAM_WMPF_NOTICE`](wmpf-campus-run/UPSTREAM_WMPF_NOTICE)）。
- 打包发行时如附带链接 Frida 的观测组件（`wmpf-observer.exe`），请同步遵守 LGPL-2.1-or-later 义务，详见 [`THIRD_PARTY_NOTICES.md`](wmpf-campus-run/THIRD_PARTY_NOTICES.md)。
