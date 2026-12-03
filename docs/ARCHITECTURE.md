# SHNU-CampusRun 技术栈与完整原理梳理

本文档记录 `SHNU-campus-run`（正式版 `v2.0.2`）的整体技术架构、上游 `WMPFWorkbench-go` 底层能力拆解、脱离 PC 微信拉起未收录小程序的完整机制，以及前端 CDP 回放与真人跑步运动学原理。

---

## 1. 整体技术栈分层

项目由两部分组成：单进程 Windows x64 桌面助手（`wmpf-campus-run/`）与零依赖离线网页路线编辑器（`route-editor/` + `routes/`）。

| 层级 | 技术与版本 | 职责 | 关键文件 |
| --- | --- | --- | --- |
| **桌面壳与窗口宿主** | Go `1.24+`、Wails v2 (`v2.10.2`)、Windows Edge WebView2、`golang.org/x/sys` | 单可执行文件窗口宿主、Go↔JS 绑定、实时日志事件流（`wmpf:log`）、Win32 PE 图标资源（`rsrc.syso`） | `wmpf-campus-run/cmd/shnu-campus-run/main.go` |
| **WMPF 编排与调试桥** | 裁切自 [WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go) (Apache-2.0)、`gorilla/websocket v1.5.3` | 内嵌组件释放、账号存储、应用宝直启/二跳流程、自产宿主生命周期管理、本地 CDP WebSocket 桥 | `wmpf-campus-run/internal/core/service.go`<br>`wmpf-campus-run/internal/hostruntime/manager.go`<br>`wmpf-campus-run/internal/bridge/server.go` |
| **内嵌原生辅助进程（3 个）** | `wxapkg-dump.exe` (MIT)<br>`wmpfhost_integrated.exe` (C++, Apache-2.0)<br>`wmpf-observer.exe` (C++ + Frida `17.2.17`, LGPL-2.1) | 分别为：本地微信扫码授权服务、替代应用宝加载 `WmpfRuntime` 的极简 C++ 外壳、启动期撬开并接出小程序调试口的 Frida 观测器 | `wmpf-campus-run/internal/bundle/bundle.go` |
| **前端控制台与回放引擎** | 原生 TypeScript `5.8` + Vite `6.2`（无框架，产物 ~82 KB JS） | 扫码与多账号 UI、原生 `WebSocket` 直连本地 CDP、登录页守卫、4 点打卡状态机、随机种子轨迹演算 | `wmpf-campus-run/frontend/src/lib/runner.ts`<br>`wmpf-campus-run/frontend/src/lib/cdpClient.ts`<br>`wmpf-campus-run/frontend/src/lib/routeMath.ts` |
| **小程序注入脚本** | 原生 IIFE Userscript | 登录后通过 CDP 注入小程序 `appContext`，只 Hook `wx.*` 10 个高层接口，绝不触碰 `WeixinJSBridge` | `wmpf-campus-run/frontend/assets/wmpf-gps-userscript.js` |
| **离线网页路线编辑器** | 纯静态 HTML/JS + Leaflet 多底图 | 拖拽节点、多底图 WGS-84↔GCJ-02 实时对齐、配速仿真预览与 GPX 1.1 / JSON 导出 | `route-editor/index.html`<br>`route-editor/route-math.js` |
| **自动化验证** | `go test` + Node `node:test` (`tsx`) + Mock CDP WebSocket Server | 验证组件释放、端口隔离、登录页零注入守卫、坐标往返精度与自动打卡/提交闭环 | `wmpf-campus-run/internal/core/service_test.go`<br>`wmpf-campus-run/frontend/tests/runner.test.ts` |

### 为什么普通用户不需要 Node / Go / Python 环境？

所有 TypeScript 代码在发布构建阶段已由 Vite 编译成静态 HTML/CSS/JS，经 Go 的 `//go:embed` 与 3 个原生辅助 `.exe` 一起打包进单一 `SHNU-CampusRun.exe`。运行时由 Windows 系统自带的 **Edge WebView2** 直接渲染界面并执行 JS（通过浏览器原生 `WebSocket` 直连本机 CDP 端口），全程不启动任何 `node.exe` 子进程。终端机器只需 Windows 10/11 x64（自带 WebView2 Runtime）即可解压双击使用。

### 纯绿色便携隔离设计

