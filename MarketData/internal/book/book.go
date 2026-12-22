// Package book keeps one market's order book from snapshot and delta messages and reads it back grouped into
// price steps, the way an exchange's order-book panel shows it.
//
// Prices are exact decimals held as int64 counts of 10^-pd (pd = the market's price decimals), so grouping
// and comparing never meet float rounding. Sizes are float64: they are only summed and shown.
package book

import (
	"errors"
	"sort"
	"strconv"
	"strings"
)

// Level is one row of the book: a price (in 10^-pd units) and the size resting there.
type Level struct {
	Price int64
	Size  float64
}

// Book is not safe for concurrent use; its owner serialises access.
type Book struct {
	pd         int
	bids, asks map[int64]float64
	ready      bool  // a snapshot has been applied
	updateID   int64 // the exchange's update id of the last applied message
}

// New makes an empty book for a market whose prices have pd decimals.
func New(pd int) *Book {
	return &Book{pd: pd, bids: map[int64]float64{}, asks: map[int64]float64{}}
}

// Ready reports whether a snapshot has been applied since the book was made or reset.
func (b *Book) Ready() bool { return b.ready }

// UpdateID is the exchange's update id of the last applied message.
func (b *Book) UpdateID() int64 { return b.updateID }

// Reset empties the book; deltas are ignored until the next snapshot.
func (b *Book) Reset() {
	clear(b.bids)
	clear(b.asks)
	b.ready = false
	b.updateID = 0
}

// ErrNotReady means a delta came before any snapshot; it is skipped.
var ErrNotReady = errors.New("book: delta before snapshot")

// Apply applies one message. A snapshot replaces the book; a delta sets each level's size, size 0 removing it.
// A delta whose update id is not newer than the last applied one is skipped as stale.
func (b *Book) Apply(snapshot bool, bids, asks [][2]string, updateID int64) error {
	if snapshot {
		clear(b.bids)
		clear(b.asks)
		b.ready = true
	} else {
		if !b.ready {
			return ErrNotReady
		}
		if updateID != 0 && updateID <= b.updateID {
			return nil
		}
	}
	if err := b.set(b.bids, bids); err != nil {
		return err
	}
	if err := b.set(b.asks, asks); err != nil {
		return err
	}
	b.updateID = updateID
	return nil
}

func (b *Book) set(side map[int64]float64, levels [][2]string) error {
	for _, l := range levels {
		p, err := ParsePrice(l[0], b.pd)
		if err != nil {
			return err
		}
		s, err := strconv.ParseFloat(l[1], 64)
		if err != nil {
			return err
		}
		if s <= 0 {
			delete(side, p)
		} else {
			side[p] = s
		}
	}
	return nil
}

// Best returns the best bid and ask levels; ok is false while either side is empty.
func (b *Book) Best() (bid, ask Level, ok bool) {
	first := true
	for p, s := range b.bids {
		if first || p > bid.Price {
			bid, first = Level{p, s}, false
		}
	}
	if first {
		return bid, ask, false
	}
	first = true
	for p, s := range b.asks {
		if first || p < ask.Price {
			ask, first = Level{p, s}, false
		}
	}
	return bid, ask, !first
}

// Grouped returns up to depth levels a side, best first, with prices merged into steps of step units
// (step = tick × the chosen multiple). Bids round down to their step and asks up, so a grouped book never
// crosses and each row holds the whole size that sits at or beyond its price within the step.
func (b *Book) Grouped(step int64, depth int) (bids, asks []Level) {
	if step < 1 {
		step = 1
	}
	return group(b.bids, step, depth, true), group(b.asks, step, depth, false)
}

func group(side map[int64]float64, step int64, depth int, isBid bool) []Level {
	prices := make([]int64, 0, len(side))
	for p := range side {
		prices = append(prices, p)
	}
	if isBid {
		sort.Slice(prices, func(i, j int) bool { return prices[i] > prices[j] })
	} else {
		sort.Slice(prices, func(i, j int) bool { return prices[i] < prices[j] })
	}
	out := make([]Level, 0, depth)
	for _, p := range prices {
		bucket := floorDiv(p, step) * step
		if !isBid && bucket != p {
			bucket += step // asks round up
		}
		if n := len(out); n > 0 && out[n-1].Price == bucket {
			out[n-1].Size += side[p]
			continue
		}
		if len(out) == depth {
			break
		}
		out = append(out, Level{bucket, side[p]})
	}
	return out
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}

// ParsePrice reads a decimal string exactly into 10^-pd units. Digits past pd must be zeros.
func ParsePrice(s string, pd int) (int64, error) {
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	intPart, frac, _ := strings.Cut(s, ".")
	if intPart == "" && frac == "" {
		return 0, errors.New("book: empty price")
	}
	if len(frac) > pd {
		if strings.Trim(frac[pd:], "0") != "" {
			return 0, errors.New("book: price " + s + " finer than the market's tick")
		}
		frac = frac[:pd]
	}
	frac += strings.Repeat("0", pd-len(frac))
	digits := intPart + frac
	if digits == "" {
		digits = "0"
	}
	v, err := strconv.ParseInt(digits, 10, 64)
	if err != nil {
		return 0, err
	}
	if neg {
		v = -v
	}
	return v, nil
}

// FormatPrice writes v (in 10^-pd units) with exactly pd decimals.
func FormatPrice(v int64, pd int) string {
	neg := v < 0
	if neg {
		v = -v
	}
	s := strconv.FormatInt(v, 10)
	if pd > 0 {
		if len(s) <= pd {
			s = strings.Repeat("0", pd-len(s)+1) + s
		}
		s = s[:len(s)-pd] + "." + s[len(s)-pd:]
	}
	if neg {
		s = "-" + s
	}
	return s
}

// Decimals is the number of decimals a step like "0.010" really uses (2): trailing zeros don't count.
func Decimals(step string) int {
	_, frac, ok := strings.Cut(step, ".")
	if !ok {
		return 0
	}
	return len(strings.TrimRight(frac, "0"))
}
