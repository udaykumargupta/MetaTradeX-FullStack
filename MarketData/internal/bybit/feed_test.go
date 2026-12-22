package bybit

import (
	"encoding/json"
	"io"
	"log/slog"
	"testing"
)

func testMarket() *Market {
	inst := Instrument{Category: Linear, Symbol: "BTCUSDT", Base: "BTC", Quote: "USDT", TickSize: "0.10", PD: 1, VD: 3, Tick: 1}
	return NewMarket(inst, "wss://example.invalid", slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func feed(t *testing.T, m *Market, msgs ...string) {
	t.Helper()
	for _, s := range msgs {
		if err := m.handle([]byte(s)); err != nil {
			t.Fatalf("handle %s: %v", s, err)
		}
	}
}

func next(t *testing.T, s *Sub) (string, map[string]any) {
	t.Helper()
	select {
	case e := <-s.Events():
		var v map[string]any
		if err := json.Unmarshal(e.Data, &v); err != nil {
			t.Fatal(err)
		}
		return e.Name, v
	default:
		t.Fatal("no event")
		return "", nil
	}
}

func TestFeedBookTradesTickerAndQuote(t *testing.T) {
	m := testMarket()
	if _, ok := m.Quote(); ok {
		t.Fatal("quote before any snapshot")
	}
	feed(t, m,
		`{"success":true,"ret_msg":"","op":"subscribe"}`,
		`{"topic":"orderbook.1000.BTCUSDT","type":"delta","ts":1,"data":{"s":"BTCUSDT","b":[["1.0","1"]],"a":[],"u":5}}`, // before the snapshot: skipped
		`{"topic":"orderbook.1000.BTCUSDT","type":"snapshot","ts":2,"data":{"s":"BTCUSDT","b":[["100.0","1"],["99.9","2"]],"a":[["100.1","3"]],"u":10}}`,
		`{"topic":"orderbook.1000.BTCUSDT","type":"delta","ts":3,"data":{"s":"BTCUSDT","b":[["100.0","0"]],"a":[["100.2","4"]],"u":11}}`,
		`{"topic":"publicTrade.BTCUSDT","type":"snapshot","ts":4,"data":[{"T":1,"s":"BTCUSDT","S":"Buy","v":"0.1","p":"100.1","i":"a"},{"T":2,"s":"BTCUSDT","S":"Sell","v":"0.2","p":"99.9","i":"b"}]}`,
		`{"topic":"tickers.BTCUSDT","type":"snapshot","ts":5,"data":{"symbol":"BTCUSDT","lastPrice":"99.9","markPrice":"100.0","tickDirection":"MinusTick"}}`,
		`{"topic":"tickers.BTCUSDT","type":"delta","ts":6,"data":{"symbol":"BTCUSDT","markPrice":"100.05"}}`,
	)

	q, ok := m.Quote()
	if !ok || q.Bid != "99.9" || q.Ask != "100.1" || q.Last != "99.9" || !q.Live {
		t.Fatalf("quote %+v %v", q, ok)
	}

	s := m.Subscribe(2) // grouped in steps of 0.2
	if name, _ := next(t, s); name != "meta" {
		t.Fatalf("first event %s", name)
	}
	if name, v := next(t, s); name != "status" || v["state"] != "live" {
		t.Fatalf("status %s %v", name, v)
	}
	name, v := next(t, s)
	if name != "book" || v["step"] != "0.2" || v["bestBid"] != "99.9" || v["bestAsk"] != "100.1" {
		t.Fatalf("book %s %v", name, v)
	}
	bids, asks := v["bids"].([]any), v["asks"].([]any)
	if len(bids) != 1 || bids[0].([]any)[0] != "99.8" || bids[0].([]any)[1] != "2.000" {
		t.Fatalf("bids %v", bids)
	}
	if len(asks) != 1 || asks[0].([]any)[0] != "100.2" || asks[0].([]any)[1] != "7.000" {
		t.Fatalf("asks %v (100.1 and 100.2 share the 100.2 step)", asks)
	}
	name, v = next(t, s)
	list := v["list"].([]any)
	if name != "trades" || v["reset"] != true || len(list) != 2 || list[0].(map[string]any)["i"] != "b" {
		t.Fatalf("trades %s %v (newest first)", name, v)
	}
	name, v = next(t, s)
	if name != "ticker" || v["markPrice"] != "100.05" || v["lastPrice"] != "99.9" || v["tickDirection"] != nil {
		t.Fatalf("ticker %s %v (deltas merge, unlisted keys dropped)", name, v)
	}

	m.publish() // the pending changes go out once, with the subscriber's own grouping
	names := map[string]bool{}
	for len(s.Events()) > 0 {
		n, _ := next(t, s)
		names[n] = true
	}
	for _, want := range []string{"status", "ticker", "trades", "book"} {
		if !names[want] {
			t.Errorf("publish sent no %s event (got %v)", want, names)
		}
	}
	m.publish()
	if len(s.Events()) != 0 {
		t.Error("a publish with nothing new sent events")
	}

	m.Unsubscribe(s)
	if _, open := <-s.Events(); open {
		t.Error("events not closed after Unsubscribe")
	}
}

func TestSubscribeRefusalEndsTheSession(t *testing.T) {
	m := testMarket()
	if err := m.handle([]byte(`{"success":false,"ret_msg":"error:handler not found","op":"subscribe"}`)); err == nil {
		t.Fatal("a refused subscription must end the session")
	}
}
