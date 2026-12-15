// Package core provides the subtracted in-process WMPF runtime, login, and two-hop
// launch coordinator derived from WMPFWorkbench-go (Apache-2.0).
//
// Deliberately omitted compared to full WMPFWorkbench-go:
//   - internal/dynamic (WxapiCapture / CloudInstall / Userscript) — its automatic
//     WeixinJSBridge.invoke 3-arg wrapper and bridge.on('onRequestTaskStateChange')
//     override broke wx.request callbacks on cold-start Mini Program login pages.
//   - internal/mcpserver, internal/netdb (SQLite), internal/catalog, internal/source,
//     internal/export, internal/wxapkg (wxapkg-offline), internal/loginsvc (yyb_go).
package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"wmpfworkbench/internal/account"
	"wmpfworkbench/internal/app"
	"wmpfworkbench/internal/cdp"
	"wmpfworkbench/internal/config"
	"wmpfworkbench/internal/dumpclient"
	"wmpfworkbench/internal/hostruntime"
	"wmpfworkbench/internal/launch"
)

type Runtime interface {
	Launch(context.Context, string, string, int, *bool) (any, error)
	CloseSession(context.Context, string) (any, error)
	Sessions() []map[string]any
	Close()
}

var sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9._@-]{1,128}$`)

func validSessionID(id string) bool {
	return sessionIDPattern.MatchString(id) && id != "." && id != ".."
}

type sharedHostController interface {
	IsSharedHostSession(sessionID string) bool
	HostControlID(sessionID string) string
	AcquireBridgeJump(ctx context.Context, accountKey string) (func(), error)
	SetRoutePort(sessionID, appid string, targetPort int) error
	ClearRoutePort(sessionID, appid string) error
	SetAppWindowHidden(sessionID, appid string, hidden bool) (bool, error)
	CloseAppletOnHost(sessionID, appid string) (bool, error)
}

func (s *Service) sharedHost() sharedHostController {
	if s == nil || s.Runtime == nil {
		return nil
	}
	sh, _ := s.Runtime.(sharedHostController)
	return sh
}

func (s *Service) hostControlID(sid string) string {
	if sh := s.sharedHost(); sh != nil && sid != "" {
		if cid := strings.TrimSpace(sh.HostControlID(sid)); cid != "" {
			return cid
		}
	}
	return sid
}

func recoverableReadyFailure(reason string) bool {
	switch reason {
	case "host_timeout", "repeated_reset", "host_reset", "bad_preload", "preload_only", "login_failed", "watchdog", "observer_failed":
		return true
	default:
		return false
	}
}

type twoHopSession struct {
	RequestedAppID string
	LauncherAppID  string
	ListingState   string
	TargetActive   bool
	BridgeHidden   bool
	BridgeClosed   bool
	UserHideWindow bool
	TargetRevealed bool
}

type Service struct {
	Paths         app.Paths
	Config        *config.Store
	Account       *account.Client
	Dump          *dumpclient.Client
	Runtime       Runtime
	RemoteHome    string
	DumpWorkspace string
	Listing       func(context.Context, string) (launch.Listing, error)
	BridgeAppID   string
	Logf          func(string, ...any)

	twoHop           map[string]twoHopSession
	manualClosed     map[string]bool
	launching        bool
	mu               sync.Mutex
	lastQRIdentity   map[string]any
	lastAccountCheck time.Time
	connection       sync.Mutex
	session          *cdp.Session
	cdpPool          map[string]*cdp.Session
	activeWS         string
	cdpUA            map[string]any
	connectionCheck  func(*cdp.Session) bool
}

func New(p app.Paths) *Service {
	cfgPath := os.Getenv("WMPF_CONSOLE_CONFIG")
	if cfgPath == "" {
		cfgPath = filepath.Join(p.Data, "desktop", "config.json")
	}
	cfg := config.New(cfgPath)
	cv, _ := cfg.Read()

	remoteHome := config.String(cv, "remote_home")
	if remoteHome == "" {
		remoteHome = filepath.Join(p.Data, "desktop", "remote")
	}
	// Strictly portable: keep wxapkg-dump remote_home inside <app>\data\desktop\remote
	// and never read or migrate legacy accounts from %APPDATA%\wxapkg-dump\remote.
	_ = os.Setenv("WXAPKG_REMOTE_HOME", remoteHome)

	acc := account.New(cfg)

	// Always pick a free loopback port starting at 18788 so this instance owns its
	// own wxapkg-dump sidecar and never latches onto a foreign directory's 8788
	// instance (which would write account.json to a different remote_home).
	dumpPort := pickFreeLoopbackPort(18788, 18820)
	workspace := config.String(cv, "dump_workspace")
	if workspace == "" {
		workspace = filepath.Join(p.Data, "desktop", "workspace")
	}
	_ = os.MkdirAll(workspace, 0700)

	dump := dumpclient.New(dumpclient.Options{
		BaseURL:    fmt.Sprintf("http://127.0.0.1:%d", dumpPort),
		ExePath:    config.String(cv, "dump_exe"),
		Workspace:  workspace,
		RemoteHome: remoteHome,
		AdminKey:   config.String(cv, "dump_admin_key"),
		AutoStart:  true,
		ManagedDir: filepath.Join(p.Data, "bin"),
	})

	launchClient := launch.New(acc)
	runtimeManager := hostruntime.New(p, cfg, acc)
	// Intentionally leave runtimeManager.OnSetup == nil so zero hooks are injected
	// during Mini Program boot or login (keeps WeixinJSBridge & wx.request 100% vanilla).

	bridgeAppID := config.String(cv, "bridge_appid")
	if bridgeAppID == "" {
		bridgeAppID = "wx1644df8e4fe6f725"
	}

	return &Service{
		Paths:         p,
		Config:        cfg,
		Account:       acc,
		Dump:          dump,
		Runtime:       runtimeManager,
		RemoteHome:    remoteHome,
		DumpWorkspace: workspace,
		Listing:       launchClient.ClassifyApp,
		BridgeAppID:   bridgeAppID,
		twoHop:        map[string]twoHopSession{},
		manualClosed:  map[string]bool{},
	}
}

func (s *Service) logf(format string, args ...any) {
	if s != nil && s.Logf != nil {
		s.Logf(format, args...)
	}
}

// ApplyHelperPaths updates hostruntime and dumpclient helper paths after asynchronous bundle extraction.
func (s *Service) ApplyHelperPaths(paths map[string]string) {
	if s == nil || len(paths) == 0 {
		return
	}
	if rt, ok := s.Runtime.(*hostruntime.Manager); ok {
		if v := paths["wmpf-observer.exe"]; v != "" {
			rt.Worker = v
		}
		if v := paths["wmpfhost_integrated.exe"]; v != "" {
			rt.Host = v
		}
	}
	if s.Dump != nil {
		if v := paths["wxapkg-dump.exe"]; v != "" {
			s.Dump.SetExePath(v)
		}
	}
}

func (s *Service) Close() {
	s.mu.Lock()
	toClose := []*cdp.Session{}
	seen := map[*cdp.Session]bool{}
	for _, conn := range s.cdpPool {
		if conn != nil && !seen[conn] {
			seen[conn] = true
			toClose = append(toClose, conn)
		}
	}
	if s.session != nil && !seen[s.session] {
		toClose = append(toClose, s.session)
	}
	s.cdpPool = nil
	s.session = nil
	s.activeWS = ""
	twoHopIDs := make([]string, 0, len(s.twoHop))
	for sid := range s.twoHop {
		twoHopIDs = append(twoHopIDs, sid)
	}
	s.twoHop = map[string]twoHopSession{}
	s.mu.Unlock()

	for _, sid := range twoHopIDs {
		_ = os.Remove(filepath.Join(os.TempDir(), "wmpf-unhide-"+sid+".flag"))
		_ = os.Remove(filepath.Join(os.TempDir(), "wmpf-window-mode-"+sid+".txt"))
		_ = os.Remove(filepath.Join(os.TempDir(), "wmpf-close-bridge-"+sid+".txt"))
		clearNativeJumpHookForSession(sid)
		if controlID := s.hostControlID(sid); controlID != "" && controlID != sid {
			clearNativeJumpHookForSession(controlID)
		}
	}
	clearGlobalNativeJumpHook()

	for _, conn := range toClose {
		conn.Close()
	}
	if s.Runtime != nil {
		s.Runtime.Close()
	}
	if s.Dump != nil {
		s.Dump.Stop()
	}
}

// --- Account & QR Login (upstream WMPFWorkbench-go wxapkg-dump sidecar) ---

func (s *Service) LoginEnsure(ctx context.Context) error {
	if s.Dump == nil {
		return errors.New("授权服务未初始化")
	}
	return s.Dump.Ensure(ctx)
}

func (s *Service) LoginStop() {
	if s.Dump != nil {
		s.Dump.Stop()
	}
}

func (s *Service) LoginURL() string {
	if s.Dump != nil {
		return s.Dump.BaseURL()
	}
	return ""
}

func (s *Service) LoginReachable(ctx context.Context) bool {
	return s.Dump != nil && s.Dump.Reachable(ctx)
}

func (s *Service) KeepAliveAccount(ctx context.Context) (dumpclient.KeepAliveResult, error) {
	if s.Dump == nil {
		return dumpclient.KeepAliveResult{}, errors.New("授权服务未初始化")
	}
	return s.Dump.KeepAlive(ctx)
}

func (s *Service) DumpStatus(ctx context.Context) (dumpclient.Status, error) {
	if s.Dump == nil {
		return dumpclient.Status{}, errors.New("授权服务未初始化")
	}
	return s.Dump.Status(ctx)
}

func (s *Service) SelectLoginAccount(ctx context.Context, ref string) error {
	if s.Dump == nil {
		return errors.New("授权服务未初始化")
	}
	return s.Dump.SelectAccount(ctx, ref)
}

func (s *Service) DeleteLoginAccount(ctx context.Context, ref string) error {
	if s.Dump == nil {
		return errors.New("授权服务未初始化")
	}
	return s.Dump.DeleteAccount(ctx, ref)
}

func (s *Service) LoginChannels(ctx context.Context) ([]dumpclient.ChannelOption, error) {
	if s.Dump == nil {
		return nil, errors.New("授权服务未初始化")
	}
	if err := s.Dump.Ensure(ctx); err != nil {
		return nil, err
	}
	return s.Dump.Channels(ctx)
}

func (s *Service) MarkAccountChecked() int64 {
	now := time.Now()
	s.mu.Lock()
	s.lastAccountCheck = now
	s.mu.Unlock()
	return now.Unix()
}

func normalizeQRImage(raw string) (image, kind, imageURL string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "none", ""
	}
	lower := strings.ToLower(raw)
	if strings.HasPrefix(lower, "data:image/") {
		return raw, "data_url", ""
	}
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return raw, "url", raw
	}
	return "data:image/png;base64," + raw, "base64", ""
}

func (s *Service) LoginQRCreate(ctx context.Context, channel string) (map[string]any, error) {
	if err := s.LoginEnsure(ctx); err != nil {
		return nil, err
	}
	q, err := s.Dump.LoginQR(ctx, channel)
	if err != nil {
		return nil, err
	}
	img, imageKind, imageURL := normalizeQRImage(q.QRImage)
	ttl := q.ExpiresIn
	if ttl <= 0 {
		ttl = 240
	}
	product := strings.TrimSpace(q.Product)
	if product == "" {
		product = strings.TrimSpace(channel)
	}
	if product == "" {
		product = "appstore"
	}
	return map[string]any{
		"session_id":   q.SessionID,
		"image_base64": img,
		"image_kind":   imageKind,
		"image_url":    imageURL,
		"qr_content":   q.QRContent,
		"expires_in":   q.ExpiresIn,
		"product":      product,
		"channel_name": q.ChannelName,
		"ttl_seconds":  ttl,
		"expires_at":   time.Now().Add(time.Duration(ttl) * time.Second).UnixMilli(),
		"healthy":      true,
	}, nil
}

func (s *Service) LoginQRPoll(ctx context.Context, sid string) (map[string]any, error) {
	if s.Dump == nil {
		return nil, errors.New("授权服务未初始化")
	}
	r, err := s.Dump.CheckQR(ctx, sid)
	if err != nil {
		return nil, err
	}
	status := r.Status
	if status == "scanned" {
		status = "authorized"
	}
	id, provider, providerName := r.OpenID, "", ""
	if status == "confirmed" {
		// Read back the stored account so channel-scoped identity (e.g. pcmgr:<id>)
		// is preserved even when the channel has no WeChat openid.
		if st, serr := s.Dump.Status(ctx); serr == nil && st.Account != nil {
			if ref := st.Account.Ref(); ref != "" {
				id = ref
			}
			provider, providerName = st.Account.Provider, st.Account.ProviderName
		}
		if id != "" {
			_, _ = s.Config.Update(ctx, map[string]any{"selected_account": id})
			s.mu.Lock()
			s.lastQRIdentity = map[string]any{
				"id":            id,
				"openid":        r.OpenID,
				"nickname":      r.NickName,
				"avatar":        r.Avatar,
				"provider":      provider,
				"provider_name": providerName,
				"status":        "confirmed",
			}
			s.mu.Unlock()
		}
	}
	return map[string]any{
		"status":        status,
		"state":         status,
		"code":          status,
		"id":            id,
		"nickname":      r.NickName,
		"avatar":        r.Avatar,
		"openid":        r.OpenID,
		"provider":      provider,
		"provider_name": providerName,
		"message":       r.Message,
	}, nil
}

func (s *Service) LoginQRConfirm(ctx context.Context, sid string) (map[string]any, error) {
	s.mu.Lock()
	cached := s.lastQRIdentity
	s.lastQRIdentity = nil
	s.mu.Unlock()
	if cached != nil {
		return cached, nil
	}
	st, err := s.DumpStatus(ctx)
	if err != nil {
		return nil, err
	}
	openid, nick := "", ""
	id, provider, providerName := "", "", ""
	if st.Account != nil {
		openid, nick = st.Account.OpenID, st.Account.NickName
		id = st.Account.Ref()
		provider, providerName = st.Account.Provider, st.Account.ProviderName
	}
	if id == "" {
		id = openid
	}
	if id != "" {
		_, _ = s.Config.Update(ctx, map[string]any{"selected_account": id})
	}
	return map[string]any{
		"id":            id,
		"openid":        openid,
		"nickname":      nick,
		"provider":      provider,
		"provider_name": providerName,
		"status":        "confirmed",
	}, nil
}

func dumpAccountDiagnostics() map[string]any {
	info := account.InspectDumpAccount()
	return map[string]any{
		"remote_home":         info.RemoteHome,
		"account_file":        info.AccountFile,
		"account_file_exists": info.Exists,
		"account_schema":      info.Schema,
		"account_state":       info.State,
		"has_access_token":    info.HasAccessToken,
		"has_refresh_token":   info.HasRefreshToken,
		"has_login_buffer":    info.HasLoginBuffer,
		"has_launch_buffer":   info.HasLaunchBuffer,
		"expires_in":          info.ExpiresIn,
		"expires_at_missing":  info.ExpiresAtMissing,
	}
}

func (s *Service) loginStatusShell(selected string, err error) map[string]any {
	out := map[string]any{
		"accounts":         []any{},
		"selected_account": selected,
		"diagnostics":      dumpAccountDiagnostics(),
	}
	if err != nil {
		out["diagnostic"] = LoginDiagnosticMap(err)
	}
	return out
}

func (s *Service) LoginStatus(ctx context.Context) (map[string]any, error) {
	values, _ := s.Config.Read()
	selected := config.String(values, "selected_account")
	if s.Dump == nil {
		out := s.loginStatusShell(selected, errors.New("授权服务未初始化"))
		out["login_service"] = map[string]any{"running": false, "healthy": false}
		return out, nil
	}
	if err := s.LoginEnsure(ctx); err != nil {
		out := s.loginStatusShell(selected, err)
		out["login_service"] = map[string]any{"running": false, "healthy": false}
		return out, nil
	}
	st, err := s.DumpStatus(ctx)
	if err != nil {
		out := s.loginStatusShell(selected, err)
		out["login_service"] = map[string]any{
			"url":     s.LoginURL(),
			"running": s.LoginReachable(ctx),
			"healthy": false,
		}
		return out, nil
	}
	s.mu.Lock()
	checked := s.lastAccountCheck
	s.mu.Unlock()
	view := func(a dumpclient.AccountView) map[string]any {
		id := a.Ref()
		if id == "" {
			id = a.OpenID
		}
		row := map[string]any{
			"id":            id,
			"identity":      id,
			"openid":        a.OpenID,
			"nickname":      a.NickName,
			"avatar":        a.Avatar,
			"provider":      a.Provider,
			"provider_name": a.ProviderName,
			"status":        a.Status,
			"online":        a.Online,
			"current":       a.Current,
		}
		if !checked.IsZero() {
			row["last_checked_at"] = checked.Unix()
		} else if a.LastRefresh > 0 {
			row["last_checked_at"] = a.LastRefresh
		}
		return row
	}
	accounts := []map[string]any{}
	// Key by channel identity, not openid: PC Manager accounts have no WeChat openid.
	if len(st.Accounts) > 0 {
		for _, a := range st.Accounts {
			if a.Ref() != "" {
				accounts = append(accounts, view(a))
			}
		}
	} else if st.Account != nil && st.Account.Ref() != "" {
		accounts = append(accounts, view(*st.Account))
	}
	out := s.loginStatusShell(selected, nil)
	out["accounts"] = accounts
	out["login_service"] = map[string]any{
		"url":       s.LoginURL(),
		"running":   s.LoginReachable(ctx),
		"healthy":   s.LoginReachable(ctx),
		"version":   st.Version,
		"protocol":  st.Protocol,
		"workspace": s.DumpWorkspace,
	}
	if len(st.Warnings) > 0 {
		out["warnings"] = st.Warnings
	}
	return out, nil
}

// --- Sessions, Two-Hop Launch & Close ---

func (s *Service) Sessions() []map[string]any {
	rows := []map[string]any{}
	if s.Runtime != nil {
		rows = s.Runtime.Sessions()
	}
	s.mu.Lock()
	twoHop := map[string]twoHopSession{}
	for id, hop := range s.twoHop {
		twoHop[id] = hop
	}
	s.mu.Unlock()
	for _, row := range rows {
		id, _ := row["session_id"].(string)
		hop, ok := twoHop[id]
		if !ok {
			continue
		}
		active, _ := row["active_appid"].(string)
		targetActive := active == hop.RequestedAppID
		display := any(hop.LauncherAppID)
		if targetActive {
			display = hop.RequestedAppID
		}
		row["appid"] = display
		row["requested_appid"] = hop.RequestedAppID
		row["active_appid"] = active
		row["launch_mode"] = "two_hop"
		row["listing_state"] = hop.ListingState
		row["jumped"] = targetActive
		row["bridge_hidden"] = hop.BridgeHidden
		row["bridge_closed"] = hop.BridgeClosed
		row["requested_hide_window"] = hop.UserHideWindow
	}
	return rows
}

func pickFreeLoopbackPort(start, end int) int {
	for port := start; port <= end; port++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			_ = ln.Close()
			return port
		}
	}
	return start
}

func (s *Service) launchListing(ctx context.Context, target string) (launch.Listing, bool, error) {
	if s.Listing == nil {
		return launch.Listing{AppID: target, State: "listed", Listed: true}, false, nil
	}
	row, err := s.Listing(ctx, target)
	if err != nil {
		return launch.Listing{AppID: target, State: "invalid"}, false, err
	}
	if row.State == "invalid" {
		return launch.Listing{AppID: target, State: "invalid"}, false, errors.New("应用宝详情返回无效状态")
	}
	return row, row.State == "unlisted", nil
}

func (s *Service) freshSessionRow(id string) any {
	for _, row := range s.Sessions() {
		if sid, _ := row["session_id"].(string); sid == id {
			return row
		}
	}
	return map[string]any{"session_id": id}
}

func (s *Service) sessionWebsocket(id string) string {
	for _, row := range s.Sessions() {
		if sid, _ := row["session_id"].(string); sid == id {
			ws, _ := row["cdp_websocket"].(string)
			if ws != "" {
				return ws
			}
			if port := row["cdp_port"]; port != nil {
				switch v := port.(type) {
				case int:
					return fmt.Sprintf("ws://127.0.0.1:%d", v)
				case float64:
					return fmt.Sprintf("ws://127.0.0.1:%d", int(v))
				}
			}
			return ""
		}
	}
	return ""
}

func (s *Service) current() *cdp.Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.session
}

func (s *Service) reusable(ctx context.Context, conn *cdp.Session) bool {
	if conn == nil {
		return false
	}
	if s.connectionCheck != nil {
		return s.connectionCheck(conn)
	}
	probeCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	_, err := conn.Send(probeCtx, "Runtime.evaluate",
		map[string]any{"expression": "1", "returnByValue": true}, "")
	return err == nil
}

func (s *Service) connect(ctx context.Context, base string) (any, error) {
	s.connection.Lock()
	defer s.connection.Unlock()
	if base == "" {
		base = "ws://127.0.0.1:62000"
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") {
		return nil, errors.New("invalid CDP WebSocket URL")
	}
	s.mu.Lock()
	existing := s.cdpPool[base]
	cachedUA := s.cdpUA[base]
	s.mu.Unlock()
	if existing != nil && s.reusable(ctx, existing) {
		s.mu.Lock()
		s.activeWS = base
		s.session = existing
		s.mu.Unlock()
		return map[string]any{"ok": true, "ws": base, "version": cachedUA, "reused": true}, nil
	}
	conn, err := cdp.Dial(ctx, base)
	if err != nil {
		return map[string]any{"ok": false, "error": "CDP 连接失败: " + err.Error()}, err
	}
	version, err := conn.Send(ctx, "Runtime.evaluate", map[string]any{"expression": "navigator.userAgent", "returnByValue": true}, "")
	if err != nil {
		conn.Close()
		return nil, err
	}
	var response map[string]any
	_ = json.Unmarshal(version, &response)
	result, _ := response["result"].(map[string]any)
	s.mu.Lock()
	if s.cdpPool == nil {
		s.cdpPool = map[string]*cdp.Session{}
	}
	if s.cdpUA == nil {
		s.cdpUA = map[string]any{}
	}
	prev := s.cdpPool[base]
	s.cdpPool[base] = conn
	s.cdpUA[base] = result["value"]
	s.activeWS = base
	s.session = conn
	s.mu.Unlock()
	if prev != nil && prev != conn {
		prev.Close()
	}
	return map[string]any{"ok": true, "ws": base, "version": result["value"]}, nil
}

func (s *Service) directJump(ctx context.Context, target string) error {
	conn := s.current()
	if conn == nil {
		return errors.New("CDP 未连接，无法直接跳转")
	}
	expr := fmt.Sprintf(`(() => new Promise(resolve => {
  const frames = [window, ...Array.from(document.querySelectorAll('iframe')).map(f => f.contentWindow).filter(Boolean)];
  for (const w of frames) {
    const b = w.WeixinJSBridge || (w.wx && typeof w.wx.invoke === 'function' ? w.wx : null);
    if (!b || typeof b.invoke !== 'function') continue;
    let settled = false;
    const finish = ok => { if (!settled) { settled = true; resolve({ok: !!ok}); } };
    try {
      b.invoke('navigateToMiniProgram', {appId:%q, envVersion:'release'},
        res => finish(!res || !res.errMsg || res.errMsg.indexOf(':ok') !== -1),
        () => finish(false));
      setTimeout(() => finish(false), 8000);
    } catch (e) { finish(false); }
    return;
  }
  resolve({ok:false});
}))()`, target)
	raw, err := conn.Send(ctx, "Runtime.evaluate", map[string]any{"expression": expr, "returnByValue": true, "awaitPromise": true}, "")
	if err != nil {
		return err
	}
	var response struct {
		Result struct {
			Value struct {
				OK bool `json:"ok"`
			} `json:"value"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &response) != nil || !response.Result.Value.OK {
		return errors.New("直接 navigateToMiniProgram 调用失败")
	}
	return nil
}

