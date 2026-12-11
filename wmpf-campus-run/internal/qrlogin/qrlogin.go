// Package qrlogin implements native pure-Go WeChat QR login, token exchange,
// login-buffer minting, keepalive refresh, and portable schema=2 account
// persistence under <app>\data\desktop\remote.
//
// It uses the official Tencent GameAssist (syzslogin) OAuth channel on the
// shared yybadaccess.3g.qq.com gateway, which shares the exact same WMPF host
// identity (wxd44977328b36e647) and runtime (5.10.7300.414) as PC AppMarket
// while remaining operational when /pc_yyb/pcyyb_oauth?login_type=WX returns
// HTTP 403.
package qrlogin

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"wmpfworkbench/internal/config"
	"wmpfworkbench/internal/dumpclient"
)

const (
	ProviderGameAssist = "gameassist"
	ProviderAppStore   = "appstore"

	defaultQRConnectURL  = "https://open.weixin.qq.com/connect/qrconnect"
	defaultQRImageBase   = "https://open.weixin.qq.com/connect/qrcode/"
	defaultQRLongPollURL = "https://long.open.weixin.qq.com/connect/l/qrconnect"
	defaultGatewayBase   = "https://yybadaccess.3g.qq.com"

	gameAssistOAuthAppID = "wxef99873dbfab493c"
	gameAssistScope      = "snsapi_login,snsapi_runtime_pcsdk"
	gameAssistOAuthPath  = "/syzslogin/syzs_oauth"

	syzsLoginBufferPath = "/v3/syzs_get_wx_login_buffer_auth"
	syzsRefreshPath     = "/v3/syzs_refresh_token"
	syzsCheckLoginPath  = "/v3/syzs_check_login"
	syzsUserInfoPath    = "/v3/get_user_info"
	syzsBusinessID      = "syzslogin"
	syzsAccessKey       = "syzslogin"
	syzsAuthBusinessID  = "syzslogin_auth"
	syzsAuthAccessKey   = "b33c215aeed11ecafdd81f1aaafee732"

	yybLoginBufferPath = "/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth"
	yybRefreshPath     = "/pc_yyb/pcyyb_refresh_token"
	yybCheckLoginPath  = "/pc_yyb/pcyyb_check_login"
	yybUserInfoPath    = "/pc_yyb/pcyyb_get_user_info"
	yybAuthBusinessID  = "pc_yyb_auth"
	yybAuthAccessKey   = "wgrdg373hy26ww2"

	qrLifetimeSeconds = 240
	defaultTokenTTL   = 7200
	browserUserAgent  = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

var (
	uuidPatterns = []*regexp.Regexp{
		regexp.MustCompile(`window\.uuid\s*=\s*["']([A-Za-z0-9_-]+)["']`),
		regexp.MustCompile(`/connect/qrcode/([A-Za-z0-9_-]+)`),
		regexp.MustCompile(`id="wx_qrcode_img"[^>]*src="[^"]*qrcode/([A-Za-z0-9_-]+)"`),
		regexp.MustCompile(`"uuid"\s*:\s*"([A-Za-z0-9_-]+)"`),
	}
	pollJSRe       = regexp.MustCompile(`window\.wx_errcode\s*=\s*(\d+)\s*;\s*window\.wx_code\s*=\s*'([^']*)'`)
	htmlCookieRe   = regexp.MustCompile(`(?i)(?:document\.cookie|setCookie)\s*[(=]\s*"((?:[^"\\]|\\.)*)"|"((?:[^"\\]|\\.)+?)"\s*,\s*"((?:[^"\\]|\\.)+?)"`)
	htmlSingleRe   = regexp.MustCompile(`(?i)document\.cookie\s*=\s*'((?:[^'\\]|\\.)*)'`)
)

// StoredAccountFile mirrors wxapkg-dump schema=2 account.json so existing
// account/dumpsource.go, account/inspect.go, and launch/inputs.go stay seamless.
type StoredAccountFile struct {
	Schema  int           `json:"schema"`
	Account StoredAccount `json:"account"`
}

type StoredAccount struct {
	NickName      string        `json:"nick_name"`
	Avatar        string        `json:"avatar"`
	State         string        `json:"state"`
	OpenID        string        `json:"openid"`
	Device        string        `json:"device"`
	LastRefreshAt int64         `json:"last_refresh_at"`
	UpdatedAt     int64         `json:"updated_at"`
	Session       StoredSession `json:"session"`
}

type StoredSession struct {
	LoginBuffer  string    `json:"login_buffer"`
	LaunchBuffer string    `json:"launch_buffer"`
	ExpireTime   int64     `json:"expire_time"`
	UpdateTime   int64     `json:"update_time"`
	UAL          StoredUAL `json:"ual"`
}

type StoredUAL struct {
	Provider     string     `json:"provider,omitempty"`
	AccessToken  string     `json:"access_token"`
	OpenID       string     `json:"open_id"`
	RefreshToken string     `json:"refresh_token"`
	LoginType    string     `json:"login_type"`
	Scope        string     `json:"scope"`
	ExpiresIn    int64      `json:"expires_in"`
	ExpiresAt    int64      `json:"expires_at"`
	RefreshedAt  int64      `json:"refreshed_at"`
	Cookies      [][]string `json:"cookies"`
}

type pendingSession struct {
	id        string
	state     string
	qrURL     string
	createdAt time.Time
	jar       http.CookieJar
	done      bool
	confirmed dumpclient.LoginCheck
}

type exchangedCreds struct {
	OpenID       string
	AccessToken  string
	RefreshToken string
	LoginType    string
	Nickname     string
	Avatar       string
	Scope        string
	ExpiresIn    int64
	ExpiresAt    int64
	Cookies      [][]string
}

// Service owns QR login sessions, token exchange, keepalive, and account files.
type Service struct {
	RemoteHome    string
	QRConnectURL  string
	QRImageBase   string
	QRLongPollURL string
	GatewayBase   string
	HTTP          *http.Client

	mu       sync.Mutex
	fileMu   sync.Mutex
	sessions map[string]*pendingSession
}

func New(remoteHome string) *Service {
	return &Service{
		RemoteHome:    remoteHome,
		QRConnectURL:  defaultQRConnectURL,
		QRImageBase:   defaultQRImageBase,
		QRLongPollURL: defaultQRLongPollURL,
		GatewayBase:   defaultGatewayBase,
		HTTP:          newDirectHTTPClient(25 * time.Second),
		sessions:      map[string]*pendingSession{},
	}
}

func newDirectHTTPClient(timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 8 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dialer.DialContext,
			TLSHandshakeTimeout:   8 * time.Second,
			ResponseHeaderTimeout: 35 * time.Second,
			IdleConnTimeout:       30 * time.Second,
			ForceAttemptHTTP2:     false,
		},
		Timeout: timeout,
	}
}

