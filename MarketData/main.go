// Command marketdata serves live order books, trades and tickers of the exchange's USDT markets to the
// MetaTradeX frontend (Server-Sent Events) and quotes to the Spring Boot backend.
//
// Configuration (environment):
//
//	ADDR             listen address                       (default :8095)
//	ALLOWED_ORIGINS  comma-separated browser origins       (default http://localhost:5173)
//	BYBIT_REST       public REST base                     (default https://api.bybit.com)
//	BYBIT_WS         public stream base                   (default wss://stream.bybit.com/v5/public)
//	BYBIT_TESTNET_REST  test network REST base, for net=testnet (default https://api-testnet.bybit.com)
//	BYBIT_TESTNET_WS    test network stream base             (default wss://stream-testnet.bybit.com/v5/public)
//	MAX_MARKETS      markets followed at once             (default 32)
//	MAX_STREAMS      open client streams                  (default 512)
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"metatradex/marketdata/internal/bybit"
	"metatradex/marketdata/internal/server"
)

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(key)); err == nil && v > 0 {
		return v
	}
	return def
}

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	origins := map[string]bool{}
	for _, o := range strings.Split(env("ALLOWED_ORIGINS", "http://localhost:5173"), ",") {
		if o = strings.TrimSpace(o); o != "" {
			origins[o] = true
		}
	}
	srv := &server.Server{
		REST:    bybit.NewClient(env("BYBIT_REST", "https://api.bybit.com")),
		Markets: bybit.NewRegistry(ctx, env("BYBIT_WS", "wss://stream.bybit.com/v5/public"), envInt("MAX_MARKETS", 32), time.Minute, log),
		Testnet: &server.Net{
			REST:    bybit.NewClient(env("BYBIT_TESTNET_REST", "https://api-testnet.bybit.com")),
			Markets: bybit.NewRegistry(ctx, env("BYBIT_TESTNET_WS", "wss://stream-testnet.bybit.com/v5/public"), envInt("MAX_MARKETS", 32), time.Minute, log),
		},
		Origins:    origins,
		Log:        log,
		MaxStreams: envInt("MAX_STREAMS", 512),
	}
	hs := &http.Server{
		Addr:              env("ADDR", ":8095"),
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = hs.Shutdown(sctx)
	}()
	log.Info("marketdata listening", "addr", hs.Addr)
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server failed", "err", err)
		os.Exit(1)
	}
}
