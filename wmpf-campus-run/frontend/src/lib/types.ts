export type Crs = 'wgs84' | 'gcj02';

export interface LatLon {
  lat: number;
  lon: number;
}

export interface Waypoint {
  lat: number;
  lon: number;
  name?: string;
  checkpoint?: number | null;
}

export interface RouteItem {
  name: string;
  path: string;
  size: number;
}

export interface RoutePoint {
  gcjLat: number;
  gcjLon: number;
  wgsLat: number;
  wgsLon: number;
  timeSec: number;
  speed: number;
}

export interface NormalizedCheckpoint {
  checkpoint: number;
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  alreadyGreen: boolean;
}

export interface LoadedRoute {
  name: string;
  path: string;
  sourceCrs: Crs;
  points: RoutePoint[];
  checkpoints: NormalizedCheckpoint[];
  totalKm: number;
  maxStepM: number;
  over7Count: number;
}

export interface TrackSummary {
  pointCount: number;
  passLengthMeters: number;
  totalMeters: number;
  totalKm: number;
  durationSec: number;
  avgPaceSecPerKm: number;
  minSpeedMps: number;
  maxSpeedMps: number;
  maxStepMeters: number;
  appCountedKm: number;
  appDroppedOver7m: number;
  appRejectedSteps: number;
  humanProfile: boolean;
  seed: number;
  inputCrs: string;
  outputCrs: string;
  intervalSec: number;
}

export interface AccountView {
  id?: string;
  identity?: string;
  openid?: string;
  provider?: string;
  provider_name?: string;
  nickname?: string;
  nickName?: string;
  avatar?: string;
  status?: string;
  online: boolean;
  current?: boolean;
  last_checked_at?: number;
}

export interface ChannelOption {
  id: string;
  name: string;
  available?: boolean;
  default?: boolean;
}

export interface LoginChannelsResp {
  channels?: ChannelOption[];
  error?: string;
}

export interface LoginStatusResp {
  accounts?: AccountView[];
  selected_account?: string;
  diagnostic?: {
    code?: string;
    message?: string;
    relogin_required?: boolean;
  };
  login_service?: {
    url?: string;
    running?: boolean;
    healthy?: boolean;
    version?: string;
    protocol?: string;
  };
  error?: string;
}

export interface RuntimeSession {
  session_id?: string;
  appid?: string;
  requested_appid?: string;
  active_appid?: string;
  state?: string;
  created_at?: number;
  worker_started?: boolean;
  host_connected?: boolean;
  login_ok?: boolean;
  setup_seen?: boolean;
  debug_connected?: boolean;
  cdp_websocket?: string;
  cdp_port?: number;
  launch_mode?: string;
  jumped?: boolean;
  ready_failure?: string;
  error?: string;
}

export interface BootstrapResp {
  version: string;
  root: string;
  data_dir: string;
  runtime_dir: string;
  runtime_exists: boolean;
  routes_dir: string;
  dump_url: string;
  dump_reachable: boolean;
  sessions: RuntimeSession[];
  logs: string[];
  bundle_ready?: boolean;
  bundle_status?: string;
  bundle_error?: string;
}

export interface RuntimeHealthResp {
  runtime_exists: boolean;
  dump_url: string;
  dump_reachable: boolean;
  sessions: RuntimeSession[];
  bundle_ready?: boolean;
  bundle_status?: string;
}

export interface QRCreateResp {
  session_id: string;
  image_base64: string;
  ttl_seconds: number;
  expires_at: number;
  product?: string;
  channel_name?: string;
  healthy?: boolean;
}

export interface QRPollResp {
  status: string;
  id?: string;
  nickname?: string;
  avatar?: string;
  openid?: string;
  provider?: string;
  provider_name?: string;
  message?: string;
}

export interface RunOptions {
  routePath: string;
  autoCheckin: boolean;
  autoFinish: boolean;
  autoStart: boolean;
  force?: boolean;
}

export type LogLevel = 'info' | 'ok' | 'warn' | 'err' | 'stage';

export interface LogEntry {
  seq: number;
  time: string;
  level: LogLevel;
  source: string;
  message: string;
}

export interface RunnerTelemetry {
  running: boolean;
  launching: boolean;
  stage: string;
  pointIndex: number;
  pointTotal: number;
  elapsed: string;
  speedMps: number;
  mileageKm: number;
  targetKm: number;
  progressPct: number;
  greenCount: number;
  totalCps: number;
  appPoints: number;
  nextCpStatus: string;
  rawTicker: string;
}

export interface LiveMarker {
  id: string | number;
  num?: number;
  title: string;
  latitude: number;
  longitude: number;
  iconPath?: string;
  green: boolean;
}

export interface RunPageSnapshot {
  motion_status: number;
  afterStar?: string;
  tot2?: number | string;
  progress?: number;
  value?: number | string;
  pointCount: number;
  greenCount: number;
  markers?: LiveMarker[];
}

export interface MockModalRecord {
  seq: number;
  title: string;
  content: string;
  autoConfirmed: boolean;
}

export interface MockStatus {
  version: number;
  active: boolean;
  streaming: boolean;
  hooks: Record<string, string>;
  listenerCount: number;
  bridgeListenerCount: number;
  eventsSent: number;
  pageSummary?: {
    hasGetCurrentPages: boolean;
    pages: string[];
    activeRoute: string | null;
    runPage: RunPageSnapshot | null;
  };
  lastModals?: MockModalRecord[];
}

export interface ProbeInfo {
  href: string;
  hasWx: boolean;
  hasWxOnLocationChange: boolean;
  hasBridge: boolean;
  hasGetCurrentPages: boolean;
  pages: string[];
  hasMock: boolean;
  mockStatus: MockStatus | null;
}

export interface DiscoveredContext {
  index: number;
  label: string;
  targetId: string;
  url: string;
  sessionId: string;
  ok: boolean;
  error?: string;
  probe: ProbeInfo;
}

export interface MarkerCheckItem {
  checkpoint: number;
  id: string;
  title: string;
  green: boolean;
  minDistMeters: number;
  withinThreshold: boolean;
}

export interface AutoCheckinResult {
  ok: boolean;
  attempt: number;
  greenCount: number;
  afterStar: string;
  motionStatus: number;
  reason?: string;
}

export interface AutoFinishResult {
  ok: boolean;
  activeRoute: string;
  tot2: number;
  progress: number;
  greenCount: number;
  reason?: string;
}