func (s *Service) clientFor(timeout time.Duration, jar http.CookieJar, rt http.RoundTripper) *http.Client {
	base := s.HTTP
	if base == nil {
		base = newDirectHTTPClient(timeout)
	}
	transport := rt
	if transport == nil {
		transport = base.Transport
	}
	return &http.Client{
		Transport:     transport,
		Jar:           jar,
		Timeout:       timeout,
		CheckRedirect: base.CheckRedirect,
	}
}

func (s *Service) Label() string {
	return "builtin://syzslogin"
}

func (s *Service) Ensure(_ context.Context) error {
	if strings.TrimSpace(s.RemoteHome) == "" {
		return errors.New("账号存储目录未配置")
	}
	return os.MkdirAll(filepath.Join(s.RemoteHome, "accounts"), 0700)
}

// CreateQR issues a new WeChat QR code bound to the official GameAssist syzs_oauth callback.
func (s *Service) CreateQR(ctx context.Context) (dumpclient.LoginQR, error) {
	if err := s.Ensure(ctx); err != nil {
		return dumpclient.LoginQR{}, err
	}
	state, err := randomNumericState()
	if err != nil {
		return dumpclient.LoginQR{}, fmt.Errorf("生成扫码状态参数失败: %w", err)
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return dumpclient.LoginQR{}, err
	}
	redirectURI := strings.TrimRight(s.GatewayBase, "/") + gameAssistOAuthPath + "?login_type=wx&domain=1&syzs_prefix="
	q := url.Values{
		"appid":         {gameAssistOAuthAppID},
		"redirect_uri":  {redirectURI},
		"response_type": {"code"},
		"scope":         {gameAssistScope},
		"state":         {state},
		"fast_login":    {"1"},
		"self_redirect": {"true"},
		"style":         {"black"},
	}
	connectURL := s.QRConnectURL + "?" + q.Encode()

	cli := s.clientFor(20*time.Second, jar, nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, connectURL, nil)
	if err != nil {
		return dumpclient.LoginQR{}, err
	}
	req.Header.Set("User-Agent", browserUserAgent)
	resp, err := cli.Do(req)
	if err != nil {
		return dumpclient.LoginQR{}, fmt.Errorf("请求微信二维码页面失败: %w", err)
	}
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	resp.Body.Close()
	if readErr != nil {
		return dumpclient.LoginQR{}, fmt.Errorf("读取微信二维码页面失败: %w", readErr)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return dumpclient.LoginQR{}, fmt.Errorf("微信二维码页面返回 HTTP %d", resp.StatusCode)
	}
	uuid := parseUUID(string(body))
	if uuid == "" {
		return dumpclient.LoginQR{}, errors.New("未能在微信二维码页面解析到登录 uuid")
	}

	qrURL := strings.TrimRight(s.QRImageBase, "/") + "/" + uuid
	imgReq, err := http.NewRequestWithContext(ctx, http.MethodGet, qrURL, nil)
	if err != nil {
		return dumpclient.LoginQR{}, err
	}
	imgReq.Header.Set("User-Agent", browserUserAgent)
	imgReq.Header.Set("Referer", s.QRConnectURL)
	imgResp, err := cli.Do(imgReq)
	if err != nil {
		return dumpclient.LoginQR{}, fmt.Errorf("下载微信二维码图片失败: %w", err)
	}
	imgBytes, imgErr := io.ReadAll(io.LimitReader(imgResp.Body, 4<<20))
	imgResp.Body.Close()
	if imgErr != nil {
		return dumpclient.LoginQR{}, fmt.Errorf("读取微信二维码图片失败: %w", imgErr)
	}
	if imgResp.StatusCode < 200 || imgResp.StatusCode >= 300 {
		return dumpclient.LoginQR{}, fmt.Errorf("下载二维码图片返回 HTTP %d", imgResp.StatusCode)
	}
	mime, ok := detectImageMIME(imgBytes)
	if !ok {
		return dumpclient.LoginQR{}, errors.New("微信二维码端点返回的内容不是有效图片")
	}

	s.mu.Lock()
	now := time.Now()
	for id, old := range s.sessions {
		if now.Sub(old.createdAt) > 10*time.Minute {
			delete(s.sessions, id)
		}
	}
	s.sessions[uuid] = &pendingSession{
		id:        uuid,
		state:     state,
		qrURL:     qrURL,
		createdAt: now,
		jar:       jar,
	}
	s.mu.Unlock()

	return dumpclient.LoginQR{
		SessionID: uuid,
		QRContent: qrURL,
		QRImage:   "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(imgBytes),
		ExpiresIn: qrLifetimeSeconds,
	}, nil
}

// CheckQR long-polls WeChat once for scan state; on confirmation (405) it
// immediately completes syzs_oauth exchange, mints a fresh WMPF login_buffer,
// and saves the account atomically under RemoteHome.
func (s *Service) CheckQR(ctx context.Context, sessionID string) (dumpclient.LoginCheck, error) {
	sessionID = strings.TrimSpace(sessionID)
	s.mu.Lock()
	sess, ok := s.sessions[sessionID]
	s.mu.Unlock()
	if !ok || sess == nil {
		return dumpclient.LoginCheck{}, errors.New("invalid_argument: that login session is unknown")
	}
	if sess.done {
		return sess.confirmed, nil
	}
	if time.Since(sess.createdAt) > time.Duration(qrLifetimeSeconds+15)*time.Second {
		s.dropSession(sessionID)
		return dumpclient.LoginCheck{Status: "expired"}, nil
	}

	pollURL := fmt.Sprintf("%s?uuid=%s&_=%d", s.QRLongPollURL, url.QueryEscape(sess.id), time.Now().UnixMilli())
	pollCtx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(pollCtx, http.MethodGet, pollURL, nil)
	if err != nil {
		return dumpclient.LoginCheck{}, err
	}
	req.Header.Set("User-Agent", browserUserAgent)
	req.Header.Set("Referer", s.QRConnectURL)
	cli := s.clientFor(40*time.Second, sess.jar, nil)
	resp, err := cli.Do(req)
	if err != nil {
		if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
			return dumpclient.LoginCheck{Status: "waiting"}, nil
		}
		return dumpclient.LoginCheck{}, fmt.Errorf("扫码状态轮询网络失败: %w", err)
	}
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if readErr != nil {
		return dumpclient.LoginCheck{}, fmt.Errorf("读取扫码状态失败: %w", readErr)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return dumpclient.LoginCheck{}, fmt.Errorf("扫码状态接口返回 HTTP %d", resp.StatusCode)
	}

	code, authCode, err := parsePoll(string(body))
	if err != nil {
		return dumpclient.LoginCheck{}, err
	}
	switch code {
	case 408:
		return dumpclient.LoginCheck{Status: "waiting"}, nil
	case 404:
		return dumpclient.LoginCheck{Status: "scanned"}, nil
	case 402:
		s.dropSession(sessionID)
		return dumpclient.LoginCheck{Status: "expired"}, nil
	case 403:
		s.dropSession(sessionID)
		return dumpclient.LoginCheck{Status: "cancelled"}, nil
	case 405:
		if authCode == "" {
			return dumpclient.LoginCheck{}, errors.New("微信返回已确认但未携带授权 code")
		}
		out, ferr := s.finalizeLogin(ctx, sess, authCode)
		if ferr != nil {
			s.dropSession(sessionID)
			return dumpclient.LoginCheck{}, fmt.Errorf("upstream_rejected: 扫码已确认，但换取登录态失败: %w", ferr)
		}
		s.mu.Lock()
		sess.done = true
		sess.confirmed = out
		delete(s.sessions, sessionID)
		s.mu.Unlock()
		return out, nil
	default:
		return dumpclient.LoginCheck{}, fmt.Errorf("未知扫码状态码: %d", code)
	}
}

