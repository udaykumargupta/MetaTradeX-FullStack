package bybit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"metatradex/marketdata/internal/book"
	"metatradex/marketdata/internal/wsclient"
)

// Event is one message for a subscriber: its name (meta, status, book, trades, ticker) and JSON data.
type Event struct {
	Name string
	Data []byte
}

// Trade is one public trade.
type Trade struct {
	ID    string `json:"i"`
	Price string `json:"p"`
	Size  string `json:"q"`
	Side  string `json:"s"` // Buy | Sell (the taker's side)
	Time  int64  `json:"t"` // ms
}

const (
	bookDepth     = 30 // levels a side sent to each subscriber
	keepTrades    = 60
	publishEvery  = 100 * time.Millisecond
	pingEvery     = 20 * time.Second
	readTimeout   = 45 * time.Second
	subBuffer     = 64
	maxBackoff    = 30 * time.Second
	streamBookLvl = 1000 // the exchange's order-book stream depth (deep enough for coarse price steps)
)

// tickerKeys are the ticker fields passed on; the rest of the exchange's ticker is dropped.
var tickerKeys = map[string]bool{
	"lastPrice": true, "prevPrice24h": true, "price24hPcnt": true, "highPrice24h": true, "lowPrice24h": true,
	"volume24h": true, "turnover24h": true, "markPrice": true, "indexPrice": true, "fundingRate": true,
	"nextFundingTime": true, "openInterest": true, "openInterestValue": true, "usdIndexPrice": true,
}

// Sub is one subscriber of a market, reading its events grouped at its own price step.
type Sub struct {
	step int64
	ch   chan Event
}

// Events delivers the subscriber's events; it is closed when the market stops or the subscriber falls behind.
func (s *Sub) Events() <-chan Event { return s.ch }

// Market follows one market's order book, trades and ticker over the public stream and fans them out,
// at most every 100 ms, to its subscribers.
type Market struct {
	Inst   Instrument
	wsBase string
	log    *slog.Logger

	mu          sync.Mutex
	book        *book.Book
	bookTS      int64
	bookDirty   bool
	trades      []Trade // newest first
	pending     []Trade // newest first, not yet published
	ticker      map[string]string
	tickerDirty bool
	state       string
	stateErr    string
	stateDirty  bool
	subs        map[*Sub]struct{}
}

// NewMarket makes a market; wsBase is the public stream base, e.g. wss://stream.bybit.com/v5/public.
func NewMarket(inst Instrument, wsBase string, log *slog.Logger) *Market {
	return &Market{
		Inst: inst, wsBase: strings.TrimRight(wsBase, "/"), log: log.With("market", inst.Category+":"+inst.Symbol),
		book: book.New(inst.PD), ticker: map[string]string{}, state: "connecting", subs: map[*Sub]struct{}{},
	}
}

// Run follows the market until ctx ends, reconnecting with backoff, then closes every subscriber.
func (m *Market) Run(ctx context.Context) {
	go m.publishLoop(ctx)
	backoff := 500 * time.Millisecond
	for ctx.Err() == nil {
		started := time.Now()
		err := m.session(ctx)
		if ctx.Err() != nil {
			break
		}
		m.log.Warn("stream ended", "err", err)
		m.mu.Lock()
		m.book.Reset()
		m.setState("reconnecting", err)
		m.mu.Unlock()
		if time.Since(started) > time.Minute {
			backoff = 500 * time.Millisecond
		}
		select {
		case <-ctx.Done():
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, maxBackoff)
	}
	m.mu.Lock()
	for s := range m.subs {
		close(s.ch)
		delete(m.subs, s)
	}
	m.mu.Unlock()
}

func (m *Market) setState(state string, err error) {
	m.state, m.stateErr, m.stateDirty = state, "", true
	if err != nil {
		m.stateErr = err.Error()
	}
}

