import type {
  BootstrapResp,
  LoginChannelsResp,
  LoginStatusResp,
  QRCreateResp,
  QRPollResp,
  RouteItem,
  RuntimeHealthResp,
  RuntimeSession,
} from './types';

export interface WsConnection {
  send(data: string): Promise<void>;
  close(): Promise<void>;
  onText(handler: (text: string) => void): void;
  onClose(handler: () => void): void;
}

export interface WailsHostBridge {
  bootstrap(): Promise<BootstrapResp>;
  runtimeHealth(): Promise<RuntimeHealthResp>;
  sessions(): Promise<RuntimeSession[]>;
  startLogin(): Promise<{ healthy: boolean; url?: string; error?: string }>;
  loginStatus(): Promise<LoginStatusResp>;
  loginChannels(): Promise<LoginChannelsResp>;
  refreshAccount(): Promise<Record<string, unknown>>;
  selectAccount(ref: string): Promise<void>;
  deleteAccount(ref: string): Promise<{ ok: boolean; reason?: string }>;
  qrCreate(channel?: string): Promise<QRCreateResp>;
  qrPoll(sessionId: string): Promise<QRPollResp>;
  qrConfirm(sessionId: string): Promise<Record<string, unknown>>;
  launchMiniProgram(appid: string, hide: boolean): Promise<RuntimeSession>;
  closeSession(sessionId: string): Promise<Record<string, unknown>>;
  listRoutes(): Promise<RouteItem[]>;
  readRoute(nameOrPath: string): Promise<string>;
  saveRoute(name: string, content: string): Promise<void>;
  openRoutesFolder(): Promise<void>;
  onBackendLog?(handler: (line: string) => void): () => void;
  wsConnect(url: string, timeoutMs?: number): Promise<WsConnection>;
}

function callBackend<T>(method: string, ...args: unknown[]): Promise<T> {
  const fn = window.go?.main?.Backend?.[method];
  if (typeof fn !== 'function') {
    return Promise.reject(new Error(`Wails Backend.${method} 不可用`));
  }
  return fn(...args) as Promise<T>;
}

export function createBrowserWebSocket(url: string, timeoutMs = 10_000): Promise<WsConnection> {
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
      reject(new Error(`WebSocket 连接超时 (${timeoutMs} ms): ${url}`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        async send(data: string): Promise<void> {
          if (ws.readyState !== WebSocket.OPEN) {
            throw new Error('CDP WebSocket is not open');
          }
          ws.send(data);
        },
        async close(): Promise<void> {
          try {
            ws.close();
          } catch {
            // ignore
          }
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
      reject(new Error(`WebSocket 连接失败: ${url}`));
    });

    ws.addEventListener('message', (ev) => {
      const txt = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
      textHandler?.(txt);
    });

    ws.addEventListener('close', () => {
      closeHandler?.();
    });
  });
}

export function createWailsHostBridge(): WailsHostBridge {
  return {
    bootstrap: () => callBackend<BootstrapResp>('Bootstrap'),
    runtimeHealth: () => callBackend<RuntimeHealthResp>('RuntimeHealth'),
    sessions: () => callBackend<RuntimeSession[]>('Sessions'),
    startLogin: () => callBackend<{ healthy: boolean; url?: string; error?: string }>('StartLogin'),
    loginStatus: () => callBackend<LoginStatusResp>('LoginStatus'),
    loginChannels: () => callBackend<LoginChannelsResp>('LoginChannels'),
    refreshAccount: () => callBackend<Record<string, unknown>>('RefreshAccount'),
    selectAccount: (ref: string) => callBackend<void>('SelectAccount', ref),
    deleteAccount: (ref: string) =>
      callBackend<{ ok: boolean; reason?: string }>('DeleteAccount', ref),
    qrCreate: (channel = '') => callBackend<QRCreateResp>('QRCreate', channel),
    qrPoll: (sessionId: string) => callBackend<QRPollResp>('QRPoll', sessionId),
    qrConfirm: (sessionId: string) => callBackend<Record<string, unknown>>('QRConfirm', sessionId),
    launchMiniProgram: (appid: string, hide: boolean) =>
      callBackend<RuntimeSession>('LaunchMiniProgram', appid, hide),
    closeSession: (sessionId: string) =>
      callBackend<Record<string, unknown>>('CloseSession', sessionId),
    listRoutes: () => callBackend<RouteItem[]>('ListRoutes'),
    readRoute: (nameOrPath: string) => callBackend<string>('ReadRoute', nameOrPath),
    saveRoute: (name: string, content: string) => callBackend<void>('SaveRoute', name, content),
    openRoutesFolder: () => callBackend<void>('OpenRoutesFolder'),
    onBackendLog(handler: (line: string) => void): () => void {
      if (typeof window.runtime?.EventsOn === 'function') {
        return window.runtime.EventsOn('wmpf:log', (line: unknown) => {
          if (typeof line === 'string' && line.trim()) {
            handler(line);
          }
        });
      }
      return () => {};
    },
    wsConnect: (url: string, timeoutMs = 10_000) => createBrowserWebSocket(url, timeoutMs),
  };
}