func (s *Service) dropSession(id string) {
	s.mu.Lock()
	delete(s.sessions, id)
	s.mu.Unlock()
}

func (s *Service) finalizeLogin(ctx context.Context, sess *pendingSession, code string) (dumpclient.LoginCheck, error) {
	creds, err := s.exchangeGameAssistCode(ctx, sess.jar, code, sess.state)
	if err != nil {
		return dumpclient.LoginCheck{}, err
	}
	buffer, err := s.mintGameAssistLoginBuffer(ctx, creds)
	if err != nil {
		return dumpclient.LoginCheck{}, fmt.Errorf("换取 WMPF 登录票据失败: %w", err)
	}
	if creds.Scope == "" {
		creds.Scope = gameAssistScope
	}
	// Best-effort nickname/avatar enrichment; never fail a confirmed login over profile lookup.
	if creds.Nickname == "" || creds.Avatar == "" {
		if nick, avatar := s.fetchBestEffortProfile(ctx, creds); nick != "" || avatar != "" {
			if creds.Nickname == "" {
				creds.Nickname = nick
			}
			if creds.Avatar == "" {
				creds.Avatar = avatar
			}
		}
	}
	nick := cleanNick(creds.Nickname, creds.OpenID)
	now := time.Now().Unix()
	expiresIn := creds.ExpiresIn
	if expiresIn <= 0 {
		expiresIn = defaultTokenTTL
	}
	expiresAt := creds.ExpiresAt
	if expiresAt <= 0 {
		expiresAt = now + expiresIn
	}

	file := StoredAccountFile{
		Schema: 2,
		Account: StoredAccount{
			NickName:      nick,
			Avatar:        creds.Avatar,
			State:         "online",
			OpenID:        creds.OpenID,
			Device:        creds.OpenID,
			LastRefreshAt: now,
			UpdatedAt:     now,
			Session: StoredSession{
				LoginBuffer:  buffer,
				LaunchBuffer: buffer,
				ExpireTime:   expiresAt,
				UpdateTime:   now,
				UAL: StoredUAL{
					Provider:     ProviderGameAssist,
					AccessToken:  creds.AccessToken,
					OpenID:       creds.OpenID,
					RefreshToken: creds.RefreshToken,
					LoginType:    "WX",
					Scope:        creds.Scope,
					ExpiresIn:    expiresIn,
					ExpiresAt:    expiresAt,
					RefreshedAt:  now,
					Cookies:      creds.Cookies,
				},
			},
		},
	}
	if err := s.saveAccount(file); err != nil {
		return dumpclient.LoginCheck{}, fmt.Errorf("保存账号凭据失败: %w", err)
	}
	return dumpclient.LoginCheck{
		Status:   "confirmed",
		NickName: nick,
		Avatar:   creds.Avatar,
		OpenID:   creds.OpenID,
	}, nil
}

type hopRecorder struct {
	rt      http.RoundTripper
	mu      sync.Mutex
	hops    []string
	cookies []*http.Cookie
}

func (h *hopRecorder) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := h.rt.RoundTrip(req)
	if err == nil && resp != nil {
		h.mu.Lock()
		h.hops = append(h.hops, fmt.Sprintf("%d:%s", resp.StatusCode, redactURL(req.URL)))
		h.cookies = append(h.cookies, resp.Cookies()...)
		h.mu.Unlock()
	}
	return resp, err
}

func (h *hopRecorder) snapshotCookies() []*http.Cookie {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]*http.Cookie, len(h.cookies))
	copy(out, h.cookies)
	return out
}

func (h *hopRecorder) summary() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	names := make([]string, 0, len(h.cookies))
	for _, ck := range h.cookies {
		names = append(names, ck.Name)
	}
	return fmt.Sprintf("hops=%v cookies=%v", h.hops, names)
}

func redactURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	cp := *u
	q := cp.Query()
	for _, k := range []string{"code", "openid", "accesstoken", "refreshtoken", "access_token", "refresh_token", "open_id"} {
		if q.Get(k) != "" {
			q.Set(k, "***")
		}
	}
	cp.RawQuery = q.Encode()
	return cp.String()
}

