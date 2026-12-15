import './styles.css';
import userscriptSource from '../assets/wmpf-gps-userscript.js?raw';
import presetWaypointsRaw from '../assets/shnu_fengxian_waypoints_wgs84.json';
import { createWailsHostBridge } from './lib/wailsBridge';
import { CampusRunController, extractSessionWsUrl, isSessionActivelyStarting } from './lib/runner';
import type {
  LogEntry,
  LoginStatusResp,
  RouteItem,
  RunOptions,
  RunnerTelemetry,
  RuntimeHealthResp,
  Waypoint,
} from './lib/types';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const presetWaypoints: Waypoint[] = Array.isArray(presetWaypointsRaw)
  ? (presetWaypointsRaw as Waypoint[])
  : (((presetWaypointsRaw as { waypoints?: Waypoint[] }).waypoints ?? []) as Waypoint[]);

let qrGen = 0;
let qrTimer: ReturnType<typeof setInterval> | null = null;
let allLogs: LogEntry[] = [];
let pollBusy = false;
let launchActionBusy = false;
let lastTelemetry: RunnerTelemetry | null = null;
let lastDumpReachable = false;
let startupInitActive = true;
const CHANNEL_STORAGE_KEY = 'shnuQrChannel';
const HIDDEN_CHANNEL_TOKENS = new Set([
  'appstore',
  'yyb',
  '应用宝',
  'qbbrowser',
  'qqbrowser',
  'qq',
  'qq浏览器',
  'qq 浏览器',
]);
const ONE_CLICK_LABEL = '🚀 一键拉起小程序并等待登录后开跑';
const MAX_CONSOLE_LINES = 1000;

function syncActionButtons(): void {
  const launching = launchActionBusy || Boolean(lastTelemetry?.launching);
  const running = Boolean(lastTelemetry?.running);
  const btnOneClick = byId<HTMLButtonElement>('btnOneClick');
  btnOneClick.disabled = launching || running;
  btnOneClick.textContent = launching ? `⏳ ${lastTelemetry?.stage || '正在拉起小程序'}…` : ONE_CLICK_LABEL;
  byId<HTMLButtonElement>('btnLaunchOnly').disabled = launching;
  byId<HTMLButtonElement>('btnRunOnly').disabled = launching || running;
  byId<HTMLButtonElement>('btnStopRunner').disabled = !running;
  byId<HTMLButtonElement>('btnCloseApp').disabled = launching;
}

function appendLog(entry: LogEntry): void {
  if (!entry || !entry.message) return;
  allLogs.push(entry);
  if (allLogs.length > MAX_CONSOLE_LINES) allLogs = allLogs.slice(-MAX_CONSOLE_LINES);
  const box = byId<HTMLDivElement>('console');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 28;
  const div = document.createElement('div');
  div.className = 'log-line ' + (entry.level || 'info');
  div.innerHTML =
    `<span class="log-t">${escapeHtml(entry.time || '--:--:--')}</span>` +
    `<span class="log-src">[${escapeHtml(entry.source || 'app')}]</span>` +
    `<span class="log-msg">${escapeHtml(entry.message)}</span>`;
  box.appendChild(div);
  while (box.children.length > MAX_CONSOLE_LINES) box.removeChild(box.firstChild!);
  if (nearBottom) {
    box.scrollTop = box.scrollHeight;
  }
}

