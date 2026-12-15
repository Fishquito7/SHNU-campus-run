import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import {
  convertCoord,
  generateTrack,
  haversineMeters,
  parseRouteContent,
} from '../src/lib/routeMath.ts';
import {
  CdpClient,
  discoverContexts,
  performAutoCheckin,
  performAutoFinish,
  selectBestContext,
} from '../src/lib/cdpClient.ts';
import { CampusRunController } from '../src/lib/runner.ts';
import type { WailsHostBridge, WsConnection } from '../src/lib/wailsBridge.ts';
import type { RouteItem, Waypoint } from '../src/lib/types.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const WAYPOINTS_PATH = path.join(REPO_ROOT, 'routes', 'shnu_fengxian_waypoints_wgs84.json');
const DEFAULT_JSON_PATH = path.join(REPO_ROOT, 'routes', 'shnu_fengxian_2km_gcj02.json');
const CLEAN_USERSCRIPT_PATH = path.join(import.meta.dirname, '..', 'assets', 'wmpf-gps-userscript.js');

function loadPresetWaypoints(): Waypoint[] {
  const raw = JSON.parse(fs.readFileSync(WAYPOINTS_PATH, 'utf8'));
  return Array.isArray(raw) ? raw : raw.waypoints;
}

function createNodeWsConnection(url: string, timeoutMs = 5000): Promise<WsConnection> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;
    let textHandler: ((text: string) => void) | null = null;
    let closeHandler: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error('ws timeout'));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        async send(data: string) {
          ws.send(data);
        },
        async close() {
          ws.close();
        },
        onText(h) {
          textHandler = h;
        },
        onClose(h) {
          closeHandler = h;
        },
      });
    });
    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('ws error'));
    });
    ws.addEventListener('message', (ev) => {
      textHandler?.(typeof ev.data === 'string' ? ev.data : String(ev.data));
    });
    ws.addEventListener('close', () => {
      closeHandler?.();
    });
  });
}