func (s *Service) isManuallyClosed(sessionID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.manualClosed[sessionID]
}

func (s *Service) startDirectLaunchHeartbeat(ctx context.Context, sessionID string) func() {
	done := make(chan struct{})
	var once sync.Once
	go func() {
		started := time.Now()
		ticker := time.NewTicker(4 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				sec := int(time.Since(started).Seconds())
				for _, row := range s.Sessions() {
					if id, _ := row["session_id"].(string); id != sessionID {
						continue
					}
					workerStarted, _ := row["worker_started"].(bool)
					hostConnected, _ := row["host_connected"].(bool)
					loginOK, _ := row["login_ok"].(bool)
					setup, _ := row["setup_seen"].(bool)
					cdpOK, _ := row["cdp_ok"].(bool)
					switch {
					case !workerStarted:
						s.logf("正在启动 WMPF 观测器与宿主进程（已耗时 %ds）…", sec)
					case !hostConnected:
						s.logf("正在拉起小程序运行库进程（已耗时 %ds）…", sec)
					case !loginOK:
						s.logf("运行库已连接，正在初始化微信登录态（已耗时 %ds，首次约需 15~30 秒）…", sec)
					case !setup && !cdpOK:
						s.logf("微信登录态已就绪，正在等待小程序窗口与调试桥上线（已耗时 %ds）…", sec)
					default:
						s.logf("调试桥已连接，正在等待小程序页面初始化完成（已耗时 %ds）…", sec)
					}
					break
				}
			}
		}
	}()
	return func() {
		once.Do(func() { close(done) })
	}
}

