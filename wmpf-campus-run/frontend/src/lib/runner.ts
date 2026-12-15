import type { WailsHostBridge } from './wailsBridge';
import {
  CdpClient,
  checkRouteAgainstLiveMarkers,
  DEFAULT_CP_RADIUS_M,
  discoverContexts,
  fetchLiveMarkers,
  injectUserscript,
  performAutoCheckin,
  performAutoFinish,
  readActiveRouteReadOnly,
  ROUTE_MARKER_WARN_M,
  selectBestContext,
  sleepAbortable,
  TARGET_APP_ID,
} from './cdpClient';
import {
  generateTrack,
  haversineMeters,
  MAX_APP_STEP_M,
  parseRouteContent,
  roundTo,
} from './routeMath';
import type {
  BootstrapResp,
  ChannelOption,
  LoadedRoute,
  LogEntry,
  LogLevel,
  LoginStatusResp,
  NormalizedCheckpoint,
  QRCreateResp,
  QRPollResp,
  RouteItem,
  RunOptions,
  RunnerTelemetry,
  RuntimeHealthResp,
  RuntimeSession,
  TrackSummary,
  Waypoint,
} from './types';

export const DEFAULT_ROUTE_FILENAME = 'shnu_fengxian_2km_gcj02.json';
export const BRIDGE_APP_ID = 'wx1644df8e4fe6f725';
export type CdpProbeState = 'ready' | 'starting' | 'other_appid' | 'dead';

export function isSessionActivelyStarting(s: RuntimeSession, nowSec = Date.now() / 1000): boolean {
  if (!s || !s.session_id) return false;
  if (s.state === 'closed' || s.state === 'error' || s.state === 'stopping') return false;
  if (s.state === 'debug_ready') return false;
  if (typeof s.created_at === 'number' && s.created_at > 0 && nowSec - s.created_at > 90) {
    return false;
  }
  return true;
}

export interface EmbeddedAssets {
  userscriptSource: string;
  presetWaypoints: Waypoint[];
}

