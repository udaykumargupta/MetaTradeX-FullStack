package bybit

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestFetchQuoteReadsTheTickerInOneCall(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/v5/market/tickers" || r.URL.Query().Get("category") != "spot" || r.URL.Query().Get("symbol") != "ETHUSDT" {
			http.Error(w, "unexpected "+r.URL.String(), http.StatusNotFound)
			return
		}
		w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{"category":"spot","list":[{"symbol":"ETHUSDT","bid1Price":"1544.91","ask1Price":"1544.92","lastPrice":"1544.92"}]}}`))
	}))
	defer srv.Close()

	q, err := NewClient(srv.URL).FetchQuote(context.Background(), Instrument{Category: "spot", Symbol: "ETHUSDT"})
	if err != nil {
		t.Fatal(err)
	}
	if q.Bid != "1544.91" || q.Ask != "1544.92" || q.Last != "1544.92" || q.Category != "spot" || q.Symbol != "ETHUSDT" || q.Time == 0 {
		t.Fatalf("quote = %+v", q)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("%d calls to the exchange, want 1", n)
	}
}

func TestFetchQuoteWithAnEmptyBookIsAnError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"retCode":0,"retMsg":"OK","result":{"category":"spot","list":[{"symbol":"XYZUSDT","bid1Price":"","ask1Price":"","lastPrice":"0.1"}]}}`))
	}))
	defer srv.Close()

	if q, err := NewClient(srv.URL).FetchQuote(context.Background(), Instrument{Category: "spot", Symbol: "XYZUSDT"}); err == nil {
		t.Fatalf("no error, quote %+v", q)
	}
}
