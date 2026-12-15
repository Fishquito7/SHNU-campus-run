// SHNU Campus Run — Single-Process Wails v2 Desktop Application
// Built on subtracted WMPFWorkbench-go (Apache-2.0):
//   - Author-native in-process WMPF login (wxapkg-dump), two-hop launch, and CDP bridge
//   - Zero MCP HTTP / zero hidden wmpf-gui.exe / zero WxapiCapture WeixinJSBridge hooks
//   - 100% TypeScript frontend & playback engine running in WebView2
package main

import (
	"context"
	"embed"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	"wmpfworkbench/internal/app"
	"wmpfworkbench/internal/bundle"
	"wmpfworkbench/internal/core"
	"wmpfworkbench/internal/dumpclient"
	"wmpfworkbench/internal/hostruntime"
)

//go:embed all:frontend/dist
var assets embed.FS

const (
	appTitle           = "SHNUCampusRun"
	appVersion         = "2.0.4"
	logSignatureWindow = 20 * time.Second
)

var (
	hiddenGUIProviders = map[string]bool{
		"qbbrowser": true,
		"qqbrowser": true,
	}
	hiddenGUILoginChannels = map[string]bool{
		"appstore":  true,
		"yyb":       true,
		"应用宝":       true,
		"qbbrowser": true,
		"qqbrowser": true,
		"qq":        true,
		"qq浏览器":     true,
		"qq 浏览器":    true,
	}
)

func guiProviderHidden(provider string) bool {
	return hiddenGUIProviders[strings.ToLower(strings.TrimSpace(provider))]
}

func guiLoginChannelHidden(channel, name string) bool {
	return hiddenGUILoginChannels[strings.ToLower(strings.TrimSpace(channel))] ||
		hiddenGUILoginChannels[strings.ToLower(strings.TrimSpace(name))]
}