func (s *Service) waitBridgeReady(ctx context.Context, sessionID string) (any, error) {
	waitCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	started := time.Now()
	lastReport := started
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		for _, row := range s.Sessions() {
			id, _ := row["session_id"].(string)
			if id != sessionID {
				continue
			}
			setup, _ := row["setup_seen"].(bool)
			ws, _ := row["cdp_websocket"].(string)
			state, _ := row["state"].(string)
			if setup && ws != "" && state == "debug_ready" {
				return row, nil
			}
			if state == "error" || state == "closed" {
				if s.isManuallyClosed(sessionID) {
					return row, errors.New("启动已中止（会话被主动关闭）")
				}
				rf, _ := row["ready_failure"].(string)
				detail, _ := row["error"].(string)
				if rf != "" {
					if detail == "" {
						detail = rf
					}
					return row, &hostruntime.ReadyFailure{Reason: rf, Detail: detail}
				}
				if detail != "" {
					return row, errors.New(detail)
				}
				return row, errors.New("运行库在调试桥就绪前异常退出（无错误码）")
			}
			if time.Since(lastReport) >= 4*time.Second {
				lastReport = time.Now()
				sec := int(time.Since(started).Seconds())
				workerStarted, _ := row["worker_started"].(bool)
				hostConnected, _ := row["host_connected"].(bool)
				loginOK, _ := row["login_ok"].(bool)
				cdpOK, _ := row["cdp_ok"].(bool)
				switch {
				case !workerStarted:
					s.logf("正在启动 WMPF 观测器与宿主进程（已耗时 %ds）…", sec)
				case !hostConnected:
					s.logf("正在拉起小程序运行库进程（已耗时 %ds）…", sec)
				case !loginOK:
					s.logf("运行库已连接，正在初始化微信登录态（已耗时 %ds，首次约需 15~30 秒）…", sec)
				case !setup && !cdpOK:
					s.logf("微信登录态已就绪，正在等待跳板小程序与调试桥上线（已耗时 %ds）…", sec)
				default:
					s.logf("调试桥已连接，正在等待跳板页面初始化完成（已耗时 %ds）…", sec)
				}
			}
		}
		select {
		case <-waitCtx.Done():
			return nil, waitCtx.Err()
		case <-ticker.C:
		}
	}
}