func (s *Service) exchangeGameAssistCode(ctx context.Context, jar http.CookieJar, code, state string) (exchangedCreds, error) {
	if !isNumericState(state) {
		return exchangedCreds{}, errors.New("GameAssist 回调 state 必须是数字")
	}
	cb := strings.TrimRight(s.GatewayBase, "/") + gameAssistOAuthPath + "?" + url.Values{
		"login_type":  {"wx"},
		"domain":      {"1"},
		"syzs_prefix": {""},
		"code":        {code},
		"state":       {state},
	}.Encode()

	baseRT := http.DefaultTransport
	if s.HTTP != nil && s.HTTP.Transport != nil {
		baseRT = s.HTTP.Transport
	}
	rec := &hopRecorder{rt: baseRT}
	cli := s.clientFor(20*time.Second, jar, rec)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cb, nil)
	if err != nil {
		return exchangedCreds{}, err
	}
	req.Header.Set("User-Agent", browserUserAgent)
	req.Header.Set("Accept", "text/html,application/json,*/*;q=0.8")
	req.Header.Set("Referer", "https://open.weixin.qq.com/")

	resp, err := cli.Do(req)
	if err != nil {
		return exchangedCreds{}, fmt.Errorf("syzs_oauth 回调网络失败: %w", err)
	}
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if readErr != nil {
		return exchangedCreds{}, fmt.Errorf("读取 syzs_oauth 响应失败: %w", readErr)
	}

	creds, rejectCode, rejectMsg := parseExchangeBody(body)
	// Always collect cookies from every redirect hop and the jar, because
	// syzs_oauth commonly delivers openid/accesstoken/refreshtoken/scope via
	// Set-Cookie on a 302 hop before landing on login_result.html.
	cookieMap := map[string]string{}
	applyCookie := func(name, value string) {
		val := decodeCookieValue(value)
		if name == "" || val == "" {
			return
		}
		lower := strings.ToLower(strings.TrimSpace(name))
		cookieMap[lower] = val
		creds.applyField(lower, val)
	}
	if jar != nil {
		if u, perr := url.Parse(cb); perr == nil {
			for _, ck := range jar.Cookies(u) {
				applyCookie(ck.Name, ck.Value)
			}
		}
		if resp.Request != nil && resp.Request.URL != nil {
			for _, ck := range jar.Cookies(resp.Request.URL) {
				applyCookie(ck.Name, ck.Value)
			}
		}
	}
	for _, ck := range rec.snapshotCookies() {
		applyCookie(ck.Name, ck.Value)
	}
	if creds.OpenID == "" || creds.AccessToken == "" {
		extractCookiesFromHTML(body, applyCookie)
	}

	if creds.OpenID != "" && creds.AccessToken != "" {
		if creds.LoginType == "" {
			creds.LoginType = "WX"
		}
		if creds.Scope != "" && !hasRuntimePCSDKScope(creds.Scope) {
			return exchangedCreds{}, fmt.Errorf("授权缺少 snsapi_runtime_pcsdk 权限 (scope=%s)", creds.Scope)
		}
		creds.Cookies = mapToCookiePairs(cookieMap, creds)
		return creds, nil
	}

	if rejectCode != 0 {
		return exchangedCreds{}, fmt.Errorf("syzs_oauth 拒绝换票 (code=%d, msg=%s)", rejectCode, rejectMsg)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return exchangedCreds{}, fmt.Errorf("syzs_oauth 返回 HTTP %d (%s)", resp.StatusCode, rec.summary())
	}
	return exchangedCreds{}, fmt.Errorf("syzs_oauth 未返回有效凭据 (%s)", rec.summary())
}

func (c *exchangedCreds) applyField(lowerKey, value string) {
	switch lowerKey {
	case "openid", "open_id":
		if c.OpenID == "" {
			c.OpenID = value
		}
	case "accesstoken", "access_token":
		if c.AccessToken == "" {
			c.AccessToken = value
		}
	case "refreshtoken", "refresh_token":
		if c.RefreshToken == "" {
			c.RefreshToken = value
		}
	case "logintype", "login_type":
		if c.LoginType == "" {
			c.LoginType = strings.ToUpper(strings.TrimSpace(value))
		}
	case "nickname", "nick_name", "username":
		if c.Nickname == "" {
			c.Nickname = value
		}
	case "avatar", "headimgurl", "head_img_url":
		if c.Avatar == "" {
			c.Avatar = value
		}
	case "scope":
		if c.Scope == "" {
			c.Scope = value
		}
	case "expires_in", "expiresin":
		if c.ExpiresIn == 0 {
			if n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64); err == nil && n > 0 {
				c.ExpiresIn = n
				c.ExpiresAt = time.Now().Unix() + n
			}
		}
	case "expire_time", "expiretime":
		if c.ExpiresAt == 0 {
			if n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64); err == nil && n > 0 {
				c.ExpiresAt = n
				if diff := n - time.Now().Unix(); diff > 0 {
					c.ExpiresIn = diff
				}
			}
		}
	}
}

func parseExchangeBody(data []byte) (exchangedCreds, int, string) {
	var top map[string]json.RawMessage
	if json.Unmarshal(data, &top) != nil || top == nil {
		return exchangedCreds{}, 0, ""
	}
	var rejectCode int
	if raw, ok := top["code"]; ok {
		if n, err := decodeFlexibleInt(raw); err == nil && n != 0 {
			rejectCode = n
		}
	}
	rejectMsg := decodeFirstString(top, "msg", "message")

	body := top
	for _, key := range []string{"userInfo", "user_info"} {
		raw, ok := top[key]
		if !ok || len(raw) == 0 || string(raw) == "null" {
			continue
		}
		var nested map[string]json.RawMessage
		if json.Unmarshal(raw, &nested) == nil && nested != nil {
			body = nested
			break
		}
	}

	creds := exchangedCreds{
		OpenID:       decodeFirstString(body, "openId", "open_id", "openid"),
		AccessToken:  decodeFirstString(body, "accessToken", "access_token", "accesstoken"),
		RefreshToken: decodeFirstString(body, "refreshToken", "refresh_token", "refreshtoken"),
		LoginType:    strings.ToUpper(strings.TrimSpace(decodeFirstString(body, "loginType", "login_type", "logintype"))),
		Nickname:     decodeFirstString(body, "username", "nickName", "nick_name", "nickname"),
		Avatar:       decodeFirstString(body, "headImgUrl", "head_img_url", "avatar"),
		Scope:        decodeFirstString(body, "scope"),
	}
	now := time.Now().Unix()
	if et := decodeFirstInt64(body, "expireTime", "expire_time"); et > 0 {
		creds.ExpiresAt = et
		if et > now {
			creds.ExpiresIn = et - now
		}
	} else if ei := decodeFirstInt64(body, "expiresIn", "expires_in"); ei > 0 {
		creds.ExpiresIn = ei
		creds.ExpiresAt = now + ei
	}
	return creds, rejectCode, rejectMsg
}

func extractCookiesFromHTML(data []byte, set func(name, value string)) {
	text := string(data)
	for _, m := range htmlCookieRe.FindAllStringSubmatch(text, 200) {
		if m[1] != "" {
			for _, part := range strings.Split(m[1], ";") {
				k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
				if ok {
					set(unquoteJS(k), unquoteJS(v))
				}
			}
			continue
		}
		if m[2] != "" {
			set(unquoteJS(m[2]), unquoteJS(m[3]))
		}
	}
	for _, m := range htmlSingleRe.FindAllStringSubmatch(text, 100) {
		for _, part := range strings.Split(m[1], ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
			if ok {
				set(strings.TrimSpace(k), strings.TrimSpace(v))
			}
		}
	}
}