function renderTelemetry(tel: RunnerTelemetry): void {
  lastTelemetry = tel;
  const stage = tel.stage || '待机';
  const pillStage = byId<HTMLSpanElement>('pillStage');
  pillStage.innerHTML = `<span class="dot"></span>${escapeHtml(stage)}`;
  pillStage.className = 'pill ' + (tel.running || tel.launching ? 'busy' : stage === '已自动提交' ? 'up' : '');

  const target = tel.targetKm > 0 ? tel.targetKm : 2.0;
  const km = Number(tel.mileageKm || 0);
  const pct = tel.progressPct > 0 ? tel.progressPct : Math.min(100, (km / target) * 100);

  byId('mMileage').textContent = `${km.toFixed(2)} / ${target.toFixed(2)} km`;
  byId('mSpeed').textContent = `${Number(tel.speedMps || 0).toFixed(2)} m/s`;
  byId('mTime').textContent = `${tel.elapsed || '00:00'} · ${tel.pointIndex || 0}/${tel.pointTotal || 0}`;
  byId('mGreen').textContent = `${tel.greenCount || 0} / ${tel.totalCps || 4}`;
  byId('mPct').textContent = `${pct.toFixed(1)}%`;
  byId<HTMLDivElement>('progFill').style.width = `${Math.max(0, Math.min(100, pct))}%`;

  const pills = byId('cpPills').querySelectorAll('.cp-pill');
  pills.forEach((p, idx) => {
    p.classList.toggle('green', idx < (tel.greenCount || 0));
  });
  if (tel.nextCpStatus) {
    byId('nextCpHint').textContent = tel.nextCpStatus;
  }
  syncActionButtons();
}

const controller = new CampusRunController(
  createWailsHostBridge(),
  { userscriptSource, presetWaypoints },
  { onLog: appendLog, onTelemetry: renderTelemetry }
);

function renderHealth(h: RuntimeHealthResp): void {
  const pRt = byId('pillRuntime');
  pRt.className = 'pill' + (h.runtime_exists ? ' up' : '');
  pRt.innerHTML = `<span class="dot"></span>运行库${h.runtime_exists ? '就绪' : '缺失'}`;

  const pDump = byId('pillDump');
  if (h.bundle_ready === false) {
    startupInitActive = true;
    pDump.className = 'pill busy';
    pDump.innerHTML = `<span class="dot"></span>${escapeHtml(h.bundle_status || '释放组件中…')}`;
    const accBox = byId('accList');
    if (!accBox.querySelector('.acc-item')) {
      accBox.innerHTML = `<div class="hint">${escapeHtml(h.bundle_status || '正在释放内置运行组件…')}</div>`;
    }
  } else if (h.dump_reachable) {
    startupInitActive = false;
    pDump.className = 'pill up';
    pDump.innerHTML = `<span class="dot"></span>授权服务`;
  } else {
    startupInitActive = true;
    pDump.className = 'pill busy';
    pDump.innerHTML = `<span class="dot"></span>启动授权服务…`;
    const accBox = byId('accList');
    if (!accBox.querySelector('.acc-item')) {
      accBox.innerHTML = '<div class="hint">正在启动本地授权服务…</div>';
    }
  }

  const sessions = Array.isArray(h.sessions) ? h.sessions : [];
  const active = extractSessionWsUrl(sessions);
  const starting = !active && sessions.some((s) => isSessionActivelyStarting(s));
  const pCdp = byId('pillCdp');
  if (active) {
    pCdp.className = 'pill up';
    pCdp.innerHTML = `<span class="dot"></span>小程序已运行`;
  } else if (starting || launchActionBusy || lastTelemetry?.launching) {
    pCdp.className = 'pill busy';
    pCdp.innerHTML = `<span class="dot"></span>小程序启动中…`;
  } else {
    pCdp.className = 'pill';
    pCdp.innerHTML = `<span class="dot"></span>小程序未启动`;
  }
}

