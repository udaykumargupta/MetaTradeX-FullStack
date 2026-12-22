package bybit

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"
)

// ErrBusy means the service already follows as many markets as it may.
var ErrBusy = errors.New("bybit: too many markets followed")

// Registry runs one Market per followed market, shared by all its subscribers. A market starts with its first
// subscriber and stops a while after its last one leaves.
type Registry struct {
	ctx    context.Context
	wsBase string
	log    *slog.Logger
	max    int
	idle   time.Duration

	mu sync.Mutex
	ms map[string]*entry
}

type entry struct {
	m      *Market
	refs   int
	cancel context.CancelFunc
	timer  *time.Timer
}

// NewRegistry makes a registry whose markets live under ctx.
func NewRegistry(ctx context.Context, wsBase string, max int, idle time.Duration, log *slog.Logger) *Registry {
	return &Registry{ctx: ctx, wsBase: wsBase, log: log, max: max, idle: idle, ms: map[string]*entry{}}
}

// Acquire returns the running market (starting it if needed) and a release func to call when done with it.
func (r *Registry) Acquire(inst Instrument) (*Market, func(), error) {
	key := inst.Category + ":" + inst.Symbol
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.ms[key]
	if !ok {
		if len(r.ms) >= r.max {
			return nil, nil, ErrBusy
		}
		ctx, cancel := context.WithCancel(r.ctx)
		e = &entry{m: NewMarket(inst, r.wsBase, r.log), cancel: cancel}
		r.ms[key] = e
		go e.m.Run(ctx)
		r.log.Info("following market", "market", key)
	}
	e.refs++
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
	var once sync.Once
	release := func() { once.Do(func() { r.release(key, e) }) }
	return e.m, release, nil
}

func (r *Registry) release(key string, e *entry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e.refs--
	if e.refs > 0 {
		return
	}
	e.timer = time.AfterFunc(r.idle, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if e.refs == 0 && r.ms[key] == e {
			delete(r.ms, key)
			e.cancel()
			r.log.Info("stopped following market", "market", key)
		}
	})
}

// Running returns the market if it is followed now, else nil.
func (r *Registry) Running(category, symbol string) *Market {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e, ok := r.ms[category+":"+symbol]; ok {
		return e.m
	}
	return nil
}
