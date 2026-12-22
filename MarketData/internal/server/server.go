// Package server is the market-data HTTP API:
//
//	GET /healthz
//	GET /v1/resolve?base=BTC                          → the coin's USDT market (perpetual, else spot)
//	GET /v1/quote?base=BTC | ?category=&symbol=       → best bid / ask and last price
//	GET /v1/stream?category=&symbol=&group=1          → Server-Sent Events: meta, status, book, trades, ticker
//
// group is the order book's price step as a multiple of the market's tick.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"metatradex/marketdata/internal/bybit"
)

// MaxGroup bounds the price step a client may ask for, in ticks.
const MaxGroup = 100000

// Server serves the API.
type Server struct {
	REST       *bybit.Client
	Markets    *bybit.Registry
	Origins    map[string]bool // browser origins allowed to call the API
	Log        *slog.Logger
	MaxStreams int

	streams chan struct{}
}

// Handler returns the routes with CORS applied.
func (s *Server) Handler() http.Handler {
	s.streams = make(chan struct{}, max(1, s.MaxStreams))
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok\n")) })
	mux.HandleFunc("GET /v1/resolve", s.resolve)
	mux.HandleFunc("GET /v1/quote", s.quote)
	mux.HandleFunc("GET /v1/stream", s.stream)
	return s.cors(mux)
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" {
			if !s.Origins[o] {
				http.Error(w, "origin not allowed", http.StatusForbidden)
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", o)
			w.Header().Add("Vary", "Origin")
		}
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func errorStatus(err error) int {
	switch {
	case errors.Is(err, bybit.ErrNotFound):
		return http.StatusNotFound
	case errors.Is(err, bybit.ErrBusy):
		return http.StatusServiceUnavailable
	default:
		return http.StatusBadGateway
	}
}

// instrument reads either ?base= or ?category=&symbol= and looks the market up.
func (s *Server) instrument(r *http.Request) (bybit.Instrument, error) {
	q := r.URL.Query()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	if base := q.Get("base"); base != "" {
		return s.REST.Resolve(ctx, base)
	}
	return s.REST.Instrument(ctx, q.Get("category"), strings.ToUpper(q.Get("symbol")))
}

func (s *Server) resolve(w http.ResponseWriter, r *http.Request) {
	inst, err := s.instrument(r)
	if err != nil {
		writeJSON(w, errorStatus(err), map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, inst)
}

func (s *Server) quote(w http.ResponseWriter, r *http.Request) {
	inst, err := s.instrument(r)
	if err != nil {
		writeJSON(w, errorStatus(err), map[string]string{"error": err.Error()})
		return
	}
	if m := s.Markets.Running(inst.Category, inst.Symbol); m != nil {
		if q, ok := m.Quote(); ok {
			writeJSON(w, http.StatusOK, q)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	q, err := s.REST.FetchQuote(ctx, inst)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, q)
}

func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	group := int64(1)
	if g := r.URL.Query().Get("group"); g != "" {
		v, err := strconv.ParseInt(g, 10, 64)
		if err != nil || v < 1 || v > MaxGroup {
			http.Error(w, "group must be a whole number of ticks, 1 to 100000", http.StatusBadRequest)
			return
		}
		group = v
	}
	inst, err := s.instrument(r)
	if err != nil {
		http.Error(w, err.Error(), errorStatus(err))
		return
	}
	select {
	case s.streams <- struct{}{}:
		defer func() { <-s.streams }()
	default:
		http.Error(w, "too many open streams", http.StatusServiceUnavailable)
		return
	}
	m, release, err := s.Markets.Acquire(inst)
	if err != nil {
		http.Error(w, err.Error(), errorStatus(err))
		return
	}
	defer release()
	sub := m.Subscribe(inst.Tick * group)
	defer m.Unsubscribe(sub)

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	rc := http.NewResponseController(w)
	write := func(format string, args ...any) error {
		_ = rc.SetWriteDeadline(time.Now().Add(15 * time.Second))
		if _, err := fmt.Fprintf(w, format, args...); err != nil {
			return err
		}
		return rc.Flush()
	}
	if err := write("retry: 2000\n\n"); err != nil {
		return
	}
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			if write(": hb\n\n") != nil {
				return
			}
		case ev, ok := <-sub.Events():
			if !ok {
				return
			}
			if write("event: %s\ndata: %s\n\n", ev.Name, ev.Data) != nil {
				return
			}
		}
	}
}