var (
	openidPattern      = regexp.MustCompile(`ow[A-Za-z0-9_-]{10,}`)
	bearerPattern      = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._-]+`)
	logTimestampPrefix = regexp.MustCompile(`^(?:\d{4}[-/]\d{2}[-/]\d{2}[ T])?\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*`)
)

type RouteFileEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Size int64  `json:"size"`
}

type Backend struct {
	ctx           context.Context
	svc           *core.Service
	routesDir     string
	bundleDone    chan struct{}
	bundleReady   bool
	bundleStatus  string
	bundleError   string
	mu            sync.Mutex
	logs          []string
	logSignatures map[string]time.Time
	qrLastState   string
	loginState    string
}

func maskLog(text string) string {
	text = openidPattern.ReplaceAllStringFunc(text, func(m string) string { return m[:6] + "…" })
	return bearerPattern.ReplaceAllString(text, "Bearer ***")
}

func logSignature(msg string) string {
	return logTimestampPrefix.ReplaceAllString(strings.TrimSpace(msg), "")
}

func (b *Backend) emitLog(dedup bool, format string, args ...any) {
	message := maskLog(fmt.Sprintf(format, args...))
	sig := logSignature(message)
	now := time.Now()

	b.mu.Lock()
	if b.logSignatures == nil {
		b.logSignatures = map[string]time.Time{}
	}
	if dedup {
		if last, ok := b.logSignatures[sig]; ok && now.Sub(last) < logSignatureWindow {
			b.mu.Unlock()
			return
		}
		b.logSignatures[sig] = now
		if len(b.logSignatures) > 400 {
			for k, at := range b.logSignatures {
				if now.Sub(at) > logSignatureWindow {
					delete(b.logSignatures, k)
				}
			}
		}
	}
	line := now.Format("15:04:05") + "   " + message
	b.logs = append(b.logs, line)
	if len(b.logs) > 400 {
		b.logs = b.logs[len(b.logs)-400:]
	}
	ctx := b.ctx
	b.mu.Unlock()

	if ctx != nil {
		runtime.EventsEmit(ctx, "wmpf:log", line)
	}
}

func (b *Backend) logf(format string, args ...any) {
	b.emitLog(true, format, args...)
}

func (b *Backend) logfAlways(format string, args ...any) {
	b.emitLog(false, format, args...)
}

func (b *Backend) logErr(op string, err error, hint string) {
	if err == nil {
		return
	}
	line := op + "失败：" + err.Error()
	if hint != "" {
		line += "（" + hint + "）"
	}
	b.logfAlways("%s", line)
}

func (b *Backend) setBundleState(ready bool, status, errMsg string) {
	b.mu.Lock()
	b.bundleReady = ready
	b.bundleStatus = status
	if errMsg != "" {
		b.bundleError = errMsg
	}
	b.mu.Unlock()
}

func (b *Backend) bundleState() (ready bool, status, errMsg string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.bundleReady, b.bundleStatus, b.bundleError
}

func (b *Backend) waitBundleReady(ctx context.Context) error {
	if b.bundleDone == nil {
		return nil
	}
	select {
	case <-b.bundleDone:
		_, _, errMsg := b.bundleState()
		if errMsg != "" {
			return fmt.Errorf("内置运行组件未就绪：%s", errMsg)
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (b *Backend) Startup(ctx context.Context) {
	b.ctx = ctx
	if b.svc.Paths.DataFallback {
		b.logfAlways("%s", b.svc.Paths.DataWarning)
	}
	b.svc.Account.Logf = b.logfAlways
	b.svc.Logf = b.logfAlways
	b.logfAlways("运行目录：%s（v%s）", b.svc.Paths.Root, appVersion)
	go func() {
		defer close(b.bundleDone)
		b.setBundleState(false, "正在检查内置组件…", "")
		b.logfAlways("正在检查内置运行组件…")
		extractedAny := false
		helpers, err := bundle.EnsureWithProgress(b.svc.Paths.Data, func(ev bundle.ProgressEvent) {
			if ev.Cached {
				return
			}
			extractedAny = true
			mb := float64(ev.Bytes) / (1024 * 1024)
			status := fmt.Sprintf("释放组件 (%d/%d)", ev.Index, ev.Total)
			b.setBundleState(false, status, "")
			b.logfAlways("正在释放内置组件 (%d/%d): %s (%.1f MB)…", ev.Index, ev.Total, ev.Name, mb)
		})
		if err != nil {
			b.setBundleState(false, "组件释放失败", err.Error())
			b.logfAlways("释放内置组件失败：%s", err.Error())
			return
		}
		bundle.Apply(helpers)
		b.svc.ApplyHelperPaths(helpers)
		if keep := helpers["wxapkg-dump.exe"]; keep != "" {
			if killed := dumpclient.PruneStaleSidecars(filepath.Join(b.svc.Paths.Data, "bin"), keep); len(killed) > 0 {
				b.logfAlways("已清理 %d 个旧版遗留的授权服务进程", len(killed))
			}
		}
		if extractedAny {
			b.logfAlways("内置运行组件已释放完成，正在启动本地授权服务…")
		} else if len(helpers) > 0 {
			b.logfAlways("内置运行组件已就绪（复用缓存），正在启动本地授权服务…")
		} else {
			b.logfAlways("正在启动本地授权服务…")
		}
		b.setBundleState(true, "已就绪", "")

		if err := b.svc.LoginEnsure(ctx); err != nil {
			b.logErr("授权服务自动启动", err, "")
			return
		}
		b.logfAlways("授权服务已就绪（%s）", b.svc.LoginURL())
	}()
}

// --- Bootstrap & Runtime Status ---

func (b *Backend) Bootstrap() map[string]any {
	desc := b.svc.Paths.Describe()
	ready, status, bundleErr := b.bundleState()
	return map[string]any{
		"version":        appVersion,
		"root":           b.svc.Paths.Root,
		"data_dir":       b.svc.Paths.Data,
		"runtime_dir":    b.svc.Paths.Runtime,
		"runtime_exists": desc["exe"],
		"routes_dir":     b.routesDir,
		"dump_url":       b.svc.LoginURL(),
		"dump_reachable": b.svc.LoginReachable(b.ctx),
		"sessions":       b.svc.Sessions(),
		"logs":           b.Logs(),
		"bundle_ready":   ready,
		"bundle_status":  status,
		"bundle_error":   bundleErr,
	}
}

func (b *Backend) RuntimeHealth() map[string]any {
	desc := b.svc.Paths.Describe()
	ready, status, _ := b.bundleState()
	return map[string]any{
		"runtime_exists": desc["exe"],
		"dump_url":       b.svc.LoginURL(),
		"dump_reachable": b.svc.LoginReachable(b.ctx),
		"sessions":       b.svc.Sessions(),
		"bundle_ready":   ready,
		"bundle_status":  status,
	}
}

func (b *Backend) Sessions() []map[string]any {
	return b.svc.Sessions()
}

// --- Account & QR Login (Author-Native In-Process) ---

func (b *Backend) StartLogin() (map[string]any, error) {
	if err := b.waitBundleReady(b.ctx); err != nil {
		b.logErr("授权服务启动", err, "")
		return map[string]any{"healthy": false, "error": err.Error()}, err
	}
	if err := b.svc.LoginEnsure(b.ctx); err != nil {
		b.logErr("授权服务启动", err, "")
		return map[string]any{"healthy": false, "error": err.Error()}, err
	}
	b.logfAlways("授权服务已就绪（%s）", b.svc.LoginURL())
	return map[string]any{"healthy": true, "url": b.svc.LoginURL()}, nil
}

func (b *Backend) LoginStatus() (map[string]any, error) {
	out, err := b.svc.LoginStatus(b.ctx)
	if err != nil {
		b.logErr("读取登录状态", err, "")
		return out, err
	}
	var accounts []map[string]any
	if list, ok := out["accounts"].([]map[string]any); ok {
		visible := make([]map[string]any, 0, len(list))
		for _, acc := range list {
			if provider, _ := acc["provider"].(string); guiProviderHidden(provider) {
				continue
			}
			visible = append(visible, acc)
		}
		accounts = visible
		out["accounts"] = visible
	}
	ids := make([]string, 0, len(accounts))
	for _, acc := range accounts {
		nick, _ := acc["nickname"].(string)
		id, _ := acc["id"].(string)
		openid, _ := acc["openid"].(string)
		if nick != "" {
			ids = append(ids, nick)
		} else if id != "" {
			ids = append(ids, id)
		} else if openid != "" {
			ids = append(ids, openid)
		}
	}
	state := strings.Join(ids, ",")
	if diag, ok := out["diagnostic"].(map[string]any); ok && diag != nil {
		code, _ := diag["code"].(string)
		if code == "" {
			code = "login_error"
		}
		state = "diagnostic:" + code
	}
	b.mu.Lock()
	changed := b.loginState != state
	b.loginState = state
	b.mu.Unlock()
	if changed {
		switch {
		case strings.HasPrefix(state, "diagnostic:"):
			if diag, ok := out["diagnostic"].(map[string]any); ok {
				msg, _ := diag["message"].(string)
				if msg == "" {
					msg = "请重新扫码登录"
				}
				b.logf("登录状态异常：%s", msg)
			}
		case len(accounts) == 0:
			b.logf("当前暂无已登录微信账号，请在下方扫码登录")
		default:
			b.logf("账号列表已加载：共 %d 个（%s）", len(accounts), strings.Join(ids, ", "))
		}
	}
	return out, nil
}

func (b *Backend) RefreshAccount() (map[string]any, error) {
	if err := b.svc.LoginEnsure(b.ctx); err != nil {
		b.logErr("账号检查", err, "授权服务启动失败")
		out := core.LoginDiagnosticMap(err)
		out["ok"] = false
		return out, nil
	}
	if _, err := b.svc.KeepAliveAccount(b.ctx); err != nil {
		diag := core.ClassifyLoginError(err)
		b.logErr("账号保活", err, diag.Message)
		out := core.LoginDiagnosticMap(err)
		out["ok"] = false
		return out, nil
	}
	st, err := b.svc.DumpStatus(b.ctx)
	if err != nil {
		b.logErr("账号检查", err, "请确认授权服务可用")
		out := core.LoginDiagnosticMap(err)
		out["ok"] = false
		return out, nil
	}
	if st.Account == nil {
		return map[string]any{"ok": false, "status": "no_account", "reason": "请先扫码登录", "relogin_required": true}, nil
	}
	checkedAt := b.svc.MarkAccountChecked()
	b.logf("账号保活刷新完成：%s", st.Account.Status)
	return map[string]any{
		"ok":         st.Account.Online,
		"status":     st.Account.Status,
		"id":         st.Account.Ref(),
		"openid":     st.Account.OpenID,
		"nickname":   st.Account.NickName,
		"checked_at": checkedAt,
	}, nil
}

func (b *Backend) SelectAccount(ref string) error {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return fmt.Errorf("账号标识不能为空")
	}
	if err := b.svc.SelectLoginAccount(b.ctx, ref); err != nil {
		b.logErr("切换账号", err, "")
		return err
	}
	if _, err := b.svc.Config.Update(b.ctx, map[string]any{"selected_account": ref}); err != nil {
		return err
	}
	// Close any existing Mini Program session tied to the previous WeChat account.
	b.svc.CloseAllSessions(b.ctx)
	b.logf("已切换当前微信账号并关闭旧小程序会话")
	return nil
}

func (b *Backend) DeleteAccount(ref string) (map[string]any, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return map[string]any{"ok": false, "reason": "账号标识不能为空"}, nil
	}
	if err := b.svc.DeleteLoginAccount(b.ctx, ref); err != nil {
		b.logErr("删除账号", err, "")
		return nil, err
	}
	b.svc.CloseAllSessions(b.ctx)
	b.logf("已删除账号")
	return map[string]any{"ok": true, "id": ref, "openid": ref}, nil
}

func (b *Backend) LoginChannels() (map[string]any, error) {
	if err := b.waitBundleReady(b.ctx); err != nil {
		return map[string]any{"channels": []any{}, "error": err.Error()}, nil
	}
	channels, err := b.svc.LoginChannels(b.ctx)
	if err != nil {
		return map[string]any{"channels": []any{}, "error": err.Error()}, nil
	}
	items := make([]map[string]any, 0, len(channels))
	hasPcmgr := false
	for _, ch := range channels {
		if !ch.Available || guiLoginChannelHidden(ch.ID, ch.Name) {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(ch.ID), "pcmgr") {
			hasPcmgr = true
		}
		items = append(items, map[string]any{
			"id":        ch.ID,
			"name":      ch.Name,
			"available": ch.Available,
			"default":   ch.Default,
		})
	}
	// Prefer PC Manager (pcmgr) as the default channel because App Store is
	// hidden and pcmgr supports native direct launch without two-hop.
	if hasPcmgr {
		for _, item := range items {
			id, _ := item["id"].(string)
			item["default"] = strings.EqualFold(strings.TrimSpace(id), "pcmgr")
		}
	}
	return map[string]any{"channels": items}, nil
}

func (b *Backend) QRCreate(channel string) (map[string]any, error) {
	if err := b.waitBundleReady(b.ctx); err != nil {
		b.logErr("二维码生成", err, "")
		return nil, err
	}
	channel = strings.TrimSpace(channel)
	if guiLoginChannelHidden(channel, "") {
		return nil, fmt.Errorf("该登录渠道已下线或暂未开放，请使用电脑管家渠道")
	}
	if channel == "" {
		channel = "pcmgr"
	}
	b.mu.Lock()
	b.qrLastState = ""
	b.mu.Unlock()
	b.logfAlways("正在生成微信登录二维码（渠道：%s）…", channel)
	res, err := b.svc.LoginQRCreate(b.ctx, channel)
	if err != nil {
		b.logErr("二维码生成", err, "请确认授权服务已启动且网络可用")
		return nil, err
	}
	if name, _ := res["channel_name"].(string); name != "" {
		b.logfAlways("新二维码已生成（%s），请使用手机微信扫码", name)
	} else {
		b.logfAlways("新二维码已生成，请使用手机微信扫码")
	}
	return res, nil
}

func (b *Backend) QRPoll(session string) (map[string]any, error) {
	res, err := b.svc.LoginQRPoll(b.ctx, session)
	if err != nil {
		b.mu.Lock()
		changed := b.qrLastState != "poll_error"
		b.qrLastState = "poll_error"
		b.mu.Unlock()
		if changed {
			b.logErr("扫码状态轮询", err, "若持续失败请重新生成二维码")
		}
		return nil, err
	}
	st, _ := res["status"].(string)
	if st != "" {
		b.mu.Lock()
		changed := b.qrLastState != st
		b.qrLastState = st
		b.mu.Unlock()
		if changed {
			b.logf("扫码状态：%s", st)
		}
	}
	return res, nil
}

func (b *Backend) QRConfirm(session string) (map[string]any, error) {
	res, err := b.svc.LoginQRConfirm(b.ctx, session)
	if err != nil {
		b.logErr("扫码登录确认", err, "二维码可能已过期")
		return nil, err
	}
	b.svc.CloseAllSessions(b.ctx)
	b.logf("扫码登录成功，已保存为当前账号")
	return res, nil
}

// --- Mini Program Launch & Session Lifecycle ---

func (b *Backend) LaunchMiniProgram(appid string, hide bool) (any, error) {
	if err := b.waitBundleReady(b.ctx); err != nil {
		b.logErr("拉起小程序", err, "")
		return nil, err
	}
	appid = strings.TrimSpace(appid)
	if appid == "" {
		appid = "wx793a91cb16d89ad0"
	}
	if _, err := b.svc.Config.Update(b.ctx, map[string]any{"hide_miniapp_window": hide}); err != nil {
		b.logErr("保存窗口设置", err, "")
		return nil, err
	}
	b.logfAlways("正在拉起小程序 %s（干净运行时，无任何启动期 Hook 注入）…", appid)
	launchCtx, cancel := context.WithTimeout(b.ctx, 120*time.Second)
	defer cancel()
	res, err := b.svc.Launch(launchCtx, appid, "", 0, hide)
	if err != nil {
		b.logErr("拉起小程序", err, "appid="+appid)
		return nil, err
	}
	if row, ok := res.(map[string]any); ok {
		b.logfAlways("小程序已就绪：state=%v, active=%v, ws=%v", row["state"], row["active_appid"], row["cdp_websocket"])
	}
	return res, nil
}

func (b *Backend) CloseSession(sessionID string) (any, error) {
	if strings.TrimSpace(sessionID) == "" {
		b.svc.CloseAllSessions(b.ctx)
		b.logfAlways("已关闭全部小程序会话")
		return map[string]any{"ok": true}, nil
	}
	res, err := b.svc.CloseSession(b.ctx, sessionID)
	if err == nil {
		b.logfAlways("已关闭小程序会话 %s", sessionID)
	}
	return res, err
}

// --- Safe Route File Operations (strictly confined to routesDir) ---

func (b *Backend) resolveRoutePath(nameOrPath string) (string, error) {
	clean := strings.TrimSpace(nameOrPath)
	if clean == "" {
		return "", fmt.Errorf("路线文件名不能为空")
	}
	var candidate string
	if filepath.IsAbs(clean) {
		candidate = filepath.Clean(clean)
	} else {
		candidate = filepath.Clean(filepath.Join(b.routesDir, clean))
	}
	rootClean := filepath.Clean(b.routesDir)
	rel, err := filepath.Rel(rootClean, candidate)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", fmt.Errorf("路线路径超出 routes 目录范围")
	}
	return candidate, nil
}

func (b *Backend) ListRoutes() ([]RouteFileEntry, error) {
	if err := os.MkdirAll(b.routesDir, 0755); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(b.routesDir)
	if err != nil {
		return nil, err
	}
	out := make([]RouteFileEntry, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, RouteFileEntry{
			Name: e.Name(),
			Path: filepath.Join(b.routesDir, e.Name()),
			Size: info.Size(),
		})
	}
	return out, nil
}

func (b *Backend) ReadRoute(nameOrPath string) (string, error) {
	target, err := b.resolveRoutePath(nameOrPath)
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return "", fmt.Errorf("读取路线失败: %w", err)
	}
	return string(raw), nil
}

func (b *Backend) SaveRoute(name, content string) error {
	if err := os.MkdirAll(b.routesDir, 0755); err != nil {
		return err
	}
	target, err := b.resolveRoutePath(name)
	if err != nil {
		return err
	}
	return os.WriteFile(target, []byte(content), 0644)
}

func (b *Backend) OpenRoutesFolder() error {
	if err := os.MkdirAll(b.routesDir, 0755); err != nil {
		return err
	}
	return exec.Command("explorer.exe", b.routesDir).Start()
}

// --- Logs ---

func (b *Backend) Logs() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]string, len(b.logs))
	copy(out, b.logs)
	return out
}

func (b *Backend) ClearLogs() []string {
	b.mu.Lock()
	b.logs = nil
	b.logSignatures = map[string]time.Time{}
	b.mu.Unlock()
	return []string{}
}

func resolveAppRoot() string {
	if env := strings.TrimSpace(os.Getenv("SHNU_ROOT")); env != "" {
		return env
	}
	if env := strings.TrimSpace(os.Getenv("WMPF_HOME")); env != "" {
		return env
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	exeDir := filepath.Dir(exe)
	// In standalone packaged distribution, runtime\5.10.7300.414 sits directly beside the exe.
	if st, err := os.Stat(filepath.Join(exeDir, "runtime", "5.10.7300.414")); err == nil && st.IsDir() {
		return exeDir
	}
	// Dev fallback: if running inside the repo tree, point runtime to wmpf-workbench\runtime\5.10.7300.414.
	cur := exeDir
	for i := 0; i < 6; i++ {
		rt := filepath.Join(cur, "wmpf-workbench", "runtime", "5.10.7300.414")
		if st, err := os.Stat(rt); err == nil && st.IsDir() {
			if os.Getenv("WMPF_RUNTIME_DIR") == "" {
				_ = os.Setenv("WMPF_RUNTIME_DIR", rt)
			}
			return exeDir
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return exeDir
}

func main() {
	root := resolveAppRoot()
	p, err := app.Resolve(root)
	if err != nil {
		fmt.Fprintln(os.Stderr, "初始化运行目录失败:", err)
		os.Exit(1)
	}
	svc := core.New(p)
	defer svc.Close()

	routesDir := filepath.Join(p.Root, "routes")
	if _, err := os.Stat(routesDir); os.IsNotExist(err) {
		// Dev fallback: reuse repo-level routes/ if running from build directory.
		cur := p.Root
		for i := 0; i < 5; i++ {
			cand := filepath.Join(cur, "routes")
			if st, serr := os.Stat(cand); serr == nil && st.IsDir() {
				routesDir = cand
				break
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}

	backend := &Backend{
		svc:          svc,
		routesDir:    routesDir,
		bundleDone:   make(chan struct{}),
		bundleStatus: "正在检查内置组件…",
	}
	if rt, ok := svc.Runtime.(*hostruntime.Manager); ok {
		rt.Logf = backend.logfAlways
	}

	webviewDataDir := filepath.Join(p.Data, "webview2")
	_ = os.MkdirAll(webviewDataDir, 0700)

	err = wails.Run(&options.App{
		Title:     appTitle,
		Width:     1020,
		Height:    700,
		MinWidth:  860,
		MinHeight: 580,
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		Windows: &windows.Options{
			WebviewUserDataPath: webviewDataDir,
		},
		OnStartup: backend.Startup,
		Bind:      []any{backend},
		OnDomReady: func(ctx context.Context) {
			exe, _ := os.Executable()
			go func() {
				time.Sleep(200 * time.Millisecond)
				applyWindowIcon(appTitle, exe)
			}()
		},
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "启动桌面窗口失败:", err)
		os.Exit(1)
	}
}