func mapToCookiePairs(cookieMap map[string]string, creds exchangedCreds) [][]string {
	merged := map[string]string{}
	for k, v := range cookieMap {
		if k != "" && v != "" {
			merged[k] = v
		}
	}
	merged["openid"] = creds.OpenID
	merged["accesstoken"] = creds.AccessToken
	if creds.RefreshToken != "" {
		merged["refreshtoken"] = creds.RefreshToken
	}
	merged["logintype"] = "WX"
	if creds.Scope != "" {
		merged["scope"] = creds.Scope
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	pairs := make([][]string, 0, len(keys))
	for _, k := range keys {
		pairs = append(pairs, []string{k, merged[k]})
	}
	return pairs
}

func (s *Service) mintGameAssistLoginBuffer(ctx context.Context, creds exchangedCreds) (string, error) {
	return s.mintLoginBuffer(ctx, ProviderGameAssist, creds.OpenID, creds.OpenID, creds.AccessToken, creds.RefreshToken)
}

func (s *Service) mintLoginBuffer(ctx context.Context, provider, openID, deviceKey, accessToken, refreshToken string) (string, error) {
	endpoint := strings.TrimRight(s.GatewayBase, "/") + syzsLoginBufferPath
	business, key, userType := syzsAuthBusinessID, syzsAuthAccessKey, 1
	var unionID any = openID
	userID := openID
	if userID == "" {
		userID = "default"
	}
	if provider != ProviderGameAssist {
		endpoint = strings.TrimRight(s.GatewayBase, "/") + yybLoginBufferPath
		business, key, userType = yybAuthBusinessID, yybAuthAccessKey, 1
		unionID = nil
		if strings.TrimSpace(deviceKey) != "" {
			userID = deviceKey
		} else {
			userID = "default"
		}
	}
	payload := map[string]any{
		"extInfo": map[string]any{
			"listS": map[string]any{
				"unionid":      map[string]any{"value": []any{unionID}},
				"user_id":      map[string]any{"value": []string{userID}},
				"access_token": map[string]any{"value": []string{accessToken}},
			},
			"listI": map[string]any{
				"user_type": map[string]any{"value": []int{userType}},
			},
		},
	}
	rawBody, err := encodeJSONNoEscape(payload)
	if err != nil {
		return "", err
	}
	ts, nonce, sig := signUAL(string(rawBody), key)
	cookieStr := fmt.Sprintf("openid=%s; accesstoken=%s", openID, accessToken)
	if refreshToken != "" {
		cookieStr += "; refreshtoken=" + refreshToken
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", browserUserAgent)
	req.Header.Set("Ual-Access-Businessid", business)
	req.Header.Set("Ual-Access-Timestamp", ts)
	req.Header.Set("Ual-Access-Nonce", nonce)
	req.Header.Set("Ual-Access-Signature", sig)
	req.Header.Set("Cookie", cookieStr)

	resp, err := s.clientFor(20*time.Second, nil, nil).Do(req)
	if err != nil {
		return "", fmt.Errorf("请求 login_buffer 网络失败: %w", err)
	}
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	resp.Body.Close()
	if readErr != nil {
		return "", readErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("login_buffer 返回 HTTP %d", resp.StatusCode)
	}
	var root map[string]any
	if json.Unmarshal(data, &root) != nil || root == nil {
		return "", errors.New("login_buffer 响应 JSON 无效")
	}
	if code := anyToInt(root["code"]); code != 0 {
		return "", fmt.Errorf("login_buffer 被拒 (code=%d, msg=%s)", code, fmt.Sprint(root["msg"]))
	}
	if ret := anyToInt(root["ret"]); ret != 0 {
		return "", fmt.Errorf("login_buffer 被拒 (ret=%d, msg=%s)", ret, fmt.Sprint(root["msg"]))
	}
	buf := extractLoginBuffer(root)
	if buf == "" {
		return "", errors.New("login_buffer 响应中缺少票据内容")
	}
	if decoded, derr := base64.StdEncoding.Strict().DecodeString(buf); derr != nil || len(decoded) == 0 {
		return "", errors.New("login_buffer base64 格式无效")
	}
	return buf, nil
}

func (s *Service) fetchBestEffortProfile(ctx context.Context, creds exchangedCreds) (string, string) {
	endpoints := []struct {
		path, biz, key string
	}{
		{syzsUserInfoPath, syzsBusinessID, syzsAccessKey},
		{yybUserInfoPath, "pc_yyb", yybAuthAccessKey},
	}
	for _, ep := range endpoints {
		pCtx, cancel := context.WithTimeout(ctx, 6*time.Second)
		ts, nonce, sig := signUAL("", ep.key)
		req, err := http.NewRequestWithContext(pCtx, http.MethodGet, strings.TrimRight(s.GatewayBase, "/")+ep.path, nil)
		if err != nil {
			cancel()
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", browserUserAgent)
		req.Header.Set("Ual-Access-Businessid", ep.biz)
		req.Header.Set("Ual-Access-Timestamp", ts)
		req.Header.Set("Ual-Access-Nonce", nonce)
		req.Header.Set("Ual-Access-Signature", sig)
		req.Header.Set("Ual-Access-Login-Type", "2")
		req.Header.Set("Ual-Access-Access-Token", creds.AccessToken)
		req.Header.Set("Ual-Access-Openid", creds.OpenID)
		req.Header.Set("Ual-Access-Guid", "web")
		resp, err := s.clientFor(6*time.Second, nil, nil).Do(req)
		if err != nil {
			cancel()
			continue
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512<<10))
		resp.Body.Close()
		cancel()
		if resp.StatusCode != http.StatusOK {
			continue
		}
		var m map[string]any
		if json.Unmarshal(raw, &m) != nil || m == nil {
			continue
		}
		if anyToInt(m["ret"]) != 0 || anyToInt(m["code"]) != 0 {
			continue
		}
		nick := firstMapString(m, "nick_name", "nickName", "nickname", "username")
		avatar := firstMapString(m, "head_img_url", "headImgUrl", "avatar")
		if ui, ok := m["userInfo"].(map[string]any); ok {
			if nick == "" {
				nick = firstMapString(ui, "nickName", "nick_name", "nickname", "username")
			}
			if avatar == "" {
				avatar = firstMapString(ui, "headImgUrl", "head_img_url", "avatar")
			}
		}
		if ui, ok := m["user_info"].(map[string]any); ok {
			if nick == "" {
				nick = firstMapString(ui, "nick_name", "nickName", "nickname", "username")
			}
			if avatar == "" {
				avatar = firstMapString(ui, "head_img_url", "headImgUrl", "avatar")
			}
		}
		if nick != "" || avatar != "" {
			return nick, avatar
		}
	}
	return "", ""
}

// Status returns all saved accounts under RemoteHome (compatible with dumpclient.Status).
func (s *Service) Status(_ context.Context) (dumpclient.Status, error) {
	s.fileMu.Lock()
	defer s.fileMu.Unlock()

	active, activeErr := s.readFileLocked(filepath.Join(s.RemoteHome, "account.json"))
	activeOpenID := ""
	if activeErr == nil {
		activeOpenID = active.Account.OpenID
	}

	byID := map[string]StoredAccountFile{}
	if activeErr == nil && active.Account.OpenID != "" {
		byID[active.Account.OpenID] = active
	}
	entries, _ := os.ReadDir(filepath.Join(s.RemoteHome, "accounts"))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".json") {
			continue
		}
		f, err := s.readFileLocked(filepath.Join(s.RemoteHome, "accounts", entry.Name()))
		if err != nil || f.Account.OpenID == "" {
			continue
		}
		if existing, exists := byID[f.Account.OpenID]; !exists || f.Account.UpdatedAt > existing.Account.UpdatedAt {
			byID[f.Account.OpenID] = f
		}
	}

	list := make([]StoredAccountFile, 0, len(byID))
	for _, f := range byID {
		list = append(list, f)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Account.OpenID == activeOpenID {
			return true
		}
		if list[j].Account.OpenID == activeOpenID {
			return false
		}
		return list[i].Account.UpdatedAt > list[j].Account.UpdatedAt
	})

	views := make([]dumpclient.AccountView, 0, len(list))
	var currentView *dumpclient.AccountView
	for _, f := range list {
		v := toAccountView(f, f.Account.OpenID == activeOpenID)
		views = append(views, v)
		if v.Current {
			cp := v
			currentView = &cp
		}
	}
	if currentView == nil && len(views) > 0 {
		views[0].Current = true
		cp := views[0]
		currentView = &cp
	}

	return dumpclient.Status{
		Implementation: "builtin-go-syzslogin",
		Account:        currentView,
		Accounts:       views,
		Version:        "builtin-syzs-1",
		Protocol:       2,
	}, nil
}