function renderAccounts(data: LoginStatusResp): void {
  const box = byId<HTMLDivElement>('accList');
  const healthy = data?.login_service?.healthy !== false;
  if (!healthy && data?.diagnostic?.message) {
    box.innerHTML = `<div class="hint">${escapeHtml(data.diagnostic.message)}</div>`;
    return;
  }
  const list = Array.isArray(data?.accounts) ? data.accounts : [];
  if (list.length === 0) {
    box.innerHTML = '<div class="hint">尚无已保存微信账号，请在下方扫码登录。</div>';
    return;
  }
  box.innerHTML = '';
  for (const acc of list) {
    const ref = acc.id || acc.identity || acc.openid || '';
    if (!ref) continue;
    const isCur = Boolean(
      acc.current ||
        (data.selected_account &&
          (ref === data.selected_account || (acc.openid && acc.openid === data.selected_account)))
    );
    const displayName = acc.nickname || acc.nickName || acc.openid || ref;
    const item = document.createElement('div');
    item.className = 'acc-item' + (isCur ? ' current' : '');
    const avatarHtml = acc.avatar
      ? `<img class="acc-avatar" src="${escapeHtml(acc.avatar)}" />`
      : '<div class="acc-avatar"></div>';
    const chanBadge = acc.provider_name
      ? `<span class="tag chan">${escapeHtml(acc.provider_name)}</span>`
      : '';
    item.innerHTML =
      avatarHtml +
      '<div class="acc-meta">' +
      `<div class="acc-name">${escapeHtml(displayName)}</div>` +
      '<div class="acc-sub">' +
      `<span class="tag ${acc.online ? 'online' : 'offline'}">${acc.online ? '在线' : '离线'}</span>` +
      chanBadge +
      (isCur ? '<span class="tag cur">当前</span>' : '') +
      '</div></div>' +
      '<div class="btn-row">' +
      (isCur ? '' : `<button class="btn sm" data-act="select" data-ref="${escapeHtml(ref)}">切换</button>`) +
      `<button class="btn sm danger" data-act="delete" data-ref="${escapeHtml(ref)}" aria-label="删除账号" title="删除账号">×</button>` +
      '</div>';

    const sw = item.querySelector<HTMLButtonElement>('button[data-act="select"]');
    if (sw) {
      sw.addEventListener('click', async () => {
        sw.disabled = true;
        try {
          const updated = await controller.selectAccount(ref);
          renderAccounts(updated);
        } catch (e) {
          controller.appendLog('err', 'ui', `切换账号失败: ${errMsg(e)}`);
        }
      });
    }
    const del = item.querySelector<HTMLButtonElement>('button[data-act="delete"]');
    if (del) {
      del.addEventListener('click', async () => {
        del.disabled = true;
        try {
          const updated = await controller.deleteAccount(ref);
          renderAccounts(updated);
        } catch (e) {
          controller.appendLog('err', 'ui', `移除账号失败: ${errMsg(e)}`);
        }
      });
    }
    box.appendChild(item);
  }
}

function isHiddenLoginChannel(id?: string, name?: string): boolean {
  return (
    HIDDEN_CHANNEL_TOKENS.has(String(id || '').trim().toLowerCase()) ||
    HIDDEN_CHANNEL_TOKENS.has(String(name || '').trim().toLowerCase())
  );
}

function selectedLoginChannel(): string {
  const sel = byId<HTMLSelectElement>('qrChannelSelect');
  return sel.value || 'pcmgr';
}

async function loadChannels(): Promise<void> {
  const row = byId<HTMLDivElement>('qrChannelRow');
  const sel = byId<HTMLSelectElement>('qrChannelSelect');
  try {
    const raw = await controller.getLoginChannels();
    const channels = raw.filter((c) => c.available !== false && !isHiddenLoginChannel(c.id, c.name));
    if (channels.length === 0) {
      row.style.display = 'none';
      return;
    }
    const prev = sel.value || localStorage.getItem(CHANNEL_STORAGE_KEY) || '';
    sel.innerHTML = '';
    for (const ch of channels) {
      const opt = document.createElement('option');
      opt.value = ch.id;
      opt.textContent = ch.name || ch.id;
      sel.appendChild(opt);
    }
    if (prev && channels.some((c) => c.id === prev)) {
      sel.value = prev;
    } else {
      const preferred =
        channels.find((c) => c.default) ||
        channels.find((c) => c.id === 'pcmgr') ||
        channels[0];
      sel.value = preferred.id;
    }
    row.style.display = 'flex';
  } catch {
    // Keep hidden until sidecar is ready.
  }
}

