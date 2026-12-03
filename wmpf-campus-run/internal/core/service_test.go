package core

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"wmpfworkbench/internal/app"
	"wmpfworkbench/internal/hostruntime"
	"wmpfworkbench/internal/launch"
)

func TestSubtractedServiceDisablesOnSetupDynamicHooksAndIsolatesDumpPort(t *testing.T) {
	dir := t.TempDir()
	p, err := app.Resolve(dir)
	if err != nil {
		t.Fatalf("app.Resolve failed: %v", err)
	}
	svc := New(p)
	defer svc.Close()

	rt, ok := svc.Runtime.(*hostruntime.Manager)
	if !ok {
		t.Fatalf("expected *hostruntime.Manager, got %T", svc.Runtime)
	}
	if rt.OnSetup != nil {
		t.Fatalf("expected runtimeManager.OnSetup to be nil (no WxapiCapture/WeixinJSBridge hooks), got non-nil")
	}
	if svc.BridgeAppID != "wx1644df8e4fe6f725" {
		t.Fatalf("unexpected default BridgeAppID: %q", svc.BridgeAppID)
	}
	if svc.Dump.BaseURL() == "http://127.0.0.1:8788" {
		t.Fatalf("expected isolated dump port != 8788, got %s", svc.Dump.BaseURL())
	}
}

func TestPickFreeLoopbackPortSkipsOccupiedPort(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:18795")
	if err != nil {
		t.Skipf("could not bind test port 18795: %v", err)
	}
	defer ln.Close()
	got := pickFreeLoopbackPort(18795, 18805)
	if got == 18795 || got < 18796 || got > 18805 {
		t.Fatalf("expected free port in 18796..18805, got %d", got)
	}
}

func TestLaunchSurfacesUnderlyingListingError(t *testing.T) {
	dir := t.TempDir()
	p, err := app.Resolve(dir)
	if err != nil {
		t.Fatalf("app.Resolve failed: %v", err)
	}
	svc := New(p)
	defer svc.Close()
	svc.Listing = func(context.Context, string) (launch.Listing, error) {
		return launch.Listing{}, errors.New("授权账号文件不存在，请先扫码登录")
	}
	_, err = svc.Launch(context.Background(), "wx793a91cb16d89ad0", "", 0, false)
	if err == nil || !strings.Contains(err.Error(), "授权账号文件不存在") {
		t.Fatalf("expected underlying listing error to surface, got: %v", err)
	}
}

func TestNewDoesNotReadOrMigrateExternalAppDataAccount(t *testing.T) {
	dir := t.TempDir()
	fakeRoaming := t.TempDir()
	legacyDir := filepath.Join(fakeRoaming, "wxapkg-dump", "remote")
	if err := os.MkdirAll(legacyDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "account.json"), []byte(`{"schema":2}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APPDATA", fakeRoaming)

	p, err := app.Resolve(dir)
	if err != nil {
		t.Fatalf("app.Resolve failed: %v", err)
	}
	svc := New(p)
	defer svc.Close()

	localAcc := filepath.Join(svc.RemoteHome, "account.json")
	if _, err := os.Stat(localAcc); !os.IsNotExist(err) {
		t.Fatalf("portable mode must not copy legacy account from %%APPDATA%%: %s (err=%v)", localAcc, err)
	}
}

type fakeRuntime struct {
	mu       sync.Mutex
	launches int
	sessions []map[string]any
	onLaunch func(attempt int) map[string]any
}

func (f *fakeRuntime) Launch(_ context.Context, appid, _ string, _ int, _ *bool) (any, error) {
	f.mu.Lock()
	f.launches++
	attempt := f.launches
	var row map[string]any
	if f.onLaunch != nil {
		row = f.onLaunch(attempt)
	} else {
		row = map[string]any{
			"session_id": "sess-1",
			"appid":      appid,
			"state":      "starting",
		}
	}
	f.sessions = append(f.sessions, row)
	f.mu.Unlock()
	return row, nil
}

func (f *fakeRuntime) CloseSession(_ context.Context, id string) (any, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.sessions {
		if s["session_id"] == id {
			s["state"] = "closed"
		}
	}
	return map[string]any{"ok": true, "session_id": id}, nil
}

func (f *fakeRuntime) Sessions() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]map[string]any, len(f.sessions))
	for i, s := range f.sessions {
		cp := map[string]any{}
		for k, v := range s {
			cp[k] = v
		}
		out[i] = cp
	}
	return out
}

func (f *fakeRuntime) Close() {}

func TestLaunchRejectsConcurrentCallAndLabelsManualClose(t *testing.T) {
	dir := t.TempDir()
	p, err := app.Resolve(dir)
	if err != nil {
		t.Fatalf("app.Resolve failed: %v", err)
	}
	svc := New(p)
	defer svc.Close()

	rt := &fakeRuntime{}
	svc.Runtime = rt
	svc.Listing = func(context.Context, string) (launch.Listing, error) {
		return launch.Listing{State: "unlisted"}, nil
	}

	errCh := make(chan error, 1)
	go func() {
		_, lerr := svc.Launch(context.Background(), "wx793a91cb16d89ad0", "", 0, false)
		errCh <- lerr
	}()

	// Wait until first launch has registered its starting session.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(rt.Sessions()) > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Second concurrent launch must be rejected cleanly without killing the first.
	_, concErr := svc.Launch(context.Background(), "wx793a91cb16d89ad0", "", 0, false)
	if concErr == nil || !strings.Contains(concErr.Error(), "正在启动中") {
		t.Fatalf("expected concurrent launch rejection, got: %v", concErr)
	}

	// Manually closing the in-flight session must produce a clear manual-close reason, not generic exit error, and not retry.
	_, _ = svc.CloseSession(context.Background(), "sess-1")
	firstErr := <-errCh
	if firstErr == nil || !strings.Contains(firstErr.Error(), "会话被主动关闭") {
		t.Fatalf("expected manual close error message, got: %v", firstErr)
	}
	if rt.launches != 1 {
		t.Fatalf("manual close must not trigger auto-retry; launches=%d", rt.launches)
	}
}

func TestTwoHopWaitBridgeReadyReturnsReadyFailureForAutoRetry(t *testing.T) {
	dir := t.TempDir()
	p, err := app.Resolve(dir)
	if err != nil {
		t.Fatalf("app.Resolve failed: %v", err)
	}
	svc := New(p)
	defer svc.Close()

	rt := &fakeRuntime{
		onLaunch: func(attempt int) map[string]any {
			if attempt == 1 {
				return map[string]any{
					"session_id":    "sess-fail-1",
					"appid":         svc.BridgeAppID,
					"state":         "error",
					"ready_failure": "host_timeout",
					"error":         "host.EnsureConnected.timeout",
				}
			}
			return map[string]any{
				"session_id":    "sess-fail-2",
				"appid":         svc.BridgeAppID,
				"state":         "error",
				"ready_failure": "login_required",
				"error":         "need qr",
			}
		},
	}
	svc.Runtime = rt
	svc.Listing = func(context.Context, string) (launch.Listing, error) {
		return launch.Listing{State: "unlisted"}, nil
	}

	_, err = svc.Launch(context.Background(), "wx793a91cb16d89ad0", "", 0, false)
	if err == nil {
		t.Fatal("expected error from 2nd failed attempt")
	}
	if rt.launches != 2 {
		t.Fatalf("expected two-hop launch to auto-retry once on host_timeout, got launches=%d (err=%v)", rt.launches, err)
	}
}