func (s *Service) waitTargetActive(ctx context.Context, sessionID, target string) error {
	waitCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	started := time.Now()
	lastReport := started
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		for _, row := range s.Sessions() {
			id, _ := row["session_id"].(string)
			if id != sessionID {
				continue
			}
			active, _ := row["active_appid"].(string)
			if active == target {
				return nil
			}
			state, _ := row["state"].(string)
			if state == "error" || state == "closed" {
				if s.isManuallyClosed(sessionID) {
					return errors.New("二跳已中止（会话被主动关闭）")
				}
				detail, _ := row["error"].(string)
				if detail == "" {
					detail = "目标小程序激活前运行库已退出"
				}
				return errors.New(detail)
			}
			if time.Since(lastReport) >= 4*time.Second {
				lastReport = time.Now()
				sec := int(time.Since(started).Seconds())
				s.logf("正在等待目标小程序 %s 窗口激活（已耗时 %ds）…", target, sec)
			}
		}
		select {
		case <-waitCtx.Done():
			return waitCtx.Err()
		case <-ticker.C:
		}
	}
}

func (s *Service) rememberTwoHop(sessionID string, hop twoHopSession) {
	s.mu.Lock()
	if s.twoHop == nil {
		s.twoHop = map[string]twoHopSession{}
	}
	s.twoHop[sessionID] = hop
	s.mu.Unlock()
}