export interface ControllerCallbacks {
  onLog?: (entry: LogEntry) => void;
  onTelemetry?: (tel: RunnerTelemetry) => void;
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function formatNowTime(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function formatMMSS(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function extractSessionWsUrl(sessions: RuntimeSession[]): { sessionId: string; wsUrl: string } | null {
  for (let i = sessions.length - 1; i >= 0; i--) {
    const s = sessions[i];
    if (!s || s.state === 'closed' || s.state === 'error') continue;
    const isTarget =
      s.active_appid === TARGET_APP_ID ||
      s.appid === TARGET_APP_ID ||
      s.requested_appid === TARGET_APP_ID;
    if (!isTarget) continue;
    const ws =
      (s.cdp_websocket && s.cdp_websocket.trim()) ||
      (s.cdp_port && s.cdp_port > 0 ? `ws://127.0.0.1:${s.cdp_port}` : '');
    if (ws) {
      return { sessionId: s.session_id || '', wsUrl: ws };
    }
  }
  return null;
}

export class CampusRunController {
  private readonly bridge: WailsHostBridge;
  private readonly assets: EmbeddedAssets;
  private readonly cb: ControllerCallbacks;

  private boot: BootstrapResp | null = null;
  private running = false;
  private launching = false;
  private abortCtrl: AbortController | null = null;
  private logSeq = 0;
  private logs: LogEntry[] = [];
  private unsubBackendLog: (() => void) | null = null;

  private telemetry: RunnerTelemetry = {
    running: false,
    launching: false,
    stage: '待机',
    pointIndex: 0,
    pointTotal: 0,
    elapsed: '00:00',
    speedMps: 0,
    mileageKm: 0,
    targetKm: 2.0,
    progressPct: 0,
    greenCount: 0,
    totalCps: 4,
    appPoints: 0,
    nextCpStatus: '等待启动…',
    rawTicker: '',
  };

  constructor(bridge: WailsHostBridge, assets: EmbeddedAssets, cb: ControllerCallbacks = {}) {
    this.bridge = bridge;
    this.assets = assets;
    this.cb = cb;
  }

  async init(): Promise<BootstrapResp> {
    this.boot = await this.bridge.bootstrap();
    if (Array.isArray(this.boot.logs)) {
      for (const line of this.boot.logs) {
        this.appendBackendLine(line);
      }
    }
    if (this.bridge.onBackendLog && !this.unsubBackendLog) {
      this.unsubBackendLog = this.bridge.onBackendLog((line) => this.appendBackendLine(line));
    }
    await this.ensureDefaultRoute();
    return this.boot;
  }

  private appendBackendLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    const m = /^(\d{2}:\d{2}:\d{2})\s+(.*)$/.exec(trimmed);
    const time = m ? m[1] : formatNowTime();
    const msg = m ? m[2] : trimmed;
    const level: LogLevel =
      msg.includes('失败') || msg.includes('异常') || msg.includes('错误')
        ? 'err'
        : msg.includes('已就绪') || msg.includes('成功') || msg.includes('完成')
          ? 'ok'
          : 'info';
    this.logSeq += 1;
    const entry: LogEntry = { seq: this.logSeq, time, level, source: 'wmpf', message: msg };
    this.logs.push(entry);
    if (this.logs.length > 1000) this.logs = this.logs.slice(-1000);
    this.cb.onLog?.(entry);
  }

  appendLog(level: LogLevel, source: string, message: string): void {
    const msg = message.trim();
    if (!msg) return;
    this.logSeq += 1;
    const entry: LogEntry = {
      seq: this.logSeq,
      time: formatNowTime(),
      level,
      source,
      message: msg,
    };
    this.logs.push(entry);
    if (this.logs.length > 1000) this.logs = this.logs.slice(-1000);
    this.cb.onLog?.(entry);
  }

  clearLogs(): void {
    this.logs = [];
  }

  private updateTelemetry(patch: Partial<RunnerTelemetry>): void {
    this.telemetry = { ...this.telemetry, ...patch };
    this.cb.onTelemetry?.({ ...this.telemetry });
  }

  getTelemetry(): RunnerTelemetry {
    return { ...this.telemetry };
  }

  // --- Route Management ---

  async listRoutes(): Promise<RouteItem[]> {
    let entries: RouteItem[];
    try {
      entries = await this.bridge.listRoutes();
    } catch {
      return [];
    }
    const items = (entries || []).filter((e) => {
      const lower = e.name.toLowerCase();
      if (!(lower.endsWith('.json') || lower.endsWith('.gpx'))) return false;
      if (lower.includes('waypoints') || lower.includes('server_markers')) return false;
      return true;
    });
    items.sort((a, b) => {
      if (a.name === DEFAULT_ROUTE_FILENAME) return -1;
      if (b.name === DEFAULT_ROUTE_FILENAME) return 1;
      return a.name.localeCompare(b.name);
    });
    return items;
  }

  async ensureDefaultRoute(): Promise<void> {
    const existing = await this.listRoutes();
    if (existing.length > 0) return;
    try {
      await this.generateAndSaveRoute(4, 15, 2.06, 20261201);
      this.appendLog(
        'ok',
        'route',
        `routes 目录为空，已自动释放默认奉贤 2km 路线: ${DEFAULT_ROUTE_FILENAME}`
      );
    } catch (err) {
      this.appendLog('warn', 'route', `自动生成默认路线失败: ${String(err)}`);
    }
  }

  async generateAndSaveRoute(
    paceMin: number,
    paceSec: number,
    targetKm: number,
    seed: number
  ): Promise<TrackSummary> {
    const pm = paceMin >= 2 && paceMin <= 12 ? Math.round(paceMin) : 4;
    const ps = paceSec >= 0 && paceSec <= 59 ? Math.round(paceSec) : 15;
    const km = targetKm >= 0.5 && targetKm <= 20 ? targetKm : 2.06;

    const payload = generateTrack({
      waypoints: this.assets.presetWaypoints,
      inputCrs: 'wgs84',
      outputCrs: 'gcj02',
      loop: false,
      targetDistanceKm: km,
      paceSecPerKm: pm * 60 + ps,
      intervalSec: 1,
      speedJitterPct: 7.0,
      lateralJitterMeters: 0.9,
      maxStepMeters: 6.5,
      humanProfile: true,
      startTimeIso: new Date().toISOString(),
      seed,
    });
    await this.bridge.saveRoute(DEFAULT_ROUTE_FILENAME, JSON.stringify(payload, null, 2));
    return payload.summary;
  }

  async regenerateRandomSeed(paceMin: number, paceSec: number, targetKm = 2.06): Promise<TrackSummary> {
    const seed = 10_000_000 + Math.floor(Math.random() * 89_999_999);
    const sum = await this.generateAndSaveRoute(paceMin, paceSec, targetKm, seed);
    this.appendLog(
      'ok',
      'route',
      `已按新随机种子 ${seed} 重新生成真人轨迹 (有效 ${sum.appCountedKm.toFixed(4)} km, ${sum.pointCount} 点, 均速 ${Math.round(sum.avgPaceSecPerKm)}s/km, 最大步长 ${sum.maxStepMeters.toFixed(2)}m)`
    );
    return sum;
  }

  async openRoutesFolder(): Promise<void> {
    await this.bridge.openRoutesFolder();
  }

  private async loadRouteForRun(opts: RunOptions): Promise<LoadedRoute> {
    await this.ensureDefaultRoute();
    const target = (opts.routePath || '').trim() || DEFAULT_ROUTE_FILENAME;
    const content = await this.bridge.readRoute(target);
    return parseRouteContent(content, baseName(target), target, 'auto');
  }

  // --- Author-Native In-Process WMPF Account, QR & Runtime ---

  async getRuntimeHealth(): Promise<RuntimeHealthResp> {
    return this.bridge.runtimeHealth();
  }

  async startLoginService(): Promise<void> {
    await this.bridge.startLogin();
  }

  async getLoginStatus(): Promise<LoginStatusResp> {
    return this.bridge.loginStatus();
  }

  async getLoginChannels(): Promise<ChannelOption[]> {
    const res = await this.bridge.loginChannels();
    return Array.isArray(res?.channels) ? res.channels : [];
  }

  async refreshAccount(): Promise<LoginStatusResp> {
    await this.bridge.refreshAccount();
    return this.bridge.loginStatus();
  }

  async selectAccount(ref: string): Promise<LoginStatusResp> {
    this.stopRunner();
    await this.bridge.selectAccount(ref);
    return this.bridge.loginStatus();
  }

  async deleteAccount(ref: string): Promise<LoginStatusResp> {
    this.stopRunner();
    await this.bridge.deleteAccount(ref);
    return this.bridge.loginStatus();
  }

  async createQR(channel = ''): Promise<QRCreateResp> {
    return this.bridge.qrCreate(channel);
  }

  async pollQR(sessionId: string): Promise<QRPollResp> {
    const res = await this.bridge.qrPoll(sessionId);
    if (res.status === 'confirmed') {
      this.stopRunner();
      await this.bridge.qrConfirm(sessionId).catch(() => {});
    }
    return res;
  }

  async closeMiniProgram(): Promise<void> {
    this.stopRunner();
    await this.bridge.closeSession('');
    this.updateTelemetry({ stage: '待机' });
  }

  async probeCDPLive(wsUrl: string): Promise<CdpProbeState> {
    const cdp = new CdpClient(this.bridge, wsUrl, 3500);
    try {
      await cdp.connect();
    } catch {
      return 'dead';
    }
    try {
      const ctxs = await discoverContexts(cdp);
      if (ctxs.length === 0) return 'starting';
      const best = selectBestContext(ctxs);
      const haystack = `${best.url || ''} ${best.probe.href || ''}`;
      if (haystack.includes(TARGET_APP_ID)) return 'ready';
      if (haystack.includes(BRIDGE_APP_ID)) return 'starting';
      if (/servicewechat\.com\/wx[0-9a-f]{16}/i.test(haystack)) return 'other_appid';
      return 'starting';
    } catch {
      // Bridge WebSocket accepted the connection, but target page contexts are not ready yet.
      return 'starting';
    } finally {
      await cdp.close();
    }
  }

  // Launches the Mini Program cleanly via author's in-process two-hop runtime,
  // with ZERO script injection so fresh-account login is 100% vanilla.
  async ensureMiniProgramLaunched(): Promise<string> {
    if (this.launching) {
      throw new Error('小程序正在拉起中，请等待当前启动完成（首次约需 15~30 秒）');
    }
    this.launching = true;
    let launchTicker: ReturnType<typeof setInterval> | null = null;
    try {
      const login = await this.bridge.loginStatus();
      const accounts = Array.isArray(login.accounts) ? login.accounts : [];
      if (!accounts.some((a) => a.online)) {
        throw new Error('当前没有在线的微信账号，请先在左侧扫码登录');
      }

      const sessions = await this.bridge.sessions();
      if (sessions.some((s) => isSessionActivelyStarting(s))) {
        throw new Error('检测到小程序正在初始化启动中，请等待约 15~30 秒，切勿重复点击');
      }

      const existing = extractSessionWsUrl(sessions);
      let existingProbe: CdpProbeState = 'dead';
      if (existing) {
        existingProbe = await this.probeCDPLive(existing.wsUrl);
        if (existingProbe === 'ready') {
          this.appendLog('ok', 'launch', `复用已打开的小程序会话 (${existing.sessionId})`);
          return existing.wsUrl;
        }
        if (existingProbe === 'starting') {
          throw new Error('检测到小程序调试桥已连接且正在加载页面，请稍候片刻再操作');
        }
      }

      // Pre-cleanup ONLY confirmed stale/broken sessions (error state, wrong appid, or dead debug_ready).
      const hasStaleSession = sessions.some((s) => {
        if (!s.session_id || s.state === 'closed') return false;
        if (s.state === 'error') return true;
        if (existing && s.session_id === existing.sessionId) {
          return existingProbe === 'other_appid' || existingProbe === 'dead';
        }
        const activeId = s.active_appid || s.appid || '';
        return Boolean(activeId && activeId !== TARGET_APP_ID && activeId !== BRIDGE_APP_ID);
      });
      if (hasStaleSession) {
        this.appendLog('info', 'launch', '正在清理失效的旧小程序会话…');
        await this.bridge.closeSession('');
        await sleepAbortable(800);
      }

      const startedAt = Date.now();
      const emitLaunchProgress = () => {
        const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        const stage = sec > 0 ? `拉起小程序中 (${sec}s)` : '拉起小程序中';
        this.updateTelemetry({
          launching: true,
          stage,
          nextCpStatus: `正在拉起小程序（首次冷启动约需 15~30 秒，已等待 ${sec}s）…`,
          rawTicker: `[LAUNCH] 正在初始化 WMPF 运行库并拉起「体锻打卡」（已耗时 ${sec}s，请耐心等待）…`,
        });
      };
      emitLaunchProgress();
      launchTicker = setInterval(emitLaunchProgress, 1000);

      const res = await this.bridge.launchMiniProgram(TARGET_APP_ID, false);
      if (launchTicker) {
        clearInterval(launchTicker);
        launchTicker = null;
      }
      if (res.error) {
        this.updateTelemetry({ launching: false, stage: '拉起失败', rawTicker: '' });
        throw new Error(res.error);
      }

      const wsUrl =
        (res.cdp_websocket && res.cdp_websocket.trim()) ||
        (res.cdp_port && res.cdp_port > 0 ? `ws://127.0.0.1:${res.cdp_port}` : 'ws://127.0.0.1:62000');

      for (let i = 0; i < 8; i++) {
        if ((await this.probeCDPLive(wsUrl)) === 'ready') break;
        await sleepAbortable(1000);
      }
      this.updateTelemetry({
        launching: false,
        stage: '小程序已打开',
        nextCpStatus: '小程序已就绪',
        rawTicker: '',
      });
      return wsUrl;
    } catch (err) {
      this.updateTelemetry({ launching: false, stage: '待机', rawTicker: '' });
      throw err;
    } finally {
      if (launchTicker) {
        clearInterval(launchTicker);
      }
      this.launching = false;
    }
  }

  async launchMiniProgramOnly(): Promise<void> {
    await this.ensureMiniProgramLaunched();
    this.appendLog(
      'ok',
      'launch',
      '小程序已以干净模式打开（未注入任何脚本）。完成学号登录后可点击「仅启动后台脚本」或直接点主按钮开始跑步。'
    );
  }

  async oneClickLaunchAndRun(opts: RunOptions): Promise<void> {
    if (this.running) {
      throw new Error('后台回放引擎正在运行，请先点击停止脚本');
    }
    const route = await this.loadRouteForRun(opts);
    const wsUrl = await this.ensureMiniProgramLaunched();
    this.startPlayback(wsUrl, route, opts);
  }

  async startRunnerOnly(opts: RunOptions): Promise<void> {
    if (this.launching) {
      throw new Error('小程序正在拉起中，请等待启动完成后再操作');
    }
    if (this.running) {
      throw new Error('后台回放引擎正在运行，请先点击停止脚本');
    }
    const sessions = await this.bridge.sessions();
    const active = extractSessionWsUrl(sessions);
    const wsUrl = active?.wsUrl || 'ws://127.0.0.1:62000';
    if ((await this.probeCDPLive(wsUrl)) !== 'ready') {
      throw new Error('未检测到已打开的「体锻打卡」小程序，请先点击拉起小程序');
    }
    const route = await this.loadRouteForRun(opts);
    this.startPlayback(wsUrl, route, opts);
  }

  stopRunner(): void {
    if (!this.running || !this.abortCtrl) return;
    this.updateTelemetry({ stage: '已停止' });
    this.abortCtrl.abort();
    this.appendLog('warn', 'runner', '已请求停止后台回放引擎');
  }

  async dumpLiveMarkers(): Promise<string> {
    const sessions = await this.bridge.sessions();
    const active = extractSessionWsUrl(sessions);
    const wsUrl = active?.wsUrl || 'ws://127.0.0.1:62000';
    const cdp = new CdpClient(this.bridge, wsUrl, 8000);
    await cdp.connect();
    try {
      const ctxs = await discoverContexts(cdp);
      const best = selectBestContext(ctxs);
      const markers = await fetchLiveMarkers(cdp, best.sessionId);
      if (markers.length === 0) {
        const msg = '当前未在 pages/run/index 读取到实时打卡点（请先在小程序里进入跑步页）';
        this.appendLog('warn', 'markers', msg);
        return msg;
      }
      const lines = [`读取到 ${markers.length} 个服务端实时打卡点 (GCJ-02):`];
      markers.forEach((m, idx) => {
        const line = `  #${idx + 1} [${m.title || `CP${idx + 1}`}] (${String(m.id)}) ${m.latitude.toFixed(7)}, ${m.longitude.toFixed(7)} ${m.green ? '[已绿]' : ''}`;
        lines.push(line);
        this.appendLog('info', 'markers', line);
      });
      return lines.join('\n');
    } finally {
      await cdp.close();
    }
  }

  startPlayback(wsUrl: string, route: LoadedRoute, opts: RunOptions): void {
    if (route.points.length === 0) {
      throw new Error('路线无有效轨迹点');
    }
    if (route.over7Count > 0 && !opts.force) {
      throw new Error(
        `路线存在 ${route.over7Count} 个超过 ${MAX_APP_STEP_M.toFixed(1)} m 的单步（会被小程序归零丢距），请换新路线或重新生成`
      );
    }
    if (this.running) {
      throw new Error('后台回放引擎已在运行中');
    }

    this.running = true;
    this.abortCtrl = new AbortController();
    this.updateTelemetry({
      running: true,
      stage: '连接调试桥中',
      pointIndex: 0,
      pointTotal: route.points.length,
      elapsed: '00:00',
      speedMps: 0,
      mileageKm: 0,
      targetKm: 2.0,
      progressPct: 0,
      greenCount: 0,
      totalCps: 4,
      appPoints: 0,
      nextCpStatus: '正在连接调试桥…',
      rawTicker: '',
    });

    void this.runLoop(this.abortCtrl.signal, wsUrl, route, opts);
  }

  private async runLoop(
    signal: AbortSignal,
    wsUrl: string,
    route: LoadedRoute,
    opts: RunOptions
  ): Promise<void> {
    let finalStage = '回放结束';
    const cdp = new CdpClient(this.bridge, wsUrl, 10_000);
    let injectedSessionId: string | null = null;

    try {
      const modes: string[] = [];
      if (opts.autoStart) modes.push('自动开始');
      modes.push(opts.autoCheckin ? '自动经过打卡' : '手动打卡');
      modes.push(opts.autoFinish ? '达标自动结束' : '手动结束');
      this.appendLog(
        'stage',
        'runner',
        `已加载路线: ${route.name} (${route.points.length} 点, ${route.totalKm.toFixed(4)} km, 最大单步 ${route.maxStepM.toFixed(2)} m, >7m丢点=${route.over7Count}) | 模式: ${modes.join(' + ')}`
      );

      await cdp.connect();

      // 1. Discover AppService context in read-only mode.
      let best = null;
      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= 8; attempt++) {
        if (signal.aborted) {
          finalStage = '已停止';
          return;
        }
        try {
          const ctxs = await discoverContexts(cdp);
          best = selectBestContext(ctxs);
          break;
        } catch (err) {
          lastErr = err;
          const msg = `[WAIT] 等待 WMPF 调试桥建立活跃上下文 (${attempt}/8)...`;
          this.updateTelemetry({ stage: '等待调试桥就绪', rawTicker: msg });
          if (attempt === 1) this.appendLog('info', 'runner', msg);
          if (!(await sleepAbortable(1200, signal))) {
            finalStage = '已停止';
            return;
          }
        }
      }

      if (!best) {
        finalStage = '连接失败';
        this.appendLog('err', 'runner', `CDP runtime 未就绪: ${String(lastErr)}`);
        return;
      }

      // 2. HARD LOGIN-PAGE GUARD: NEVER inject any userscript while on pages/login/index
      // or before the first Mini Program page mounts. Only read getCurrentPages() passively.
      let lastLoginMsg = '';
      while (true) {
        if (signal.aborted) {
          finalStage = '已停止';
          return;
        }
        const routeInfo = await readActiveRouteReadOnly(cdp, best.sessionId).catch(() => ({
          pages: [] as string[],
          activeRoute: '',
        }));
        if (routeInfo.activeRoute && routeInfo.activeRoute !== 'pages/login/index') {
          break;
        }
        const msg =
          routeInfo.activeRoute === 'pages/login/index'
            ? '[WAIT] 检测到处于学号登录页（当前未注入任何脚本）：请先在小程序窗口输入学号密码登录，进入首页后将自动挂载跑步引擎…'
            : '[WAIT] 等待小程序完成页面初始化（当前未注入任何脚本）…';
        this.updateTelemetry({
          stage: routeInfo.activeRoute === 'pages/login/index' ? '等待学号登录' : '等待页面加载',
          rawTicker: msg,
        });
        if (msg !== lastLoginMsg) {
          lastLoginMsg = msg;
          this.appendLog('info', 'runner', msg);
        }
        if (!(await sleepAbortable(900, signal))) {
          finalStage = '已停止';
          return;
        }
      }

      // 3. Safe to inject pure 10-hook wx.* userscript AFTER login has succeeded.
      let status = await injectUserscript(cdp, best.sessionId, this.assets.userscriptSource, route);
      injectedSessionId = best.sessionId;

      await cdp.evalValue(
        `globalThis.__shnuMock.setModalPolicy(${JSON.stringify({
          autoConfirmStart: opts.autoStart,
          autoConfirmCheckin: opts.autoCheckin,
          autoConfirmQualifiedFinish: false,
        })})`,
        best.sessionId
      );
      this.appendLog(
        'ok',
        'runner',
        `登录后已挂载跑步引擎 [${best.index}] ${best.label}，起点已设为 ${route.points[0].gcjLat.toFixed(7)}, ${route.points[0].gcjLon.toFixed(7)} (GCJ-02)`
      );

      // 4. Wait until pages/run/index is active and wx.onLocationChange listener is captured.
      const onLocHook = status.hooks?.['wx.onLocationChange'] || '';
      const wxHooked =
        onLocHook === 'direct' || onLocHook === 'defineProperty' || onLocHook === 'already';
      let lastWait = '';
      while (true) {
        if (signal.aborted) {
          finalStage = '已停止';
          return;
        }
        const hasListener = wxHooked
          ? status.listenerCount > 0
          : status.listenerCount > 0 || status.bridgeListenerCount > 0;
        const inRunPage = status.pageSummary?.activeRoute === 'pages/run/index';
        if (hasListener && inRunPage) break;

        const reason = inRunPage
          ? '[WAIT] 已在跑步页但尚未捕获 onLocationChange，请先返回小程序首页，再重新点进跑步页面…'
          : opts.autoStart
            ? '[WAIT] 等待进入跑步页：请在小程序窗口里点进跑步页面，进入后将自动点击开始跑步…'
            : '[WAIT] 等待进入跑步页：请在小程序窗口里点进跑步页面，进入后再点击底部「开始跑步」按钮…';
        const stage = inRunPage
          ? '请返回首页重进跑步页'
          : opts.autoStart
            ? '请进入跑步页(自动开始)'
            : '请进入跑步页并点开始';
        this.updateTelemetry({ stage, rawTicker: reason });
        if (reason !== lastWait) {
          lastWait = reason;
          this.appendLog('info', 'runner', reason);
        }
        if (!(await sleepAbortable(800, signal))) {
          finalStage = '已停止';
          return;
        }
        status = await cdp.evalValue('globalThis.__shnuMock.status()', best.sessionId);
      }

      // 5. Pre-flight live server markers check.
      const liveMarkers = status.pageSummary?.runPage?.markers ?? [];
      if (liveMarkers.length > 0) {
        const { allOk, items } = checkRouteAgainstLiveMarkers(route, liveMarkers, ROUTE_MARKER_WARN_M);
        this.appendLog('info', 'runner', '[CHECK] 实时服务端打卡点与当前路线贴合度检查：');
        for (const it of items) {
          const tag = it.green ? '已绿' : !it.withinThreshold ? '偏离过大!' : 'OK';
          this.appendLog(
            it.withinThreshold ? 'info' : 'warn',
            'runner',
            `  #${it.checkpoint} [${it.title}] (${it.id}) -> 最近距离 ${it.minDistMeters.toFixed(2)} m [${tag}]`
          );
        }
        if (!allOk && !opts.force) {
          finalStage = '点位偏离已拦截';
          this.appendLog(
            'err',
            'runner',
            `服务端分配的点位与当前路线存在 > ${ROUTE_MARKER_WARN_M.toFixed(0)} m 偏移，已停止启动。请点「核对实时点位」查看坐标。`
          );
          return;
        }
      }

      // 6. Auto-start if enabled, else wait for manual startRun (motion_status >= 1).
      if (opts.autoStart && status.pageSummary?.runPage?.motion_status === 0) {
        this.appendLog('stage', 'runner', '[AUTO-START] 正在自动调用 startRun()...');
        const stRes = await cdp.evalValue<{ ok: boolean; error?: string }>(
          'globalThis.__shnuMock.triggerStart()',
          best.sessionId
        );
        if (!stRes?.ok && stRes?.error) {
          this.appendLog('warn', 'runner', `[AUTO-START] 调用失败: ${stRes.error}，请手动点击「开始跑步」`);
        }
      }

      lastWait = '';
      while (true) {
        if (signal.aborted) {
          finalStage = '已停止';
          return;
        }
        const rp = status.pageSummary?.runPage;
        if (!rp || rp.motion_status >= 1) break;
        const reason = '[WAIT] 已进入跑步页且点位校验通过，请在小程序底部点击「开始跑步」按钮...';
        this.updateTelemetry({ stage: '请点击开始跑步', rawTicker: reason });
        if (reason !== lastWait) {
          lastWait = reason;
          this.appendLog('info', 'runner', reason);
        }
        if (!(await sleepAbortable(700, signal))) {
          finalStage = '已停止';
          return;
        }
        status = await cdp.evalValue('globalThis.__shnuMock.status()', best.sessionId);
      }

      this.appendLog(
        'stage',
        'runner',
        `[READY] 已进入跑步状态，开始按整秒回放 (wx listeners=${status.listenerCount})！`
      );

      // 7. Strict sequential checkpoint queue (#1 -> #2 -> #3 -> #4), skipping already-green points.
      const checkpoints: NormalizedCheckpoint[] =
        liveMarkers.length > 0
          ? liveMarkers.map((m, idx) => ({
              checkpoint: idx + 1,
              id: String(m.id ?? idx + 1),
              name: m.title || `CP${idx + 1}`,
              latitude: m.latitude,
              longitude: m.longitude,
              alreadyGreen: Boolean(m.green),
            }))
          : route.checkpoints.slice();

      const visited = new Set<number>();
      for (const cp of checkpoints) {
        if (cp.alreadyGreen) visited.add(cp.checkpoint);
      }

      let lastSentUnixSec = 0;
      for (let i = 0; i < route.points.length; i++) {
        if (signal.aborted) {
          finalStage = '已停止';
          this.appendLog('warn', 'runner', '回放已手动中止。');
          return;
        }

        if (i > 0) {
          const dtSec = route.points[i].timeSec - route.points[i - 1].timeSec;
          const stepMs = Math.max(1000, Math.round(dtSec * 1000));
          if (!(await sleepAbortable(Math.max(150, stepMs - 100), signal))) {
            finalStage = '已停止';
            this.appendLog('warn', 'runner', '回放已手动中止。');
            return;
          }
          while (Math.floor(Date.now() / 1000) <= lastSentUnixSec) {
            if (!(await sleepAbortable(60, signal))) {
              finalStage = '已停止';
              this.appendLog('warn', 'runner', '回放已手动中止。');
              return;
            }
          }
        }

        const pt = route.points[i];
        const emitRes = await cdp.evalValue<{
          ok: boolean;
          delivered: number;
          pageSummary?: {
            runPage?: {
              tot2?: unknown;
              progress?: number;
              value?: unknown;
              greenCount?: number;
              pointCount?: number;
            } | null;
          };
        }>(
          `globalThis.__shnuMock.emitLocation(${pt.gcjLat.toFixed(7)}, ${pt.gcjLon.toFixed(7)}, ${pt.speed.toFixed(3)}, ${pt.wgsLat.toFixed(7)}, ${pt.wgsLon.toFixed(7)})`,
          best.sessionId
        );
        lastSentUnixSec = Math.floor(Date.now() / 1000);

        let nextCp: NormalizedCheckpoint | null = null;
        let nextDist = Number.POSITIVE_INFINITY;
        for (const cp of checkpoints) {
          if (!visited.has(cp.checkpoint)) {
            nextCp = cp;
            nextDist = haversineMeters(pt.gcjLat, pt.gcjLon, cp.latitude, cp.longitude);
            break;
          }
        }

        const rp = emitRes?.pageSummary?.runPage;
        const targetKm = rp && typeof rp.progress === 'number' && rp.progress > 0 ? rp.progress : 2.0;
        const kmVal = rp ? (toFiniteNumber(rp.tot2) ?? 0) : 0;
        const pctVal = rp
          ? (toFiniteNumber(rp.value) ?? Math.min(100, (kmVal / targetKm) * 100))
          : 0;
        const greenCnt = rp?.greenCount ?? 0;
        const appPts = rp?.pointCount ?? 0;

        const cpStatus = nextCp
          ? `下一点 ${nextCp.name}: ${nextDist.toFixed(1)}m`
          : `全部已过 (${greenCnt}/${checkpoints.length})`;
        const ticker = `[${String(i + 1).padStart(3, ' ')}/${route.points.length}] ${formatMMSS(pt.timeSec)} | v=${pt.speed.toFixed(2)}m/s | 里程:${kmVal.toFixed(2)}/${targetKm.toFixed(2)} km (${pctVal.toFixed(1)}%) | 绿标:${greenCnt}/${checkpoints.length} | 点:${appPts} | ${cpStatus}`;

        this.updateTelemetry({
          running: true,
          stage: '跑步回放中',
          pointIndex: i + 1,
          pointTotal: route.points.length,
          elapsed: formatMMSS(pt.timeSec),
          speedMps: roundTo(pt.speed, 2),
          mileageKm: kmVal,
          targetKm,
          progressPct: pctVal,
          greenCount: greenCnt,
          totalCps: checkpoints.length || 4,
          appPoints: appPts,
          nextCpStatus: cpStatus,
          rawTicker: ticker,
        });
        this.appendLog('info', 'runner', ticker);

        if (nextCp && nextDist <= DEFAULT_CP_RADIUS_M) {
          let nextStepDist = Number.POSITIVE_INFINITY;
          if (i + 1 < route.points.length) {
            const np = route.points[i + 1];
            nextStepDist = haversineMeters(np.gcjLat, np.gcjLon, nextCp.latitude, nextCp.longitude);
          }
          if (nextStepDist >= nextDist) {
            visited.add(nextCp.checkpoint);
            if (opts.autoCheckin) {
              this.updateTelemetry({ stage: '自动打卡中' });
              this.appendLog(
                'stage',
                'runner',
                `>>> 到达 [${nextCp.name}] (距中心 ${nextDist.toFixed(2)} m)，自动触发打卡 pauseRun()...`
              );
              const pauseMs = 1000 + Math.floor(Math.random() * 900);
              const ck = await performAutoCheckin(
                cdp,
                best.sessionId,
                nextCp.name,
                pauseMs,
                8000,
                2,
                signal
              );
              if (ck.ok) {
                this.updateTelemetry({ stage: '跑步回放中', greenCount: ck.greenCount });
                this.appendLog(
                  'ok',
                  'runner',
                  `[OK] 自动打卡成功 (attempt=${ck.attempt}, 绿标=${ck.greenCount}/${checkpoints.length}, 按钮='${ck.afterStar}', motion_status=${ck.motionStatus})`
                );
              } else {
                this.appendLog(
                  'warn',
                  'runner',
                  `[WARN] 自动打卡未确认 (${ck.reason || 'unknown'})，请留意小程序窗口必要时手动点击打卡`
                );
              }
            } else {
              this.appendLog(
                'stage',
                'runner',
                `>>> 经过打卡点 [${nextCp.name}] (距中心 ${nextDist.toFixed(2)} m)`
              );
            }
          }
        }
      }

      if (opts.autoFinish) {
        this.updateTelemetry({ stage: '达标自动提交中' });
        this.appendLog('stage', 'runner', '[AUTO-FINISH] 轨迹回放完毕，正在校验达标条件并自动提交...');
        const finPauseMs = 1500 + Math.floor(Math.random() * 1000);
        const fin = await performAutoFinish(cdp, best.sessionId, finPauseMs, 10_000, signal);
        if (fin.ok) {
          finalStage = '已自动提交';
          this.updateTelemetry({ stage: '已自动提交' });
          this.appendLog(
            'ok',
            'runner',
            `[OK] 自动结束并提交成功！(里程 ${fin.tot2.toFixed(2)}/${fin.progress.toFixed(2)} km, 绿标 ${fin.greenCount}/4, 已返回 ${fin.activeRoute})`
          );
        } else {
          finalStage = '待手动确认';
          this.appendLog(
            'warn',
            'runner',
            `[WARN] 自动结束未执行或未确认：${fin.reason || 'unknown'}。请核对小程序界面后手动点击结束跑步。`
          );
        }
      } else {
        this.appendLog('ok', 'runner', '轨迹回放完成！请核对小程序里程与 4 个打卡点均达标后再点击「结束跑步」。');
      }
    } catch (err) {
      if (signal.aborted) {
        finalStage = '已停止';
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('CDP runtime not connected') || msg.includes('CDP WebSocket closed')) {
          finalStage = '小程序已关闭';
          this.appendLog('warn', 'runner', '小程序窗口已关闭，后台回放脚本已自动退出。');
        } else {
          finalStage = '通信中断';
          this.appendLog('err', 'runner', `回放异常: ${msg}`);
        }
      }
    } finally {
      if (injectedSessionId !== null) {
        await cdp
          .evalValue(
            'globalThis.__shnuMock && globalThis.__shnuMock.setModalPolicy({ autoConfirmStart: false, autoConfirmCheckin: false, autoConfirmQualifiedFinish: false })',
            injectedSessionId
          )
          .catch(() => {});
      }
      await cdp.close();
      this.running = false;
      this.abortCtrl = null;
      const keepStage =
        this.telemetry.stage === '已自动提交' || this.telemetry.stage === '已停止'
          ? this.telemetry.stage
          : finalStage;
      this.updateTelemetry({ running: false, stage: keepStage });
    }
  }
}