func (m *Market) session(ctx context.Context) error {
	dctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	conn, err := wsclient.Dial(dctx, m.wsBase+"/"+m.Inst.Category, http.Header{"User-Agent": {"metatradex-marketdata"}})
	cancel()
	if err != nil {
		return err
	}
	done := make(chan struct{})
	defer close(done)
	go func() { // close on shutdown (unblocks the read) and keep the stream alive
		t := time.NewTicker(pingEvery)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				conn.Close()
				return
			case <-done:
				conn.Close()
				return
			case <-t.C:
				_ = conn.WriteText([]byte(`{"op":"ping"}`))
			}
		}
	}()

	sym := m.Inst.Symbol
	sub, _ := json.Marshal(map[string]any{
		"op": "subscribe", "req_id": "mtx",
		"args": []string{fmt.Sprintf("orderbook.%d.%s", streamBookLvl, sym), "publicTrade." + sym, "tickers." + sym},
	})
	if err := conn.WriteText(sub); err != nil {
		return err
	}
	for {
		_ = conn.SetReadDeadline(time.Now().Add(readTimeout))
		_, data, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		if err := m.handle(data); err != nil {
			return err
		}
	}
}

type streamMsg struct {
	Topic   string          `json:"topic"`
	Type    string          `json:"type"`
	TS      int64           `json:"ts"`
	Data    json.RawMessage `json:"data"`
	Op      string          `json:"op"`
	Success *bool           `json:"success"`
	RetMsg  string          `json:"ret_msg"`
}

func (m *Market) handle(raw []byte) error {
	var msg streamMsg
	if err := json.Unmarshal(raw, &msg); err != nil {
		return fmt.Errorf("bad message: %w", err)
	}
	if msg.Op == "subscribe" && msg.Success != nil && !*msg.Success {
		return errors.New("subscribe refused: " + msg.RetMsg)
	}
	switch {
	case strings.HasPrefix(msg.Topic, "orderbook."):
		var d struct {
			B [][2]string `json:"b"`
			A [][2]string `json:"a"`
			U int64       `json:"u"`
		}
		if err := json.Unmarshal(msg.Data, &d); err != nil {
			return err
		}
		snapshot := msg.Type == "snapshot" || d.U == 1 // u = 1: the exchange restarted the stream
		m.mu.Lock()
		defer m.mu.Unlock()
		if err := m.book.Apply(snapshot, d.B, d.A, d.U); err != nil {
			if errors.Is(err, book.ErrNotReady) {
				return nil
			}
			return err
		}
		m.bookTS, m.bookDirty = msg.TS, true
		if m.state != "live" {
			m.setState("live", nil)
		}
	case strings.HasPrefix(msg.Topic, "publicTrade."):
		var list []struct {
			T int64  `json:"T"`
			S string `json:"S"`
			V string `json:"v"`
			P string `json:"p"`
			I string `json:"i"`
		}
		if err := json.Unmarshal(msg.Data, &list); err != nil {
			return err
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, t := range list { // oldest first in the message; we keep newest first
			tr := Trade{ID: t.I, Price: t.P, Size: t.V, Side: t.S, Time: t.T}
			m.trades = append([]Trade{tr}, m.trades...)
			m.pending = append([]Trade{tr}, m.pending...)
		}
		if len(m.trades) > keepTrades {
			m.trades = m.trades[:keepTrades]
		}
		if len(m.pending) > keepTrades {
			m.pending = m.pending[:keepTrades]
		}
	case strings.HasPrefix(msg.Topic, "tickers."):
		var d map[string]any
		if err := json.Unmarshal(msg.Data, &d); err != nil {
			return err
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		for k, v := range d {
			if s, ok := v.(string); ok && tickerKeys[k] && s != "" {
				m.ticker[k] = s
			}
		}
		m.tickerDirty = true
	}
	return nil
}

// Subscribe adds a subscriber whose book is grouped in steps of step (10^-PD units, a multiple of the tick).
// It starts with the market's current state.
func (m *Market) Subscribe(step int64) *Sub {
	s := &Sub{step: step, ch: make(chan Event, subBuffer)}
	m.mu.Lock()
	defer m.mu.Unlock()
	meta, _ := json.Marshal(m.Inst)
	s.ch <- Event{"meta", meta}
	s.ch <- Event{"status", m.stateJSON()}
	if m.book.Ready() {
		s.ch <- Event{"book", m.bookJSON(step)}
	}
	s.ch <- Event{"trades", tradesJSON(true, m.trades)}
	if len(m.ticker) > 0 {
		t, _ := json.Marshal(m.ticker)
		s.ch <- Event{"ticker", t}
	}
	m.subs[s] = struct{}{}
	return s
}

// Unsubscribe removes a subscriber (a no-op if the market already dropped it).
func (m *Market) Unsubscribe(s *Sub) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.subs[s]; ok {
		delete(m.subs, s)
		close(s.ch)
	}
}

// Quote is the live top of the book and last price; ok is false until the book has a snapshot.
func (m *Market) Quote() (Quote, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	bid, ask, ok := m.book.Best()
	if !ok || !m.book.Ready() {
		return Quote{}, false
	}
	return Quote{
		Category: m.Inst.Category, Symbol: m.Inst.Symbol,
		Bid: book.FormatPrice(bid.Price, m.Inst.PD), Ask: book.FormatPrice(ask.Price, m.Inst.PD),
		Last: m.ticker["lastPrice"], Time: m.bookTS, Live: true,
	}, true
}

func (m *Market) publishLoop(ctx context.Context) {
	t := time.NewTicker(publishEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.publish()
		}
	}
}