- **零 `%APPDATA%` / `%LOCALAPPDATA%` 读写**：
  - WebView2 用户数据目录通过 Wails `windows.Options.WebviewUserDataPath` 固定到本目录 `data\webview2\`，不在 `%APPDATA%\SHNU-CampusRun.exe\` 留下缓存；
  - `WXAPKG_REMOTE_HOME` 固定在本目录 `data\desktop\remote\`，不读取或迁移 `%APPDATA%\wxapkg-dump\`；
  - `internal/app/paths.go` 已移除 `%APPDATA%\Tencent\xwechat\radium` 扫描与 `%LOCALAPPDATA%\WMPFWorkbench` 外部回退，目录不可写时直接提示而非写入系统目录；
  - 运行期 Go 与 `wmpf-observer.exe` 之间的临时二跳标志文件通过 `%TEMP%` 通信，退出时在 `Service.Close()` 中自动清理。

---

## 2. 进程与数据流拓扑

```mermaid
flowchart LR
  subgraph Exe["SHNU-CampusRun.exe（单进程 Wails v2）"]
    UI["WebView2 前端 (TypeScript)<br/>UI / 运动学引擎 / CDP 回放器"]
    GoCore["Go 后端 (internal/core + hostruntime)<br/>账号 / 二跳编排 / 进程托管"]
    Bridge["本地 CDP 桥 (internal/bridge)<br/>目标侧 9421 ↔ 客户端侧 62000"]
  end

  Dump["wxapkg-dump.exe<br/>127.0.0.1:18788..18820<br/>扫码登录与票据保活"]
  Observer["wmpf-observer.exe<br/>(C++ + Frida 17.2.17)<br/>拦截启动并撬开调试通道"]
  Host["wmpfhost_integrated.exe<br/>(342 KB C++ 极简宿主)<br/>替代应用宝加载运行库"]
  AppEx["WeChatAppEx.exe / flue.dll<br/>(腾讯 WmpfRuntime 5.10.7300.414)<br/>体锻打卡小程序窗口"]

  UI -- "Wails Go 绑定" --> GoCore
  UI -- "ws://127.0.0.1:62000 (标准 CDP)" --> Bridge
  GoCore -- "HTTP (Proxy: nil)" --> Dump
  GoCore -- "Job Object 托管" --> Observer
  Observer -- "挂起拉起 + Child Gating" --> Host
  Host -- "LaunchApplet (f27 + login_buffer)" --> AppEx
  Observer -. "Frida 激活 DevTools 通道" .-> AppEx
  AppEx -- "内部 DevTools 流 → 9421" --> Bridge
```

---

## 3. 上游项目贡献与边界划分

本项目底层 WMPF 运行时宿主与扫码能力裁切自 **Huo (`@yiyihuohuo`)** 开源的 **[WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go)**（Apache-2.0，基于 `v1.0.7`）及其配套扫码服务 **[wx-dump](https://github.com/yiyihuohuo/wx-dump)**（MIT）。

### 上游项目原本做什么？

原版 `WMPFWorkbench-go` 是一个面向微信小程序安全研究与逆向分析的一体化工作台，具备扫码登录、应用宝/微信搜索、脱离 PC 微信独立启动、运行时 CDP 调试、动态 `wx` API/云函数抓包、`wxapkg` 在线导出与离线解密还原、敏感信息扫描、SQLite 抓包库和 40 个 MCP Agent 工具。

### 上游帮我们解决了哪 5 个核心难题？

1. **自产 C++ 极简外壳（`wmpfhost_integrated.exe` + `internal/hostruntime` + `internal/process`）**
   - 腾讯在应用宝电脑版里内置了一套官方小程序运行库 `WmpfRuntime 5.10.7300.414`（`WeChatAppEx.exe`、`flue.dll` 等 46 个文件）。
   - `wmpfhost_integrated.exe` 是一个仅 **342 KB** 的纯 C++ 加载器，相当于「迷你版假应用宝」：直接加载运行库 host DLL、构造所需的线程环境与虚表回调、喂入登录票据和启动配置并调用 `LaunchApplet`，从而无需安装庞大的应用宝或依赖 PC 微信。
   - 同时负责 46 个运行库文件的 SHA-256 完整性校验、多实例 profile 槽位隔离、Windows Job Object 子进程回收，以及防后台失焦休眠的 Chromium 参数注入。
2. **本地微信扫码登录与保活（`wxapkg-dump.exe` + `internal/dumpclient` + `internal/account`）**
   - 走正规微信扫码流程换取真实的 `access_token` 与 `login_buffer` 并仅保存于本机 `data\desktop\remote\account.json`，支持票据过期检测与保活续期。
3. **应用宝 `f27` 启动信封与未收录小程序「二跳」（`internal/launch` + `internal/core/jump.go`）**
   - 并没有破解或免去腾讯校验，而是拿用户自己的微信登录态向应用宝服务端正常申请加密启动票据（`f27` 信封）；对于应用宝未收录的小程序，使用「跳板小程序 + 站内跳转」的二跳流程打开目标（详见第 4 节）。
4. **Frida 观测器与标准 CDP 调试桥（`wmpf-observer.exe` + `internal/bridge` + `internal/cdp`）**
   - 官方运行库默认关闭并过滤了普通用户的 DevTools 调试口。`wmpf-observer.exe` 在启动瞬间挂起拉起宿主并盯住派生的 `WeChatAppEx.exe`，经 Frida 注入探针把隐藏的内部调试通道动态打开并导向本地端口（如 `9421`），再由 `internal/bridge` 转换成标准 Chrome DevTools 协议 WebSocket（`ws://127.0.0.1:62000`）。