function startMockCdpServer(
  handler: (req: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }) => unknown
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const sockets = new Set<Duplex>();
    const server = http.createServer();
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));

      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const payload = Buffer.alloc(len);
          if (masked) {
            const mask = buf.subarray(off, off + 4);
            const data = buf.subarray(off + 4, off + 4 + len);
            for (let i = 0; i < len; i++) payload[i] = data[i] ^ mask[i % 4];
          } else {
            buf.copy(payload, 0, off, off + len);
          }
          buf = buf.subarray(off + maskLen + len);
          if (opcode === 0x8) {
            socket.end();
            return;
          }
          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString('utf8'));
            const result = handler(msg);
            const out = Buffer.from(JSON.stringify({ id: msg.id, result }), 'utf8');
            let hdr: Buffer;
            if (out.length < 126) {
              hdr = Buffer.from([0x81, out.length]);
            } else if (out.length < 65536) {
              hdr = Buffer.alloc(4);
              hdr[0] = 0x81;
              hdr[1] = 126;
              hdr.writeUInt16BE(out.length, 2);
            } else {
              hdr = Buffer.alloc(10);
              hdr[0] = 0x81;
              hdr[1] = 127;
              hdr.writeBigUInt64BE(BigInt(out.length), 2);
            }
            socket.write(Buffer.concat([hdr, out]));
          }
        }
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `ws://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

test('Userscript contains zero WeixinJSBridge hooks and zero ensureOpenId network timer', () => {
  const src = fs.readFileSync(CLEAN_USERSCRIPT_PATH, 'utf8');
  assert.equal(src.includes('installBridgeHooks'), false);
  assert.equal(src.includes('WeixinJSBridge.invoke'), false);
  assert.equal(src.includes('acquireOpenId'), true); // only inside unused helper or check removed timer
  assert.equal(src.includes('_openIdHealScheduled'), false);
});

test('WGS-84 <-> GCJ-02 round-trip accuracy < 1 mm & track generator anchors 4 checkpoints', () => {
  const wgs = { lat: 30.8399996, lon: 121.5138322 };
  const gcj = convertCoord(wgs.lat, wgs.lon, 'wgs84', 'gcj02');
  const back = convertCoord(gcj.lat, gcj.lon, 'gcj02', 'wgs84');
  assert.ok(haversineMeters(wgs.lat, wgs.lon, back.lat, back.lon) < 0.001);

  const wps = loadPresetWaypoints();
  const track = generateTrack({
    waypoints: wps,
    inputCrs: 'wgs84',
    outputCrs: 'gcj02',
    targetDistanceKm: 2.06,
    paceSecPerKm: 255,
    seed: 20261202,
  });
  assert.equal(track.summary.appDroppedOver7m, 0);
  assert.equal(track.checkpoints.length, 4);
  assert.ok(track.summary.appCountedKm >= 2.02);
});

test('Login-page non-injection guard: NEVER injects while on pages/login/index, injects & finishes after login', async () => {
  let routeReads = 0;
  let injectedCount = 0;
  let startedRun = false;
  let emittedPoints = 0;
  let checkedInCount = 0;
  let finished = false;
  let greenCount = 0;
  let modalSeq = 0;

  const mock = await startMockCdpServer((req) => {
    if (req.method === 'Target.getTargets') {
      return {
        targetInfos: [
          {
            targetId: 't1',
            type: 'page',
            title: '体锻打卡',
            url: 'https://servicewechat.com/wx793a91cb16d89ad0/36/page-frame.html',
          },
        ],
      };
    }
    if (req.method === 'Target.attachToTarget') {
      return { sessionId: 'sess-app' };
    }
    if (req.method === 'Runtime.evaluate') {
      const expr = String(req.params?.expression || '');
      if (expr.includes('hasWxOnLocationChange')) {
        const isSess = req.sessionId === 'sess-app';
        return {
          result: {
            value: {
              href: isSess ? 'https://servicewechat.com/wx793a91cb16d89ad0/36/page-frame.html' : 'about:blank',
              hasWx: isSess,
              hasWxOnLocationChange: isSess,
              hasBridge: isSess,
              hasGetCurrentPages: isSess,
              pages: isSess ? ['pages/login/index'] : [],
              hasMock: injectedCount > 0,
              mockStatus: null,
            },
          },
        };
      }
      if (expr.includes('activeRoute: pages.length > 0')) {
        routeReads++;
        // First 2 read-only polls remain on pages/login/index -> must NOT trigger injection!
        if (routeReads <= 2) {
          assert.equal(injectedCount, 0, 'Userscript must NOT be injected while on pages/login/index');
          return { result: { value: { pages: ['pages/login/index'], activeRoute: 'pages/login/index' } } };
        }
        return { result: { value: { pages: ['pages/index/index', 'pages/run/index'], activeRoute: 'pages/run/index' } } };
      }
      if (expr.includes('MOCK_USERSCRIPT_MARKER')) {
        assert.ok(routeReads >= 3, 'Userscript must only be injected AFTER leaving pages/login/index');
        injectedCount++;
        return { result: { value: true } };
      }
      if (expr.includes('setStartPosition') || expr.includes('setModalPolicy')) {
        return { result: { value: { ok: true } } };
      }
      if (expr.includes('triggerStart')) {
        startedRun = true;
        return { result: { value: { ok: true, motion_status: 1 } } };
      }
      if (expr.includes('emitLocation')) {
        emittedPoints++;
        return {
          result: {
            value: {
              ok: true,
              delivered: 1,
              pageSummary: {
                activeRoute: 'pages/run/index',
                runPage: {
                  motion_status: 1,
                  tot2: 2.05,
                  progress: 2.0,
                  value: 102.5,
                  greenCount,
                  pointCount: emittedPoints,
                },
              },
            },
          },
        };
      }
      if (expr.includes('triggerCheckin')) {
        checkedInCount++;
        const before = greenCount;
        greenCount = Math.min(1, greenCount + 1);
        return {
          result: {
            value: {
              ok: true,
              beforeGreenCount: before,
              beforeAfterStar: '经过',
              modalSeq: ++modalSeq,
            },
          },
        };
      }
      if (expr.includes('triggerFinish')) {
        finished = true;
        return {
          result: {
            value: { ok: true, tot2: 2.05, progress: 2.0, greenCount: 1, modalSeq: ++modalSeq },
          },
        };
      }
      if (expr.includes('__shnuMock.status()')) {
        return {
          result: {
            value: {
              version: 1,
              active: true,
              streaming: true,
              hooks: { 'wx.onLocationChange': 'defineProperty' },
              listenerCount: 1,
              bridgeListenerCount: 0,
              eventsSent: emittedPoints,
              pageSummary: {
                hasGetCurrentPages: true,
                pages: finished ? ['pages/index/index'] : ['pages/index/index', 'pages/run/index'],
                activeRoute: finished ? 'pages/index/index' : 'pages/run/index',
                runPage: finished
                  ? null
                  : {
                      motion_status: startedRun ? 1 : 0,
                      afterStar: greenCount > 0 ? '已完成' : '经过',
                      tot2: 2.05,
                      progress: 2.0,
                      value: 102.5,
                      greenCount,
                      pointCount: emittedPoints,
                      markers: [
                        {
                          id: 'an2',
                          title: 'CP1',
                          latitude: 30.837721,
                          longitude: 121.518181,
                          green: greenCount > 0,
                        },
                      ],
                    },
              },
              lastModals: [],
            },
          },
        };
      }
    }
    return { result: { value: null } };
  });

  const savedFiles = new Map<string, string>();
  const miniRoute = JSON.stringify({
    meta: { name: 'MiniTest' },
    summary: { outputCrs: 'gcj02' },
    checkpoints: [{ checkpoint: 1, name: 'CP1', lat: 30.837721, lon: 121.518181 }],
    points: [
      { latitude: 30.837721, longitude: 121.518181, speed: 3.5, timestamp: 1700000000000 },
      { latitude: 30.837750, longitude: 121.518181, speed: 3.5, timestamp: 1700000001000 },
    ],
  });
  savedFiles.set('mini.json', miniRoute);

  const bridge: WailsHostBridge = {
    async bootstrap() {
      return {
        version: '2.0.2',
        root: 'C:\\mock',
        data_dir: 'C:\\mock\\data',
        runtime_dir: 'C:\\mock\\runtime\\5.10.7300.414',
        runtime_exists: true,
        routes_dir: 'C:\\mock\\routes',
        dump_url: 'http://127.0.0.1:8788',
        dump_reachable: true,
        sessions: [{ session_id: 's1', active_appid: 'wx793a91cb16d89ad0', cdp_websocket: mock.url, state: 'debug_ready' }],
        logs: [],
      };
    },
    async runtimeHealth() {
      return {
        runtime_exists: true,
        dump_url: 'http://127.0.0.1:8788',
        dump_reachable: true,
        sessions: [{ session_id: 's1', active_appid: 'wx793a91cb16d89ad0', cdp_websocket: mock.url, state: 'debug_ready' }],
      };
    },
    async sessions() {
      return [{ session_id: 's1', active_appid: 'wx793a91cb16d89ad0', cdp_websocket: mock.url, state: 'debug_ready' }];
    },
    async startLogin() {
      return { healthy: true };
    },
    async loginStatus() {
      return {
        accounts: [{ id: 'pcmgr:1001', openid: '', provider: 'pcmgr', provider_name: '电脑管家', nickname: 'Tester', online: true, current: true }],
        login_service: { healthy: true, running: true },
      };
    },
    async loginChannels() {
      return {
        channels: [{ id: 'pcmgr', name: '电脑管家', available: true, default: true }],
      };
    },
    async refreshAccount() {
      return { ok: true };
    },
    async selectAccount() {},
    async deleteAccount() {
      return { ok: true };
    },
    async qrCreate() {
      return { session_id: 'qr1', image_base64: 'data:image/png;base64,AA==', ttl_seconds: 240, expires_at: Date.now() + 240000 };
    },
    async qrPoll() {
      return { status: 'waiting' };
    },
    async qrConfirm() {
      return { status: 'confirmed' };
    },
    async launchMiniProgram() {
      return { session_id: 's1', active_appid: 'wx793a91cb16d89ad0', cdp_websocket: mock.url, state: 'debug_ready' };
    },
    async closeSession() {
      return { ok: true };
    },
    async listRoutes(): Promise<RouteItem[]> {
      return Array.from(savedFiles.entries()).map(([name, c]) => ({ name, path: name, size: c.length }));
    },
    async readRoute(p: string) {
      const content = savedFiles.get(p);
      if (!content) throw new Error('not found');
      return content;
    },
    async saveRoute(name: string, content: string) {
      savedFiles.set(name, content);
    },
    async openRoutesFolder() {},
    wsConnect: (url, ms) => createNodeWsConnection(url, ms),
  };

  try {
    const stages: string[] = [];
    const ctrl = new CampusRunController(
      bridge,
      { userscriptSource: '/* MOCK_USERSCRIPT_MARKER */', presetWaypoints: loadPresetWaypoints() },
      { onTelemetry: (t) => stages.push(t.stage) }
    );
    await ctrl.init();
    await ctrl.oneClickLaunchAndRun({
      routePath: 'mini.json',
      autoCheckin: true,
      autoFinish: true,
      autoStart: true,
    });

    // Wait for playback to finish (2 points + login wait + auto-checkin + auto-finish)
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && ctrl.getTelemetry().running) {
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.ok(stages.includes('等待学号登录'), `Expected login wait stage, got: ${stages.join(', ')}`);
    assert.equal(injectedCount, 1);
    assert.equal(startedRun, true);
    assert.equal(emittedPoints, 2);
    assert.equal(checkedInCount, 1);
    assert.equal(finished, true);
    assert.equal(ctrl.getTelemetry().stage, '已自动提交');
  } finally {
    await mock.close();
  }
});

test('Parse default SHNU JSON route cleanly with zero >7m steps', () => {
  const raw = fs.readFileSync(DEFAULT_JSON_PATH, 'utf8');
  const loaded = parseRouteContent(raw, 'shnu_fengxian_2km_gcj02.json', DEFAULT_JSON_PATH, 'auto');
  assert.ok(loaded.points.length > 400);
  assert.equal(loaded.over7Count, 0);
  assert.equal(loaded.checkpoints.length, 4);
});

test('Concurrent launch and starting empty-target bridge NEVER trigger closeSession kill', async () => {
  // Mock CDP bridge accepting WS connections while Mini Program page targets are still empty
  // (exact fingerprint of sessions\\5cdc9b346ccb1e74 during 15s cold-start silence).
  const emptyBridge = await startMockCdpServer((req) => {
    if (req.method === 'Target.getTargets') {
      return { targetInfos: [] };
    }
    return { result: { value: null } };
  });

  let closeCalls = 0;
  let releaseLaunch!: () => void;
  const launchGate = new Promise<void>((r) => {
    releaseLaunch = r;
  });

  const bridge: WailsHostBridge = {
    async bootstrap() {
      return {
        version: '2.0.2',
        root: 'C:\\mock',
        data_dir: 'C:\\mock\\data',
        runtime_dir: 'C:\\mock\\runtime\\5.10.7300.414',
        runtime_exists: true,
        routes_dir: 'C:\\mock\\routes',
        dump_url: 'http://127.0.0.1:18788',
        dump_reachable: true,
        sessions: [],
        logs: [],
      };
    },
    async runtimeHealth() {
      return { runtime_exists: true, dump_url: 'http://127.0.0.1:18788', dump_reachable: true, sessions: [] };
    },
    async sessions() {
      return [];
    },
    async startLogin() {
      return { healthy: true };
    },
    async loginStatus() {
      return { accounts: [{ id: 'pcmgr:1001', openid: '', provider: 'pcmgr', nickname: 'Tester', online: true, current: true }] };
    },
    async loginChannels() {
      return { channels: [{ id: 'pcmgr', name: '电脑管家', available: true, default: true }] };
    },
    async refreshAccount() {
      return { ok: true };
    },
    async selectAccount() {},
    async deleteAccount() {
      return { ok: true };
    },
    async qrCreate() {
      return { session_id: 'qr1', image_base64: '', ttl_seconds: 240, expires_at: Date.now() + 240000 };
    },
    async qrPoll() {
      return { status: 'waiting' };
    },
    async qrConfirm() {
      return { status: 'confirmed' };
    },
    async launchMiniProgram() {
      await launchGate;
      return { session_id: 's-new', active_appid: 'wx793a91cb16d89ad0', cdp_websocket: emptyBridge.url, state: 'debug_ready' };
    },
    async closeSession() {
      closeCalls++;
      return { ok: true };
    },
    async listRoutes() {
      return [];
    },
    async readRoute() {
      return '';
    },
    async saveRoute() {},
    async openRoutesFolder() {},
    wsConnect: (url, ms) => createNodeWsConnection(url, ms),
  };

  try {
    const ctrl = new CampusRunController(bridge, {
      userscriptSource: '',
      presetWaypoints: loadPresetWaypoints(),
    });

    // 1. Probe against open bridge with empty targets must classify as 'starting', not 'dead'.
    const probeState = await ctrl.probeCDPLive(emptyBridge.url);
    assert.equal(probeState, 'starting');

    // 2. Concurrent second click while first launch is in flight must reject without calling closeSession.
    const first = ctrl.ensureMiniProgramLaunched();
    await new Promise((r) => setTimeout(r, 40));
    await assert.rejects(() => ctrl.launchMiniProgramOnly(), /正在拉起中/);
    assert.equal(closeCalls, 0);

    releaseLaunch();
    await first;
    assert.equal(closeCalls, 0);

    // 3. A separate controller seeing an already-starting session must also refuse to closeSession.
    const bridgeWithStarting: WailsHostBridge = {
      ...bridge,
      async sessions() {
        return [
          {
            session_id: '5cdc9b346ccb1e74',
            appid: 'wx1644df8e4fe6f725',
            requested_appid: 'wx793a91cb16d89ad0',
            state: 'starting',
            created_at: Date.now() / 1000 - 8,
            cdp_websocket: emptyBridge.url,
          },
        ];
      },
    };
    const ctrl2 = new CampusRunController(bridgeWithStarting, {
      userscriptSource: '',
      presetWaypoints: loadPresetWaypoints(),
    });
    await assert.rejects(() => ctrl2.ensureMiniProgramLaunched(), /正在初始化启动中/);
    assert.equal(closeCalls, 0);
  } finally {
    await emptyBridge.close();
  }
});