func (s *Service) markTwoHop(sessionID string, fn func(*twoHopSession)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	hop, ok := s.twoHop[sessionID]
	if !ok {
		return
	}
	fn(&hop)
	s.twoHop[sessionID] = hop
}

func (s *Service) sessionActiveAppID(sessionID string) string {
	s.mu.Lock()
	hop, hasHop := s.twoHop[sessionID]
	s.mu.Unlock()
	if hasHop && hop.TargetActive && hop.RequestedAppID != "" {
		return hop.RequestedAppID
	}
	for _, row := range s.Sessions() {
		if id, _ := row["session_id"].(string); id == sessionID {
			if active, _ := row["active_appid"].(string); active != "" {
				return active
			}
			appid, _ := row["appid"].(string)
			return appid
		}
	}
	if hasHop {
		if hop.TargetActive && hop.RequestedAppID != "" {
			return hop.RequestedAppID
		}
		return hop.LauncherAppID
	}
	return ""
}

func (s *Service) SetSessionWindowHidden(sessionID string, hidden bool) error {
	if !validSessionID(sessionID) {
		return errors.New("session_id 无效")
	}
	if sh := s.sharedHost(); sh != nil && sh.IsSharedHostSession(sessionID) {
		activeApp := s.sessionActiveAppID(sessionID)
		handled, err := sh.SetAppWindowHidden(sessionID, activeApp, hidden)
		if err != nil {
			return err
		}
		if handled {
			s.markTwoHop(sessionID, func(h *twoHopSession) {
				h.TargetRevealed = !hidden
			})
			return nil
		}
	}
	modePath := filepath.Join(os.TempDir(), "wmpf-window-mode-"+sessionID+".txt")
	unhidePath := filepath.Join(os.TempDir(), "wmpf-unhide-"+sessionID+".flag")
	if hidden {
		if err := os.WriteFile(modePath, []byte("hide"), 0600); err != nil {
			return err
		}
		_ = os.Remove(unhidePath)
	} else {
		if err := os.WriteFile(modePath, []byte("show"), 0600); err != nil {
			return err
		}
		if err := os.WriteFile(unhidePath, []byte("1"), 0600); err != nil {
			return err
		}
	}
	if setter, ok := s.Runtime.(interface {
		SetWindowHidden(string, bool) bool
	}); ok {
		setter.SetWindowHidden(sessionID, hidden)
	}
	s.markTwoHop(sessionID, func(h *twoHopSession) {
		h.TargetRevealed = !hidden
	})
	return nil
}