func toAccountView(f StoredAccountFile, current bool) dumpclient.AccountView {
	a := f.Account
	now := time.Now().Unix()
	deadline := a.Session.ExpireTime
	if a.Session.UAL.ExpiresAt > deadline {
		deadline = a.Session.UAL.ExpiresAt
	}
	online := a.Session.UAL.AccessToken != "" && (deadline == 0 || deadline > now || a.Session.UAL.RefreshToken != "")
	status := "在线"
	statusEn := "online"
	if !online {
		status = "离线"
		statusEn = "offline"
	}
	return dumpclient.AccountView{
		NickName:    cleanNick(a.NickName, a.OpenID),
		Avatar:      a.Avatar,
		Status:      status,
		StatusEn:    statusEn,
		Online:      online,
		OpenID:      a.OpenID,
		LastRefresh: a.LastRefreshAt,
		UpdatedAt:   a.UpdatedAt,
		Current:     current,
	}
}

// KeepAlive refreshes the active account's UAL credentials and mints a fresh WMPF launch_buffer.
func (s *Service) KeepAlive(ctx context.Context) (dumpclient.KeepAliveResult, error) {
	s.fileMu.Lock()
	active, err := s.readFileLocked(filepath.Join(s.RemoteHome, "account.json"))
	s.fileMu.Unlock()
	if err != nil {
		return dumpclient.KeepAliveResult{}, errors.New("no signed-in account to keep alive")
	}

	u := active.Account.Session.UAL
	provider := strings.ToLower(strings.TrimSpace(u.Provider))
	if u.RefreshToken == "" {
		return dumpclient.KeepAliveResult{}, errors.New("账号缺少 refresh_token，请重新扫码登录")
	}

	newAccess, newRefresh, expiresIn, err := s.refreshTokens(ctx, provider, u)
	if err != nil {
		return dumpclient.KeepAliveResult{}, fmt.Errorf("upstream_rejected: %w", err)
	}
	buf, err := s.mintLoginBuffer(ctx, provider, active.Account.OpenID, active.Account.Device, newAccess, newRefresh)
	if err != nil {
		return dumpclient.KeepAliveResult{}, fmt.Errorf("upstream_rejected: 刷新后换取票据失败: %w", err)
	}

	now := time.Now().Unix()
	if expiresIn <= 0 {
		expiresIn = defaultTokenTTL
	}
	active.Account.State = "online"
	active.Account.LastRefreshAt = now
	active.Account.UpdatedAt = now
	active.Account.Session.LaunchBuffer = buf
	active.Account.Session.LoginBuffer = buf
	active.Account.Session.ExpireTime = now + expiresIn
	active.Account.Session.UpdateTime = now
	active.Account.Session.UAL.AccessToken = newAccess
	active.Account.Session.UAL.RefreshToken = newRefresh
	active.Account.Session.UAL.ExpiresIn = expiresIn
	active.Account.Session.UAL.ExpiresAt = now + expiresIn
	active.Account.Session.UAL.RefreshedAt = now
	active.Account.Session.UAL.Cookies = updateCookiePairs(active.Account.Session.UAL.Cookies, newAccess, newRefresh)

	if err := s.saveAccount(active); err != nil {
		return dumpclient.KeepAliveResult{}, err
	}
	st, err := s.Status(ctx)
	if err != nil {
		return dumpclient.KeepAliveResult{}, err
	}
	return dumpclient.KeepAliveResult{Account: st.Account, Accounts: st.Accounts}, nil
}

func (s *Service) refreshTokens(ctx context.Context, provider string, u StoredUAL) (string, string, int64, error) {
	if provider == ProviderGameAssist {
		access, refresh, expiresIn, code, err := s.callRefreshEndpoint(ctx, syzsRefreshPath, syzsBusinessID, syzsAccessKey, u)
		if err == nil {
			return access, refresh, expiresIn, nil
		}
		if code == -109 && ctx.Err() == nil {
			a2, r2, e2, _, err2 := s.callRefreshEndpoint(ctx, syzsCheckLoginPath, syzsBusinessID, syzsAccessKey, u)
			if err2 == nil {
				return a2, r2, e2, nil
			}
			return "", "", 0, fmt.Errorf("refresh(%v); check_login(%v)", err, err2)
		}
		return "", "", 0, err
	}
	access, refresh, expiresIn, code, err := s.callRefreshEndpoint(ctx, yybRefreshPath, "pc_yyb", "", u)
	if err == nil {
		return access, refresh, expiresIn, nil
	}
	if code == -109 && ctx.Err() == nil {
		a2, r2, e2, _, err2 := s.callRefreshEndpoint(ctx, yybCheckLoginPath, "pc_yyb", "", u)
		if err2 == nil {
			return a2, r2, e2, nil
		}
		return "", "", 0, fmt.Errorf("refresh(%v); check_login(%v)", err, err2)
	}
	return "", "", 0, err
}

