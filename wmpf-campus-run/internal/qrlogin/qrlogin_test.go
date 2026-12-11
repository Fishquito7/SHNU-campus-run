package qrlogin

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFullGameAssistQRLoginAndKeepAliveFlow(t *testing.T) {
	remoteHome := t.TempDir()
	fakeTicket := base64.StdEncoding.EncodeToString([]byte("fake-wmpf-login-buffer-v1"))
	fakeTicket2 := base64.StdEncoding.EncodeToString([]byte("fake-wmpf-login-buffer-v2"))
	pngStub := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01}

	pollStep := 0
	var gotState string
	var gotRefreshCalled, gotCheckLoginCalled bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/connect/qrconnect":
			if r.URL.Query().Get("appid") != gameAssistOAuthAppID {
				t.Errorf("unexpected appid: %s", r.URL.Query().Get("appid"))
			}
			gotState = r.URL.Query().Get("state")
			if !isNumericState(gotState) {
				t.Errorf("state must be numeric, got %q", gotState)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`<html><img id="wx_qrcode_img" src="https://open.weixin.qq.com/connect/qrcode/testUUID123"></html>`))
		case "/connect/qrcode/testUUID123":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngStub)
		case "/connect/l/qrconnect":
			pollStep++
			switch pollStep {
			case 1:
				_, _ = w.Write([]byte("window.wx_errcode=408;window.wx_code='';"))
			case 2:
				_, _ = w.Write([]byte("window.wx_errcode=404;window.wx_code='';"))
			default:
				_, _ = w.Write([]byte("window.wx_errcode=405;window.wx_code='REAL_CODE_999';"))
			}
		case gameAssistOAuthPath:
			if r.URL.Query().Get("code") != "REAL_CODE_999" {
				t.Errorf("unexpected code: %s", r.URL.Query().Get("code"))
			}
			if r.URL.Query().Get("state") != gotState {
				t.Errorf("state mismatch: got %q want %q", r.URL.Query().Get("state"), gotState)
			}
			// Simulate the real 302 hop setting credentials via Set-Cookie before landing on HTML.
			http.SetCookie(w, &http.Cookie{Name: "openid", Value: "oLvhTestOpenID123", Path: "/"})
			http.SetCookie(w, &http.Cookie{Name: "accesstoken", Value: "1_access_abc", Path: "/"})
			http.SetCookie(w, &http.Cookie{Name: "refreshtoken", Value: "1_refresh_xyz", Path: "/"})
			http.SetCookie(w, &http.Cookie{Name: "logintype", Value: "wx", Path: "/"})
			http.SetCookie(w, &http.Cookie{Name: "scope", Value: "snsapi_login%2Csnsapi_runtime_pcsdk", Path: "/"})
			http.SetCookie(w, &http.Cookie{Name: "expires_in", Value: "7200", Path: "/"})
			http.Redirect(w, r, "/login_result.html", http.StatusFound)
		case "/login_result.html":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<html><body>ok</body></html>"))
		case syzsLoginBufferPath:
			raw, _ := io.ReadAll(r.Body)
			if r.Header.Get("Ual-Access-Businessid") != syzsAuthBusinessID {
				t.Errorf("wrong businessid: %s", r.Header.Get("Ual-Access-Businessid"))
			}
			wantSig := md5Hex(string(raw) + r.Header.Get("Ual-Access-Timestamp") + syzsAuthAccessKey + r.Header.Get("Ual-Access-Nonce"))
			if r.Header.Get("Ual-Access-Signature") != wantSig {
				t.Errorf("bad signature: got %s want %s", r.Header.Get("Ual-Access-Signature"), wantSig)
			}
			ticket := fakeTicket
			if gotCheckLoginCalled {
				ticket = fakeTicket2
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "RC_SUCCESS",
				"extInfo": map[string]any{
					"listS": map[string]any{
						"login_buffer": map[string]any{"value": []string{ticket}},
					},
				},
			})
		case syzsUserInfoPath:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ret":  0,
				"code": 0,
				"userInfo": map[string]any{
					"nickName":   "TestRunner",
					"headImgUrl": "https://example.invalid/avatar.png",
				},
			})
		case syzsRefreshPath:
			gotRefreshCalled = true
			// Force -109 fallback to syzs_check_login.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": -109,
				"msg":  "wrapper",
			})
		case syzsCheckLoginPath:
			gotCheckLoginCalled = true
			raw, _ := io.ReadAll(r.Body)
			if r.Header.Get("Ual-Access-Businessid") != syzsBusinessID {
				t.Errorf("wrong check_login businessid: %s", r.Header.Get("Ual-Access-Businessid"))
			}
			wantSig := md5Hex(string(raw) + r.Header.Get("Ual-Access-Timestamp") + syzsAccessKey + r.Header.Get("Ual-Access-Nonce"))
			if r.Header.Get("Ual-Access-Signature") != wantSig {
				t.Errorf("bad check_login signature")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "RC_SUCCESS",
				"userInfo": map[string]any{
					"openId":       "oLvhTestOpenID123",
					"accessToken":  "1_access_rotated",
					"refreshToken": "1_refresh_rotated",
					"expiresIn":    "7200",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	svc := New(remoteHome)
	svc.QRConnectURL = srv.URL + "/connect/qrconnect"
	svc.QRImageBase = srv.URL + "/connect/qrcode/"
	svc.QRLongPollURL = srv.URL + "/connect/l/qrconnect"
	svc.GatewayBase = srv.URL
	svc.HTTP = srv.Client()

	ctx := context.Background()
	qr, err := svc.CreateQR(ctx)
	if err != nil {
		t.Fatalf("CreateQR failed: %v", err)
	}
	if qr.SessionID != "testUUID123" || !strings.HasPrefix(qr.QRImage, "data:image/png;base64,") {
		t.Fatalf("unexpected QR response: %+v", qr)
	}

	c1, err := svc.CheckQR(ctx, qr.SessionID)
	if err != nil || c1.Status != "waiting" {
		t.Fatalf("poll 1: got %+v err=%v", c1, err)
	}
	c2, err := svc.CheckQR(ctx, qr.SessionID)
	if err != nil || c2.Status != "scanned" {
		t.Fatalf("poll 2: got %+v err=%v", c2, err)
	}
	c3, err := svc.CheckQR(ctx, qr.SessionID)
	if err != nil || c3.Status != "confirmed" || c3.OpenID != "oLvhTestOpenID123" || c3.NickName != "TestRunner" {
		t.Fatalf("poll 3: got %+v err=%v", c3, err)
	}

	// Verify persisted schema=2 account.json and accounts/<openid>.json.
	raw, err := os.ReadFile(filepath.Join(remoteHome, "account.json"))
	if err != nil {
		t.Fatalf("read account.json: %v", err)
	}
	var saved StoredAccountFile
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatalf("unmarshal account.json: %v", err)
	}
	if saved.Schema != 2 || saved.Account.Session.UAL.Provider != ProviderGameAssist || saved.Account.Session.LaunchBuffer != fakeTicket {
		t.Fatalf("unexpected saved account: %+v", saved)
	}

	// KeepAlive should fall back from -109 syzs_refresh_token -> syzs_check_login and rotate token + launch_buffer.
	ka, err := svc.KeepAlive(ctx)
	if err != nil {
		t.Fatalf("KeepAlive failed: %v", err)
	}
	if !gotRefreshCalled || !gotCheckLoginCalled {
		t.Fatalf("expected refresh (%v) and check_login fallback (%v)", gotRefreshCalled, gotCheckLoginCalled)
	}
	if ka.Account == nil || ka.Account.OpenID != "oLvhTestOpenID123" || !ka.Account.Online {
		t.Fatalf("unexpected KeepAlive status: %+v", ka.Account)
	}

	raw2, _ := os.ReadFile(filepath.Join(remoteHome, "account.json"))
	var saved2 StoredAccountFile
	_ = json.Unmarshal(raw2, &saved2)
	if saved2.Account.Session.UAL.AccessToken != "1_access_rotated" || saved2.Account.Session.LaunchBuffer != fakeTicket2 {
		t.Fatalf("KeepAlive did not persist rotated token/buffer: %+v", saved2.Account.Session)
	}

	// DeleteAccount should remove both active and per-account files.
	if err := svc.DeleteAccount("oLvhTestOpenID123"); err != nil {
		t.Fatalf("DeleteAccount failed: %v", err)
	}
	st, err := svc.Status(ctx)
	if err != nil || len(st.Accounts) != 0 || st.Account != nil {
		t.Fatalf("expected empty accounts after delete, got %+v err=%v", st, err)
	}
}

func TestRejectsMissingRuntimePCSDKScope(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "openid", Value: "oNoScope", Path: "/"})
		http.SetCookie(w, &http.Cookie{Name: "accesstoken", Value: "tok", Path: "/"})
		http.SetCookie(w, &http.Cookie{Name: "scope", Value: "snsapi_login", Path: "/"})
		_, _ = w.Write([]byte("<html>ok</html>"))
	}))
	defer srv.Close()

	svc := New(t.TempDir())
	svc.GatewayBase = srv.URL
	svc.HTTP = srv.Client()
	_, err := svc.exchangeGameAssistCode(context.Background(), nil, "code1", "12.34")
	if err == nil || !strings.Contains(err.Error(), "snsapi_runtime_pcsdk") {
		t.Fatalf("expected missing scope rejection, got %v", err)
	}
}

func md5Hex(s string) string {
	sum := md5.Sum([]byte(s))
	return hex.EncodeToString(sum[:])
}