func (s *Service) closeBridgeSession(sessionID, launcherAppID string) {
	if !validSessionID(sessionID) || launcherAppID == "" {
		return
	}
	path := filepath.Join(os.TempDir(), "wmpf-close-bridge-"+sessionID+".txt")
	_ = os.WriteFile(path, []byte(launcherAppID), 0600)
}

func (s *Service) finishTwoHopWindow(ctx context.Context, sid string, hop *twoHopSession) {
	closedOnShared := false
	if sh := s.sharedHost(); sh != nil && sh.IsSharedHostSession(sid) {
		if handled, err := sh.CloseAppletOnHost(sid, hop.LauncherAppID); err == nil && handled {
			closedOnShared = true
		}
	}
	if !closedOnShared {
		s.closeBridgeSession(sid, hop.LauncherAppID)
	}
	clearNativeJumpHookForSession(s.hostControlID(sid))
	clearNativeJumpHookForSession(sid)
	clearGlobalNativeJumpHook()
	hop.TargetActive = true
	hop.BridgeClosed = true
	s.markTwoHop(sid, func(h *twoHopSession) {
		h.TargetActive = true
		h.BridgeClosed = true
	})
	if !hop.UserHideWindow {
		timer := time.NewTimer(350 * time.Millisecond)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
		}
		_ = s.SetSessionWindowHidden(sid, false)
		hop.TargetRevealed = true
	}
	s.markTwoHop(sid, func(h *twoHopSession) {
		h.TargetActive = true
		h.BridgeClosed = true
		h.TargetRevealed = hop.TargetRevealed
	})
}

