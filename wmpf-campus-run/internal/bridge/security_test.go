package bridge

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAllowedOriginBlocksCrossSiteAndAllowsDevToolsAndLoopback(t *testing.T) {
	allowed := []string{
		"",
		"devtools://devtools",
		"chrome-devtools://devtools",
		"http://127.0.0.1:45678",
		"http://localhost:62000",
		"https://[::1]:8443",
		"http://wails.localhost",
		"https://wails.localhost:34115",
		"wails://wails.localhost",
	}
	for _, origin := range allowed {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:62000/", nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if !allowedOrigin(req) {
			t.Fatalf("expected Origin %q to be allowed", origin)
		}
	}
	blocked := []string{
		"https://evil.example",
		"http://192.168.1.5:8080",
		"null",
		"file://",
		"http://127.0.0.1.evil.example",
	}
	for _, origin := range blocked {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:62000/", nil)
		req.Header.Set("Origin", origin)
		if allowedOrigin(req) {
			t.Fatalf("expected Origin %q to be blocked", origin)
		}
	}
}

func TestIsLoopbackHostBlocksDNSRebindingHosts(t *testing.T) {
	for _, ok := range []string{"", "127.0.0.1:62000", "localhost:62000", "[::1]:62000", "127.0.0.1"} {
		if !isLoopbackHost(ok) {
			t.Fatalf("expected host %q to be loopback", ok)
		}
	}
	for _, bad := range []string{"evil.example:62000", "192.168.1.10:62000", "127.0.0.1.attacker.com:62000"} {
		if isLoopbackHost(bad) {
			t.Fatalf("expected host %q to be rejected", bad)
		}
	}
}

func TestDecodeRejectsExcessiveFieldCountAndPreInflateOversize(t *testing.T) {
	// Repeated 2-byte varint field (field 1, value 0) exceeding maxFields.
	many := bytes.Repeat([]byte{0x08, 0x00}, maxFields+10)
	if _, err := Decode(many); err == nil {
		t.Fatal("expected Decode to reject excessive protobuf field count")
	}

	// Compressed frame claiming original size > MaxFrame must be rejected before inflate.
	var frame []byte
	frame = varint(frame, 1, 1)
	frame = blob(frame, 3, []byte("chromeDevtools"))
	frame = blob(frame, 4, []byte("not-even-zlib"))
	frame = varint(frame, 5, 1)
	frame = varint(frame, 6, MaxFrame+1)
	if _, err := Decode(frame); err == nil || err.Error() != "inflated frame too large" {
		t.Fatalf("expected pre-inflate oversize rejection, got %v", err)
	}
}