5. **单 exe 版本化内嵌释放与配置锁（`internal/bundle` + `internal/app` + `internal/config`）**
   - 按内置二进制 SHA-256 前 16 位原子释放到 `data\bin\versions\<hash>\`，避开 Windows 文件锁冲突，并通过文件锁安全读写配置。

### 我们在此基础上做了哪些减法、修复与原创？

- **大减法**：删除原版 11 个与校园跑无关的模块（`internal/dynamic`、`internal/mcpserver`、SQLite `netdb`/`netlog`、`catalog`、`source`、`export`、`wechat`、`wxapkg`、`loginsvc`、`contract`）和 2 个大体积 helper（`yyb-login-service.exe` 34 MB + `wxapkg-offline.exe` 10.5 MB），Go 直接依赖压缩至 3 个。
- **关键稳定性修复**：
  - 删除 `internal/dynamic` 并将 `runtimeManager.OnSetup = nil`，根治原版启动期注入 `WxapiCapture` 导致新号学号登录页卡死的问题；
  - `pickFreeLoopbackPort(18788, 18820)` 为 `wxapkg-dump` 分配独占回环端口，强制绑定本目录 `WXAPKG_REMOTE_HOME` 并设置 `Proxy: nil`，防止串用外部实例或被本机代理劫持；
  - 透传 `ClassifyApp` 底层真实错误，便于排障。
- **原创业务层**：「体锻打卡」小程序逆向（`pages/run/index` 状态机、7.0 m 单步过滤、奉贤 4 点服务端真实坐标校准）、登录页只读零注入守卫、纯 `wx.*` 10-Hook Userscript、纯 TypeScript CDP 回放与自动开跑/打卡/提交引擎、WGS-84↔GCJ-02 与真人运动学随机种子算法、离线网页路线编辑器与单进程桌面 UI。

---

## 4. 核心机制详解

### 4.1 什么是「未收录小程序二跳」？

应用宝服务器只给**在应用宝商店上架收录过**的小程序签发 `f27` 启动信封。校内小众小程序「体锻打卡」（`wx793a91cb16d89ad0`）未在应用宝上架，直接申请信封会被服务端拒绝。

解决办法是利用微信运行库原生支持、且**不校验应用宝收录名单**的「小程序互跳」能力（`navigateToMiniProgram`），执行三步「借道换乘」：

1. **第一跳（借道进站）**：挑选一个应用宝已收录的跳板小程序（默认 `bridge_appid = wx1644df8e4fe6f725`），向应用宝正常领取 `f27` 信封，并在后台**隐藏窗口**启动。
2. **第二跳（站内换乘）**：待跳板小程序就绪后，通过调试通道命令跳板调用 JS Bridge `navigateToMiniProgram` 跳转到 `wx793a91cb16d89ad0`，运行库随即加载「体锻打卡」。
3. **关闭跳板**：确认目标小程序激活后，关闭后台跳板小程序、将「体锻打卡」窗口显示到前台，并将 CDP 调试目标切换到目标会话。

### 4.2 新号登录页零侵入保护（为什么之前会卡死、现在不会）

- **历史根因**：原版 `WMPFWorkbench-go` 在每个小程序 `setupContext` 时自动注入 `WxapiCapture`，该脚本用 3 参数包装了 `WeixinJSBridge.invoke(name, args, cb)`（丢失了 `createRequestTask` 的第 4 参数 `{ notPack: true }`）并覆写了单槽回调 `onRequestTaskStateChange`，导致小程序在学号登录页发起的 `wx.request` 永远收不到响应。
- **双保险修复**：
  1. **Go 层**：固定 `runtimeManager.OnSetup = nil`，启动期零注入，`WeixinJSBridge` 保持 100% 原生。
  2. **TS 层（硬性登录页守卫）**：`runner.ts` 连上 CDP 后，仅以只读方式轮询 `getCurrentPages()`；只要当前路由为空或处于 `pages/login/index`，严格拒绝注入任何脚本。等用户输入学号密码完成登录进入首页后，才执行后续挂载。

### 4.3 10-Hook 定位模拟与全自动闭环

离开登录页后，前端经 CDP `Runtime.evaluate` 将 `wmpf-gps-userscript.js` 注入 `appContext`，挂载在 `globalThis.__shnuMock`，使用 `Object.defineProperty` **只 Hook `appContext.wx` 上 10 个高层 API**（绝不触碰 `WeixinJSBridge`）：

- **定位流**：`startLocationUpdate`、`startLocationUpdateBackground`、`stopLocationUpdate`、`getLocation`、`onLocationChange`、`offLocationChange`
- **传感器与权限**：`startAccelerometer`、`stopAccelerometer`、`getSetting`（确保返回 `scope.userLocation` 和 `scope.userLocationBackground` 为 `true`）
- **弹窗策略**：`showModal`（仅对「25 分钟开跑」「继续跑步」「达标提交」三类白名单提示自动确认，其余异常弹窗原样透传）

运行期由 `runner.ts` 按状态机驱动 `pages/run/index` 页面实例：
1. 拦截 `wx.onLocationChange(cb)`，将小程序定位回调收集到 `state.listeners`；
2. 进入跑步页且 `motion_status === 0` 时调用 `page.startRun()` 自动开跑；
3. 按 `1 s` 节拍经 `emitLocation` 向 `state.listeners` 喂入当前 GCJ-02 坐标、速度与精度，同时实时读取 `data.tot2`、`data.progress` 和 `data.markers` 图标路径（`one.png`..`four.png` / `lvjing.png` / `lvzhong.png`）判断 4 点变绿进度；
4. 距离未打卡点进入触发半径时调用 `page.pauseRun()` 自动经过打卡；
5. 里程与 4 点全部达标后开启提交弹窗白名单并调用 `page.stopRun()` 自动提交。

### 4.4 坐标系换算与真人跑步运动学引擎

前后端共享相同的测地与运动学模型（`routeMath.ts` / `route-editor/route-math.js`）：
- **坐标与里程对齐**：基准骨架统一用 WGS-84 存储，播放前转成腾讯地图同源的 GCJ-02，反向采用迭代求解（往返误差 `< 0.001 m`）。距离仿真严格对齐小程序的球面半径 `R = 6378137 m`（`6378.137 km`）与单步上限 `MAX_APP_STEP_M = 7.0 m`，防止单步超距被小程序归零丢点。
- **随机种子运动学（`Mulberry32`）**：
  - **纵向配速**：前 `75 m` 余弦热身加速 → 前 86% 轻微体力回落斜率 → 后 14% 轻微提速冲刺 → 终点前 `22 m` 自然收步减速；转向角 `>= 28°` 弯道前后 `12 m` 减速、打卡点前后 `16 m` 减速，叠加双频正弦波动与微噪声。
  - **横向轨迹与踩点收敛**：叠加 AR(1) 相关横向漂移模拟手机 GPS 摆动，南操多圈自动分配不同跑道偏移避免绿线完全重合；进入 4 个实测校准打卡点 `12 m` 范围内时横向偏移平滑归零，确保精准经过服务端坐标（实测与 `an2`/`bn4`/`cn4`/`d2` 偏差 `0.00 m`）。
