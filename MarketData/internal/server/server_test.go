package server

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"metatradex/marketdata/internal/bybit"
)

func testHandler() http.Handler {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	s := &Server{
		REST:       bybit.NewClient("http://127.0.0.1:1"), // never reached by these tests
		Markets:    bybit.NewRegistry(context.Background(), "ws://127.0.0.1:1", 1, time.Second, log),
		Origins:    map[string]bool{"http://localhost:5173": true},
		Log:        log,
		MaxStreams: 1,
	}
	return s.Handler()
}

func do(h http.Handler, path, origin string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestOriginsAndValidation(t *testing.T) {
	h := testHandler()
	if rec := do(h, "/healthz", "http://localhost:5173"); rec.Code != 200 || rec.Header().Get("Access-Control-Allow-Origin") != "http://localhost:5173" {
		t.Fatalf("allowed origin: %d %v", rec.Code, rec.Header())
	}
	if rec := do(h, "/healthz", "https://elsewhere.example"); rec.Code != http.StatusForbidden {
		t.Fatalf("foreign origin: %d", rec.Code)
	}
	for _, g := range []string{"0", "-1", "abc", "100001"} {
		if rec := do(h, "/v1/stream?category=linear&symbol=BTCUSDT&group="+g, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("group %s: %d", g, rec.Code)
		}
	}
	for _, q := range []string{"net=mainnet&base=BTC", "net=testnet&base=BTC"} { // no testnet configured here
		if rec := do(h, "/v1/quote?"+q, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("quote %s: %d", q, rec.Code)
		}
	}
	for _, q := range []string{"category=futures&symbol=BTCUSDT", "category=linear&symbol=btc-usdt!", "base=%20"} {
		if rec := do(h, "/v1/quote?"+q, ""); rec.Code != http.StatusNotFound {
			t.Errorf("quote %s: %d", q, rec.Code)
		}
	}
}