func (s *Service) callRefreshEndpoint(ctx context.Context, path, business, key string, u StoredUAL) (string, string, int64, int, error) {
	loginType := strings.ToUpper(strings.TrimSpace(u.LoginType))
	if loginType == "" {
		loginType = "WX"
	}
	payload := map[string]any{
		"userInfo": map[string]any{
			"openId":       u.OpenID,
			"refreshToken": u.RefreshToken,
			"accessToken":  u.AccessToken,
			"loginType":    loginType,
		},
	}
	rawBody, err := encodeJSONNoEscape(payload)
	if err != nil {
		return "", "", 0, 0, err
	}
	ts, nonce, sig := signUAL(string(rawBody), key)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(s.GatewayBase, "/")+path, bytes.NewReader(rawBody))
	if err != nil {
		return "", "", 0, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", browserUserAgent)
	req.Header.Set("Ual-Access-Businessid", business)
	req.Header.Set("Ual-Access-Timestamp", ts)
	req.Header.Set("Ual-Access-Nonce", nonce)
	req.Header.Set("Ual-Access-Signature", sig)

	resp, err := s.clientFor(20*time.Second, nil, nil).Do(req)
	if err != nil {
		return "", "", 0, 0, err
	}
	cookieAccess := ""
	cookieRefresh := ""
	for _, ck := range resp.Cookies() {
		switch strings.ToLower(ck.Name) {
		case "accesstoken":
			if ck.Value != "" {
				cookieAccess = ck.Value
			}
		case "refreshtoken":
			if ck.Value != "" {
				cookieRefresh = ck.Value
			}
		}
	}
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if readErr != nil {
		return "", "", 0, 0, readErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", "", 0, 0, fmt.Errorf("%s 返回 HTTP %d", path, resp.StatusCode)
	}
	var root map[string]any
	if json.Unmarshal(data, &root) != nil || root == nil {
		return "", "", 0, 0, errors.New("刷新响应 JSON 无效")
	}
	code := anyToInt(root["code"])
	ret := anyToInt(root["ret"])
	if ret != 0 || code != 0 {
		return "", "", 0, code, fmt.Errorf("%s 被拒 (ret=%d, code=%d, msg=%s)", path, ret, code, fmt.Sprint(root["msg"]))
	}

	var info map[string]any
	if m, ok := root["userInfo"].(map[string]any); ok {
		info = m
	} else if m, ok := root["user_info"].(map[string]any); ok {
		info = m
	}
	newAccess := firstMapString(info, "accessToken", "access_token")
	if newAccess == "" {
		newAccess = cookieAccess
	}
	if newAccess == "" && info != nil {
		// syzs_refresh_token often keeps the same access token while extending expiresIn.
		newAccess = u.AccessToken
	}
	if newAccess == "" {
		return "", "", 0, 0, errors.New("刷新响应未返回有效 access_token")
	}
	newRefresh := firstMapString(info, "refreshToken", "refresh_token")
	if newRefresh == "" {
		newRefresh = cookieRefresh
	}
	if newRefresh == "" {
		newRefresh = u.RefreshToken
	}
	expiresIn := firstMapInt64(info, "expiresIn", "expires_in")
	if expiresIn <= 0 {
		expiresIn = defaultTokenTTL
	}
	return newAccess, newRefresh, expiresIn, 0, nil
}

// SelectAccount promotes a saved account under accounts/<openid>.json to active account.json.
func (s *Service) SelectAccount(openid string) error {
	name, ok := safeFilename(openid)
	if !ok {
		return errors.New("openid 不合法")
	}
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	src := filepath.Join(s.RemoteHome, "accounts", name)
	f, err := s.readFileLocked(src)
	if err != nil {
		return fmt.Errorf("找不到账号 %s", openid)
	}
	return s.writeFileLocked(filepath.Join(s.RemoteHome, "account.json"), f)
}

// DeleteAccount removes one saved account and promotes another saved account if needed.
func (s *Service) DeleteAccount(openid string) error {
	name, ok := safeFilename(openid)
	if !ok {
		return errors.New("openid 不合法")
	}
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	_ = os.Remove(filepath.Join(s.RemoteHome, "accounts", name))

	activePath := filepath.Join(s.RemoteHome, "account.json")
	if active, err := s.readFileLocked(activePath); err == nil && active.Account.OpenID == strings.TrimSpace(openid) {
		_ = os.Remove(activePath)
		entries, _ := os.ReadDir(filepath.Join(s.RemoteHome, "accounts"))
		var best *StoredAccountFile
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name()), ".json") {
				continue
			}
			f, rerr := s.readFileLocked(filepath.Join(s.RemoteHome, "accounts", entry.Name()))
			if rerr != nil || f.Account.OpenID == "" {
				continue
			}
			if best == nil || f.Account.UpdatedAt > best.Account.UpdatedAt {
				cp := f
				best = &cp
			}
		}
		if best != nil {
			_ = s.writeFileLocked(activePath, *best)
		}
	}
	return nil
}

func (s *Service) saveAccount(file StoredAccountFile) error {
	name, ok := safeFilename(file.Account.OpenID)
	if !ok {
		return errors.New("openid 不合法")
	}
	s.fileMu.Lock()
	defer s.fileMu.Unlock()
	if err := os.MkdirAll(filepath.Join(s.RemoteHome, "accounts"), 0700); err != nil {
		return err
	}
	if err := s.writeFileLocked(filepath.Join(s.RemoteHome, "accounts", name), file); err != nil {
		return err
	}
	return s.writeFileLocked(filepath.Join(s.RemoteHome, "account.json"), file)
}

func (s *Service) readFileLocked(path string) (StoredAccountFile, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return StoredAccountFile{}, err
	}
	var f StoredAccountFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return StoredAccountFile{}, err
	}
	return f, nil
}

