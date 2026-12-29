// Package bybit reads the exchange's public market data: instrument rules and quotes over REST, and the
// order book, trades and ticker of one market over its public WebSocket stream.
package bybit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"metatradex/marketdata/internal/book"
)

// Categories this service serves: USDT perpetuals and spot.
const (
	Linear = "linear"
	Spot   = "spot"
)

var symbolRe = regexp.MustCompile(`^[A-Z0-9]{2,30}$`)

// ValidCategory reports whether c is a category this service serves.
func ValidCategory(c string) bool { return c == Linear || c == Spot }

// ValidSymbol reports whether s looks like an exchange symbol (BTCUSDT, 1000PEPEUSDT).
func ValidSymbol(s string) bool { return symbolRe.MatchString(s) }

// Instrument is one tradable market and the rules its prices and sizes follow.
type Instrument struct {
	Category string `json:"category"`
	Symbol   string `json:"symbol"`
	Base     string `json:"base"`
	Quote    string `json:"quote"`
	TickSize string `json:"tickSize"`      // e.g. "0.10"
	PD       int    `json:"priceDecimals"` // decimals of the tick
	VD       int    `json:"sizeDecimals"`  // decimals of the size step
	Tick     int64  `json:"-"`             // the tick in 10^-PD units
}

// ErrNotFound means the exchange lists no such trading market.
var ErrNotFound = errors.New("bybit: no such trading market")

// Client calls the public REST API. Instrument lookups are cached.
type Client struct {
	Base string // e.g. https://api.bybit.com
	HTTP *http.Client

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	inst Instrument
	err  error
	at   time.Time
}

// NewClient makes a client for the REST base URL.
func NewClient(base string) *Client {
	return &Client{Base: strings.TrimRight(base, "/"), HTTP: &http.Client{Timeout: 8 * time.Second}, cache: map[string]cached{}}
}

// apiError is a refusal from the API (retCode ≠ 0).
type apiError struct {
	Path string
	Code int
	Msg  string
}

func (e *apiError) Error() string { return fmt.Sprintf("bybit: %s: %d %s", e.Path, e.Code, e.Msg) }

type envelope struct {
	RetCode int             `json:"retCode"`
	RetMsg  string          `json:"retMsg"`
	Result  json.RawMessage `json:"result"`
}

func (c *Client) get(ctx context.Context, path string, q url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.Base+path+"?"+q.Encode(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "metatradex-marketdata")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("bybit: %s %s", path, resp.Status)
	}
	var env envelope
	if err := json.NewDecoder(resp.Body).Decode(&env); err != nil {
		return err
	}
	if env.RetCode != 0 {
		return &apiError{path, env.RetCode, env.RetMsg}
	}
	return json.Unmarshal(env.Result, out)
}

// Instrument looks a market up (cached for 10 minutes, misses for 1).
func (c *Client) Instrument(ctx context.Context, category, symbol string) (Instrument, error) {
	if !ValidCategory(category) || !ValidSymbol(symbol) {
		return Instrument{}, ErrNotFound
	}
	key := category + ":" + symbol
	c.mu.Lock()
	if e, ok := c.cache[key]; ok {
		ttl := 10 * time.Minute
		if e.err != nil {
			ttl = time.Minute
		}
		if time.Since(e.at) < ttl {
			c.mu.Unlock()
			return e.inst, e.err
		}
	}
	c.mu.Unlock()

	inst, err := c.fetchInstrument(ctx, category, symbol)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return inst, err // a network failure is not cached
	}
	c.mu.Lock()
	c.cache[key] = cached{inst, err, time.Now()}
	c.mu.Unlock()
	return inst, err
}

func (c *Client) fetchInstrument(ctx context.Context, category, symbol string) (Instrument, error) {
	var res struct {
		List []struct {
			Symbol      string `json:"symbol"`
			Status      string `json:"status"`
			BaseCoin    string `json:"baseCoin"`
			QuoteCoin   string `json:"quoteCoin"`
			PriceFilter struct {
				TickSize string `json:"tickSize"`
			} `json:"priceFilter"`
			LotSizeFilter struct {
				QtyStep       string `json:"qtyStep"`       // linear
				BasePrecision string `json:"basePrecision"` // spot
			} `json:"lotSizeFilter"`
		} `json:"list"`
	}
	if err := c.get(ctx, "/v5/market/instruments-info", url.Values{"category": {category}, "symbol": {symbol}}, &res); err != nil {
		var ae *apiError
		if errors.As(err, &ae) && ae.Code == 10001 { // "params error: symbol invalid"
			return Instrument{}, ErrNotFound
		}
		return Instrument{}, err
	}
	if len(res.List) == 0 || res.List[0].Status != "Trading" || res.List[0].Symbol != symbol {
		return Instrument{}, ErrNotFound
	}
	it := res.List[0]
	step := it.LotSizeFilter.QtyStep
	if step == "" {
		step = it.LotSizeFilter.BasePrecision
	}
	pd := book.Decimals(it.PriceFilter.TickSize)
	tick, err := book.ParsePrice(it.PriceFilter.TickSize, pd)
	if err != nil || tick <= 0 {
		return Instrument{}, fmt.Errorf("bybit: bad tick size %q", it.PriceFilter.TickSize)
	}
	return Instrument{
		Category: category, Symbol: symbol, Base: it.BaseCoin, Quote: it.QuoteCoin,
		TickSize: it.PriceFilter.TickSize, PD: pd, VD: book.Decimals(step), Tick: tick,
	}, nil
}

// Resolve finds the USDT market of a coin: the perpetual if there is one, else spot.
func (c *Client) Resolve(ctx context.Context, base string) (Instrument, error) {
	base = strings.ToUpper(strings.TrimSpace(base))
	if base == "" || !ValidSymbol(base+"USDT") {
		return Instrument{}, ErrNotFound
	}
	var lastErr error = ErrNotFound
	for _, cat := range []string{Linear, Spot} {
		inst, err := c.Instrument(ctx, cat, base+"USDT")
		if err == nil {
			return inst, nil
		}
		if !errors.Is(err, ErrNotFound) {
			lastErr = err
		}
	}
	return Instrument{}, lastErr
}

// Quote is the top of the book and the last trade price, as decimal strings.
type Quote struct {
	Category string `json:"category"`
	Symbol   string `json:"symbol"`
	Bid      string `json:"bid"`
	Ask      string `json:"ask"`
	Last     string `json:"last"`
	Time     int64  `json:"ts"` // ms
	Live     bool   `json:"live"`
}

// FetchQuote reads the top of the book and the last price over REST, in one call: the ticker carries the best
// bid and ask as well as the last price (for a market nobody is streaming, so it answers in one round trip).
func (c *Client) FetchQuote(ctx context.Context, inst Instrument) (Quote, error) {
	var tk struct {
		List []struct {
			Bid1Price string `json:"bid1Price"`
			Ask1Price string `json:"ask1Price"`
			LastPrice string `json:"lastPrice"`
		} `json:"list"`
	}
	q := url.Values{"category": {inst.Category}, "symbol": {inst.Symbol}}
	if err := c.get(ctx, "/v5/market/tickers", q, &tk); err != nil {
		return Quote{}, err
	}
	if len(tk.List) == 0 || tk.List[0].Bid1Price == "" || tk.List[0].Ask1Price == "" {
		return Quote{}, errors.New("bybit: empty order book")
	}
	t := tk.List[0]
	return Quote{Category: inst.Category, Symbol: inst.Symbol, Bid: t.Bid1Price, Ask: t.Ask1Price, Last: t.LastPrice, Time: time.Now().UnixMilli()}, nil
}
