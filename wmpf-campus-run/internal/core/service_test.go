package core

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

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