func annotateLaunch(row any, target string, hop twoHopSession) any {
	obj, ok := row.(map[string]any)
	if !ok {
		obj = map[string]any{}
	}
	active, _ := obj["active_appid"].(string)
	obj["appid"] = target
	obj["requested_appid"] = target
	obj["active_appid"] = active
	obj["jumped"] = active == target
	obj["launch_mode"] = "two_hop"
	obj["listing_state"] = hop.ListingState
	obj["bridge_hidden"] = hop.BridgeHidden
	obj["bridge_closed"] = hop.BridgeClosed
	obj["requested_hide_window"] = hop.UserHideWindow
	if hop.TargetActive {
		obj["hide_window"] = !hop.TargetRevealed
	}
	return obj
}

func (s *Service) Launch(ctx context.Context, target, entryPath string, seconds int, hideWindow bool) (any, error) {
	if !app.AppID.MatchString(target) {
		return nil, errors.New("appid 不合法")
	}
	if err := hostruntime.ValidateSessionSeconds(seconds); err != nil {
		return nil, err
	}
	if s.Runtime == nil {
		return nil, errors.New("WMPF 运行时管理器未初始化")
	}

	s.mu.Lock()
	if s.launching {
		s.mu.Unlock()
		return nil, errors.New("小程序正在启动中，请等待当前拉起完成（首次约需 15~30 秒）")
	}
	s.launching = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.launching = false
		s.mu.Unlock()
	}()

	s.logf("正在校验小程序信息并准备启动票据…")
	listing, twoHop, listErr := s.launchListing(ctx, target)
	if listErr != nil || listing.State == "invalid" {
		if listErr != nil {
			return nil, fmt.Errorf("启动信息校验失败：%w", listErr)
		}
		return nil, errors.New("启动信息校验失败，请检查网络连接或微信登录状态")
	}

	launchAppID := target
	hop := twoHopSession{
		RequestedAppID: target,
		LauncherAppID:  target,
		ListingState:   listing.State,
		UserHideWindow: hideWindow,
	}
	hide := &hideWindow
	if twoHop {
		if s.BridgeAppID == "" || !app.AppID.MatchString(s.BridgeAppID) {
			return nil, errors.New("未配置可用的跳板小程序 (bridge_appid)")
		}
		if sh := s.sharedHost(); sh != nil {
			releaseJump, jerr := sh.AcquireBridgeJump(ctx, "")
			if jerr != nil {
				return nil, fmt.Errorf("等待二跳锁超时或取消: %w", jerr)
			}
			defer releaseJump()
		}
		if err := armNativeJumpHook(target); err != nil {
			return nil, fmt.Errorf("二跳 hook 准备失败: %w", err)
		}
		launchAppID = s.BridgeAppID
		hop.LauncherAppID = s.BridgeAppID
		hidden := true
		hide = &hidden
		hop.BridgeHidden = true
	}

	launchOnce := func() (any, error) {
		return s.Runtime.Launch(ctx, launchAppID, entryPath, seconds, hide)
	}
	sessionID := func(v any) string {
		if row, ok := v.(map[string]any); ok {
			id, _ := row["session_id"].(string)
			return id
		}
		return ""
	}
	prepareTwoHopSession := func(sid string) {
		if sid == "" {
			return
		}
		s.rememberTwoHop(sid, hop)
		_ = armNativeJumpHookForSession(sid, target)
		if controlID := s.hostControlID(sid); controlID != "" && controlID != sid {
			_ = armNativeJumpHookForSession(controlID, target)
		}
		if sh := s.sharedHost(); sh != nil && sh.IsSharedHostSession(sid) {
			_ = sh.SetRoutePort(sid, target, 0)
			_, _ = sh.SetAppWindowHidden(sid, target, true)
		}
	}
	cleanupTwoHopFailure := func(sid string) {
		if sh := s.sharedHost(); sh != nil && sh.IsSharedHostSession(sid) {
			_, _ = sh.CloseAppletOnHost(sid, hop.LauncherAppID)
		} else {
			s.closeBridgeSession(sid, hop.LauncherAppID)
		}
		clearNativeJumpHookForSession(s.hostControlID(sid))
		clearNativeJumpHookForSession(sid)
		clearGlobalNativeJumpHook()
	}
	completeTwoHop := func(sid string) (any, error) {
		s.logf("跳板调试桥已就绪，正在二跳切换至目标小程序 %s…", target)
		if _, err := s.connect(ctx, s.sessionWebsocket(sid)); err != nil {
			cleanupTwoHopFailure(sid)
			return annotateLaunch(s.freshSessionRow(sid), target, hop), err
		}
		if sh := s.sharedHost(); sh != nil && sh.IsSharedHostSession(sid) {
			_ = sh.SetRoutePort(sid, target, 0)
			_, _ = sh.SetAppWindowHidden(sid, target, true)
		}
		if err := s.directJump(ctx, target); err != nil {
			cleanupTwoHopFailure(sid)
			return annotateLaunch(s.freshSessionRow(sid), target, hop), err
		}
		if err := s.waitTargetActive(ctx, sid, target); err != nil {
			cleanupTwoHopFailure(sid)
			return annotateLaunch(s.freshSessionRow(sid), target, hop), err
		}
		s.finishTwoHopWindow(ctx, sid, &hop)
		return annotateLaunch(s.freshSessionRow(sid), target, hop), nil
	}

	if twoHop {
		s.logf("正在以二跳模式拉起运行库（跳板 %s → 目标 %s，首次冷启动约需 15~30 秒，请耐心等待）…", launchAppID, target)
	} else {
		s.logf("正在以直连模式拉起运行库与小程序 %s（首次冷启动约需 15~30 秒，请耐心等待）…", target)
	}
	result, err := launchOnce()
	if err != nil {
		if twoHop {
			clearGlobalNativeJumpHook()
		}
		return result, err
	}
	sid := sessionID(result)
	if twoHop {
		prepareTwoHopSession(sid)
	}

	waiter, hasWaiter := s.Runtime.(interface {
		WaitReady(context.Context, string) (any, error)
	})
	waitOnce := func(id string) (any, error) {
		if twoHop {
			return s.waitBridgeReady(ctx, id)
		}
		if hasWaiter {
			stopBeat := s.startDirectLaunchHeartbeat(ctx, id)
			row, werr := waiter.WaitReady(ctx, id)
			stopBeat()
			if werr != nil && s.isManuallyClosed(id) {
				return row, errors.New("启动已中止（会话被主动关闭）")
			}
			return row, werr
		}
		return result, nil
	}

	ready, err := waitOnce(sid)
	if err == nil {
		if row, ok := ready.(map[string]any); ok {
			row["restarted"] = false
		}
		if twoHop {
			return completeTwoHop(sid)
		}
		return ready, nil
	}

	// Retry once on recoverable WMPF startup failures (bad_preload, host_timeout, etc.).
	var failure *hostruntime.ReadyFailure
	reason := ""
	if errors.As(err, &failure) {
		reason = failure.Reason
	}
	if !recoverableReadyFailure(reason) {
		if twoHop {
			cleanupTwoHopFailure(sid)
			ready = annotateLaunch(ready, target, hop)
		}
		return ready, err
	}

	s.logf("首次冷启动遇到可恢复异常（%s），正在自动重试一次…", reason)
	if twoHop {
		cleanupTwoHopFailure(sid)
		_ = armNativeJumpHook(target)
	}
	_, _ = s.CloseSession(ctx, sid)
	result, err = launchOnce()
	if err != nil {
		if twoHop {
			clearGlobalNativeJumpHook()
		}
		return result, err
	}
	sid = sessionID(result)
	if twoHop {
		prepareTwoHopSession(sid)
	}
	ready, err = waitOnce(sid)
	if err != nil {
		if twoHop {
			cleanupTwoHopFailure(sid)
			ready = annotateLaunch(ready, target, hop)
		}
		return ready, err
	}
	if row, ok := ready.(map[string]any); ok {
		row["restarted"] = true
		row["restart_reason"] = reason
	}
	if twoHop {
		return completeTwoHop(sid)
	}
	return ready, nil
}