func (s *Service) writeFileLocked(path string, f StoredAccountFile) error {
	lockCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	release, lockErr := config.AcquireLock(lockCtx, path+".lock")
	cancel()
	if lockErr == nil {
		defer release()
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), "account.json.tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Chmod(0600); err != nil {
		tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	var renameErr error
	for i := 0; i < 5; i++ {
		if renameErr = os.Rename(tmpName, path); renameErr == nil {
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = os.Remove(tmpName)
	return renameErr
}

// --- pure helpers ---

func parseUUID(html string) string {
	for _, re := range uuidPatterns {
		if m := re.FindStringSubmatch(html); len(m) >= 2 && m[1] != "" {
			return m[1]
		}
	}
	return ""
}

func parsePoll(text string) (int, string, error) {
	if m := pollJSRe.FindStringSubmatch(text); len(m) >= 3 {
		code, err := strconv.Atoi(m[1])
		if err != nil {
			return 0, "", err
		}
		return code, m[2], nil
	}
	var obj struct {
		ErrCode *int   `json:"errcode"`
		Code    string `json:"code"`
	}
	if json.Unmarshal([]byte(text), &obj) == nil && obj.ErrCode != nil {
		return *obj.ErrCode, obj.Code, nil
	}
	snippet := text
	if len(snippet) > 120 {
		snippet = snippet[:120]
	}
	return 0, "", fmt.Errorf("无法解析微信扫码状态响应: %s", snippet)
}

func detectImageMIME(b []byte) (string, bool) {
	if len(b) >= 4 && bytes.Equal(b[:4], []byte{0x89, 'P', 'N', 'G'}) {
		return "image/png", true
	}
	if len(b) >= 2 && b[0] == 0xff && b[1] == 0xd8 {
		return "image/jpeg", true
	}
	if len(b) >= 4 && bytes.Equal(b[:4], []byte("GIF8")) {
		return "image/gif", true
	}
	return "", false
}

func randomNumericState() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000_000_000))
	if err != nil {
		return "", err
	}
	val := float64(n.Int64()) / 10_000_000_000.0 // [0, 100)
	if val < 1 {
		val += 11.123456789
	}
	return strconv.FormatFloat(val, 'f', 12, 64), nil
}

func isNumericState(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > 32 {
		return false
	}
	dot := false
	for i, r := range s {
		switch {
		case r >= '0' && r <= '9':
		case r == '.' && !dot && i > 0 && i < len(s)-1:
			dot = true
		default:
			return false
		}
	}
	return true
}

func signUAL(body, key string) (string, string, string) {
	ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
	nonce := "1000"
	if n, err := rand.Int(rand.Reader, big.NewInt(10000)); err == nil {
		nonce = n.String()
	}
	sum := md5.Sum([]byte(body + ts + key + nonce))
	return ts, nonce, hex.EncodeToString(sum[:])
}

func encodeJSONNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
}

func extractLoginBuffer(root map[string]any) string {
	for _, extKey := range []string{"extInfo", "ext_info"} {
		ext, ok := root[extKey].(map[string]any)
		if !ok {
			continue
		}
		for _, listKey := range []string{"listS", "list_s"} {
			listS, ok := ext[listKey].(map[string]any)
			if !ok {
				continue
			}
			lb, ok := listS["login_buffer"].(map[string]any)
			if !ok {
				continue
			}
			vals, ok := lb["value"].([]any)
			if ok && len(vals) > 0 {
				if s, ok := vals[0].(string); ok && strings.TrimSpace(s) != "" {
					return strings.TrimSpace(s)
				}
			}
		}
	}
	return ""
}

func hasRuntimePCSDKScope(scope string) bool {
	normalized := strings.ReplaceAll(scope, "%2C", ",")
	normalized = strings.ReplaceAll(normalized, "%2c", ",")
	for _, part := range strings.Split(normalized, ",") {
		if strings.TrimSpace(part) == "snsapi_runtime_pcsdk" {
			return true
		}
	}
	return false
}

func decodeCookieValue(v string) string {
	v = strings.TrimSpace(v)
	v = strings.Trim(v, `"`)
	if strings.Contains(v, "%") {
		if dec, err := url.QueryUnescape(v); err == nil {
			return strings.Trim(dec, `"`)
		}
	}
	return v
}

func unquoteJS(s string) string {
	if v, err := strconv.Unquote(`"` + s + `"`); err == nil {
		return v
	}
	return s
}

func safeFilename(id string) (string, bool) {
	id = strings.TrimSpace(id)
	if id == "" || strings.ContainsAny(id, `/\:*?"<>|`) || strings.Contains(id, "..") {
		return "", false
	}
	return id + ".json", true
}

func cleanNick(raw, openid string) string {
	var b strings.Builder
	for _, r := range raw {
		if r >= 0x20 && r != 0x7f {
			b.WriteRune(r)
		}
	}
	t := strings.TrimSpace(b.String())
	if t != "" && t != "%" {
		return t
	}
	id := strings.TrimSpace(openid)
	if len(id) > 6 {
		return "微信用户 (" + id[len(id)-6:] + ")"
	}
	return "微信用户"
}

func updateCookiePairs(cookies [][]string, access, refresh string) [][]string {
	seenAccess, seenRefresh := false, false
	out := make([][]string, 0, len(cookies)+2)
	for _, kv := range cookies {
		if len(kv) != 2 {
			continue
		}
		cp := []string{kv[0], kv[1]}
		switch strings.ToLower(kv[0]) {
		case "accesstoken":
			cp[1] = access
			seenAccess = true
		case "refreshtoken":
			if refresh != "" {
				cp[1] = refresh
			}
			seenRefresh = true
		}
		out = append(out, cp)
	}
	if !seenAccess && access != "" {
		out = append(out, []string{"accesstoken", access})
	}
	if !seenRefresh && refresh != "" {
		out = append(out, []string{"refreshtoken", refresh})
	}
	return out
}

func decodeFirstString(m map[string]json.RawMessage, keys ...string) string {
	for _, k := range keys {
		raw, ok := m[k]
		if !ok || len(raw) == 0 || string(raw) == "null" {
			continue
		}
		var s string
		if json.Unmarshal(raw, &s) == nil && strings.TrimSpace(s) != "" {
			return s
		}
	}
	return ""
}

func decodeFirstInt64(m map[string]json.RawMessage, keys ...string) int64 {
	for _, k := range keys {
		raw, ok := m[k]
		if !ok || len(raw) == 0 || string(raw) == "null" {
			continue
		}
		var n int64
		if json.Unmarshal(raw, &n) == nil && n > 0 {
			return n
		}
		var s string
		if json.Unmarshal(raw, &s) == nil {
			if p, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64); err == nil && p > 0 {
				return p
			}
		}
	}
	return 0
}

func decodeFlexibleInt(raw json.RawMessage) (int, error) {
	var n int
	if json.Unmarshal(raw, &n) == nil {
		return n, nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strconv.Atoi(strings.TrimSpace(s))
	}
	return 0, errors.New("not an int")
}

func anyToInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case int64:
		return int(x)
	case string:
		n, _ := strconv.Atoi(strings.TrimSpace(x))
		return n
	default:
		return 0
	}
}

func firstMapString(m map[string]any, keys ...string) string {
	if m == nil {
		return ""
	}
	for _, k := range keys {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func firstMapInt64(m map[string]any, keys ...string) int64 {
	if m == nil {
		return 0
	}
	for _, k := range keys {
		switch x := m[k].(type) {
		case float64:
			if x > 0 {
				return int64(x)
			}
		case int64:
			if x > 0 {
				return x
			}
		case string:
			if n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil && n > 0 {
				return n
			}
		}
	}
	return 0
}
