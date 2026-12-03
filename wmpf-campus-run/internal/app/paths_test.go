package app

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveNeverFallsBackToLocalAppData(t *testing.T) {
	root := t.TempDir()
	local := t.TempDir()
	t.Setenv("LOCALAPPDATA", local)
	t.Setenv("WMPF_DATA_ROOT", "")
	t.Setenv("WMPF_RUNTIME_DIR", "")
	if err := os.WriteFile(filepath.Join(root, "data"), []byte("blocked"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := resolvePaths(root, false); err == nil {
		t.Fatal("expected unwritable install data dir to fail without falling back to LOCALAPPDATA")
	}
	if _, err := os.Stat(filepath.Join(local, "WMPFWorkbench")); !os.IsNotExist(err) {
		t.Fatalf("unexpected external fallback dir created in LOCALAPPDATA: %v", err)
	}
}

func TestResolveExplicitUnwritableDataFails(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCALAPPDATA", t.TempDir())
	if err := os.WriteFile(filepath.Join(root, "data"), []byte("blocked"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := resolvePaths(root, true); err == nil {
		t.Fatal("explicit root with unwritable data accepted")
	}
}

func TestPathsDoNotScanExternalWeChatAppData(t *testing.T) {
	root := t.TempDir()
	fakeRoaming := t.TempDir()
	uid := "0123456789abcdef0123456789abcdef"
	externalWeChat := filepath.Join(fakeRoaming, "Tencent", "xwechat", "radium", "users", uid, "applet")
	if err := os.MkdirAll(externalWeChat, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WMPF_HOME", root)
	t.Setenv("APPDATA", fakeRoaming)
	t.Setenv("WMPF_DATA_ROOT", filepath.Join(root, "custom-profile"))

	p, err := Resolve("")
	if err != nil || p.Root != root || p.Profile != filepath.Join(root, "custom-profile") {
		t.Fatalf("paths: %+v %v", p, err)
	}
	for _, r := range p.Roots {
		if r.Label == "wechat4x" {
			t.Fatalf("portable mode must not include external wechat4x root: %+v", p.Roots)
		}
	}
	localApplet := filepath.Join(p.Profile, "users", uid, "applet")
	if err := os.MkdirAll(localApplet, 0700); err != nil {
		t.Fatal(err)
	}
	dirs, err := p.Applets()
	if err != nil || len(dirs) != 1 || dirs[0].Path != localApplet {
		t.Fatalf("applets must only include local workbench profile: %+v %v", dirs, err)
	}
}