func (m *Market) publish() {
	m.mu.Lock()
	defer m.mu.Unlock()
	var events []Event
	if m.stateDirty {
		events = append(events, Event{"status", m.stateJSON()})
	}
	if m.tickerDirty {
		t, _ := json.Marshal(m.ticker)
		events = append(events, Event{"ticker", t})
	}
	if len(m.pending) > 0 {
		events = append(events, Event{"trades", tradesJSON(false, m.pending)})
	}
	sendBook := m.bookDirty && m.book.Ready()
	m.stateDirty, m.tickerDirty, m.bookDirty, m.pending = false, false, false, nil
	if len(m.subs) == 0 {
		return
	}
	books := map[int64][]byte{} // one encoding per price step in use
subs:
	for s := range m.subs {
		out := events
		if sendBook {
			b, ok := books[s.step]
			if !ok {
				b = m.bookJSON(s.step)
				books[s.step] = b
			}
			out = append(out[:len(out):len(out)], Event{"book", b})
		}
		for _, e := range out {
			select {
			case s.ch <- e:
			default: // too slow: drop it, the client reconnects and starts from a fresh state
				m.log.Info("dropping a slow subscriber")
				delete(m.subs, s)
				close(s.ch)
				continue subs
			}
		}
	}
}

func (m *Market) stateJSON() []byte {
	b, _ := json.Marshal(map[string]string{"state": m.state, "error": m.stateErr})
	return b
}

func (m *Market) bookJSON(step int64) []byte {
	bids, asks := m.book.Grouped(step, bookDepth)
	enc := func(levels []book.Level) [][2]string {
		out := make([][2]string, len(levels))
		for i, l := range levels {
			out[i] = [2]string{book.FormatPrice(l.Price, m.Inst.PD), strconv.FormatFloat(l.Size, 'f', m.Inst.VD, 64)}
		}
		return out
	}
	ev := map[string]any{
		"u": m.book.UpdateID(), "ts": m.bookTS, "step": book.FormatPrice(step, m.Inst.PD),
		"bids": enc(bids), "asks": enc(asks),
	}
	if bid, ask, ok := m.book.Best(); ok { // the real top of the book, whatever the grouping
		ev["bestBid"] = book.FormatPrice(bid.Price, m.Inst.PD)
		ev["bestAsk"] = book.FormatPrice(ask.Price, m.Inst.PD)
	}
	b, _ := json.Marshal(ev)
	return b
}

func tradesJSON(reset bool, list []Trade) []byte {
	if list == nil {
		list = []Trade{}
	}
	b, _ := json.Marshal(map[string]any{"reset": reset, "list": list})
	return b
}
