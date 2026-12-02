import type { WailsHostBridge, WsConnection } from './wailsBridge';
import { haversineMeters, roundTo } from './routeMath';
import type {
  AutoCheckinResult,
  AutoFinishResult,
  DiscoveredContext,
  LiveMarker,
  LoadedRoute,
  MarkerCheckItem,
  MockStatus,
  ProbeInfo,
} from './types';

export const TARGET_APP_ID = 'wx793a91cb16d89ad0';
export const ROUTE_MARKER_WARN_M = 20.0;
export const DEFAULT_CP_RADIUS_M = 4.5;

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

interface PendingReq {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpClient {
  private readonly bridge: Pick<WailsHostBridge, 'wsConnect'>;
  private readonly wsUrl: string;
  private readonly timeoutMs: number;
  private conn: WsConnection | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingReq>();
  private closed = false;

  constructor(bridge: Pick<WailsHostBridge, 'wsConnect'>, wsUrl: string, timeoutMs = 10_000) {
    this.bridge = bridge;
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs > 0 ? timeoutMs : 10_000;
  }

  async connect(): Promise<void> {
    this.closed = false;
    try {
      this.conn = await this.bridge.wsConnect(this.wsUrl, this.timeoutMs);
    } catch (err) {
      throw new Error(
        `CDP 连接失败 (${this.wsUrl}): ${err instanceof Error ? err.message : String(err)}`
      );
    }

    this.conn.onText((text) => {
      let msg: {
        id?: number;
        result?: Record<string, unknown>;
        error?: { code: number; message: string };
      };
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new Error(`CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`)
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
    });

    this.conn.onClose(() => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId = ''
  ): Promise<Record<string, unknown>> {
    if (!this.conn || this.closed) {
      throw new Error('CDP WebSocket is not open');
    }
    const id = this.nextId++;
    const req: Record<string, unknown> = { id, method, params };
    if (sessionId) req.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method} (id=${id})`));
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });

      this.conn!.send(JSON.stringify(req)).catch((err) => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  async evalValue<T = unknown>(expression: string, sessionId = ''): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: false,
      },
      sessionId
    );
    const ex = res.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (ex) {
      const msg = ex.exception?.description || ex.text || 'JS exception';
      throw new Error(`Runtime.evaluate exception: ${msg}`);
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  }

  async close(): Promise<void> {
    this.closed = true;
    const c = this.conn;
    this.conn = null;
    if (c) {
      await c.close();
    }
  }
}

const PROBE_EXPR = `(function(){
  const g = typeof globalThis !== 'undefined' ? globalThis : window;
  function findAppWin() {
    try {
      if (g.document && g.document.querySelectorAll) {
        const fs = g.document.querySelectorAll('iframe');
        for (let i = 0; i < fs.length; i++) {
          try {
            const cw = fs[i].contentWindow;
            if (cw && (fs[i].name === 'appContext' || typeof cw.getCurrentPages === 'function')) return cw;
          } catch (_) {}
        }
      }
    } catch (_) {}
    return g;
  }
  const aw = findAppWin();
  let pages = [];
  try {
    if (typeof aw.getCurrentPages === 'function') {
      pages = (aw.getCurrentPages() || []).map(p => p && (p.route || p.__route__) || '');
    }
  } catch (_) {}
  return {
    href: (g.location && g.location.href) || '',
    hasWx: !!(aw.wx && typeof aw.wx === 'object'),
    hasWxOnLocationChange: !!(aw.wx && typeof aw.wx.onLocationChange === 'function'),
    hasBridge: !!(g.WeixinJSBridge || aw.WeixinJSBridge),
    hasGetCurrentPages: typeof aw.getCurrentPages === 'function',
    pages: pages,
    hasMock: !!(g.__shnuMock && g.__shnuMock.version === 1),
    mockStatus: g.__shnuMock && typeof g.__shnuMock.status === 'function' ? g.__shnuMock.status() : null
  };
})()`;

const READ_ACTIVE_ROUTE_EXPR = `(function(){
  const g = typeof globalThis !== 'undefined' ? globalThis : window;
  function findAppWin() {
    try {
      if (g.document && g.document.querySelectorAll) {
        const fs = g.document.querySelectorAll('iframe');
        for (let i = 0; i < fs.length; i++) {
          try {
            const cw = fs[i].contentWindow;
            if (cw && (fs[i].name === 'appContext' || typeof cw.getCurrentPages === 'function')) return cw;
          } catch (_) {}
        }
      }
    } catch (_) {}
    return g;
  }
  const aw = findAppWin();
  let pages = [];
  try {
    if (typeof aw.getCurrentPages === 'function') {
      pages = (aw.getCurrentPages() || []).map(p => p && (p.route || p.__route__) || '').filter(Boolean);
    }
  } catch (_) {}
  return {
    pages: pages,
    activeRoute: pages.length > 0 ? pages[pages.length - 1] : ''
  };
})()`;

const DUMP_MARKERS_EXPR = `(function(){
  function findAppWin() {
    try {
      const fs = document.querySelectorAll('iframe');
      for (let i = 0; i < fs.length; i++) {
        try {
          const cw = fs[i].contentWindow;
          if (cw && (fs[i].name === 'appContext' || typeof cw.getCurrentPages === 'function')) return cw;
        } catch (_) {}
      }
    } catch (_) {}
    return typeof globalThis !== 'undefined' ? globalThis : window;
  }
  const aw = findAppWin();
  if (typeof aw.getCurrentPages !== 'function') return [];
  const pages = aw.getCurrentPages() || [];
  for (let i = pages.length - 1; i >= 0; i--) {
    const p = pages[i];
    const r = p && (p.route || p.__route__);
    if (r === 'pages/run/index' && p.data && Array.isArray(p.data.markers)) {
      return p.data.markers.map(m => ({
        id: m.id,
        num: m.num,
        title: m.title,
        latitude: Number(m.latitude),
        longitude: Number(m.longitude),
        iconPath: m.iconPath,
        green: typeof m.iconPath === 'string' && (
          m.iconPath.indexOf('sign_in_1') >= 0 ||
          m.iconPath.indexOf('/one.png') >= 0 ||
          m.iconPath.indexOf('/two.png') >= 0 ||
          m.iconPath.indexOf('/three.png') >= 0 ||
          m.iconPath.indexOf('/four.png') >= 0 ||
          m.iconPath.indexOf('/lvjing.png') >= 0 ||
          m.iconPath.indexOf('/lvzhong.png') >= 0
        )
      }));
    }
  }
  return [];
})()`;

const EMPTY_PROBE: ProbeInfo = {
  href: '',
  hasWx: false,
  hasWxOnLocationChange: false,
  hasBridge: false,
  hasGetCurrentPages: false,
  pages: [],
  hasMock: false,
  mockStatus: null,
};

export async function discoverContexts(cdp: CdpClient): Promise<DiscoveredContext[]> {
  const candidates: DiscoveredContext[] = [
    {
      index: 0,
      label: 'default(root)',
      targetId: '',
      url: '',
      sessionId: '',
      ok: false,
      probe: EMPTY_PROBE,
    },
  ];

  try {
    const res = await cdp.send('Target.getTargets', {});
    const infos = Array.isArray(res.targetInfos)
      ? (res.targetInfos as Array<{ targetId?: string; type?: string; title?: string; url?: string }>)
      : [];
    for (const info of infos) {
      if (!info.targetId) continue;
      try {
        const att = await cdp.send('Target.attachToTarget', {
          targetId: info.targetId,
          flatten: true,
        });
        const sid = typeof att.sessionId === 'string' ? att.sessionId : '';
        if (!sid) continue;
        candidates.push({
          index: candidates.length,
          label: `${info.type || 'target'}:${info.title || info.targetId}`,
          targetId: info.targetId,
          url: info.url || '',
          sessionId: sid,
          ok: false,
          probe: EMPTY_PROBE,
        });
      } catch {
        // Ignore unattachable targets
      }
    }
  } catch {
    // Bridge may only expose root session without Target domain
  }

  for (const cand of candidates) {
    try {
      const probe = await cdp.evalValue<ProbeInfo>(PROBE_EXPR, cand.sessionId);
      cand.ok = true;
      cand.probe = probe ?? EMPTY_PROBE;
    } catch (err) {
      cand.ok = false;
      cand.error = err instanceof Error ? err.message : String(err);
    }
  }
  return candidates;
}

export function selectBestContext(contexts: DiscoveredContext[]): DiscoveredContext {
  const scored = contexts
    .filter((c) => c.ok)
    .map((c) => {
      const p = c.probe;
      let s = 0;
      if (Array.isArray(p.pages) && p.pages.includes('pages/run/index')) s += 1000;
      if (Array.isArray(p.pages) && p.pages.length > 0) s += 400;
      if (p.hasGetCurrentPages) s += 200;
      if (p.hasWxOnLocationChange) s += 150;
      if (p.hasWx) s += 100;
      if (p.hasBridge) s += 50;
      if (c.url.includes(TARGET_APP_ID) || p.href.includes(TARGET_APP_ID)) s += 80;
      if (c.url.includes('preload') || p.href.includes('preload')) s -= 30;
      return { ctx: c, score: s };
    })
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    throw new Error('未发现可用的小程序 CDP 执行上下文');
  }
  return scored[0].ctx;
}

// Read-only route inspection used BEFORE injecting any userscript,
// so pages/login/index remains 100% untouched during fresh-account login.
export async function readActiveRouteReadOnly(
  cdp: CdpClient,
  sessionId: string
): Promise<{ pages: string[]; activeRoute: string }> {
  const res = await cdp.evalValue<{ pages?: string[]; activeRoute?: string }>(
    READ_ACTIVE_ROUTE_EXPR,
    sessionId
  );
  return {
    pages: Array.isArray(res?.pages) ? res.pages : [],
    activeRoute: typeof res?.activeRoute === 'string' ? res.activeRoute : '',
  };
}

export async function injectUserscript(
  cdp: CdpClient,
  sessionId: string,
  userscriptSource: string,
  route?: LoadedRoute
): Promise<MockStatus> {
  await cdp.evalValue(userscriptSource, sessionId);
  if (route && route.points.length > 0) {
    const p0 = route.points[0];
    await cdp.evalValue(
      `globalThis.__shnuMock.setStartPosition(${p0.gcjLat.toFixed(7)}, ${p0.gcjLon.toFixed(7)}, ${p0.wgsLat.toFixed(7)}, ${p0.wgsLon.toFixed(7)})`,
      sessionId
    );
  }
  return cdp.evalValue<MockStatus>('globalThis.__shnuMock.status()', sessionId);
}

export async function fetchLiveMarkers(cdp: CdpClient, sessionId: string): Promise<LiveMarker[]> {
  const markers = await cdp.evalValue<LiveMarker[]>(DUMP_MARKERS_EXPR, sessionId);
  return Array.isArray(markers) ? markers : [];
}

export function checkRouteAgainstLiveMarkers(
  route: LoadedRoute,
  markers: LiveMarker[],
  warnThresholdM: number = ROUTE_MARKER_WARN_M
): { allOk: boolean; items: MarkerCheckItem[] } {
  if (!markers || markers.length === 0) {
    return { allOk: true, items: [] };
  }
  let allOk = true;
  const items: MarkerCheckItem[] = [];

  for (let idx = 0; idx < markers.length; idx++) {
    const m = markers[idx];
    let minD = Number.POSITIVE_INFINITY;
    for (const p of route.points) {
      const d = haversineMeters(p.gcjLat, p.gcjLon, m.latitude, m.longitude);
      if (d < minD) minD = d;
    }
    const ok = minD <= warnThresholdM;
    if (!ok) allOk = false;
    items.push({
      checkpoint: idx + 1,
      id: String(m.id ?? idx + 1),
      title: m.title || `CP${idx + 1}`,
      green: Boolean(m.green),
      minDistMeters: roundTo(minD, 2),
      withinThreshold: ok,
    });
  }
  return { allOk, items };
}

export async function performAutoCheckin(
  cdp: CdpClient,
  sessionId: string,
  cpName: string,
  preDelayMs: number,
  pollTimeoutMs = 8000,
  maxAttempts = 2,
  signal?: AbortSignal
): Promise<AutoCheckinResult> {
  const attempts = Math.max(1, maxAttempts);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const delay = attempt > 1 ? 1200 : preDelayMs;
    if (delay > 0) {
      const ok = await sleepAbortable(delay, signal);
      if (!ok) {
        return { ok: false, attempt, greenCount: 0, afterStar: '', motionStatus: 0, reason: '已中止' };
      }
    }

    let trig: {
      ok: boolean;
      error?: string;
      beforeAfterStar?: string;
      beforeGreenCount?: number;
      modalSeq?: number;
    };
    try {
      trig = await cdp.evalValue('globalThis.__shnuMock.triggerCheckin()', sessionId);
    } catch (err) {
      return {
        ok: false,
        attempt,
        greenCount: 0,
        afterStar: '',
        motionStatus: 0,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (!trig?.ok) {
      return {
        ok: false,
        attempt,
        greenCount: 0,
        afterStar: '',
        motionStatus: 0,
        reason: trig?.error || 'triggerCheckin returned false',
      };
    }

    const modalSeqBefore = Number(trig.modalSeq ?? 0);
    const beforeGreen = Number(trig.beforeGreenCount ?? 0);
    const beforeStar = trig.beforeAfterStar ?? '';
    const deadline = Date.now() + pollTimeoutMs;

    while (Date.now() < deadline) {
      const ok = await sleepAbortable(350, signal);
      if (!ok) {
        return { ok: false, attempt, greenCount: 0, afterStar: '', motionStatus: 0, reason: '已中止' };
      }
      let st: MockStatus;
      try {
        st = await cdp.evalValue<MockStatus>('globalThis.__shnuMock.status()', sessionId);
      } catch {
        continue;
      }

      if (Array.isArray(st?.lastModals)) {
        for (const m of st.lastModals) {
          if (!m.autoConfirmed && m.seq > modalSeqBefore) {
            return {
              ok: false,
              attempt,
              greenCount: st.pageSummary?.runPage?.greenCount ?? beforeGreen,
              afterStar: st.pageSummary?.runPage?.afterStar ?? beforeStar,
              motionStatus: st.pageSummary?.runPage?.motion_status ?? 0,
              reason: `服务端弹窗: ${m.content}`,
            };
          }
        }
      }

      const rp = st?.pageSummary?.runPage;
      if (rp) {
        if (
          rp.greenCount > beforeGreen ||
          (rp.afterStar ?? '') !== beforeStar ||
          rp.motion_status === 3
        ) {
          return {
            ok: true,
            attempt,
            greenCount: rp.greenCount,
            afterStar: rp.afterStar ?? '',
            motionStatus: rp.motion_status,
          };
        }
      }
    }
  }

  return {
    ok: false,
    attempt: attempts,
    greenCount: 0,
    afterStar: '',
    motionStatus: 0,
    reason: `等待 ${cpName} 打卡确认超时`,
  };
}

export async function performAutoFinish(
  cdp: CdpClient,
  sessionId: string,
  preDelayMs: number,
  pollTimeoutMs = 10_000,
  signal?: AbortSignal
): Promise<AutoFinishResult> {
  if (preDelayMs > 0) {
    const ok = await sleepAbortable(preDelayMs, signal);
    if (!ok) {
      return { ok: false, activeRoute: '', tot2: 0, progress: 0, greenCount: 0, reason: '已中止' };
    }
  }

  try {
    await cdp.evalValue(
      'globalThis.__shnuMock.setModalPolicy({ autoConfirmQualifiedFinish: true })',
      sessionId
    );
  } catch {
    // proceed to triggerFinish which reports exact error
  }

  let trig: {
    ok: boolean;
    error?: string;
    tot2?: number;
    progress?: number;
    greenCount?: number;
    modalSeq?: number;
  };
  try {
    trig = await cdp.evalValue('globalThis.__shnuMock.triggerFinish()', sessionId);
  } catch (err) {
    await cdp
      .evalValue(
        'globalThis.__shnuMock.setModalPolicy({ autoConfirmQualifiedFinish: false })',
        sessionId
      )
      .catch(() => {});
    return {
      ok: false,
      activeRoute: '',
      tot2: 0,
      progress: 0,
      greenCount: 0,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (!trig?.ok) {
    await cdp
      .evalValue(
        'globalThis.__shnuMock.setModalPolicy({ autoConfirmQualifiedFinish: false })',
        sessionId
      )
      .catch(() => {});
    return {
      ok: false,
      activeRoute: '',
      tot2: Number(trig?.tot2 ?? 0),
      progress: Number(trig?.progress ?? 0),
      greenCount: Number(trig?.greenCount ?? 0),
      reason: trig?.error || 'triggerFinish rejected',
    };
  }

  const modalSeqBefore = Number(trig.modalSeq ?? 0);
  const deadline = Date.now() + pollTimeoutMs;
  while (Date.now() < deadline) {
    const ok = await sleepAbortable(400, signal);
    if (!ok) {
      return { ok: false, activeRoute: '', tot2: 0, progress: 0, greenCount: 0, reason: '已中止' };
    }
    let st: MockStatus;
    try {
      st = await cdp.evalValue<MockStatus>('globalThis.__shnuMock.status()', sessionId);
    } catch {
      continue;
    }
    const route = st?.pageSummary?.activeRoute ?? '';
    if (route && route !== 'pages/run/index') {
      return {
        ok: true,
        activeRoute: route,
        tot2: Number(trig.tot2 ?? 0),
        progress: Number(trig.progress ?? 0),
        greenCount: Number(trig.greenCount ?? 0),
      };
    }
    if (Array.isArray(st?.lastModals)) {
      for (const m of st.lastModals) {
        if (!m.autoConfirmed && m.seq > modalSeqBefore) {
          return {
            ok: false,
            activeRoute: route,
            tot2: Number(trig.tot2 ?? 0),
            progress: Number(trig.progress ?? 0),
            greenCount: Number(trig.greenCount ?? 0),
            reason: `结束提交弹窗: ${m.content}`,
          };
        }
      }
    }
  }

  return {
    ok: false,
    activeRoute: 'pages/run/index',
    tot2: Number(trig.tot2 ?? 0),
    progress: Number(trig.progress ?? 0),
    greenCount: Number(trig.greenCount ?? 0),
    reason: '已调用 stopRun 但超时未返回首页',
  };
}