func (s *Service) CloseSession(ctx context.Context, sid string) (any, error) {
	if !validSessionID(sid) {
		return map[string]any{"ok": false, "session_id": "", "state": "unknown", "reason": "session_id 无效"}, nil
	}
	if s.Runtime == nil {
		return map[string]any{"ok": false, "session_id": sid, "state": "unknown", "reason": "找不到此会话"}, nil
	}
	closingWS := s.sessionWebsocket(sid)
	_ = os.Remove(filepath.Join(os.TempDir(), "wmpf-unhide-"+sid+".flag"))
	_ = os.Remove(filepath.Join(os.TempDir(), "wmpf-window-mode-"+sid+".txt"))
	_ = os.Remove(filepath.Join(os.TempDir(), "wmpf-close-bridge-"+sid+".txt"))
	clearNativeJumpHookForSession(sid)
	if controlID := s.hostControlID(sid); controlID != "" && controlID != sid {
		clearNativeJumpHookForSession(controlID)
	}

	s.mu.Lock()
	if s.manualClosed == nil {
		s.manualClosed = map[string]bool{}
	}
	s.manualClosed[sid] = true
	var closingConn *cdp.Session
	if closingWS != "" && s.cdpPool != nil {
		closingConn = s.cdpPool[closingWS]
		delete(s.cdpPool, closingWS)
		delete(s.cdpUA, closingWS)
		if s.activeWS == closingWS {
			s.activeWS = ""
			s.session = nil
		}
	}
	delete(s.twoHop, sid)
	s.mu.Unlock()
	if closingConn != nil {
		closingConn.Close()
	}

	return s.Runtime.CloseSession(ctx, sid)
}

func (s *Service) CloseAllSessions(ctx context.Context) {
	for _, row := range s.Sessions() {
		sid, _ := row["session_id"].(string)
		state, _ := row["state"].(string)
		if sid != "" && state != "closed" {
			_, _ = s.CloseSession(ctx, sid)
		}
	}
}