function formatRouteLabel(r: RouteItem): string {
  const kb = (r.size / 1024).toFixed(1) + ' KB';
  if (r.name === 'shnu_fengxian_2km_gcj02.json') {
    return `【默认推荐】奉贤 2km 完整轨迹 (GCJ-02 JSON · ${kb})`;
  }
  return `${r.name} (${kb})`;
}

async function loadRoutes(): Promise<void> {
  try {
    const items = await controller.listRoutes();
    const sel = byId<HTMLSelectElement>('routeSelect');
    const prev = sel.value;
    sel.innerHTML = '';
    for (const r of items) {
      const opt = document.createElement('option');
      opt.value = r.path;
      opt.textContent = formatRouteLabel(r);
      sel.appendChild(opt);
    }
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  } catch (e) {
    controller.appendLog('err', 'ui', `读取路线列表失败: ${errMsg(e)}`);
  }
}

async function refreshAll(): Promise<void> {
  try {
    const [h, acc] = await Promise.all([controller.getRuntimeHealth(), controller.getLoginStatus()]);
    renderHealth(h);
    renderAccounts(acc);
  } catch {
    // ignore transient poll error
  }
}

async function pollLoop(gen: number, sessionId: string): Promise<void> {
  while (gen === qrGen) {
    try {
      const res = await controller.pollQR(sessionId);
      if (gen !== qrGen) return;
      const st = res.status || '';
      if (st === 'waiting' || st === 'pending' || st === '') {
        byId('qrStatus').textContent = '等待手机微信扫描…';
      } else if (st === 'authorized' || st === 'scanned') {
        byId('qrBox').className = 'qr-box ready scanned';
        byId('qrStatus').textContent = '已扫码，请在手机上点击确认登录';
      } else if (st === 'confirmed') {
        if (qrTimer) {
          clearInterval(qrTimer);
          qrTimer = null;
        }
        const box = byId('qrBox');
        box.className = 'qr-box done';
        box.textContent = '✓ 登录成功';
        byId<HTMLDivElement>('qrBarFill').style.width = '100%';
        byId('qrStatus').textContent = `登录成功：${res.nickname || res.openid || res.id || '微信账号'}`;
        const acc = await controller.getLoginStatus();
        renderAccounts(acc);
        return;
      } else if (st === 'expired' || st === 'cancelled' || st === 'canceled') {
        if (qrTimer) {
          clearInterval(qrTimer);
          qrTimer = null;
        }
        const box = byId('qrBox');
        box.className = 'qr-box';
        box.textContent = st === 'expired' ? '二维码已过期' : '已取消登录';
        byId('qrStatus').textContent = '请重新点击「生成二维码」';
        return;
      }
    } catch (e) {
      if (gen !== qrGen) return;
      if (qrTimer) {
        clearInterval(qrTimer);
        qrTimer = null;
      }
      byId('qrStatus').textContent = `轮询中断: ${errMsg(e)}`;
      return;
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

async function createQR(): Promise<void> {
  const gen = ++qrGen;
  if (qrTimer) {
    clearInterval(qrTimer);
    qrTimer = null;
  }
  const box = byId('qrBox');
  const btn = byId<HTMLButtonElement>('btnCreateQr');
  const chanSel = byId<HTMLSelectElement>('qrChannelSelect');
  const channel = selectedLoginChannel();
  box.className = 'qr-box';
  box.textContent = '正在请求登录二维码…';
  byId('qrStatus').textContent = '正在生成二维码…';
  byId<HTMLDivElement>('qrBarFill').style.width = '0%';
  btn.disabled = true;
  chanSel.disabled = true;

  try {
    const qr = await controller.createQR(channel);
    if (gen !== qrGen) return;
    box.className = 'qr-box ready';
    box.innerHTML = `<img src="${escapeHtml(qr.image_base64)}" alt="微信登录二维码" />`;
    const chanLabel = qr.channel_name || channel;
    byId('qrStatus').textContent = chanLabel
      ? `请使用手机微信扫描二维码（${chanLabel}）`
      : '请使用手机微信扫描二维码';
    const totalMs = Math.max(30_000, (qr.ttl_seconds || 240) * 1000);
    const startMs = Date.now();
    qrTimer = setInterval(() => {
      if (gen !== qrGen) {
        if (qrTimer) clearInterval(qrTimer);
        return;
      }
      const pct = Math.min(100, ((Date.now() - startMs) / totalMs) * 100);
      byId<HTMLDivElement>('qrBarFill').style.width = `${pct.toFixed(1)}%`;
    }, 500);
    void pollLoop(gen, qr.session_id);
  } catch (e) {
    box.className = 'qr-box';
    box.textContent = '生成失败';
    byId('qrStatus').textContent = `失败: ${errMsg(e)}`;
  } finally {
    btn.disabled = false;
    chanSel.disabled = false;
  }
}

function readRunOptions(): RunOptions {
  return {
    routePath: byId<HTMLSelectElement>('routeSelect').value,
    autoCheckin: byId<HTMLInputElement>('chkAutoCheckin').checked,
    autoFinish: byId<HTMLInputElement>('chkAutoFinish').checked,
    autoStart: byId<HTMLInputElement>('chkAutoStart').checked,
    force: false,
  };
}

function wireEvents(): void {
  byId('btnCreateQr').addEventListener('click', () => {
    void createQR();
  });
  byId<HTMLSelectElement>('qrChannelSelect').addEventListener('change', (ev) => {
    const val = (ev.target as HTMLSelectElement).value;
    if (val) localStorage.setItem(CHANNEL_STORAGE_KEY, val);
  });

  const closeKeepAliveModal = () => byId('keepAliveModal').classList.remove('open');
  byId('btnKeepAliveHelp').addEventListener('click', () => byId('keepAliveModal').classList.add('open'));
  byId('btnCloseKeepAliveModal').addEventListener('click', closeKeepAliveModal);
  byId('btnOkKeepAliveModal').addEventListener('click', closeKeepAliveModal);
  byId('keepAliveModal').addEventListener('click', (ev) => {
    if (ev.target === byId('keepAliveModal')) closeKeepAliveModal();
  });

  byId('btnRefreshAcc').addEventListener('click', async () => {
    const btn = byId<HTMLButtonElement>('btnRefreshAcc');
    btn.disabled = true;
    try {
      const acc = await controller.refreshAccount();
      renderAccounts(acc);
    } catch (e) {
      controller.appendLog('err', 'ui', `账号刷新失败: ${errMsg(e)}`);
    } finally {
      btn.disabled = false;
    }
  });

  byId('btnNewSeed').addEventListener('click', async () => {
    const btn = byId<HTMLButtonElement>('btnNewSeed');
    btn.disabled = true;
    try {
      const pm = Number(byId<HTMLInputElement>('paceMin').value) || 4;
      const ps = Number(byId<HTMLInputElement>('paceSec').value) || 15;
      await controller.regenerateRandomSeed(pm, ps, 2.06);
      await loadRoutes();
    } catch (e) {
      controller.appendLog('err', 'ui', `生成新种子失败: ${errMsg(e)}`);
    } finally {
      btn.disabled = false;
    }
  });

  byId('btnOpenRoutes').addEventListener('click', async () => {
    try {
      await controller.openRoutesFolder();
    } catch (e) {
      controller.appendLog('err', 'ui', errMsg(e));
    }
  });

  const closeSeedModal = () => byId('seedModal').classList.remove('open');
  byId('btnSeedHelp').addEventListener('click', () => byId('seedModal').classList.add('open'));
  byId('btnCloseSeedModal').addEventListener('click', closeSeedModal);
  byId('btnOkSeedModal').addEventListener('click', closeSeedModal);
  byId('seedModal').addEventListener('click', (ev) => {
    if (ev.target === byId('seedModal')) closeSeedModal();
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeSeedModal();
      closeKeepAliveModal();
    }
  });

  byId('btnReloadRoutes').addEventListener('click', async () => {
    await loadRoutes();
    controller.appendLog('info', 'ui', '已重新扫描本地 routes 目录');
  });

  byId('btnDumpMarkers').addEventListener('click', async () => {
    const btn = byId<HTMLButtonElement>('btnDumpMarkers');
    btn.disabled = true;
    try {
      await controller.dumpLiveMarkers();
    } catch (e) {
      controller.appendLog('err', 'ui', errMsg(e));
    } finally {
      btn.disabled = false;
    }
  });

  byId('btnOneClick').addEventListener('click', async () => {
    if (launchActionBusy) return;
    launchActionBusy = true;
    syncActionButtons();
    try {
      await controller.oneClickLaunchAndRun(readRunOptions());
    } catch (e) {
      controller.appendLog('err', 'ui', `启动失败: ${errMsg(e)}`);
    } finally {
      launchActionBusy = false;
      syncActionButtons();
    }
  });

  byId('btnLaunchOnly').addEventListener('click', async () => {
    if (launchActionBusy) return;
    launchActionBusy = true;
    syncActionButtons();
    try {
      await controller.launchMiniProgramOnly();
      await refreshAll();
    } catch (e) {
      controller.appendLog('err', 'ui', `打开小程序失败: ${errMsg(e)}`);
    } finally {
      launchActionBusy = false;
      syncActionButtons();
    }
  });

  byId('btnRunOnly').addEventListener('click', async () => {
    if (launchActionBusy) return;
    try {
      await controller.startRunnerOnly(readRunOptions());
    } catch (e) {
      controller.appendLog('err', 'ui', `启动脚本失败: ${errMsg(e)}`);
    }
  });

  byId('btnStopRunner').addEventListener('click', () => {
    controller.stopRunner();
  });

  byId('btnCloseApp').addEventListener('click', async () => {
    if (launchActionBusy) return;
    try {
      await controller.closeMiniProgram();
      await refreshAll();
    } catch (e) {
      controller.appendLog('err', 'ui', `关闭小程序失败: ${errMsg(e)}`);
    }
  });

  byId('btnClearLog').addEventListener('click', () => {
    allLogs = [];
    byId('console').innerHTML = '';
    controller.clearLogs();
  });

  byId('btnCopyLog').addEventListener('click', () => {
    const txt = allLogs.map((e) => `${e.time} [${e.source}] ${e.message}`).join('\n');
    navigator.clipboard
      .writeText(txt)
      .then(() => controller.appendLog('info', 'ui', '已复制全部日志到剪贴板'))
      .catch(() => {});
  });
}

window.addEventListener('DOMContentLoaded', async () => {
  wireEvents();
  try {
    await controller.init();
  } catch (e) {
    controller.appendLog('err', 'app', `初始化失败: ${errMsg(e)}`);
  }
  await loadRoutes();
  await refreshAll();
  await loadChannels();

  const pollHealth = async () => {
    if (pollBusy) return;
    pollBusy = true;
    try {
      const h = await controller.getRuntimeHealth();
      renderHealth(h);
      if (h.dump_reachable && !lastDumpReachable) {
        lastDumpReachable = true;
        const [acc] = await Promise.all([controller.getLoginStatus(), loadChannels()]);
        renderAccounts(acc);
      } else if (!h.dump_reachable) {
        lastDumpReachable = false;
      }
    } catch {
      // ignore
    } finally {
      pollBusy = false;
    }
    setTimeout(() => void pollHealth(), startupInitActive ? 700 : 2500);
  };
  setTimeout(() => void pollHealth(), 700);
});
