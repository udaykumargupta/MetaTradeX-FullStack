package book

import (
	"reflect"
	"testing"
)

func TestParseFormatPrice(t *testing.T) {
	cases := []struct {
		in   string
		pd   int
		want int64
		out  string
	}{
		{"43000.5", 1, 430005, "43000.5"},
		{"43000.50", 1, 430005, "43000.5"},
		{"43000", 2, 4300000, "43000.00"},
		{"0.0001234", 7, 1234, "0.0001234"},
		{".5", 1, 5, "0.5"},
		{"12", 0, 12, "12"},
	}
	for _, c := range cases {
		got, err := ParsePrice(c.in, c.pd)
		if err != nil || got != c.want {
			t.Errorf("ParsePrice(%q,%d) = %d, %v; want %d", c.in, c.pd, got, err, c.want)
		}
		if s := FormatPrice(got, c.pd); s != c.out {
			t.Errorf("FormatPrice(%d,%d) = %q; want %q", got, c.pd, s, c.out)
		}
	}
	if _, err := ParsePrice("1.25", 1); err == nil {
		t.Error("a price finer than the tick must fail")
	}
}

func TestDecimals(t *testing.T) {
	for in, want := range map[string]int{"0.10": 1, "0.5": 1, "1": 0, "0.000100": 4, "5.0": 0} {
		if got := Decimals(in); got != want {
			t.Errorf("Decimals(%q) = %d; want %d", in, got, want)
		}
	}
}

func TestSnapshotDeltaAndStale(t *testing.T) {
	b := New(1)
	if err := b.Apply(false, [][2]string{{"100.0", "1"}}, nil, 1); err != ErrNotReady {
		t.Fatalf("delta before snapshot: %v", err)
	}
	must(t, b.Apply(true, [][2]string{{"100.0", "1"}, {"99.5", "2"}}, [][2]string{{"100.5", "3"}, {"101.0", "4"}}, 10))
	must(t, b.Apply(false, [][2]string{{"100.0", "0"}, {"99.8", "5"}}, [][2]string{{"100.5", "1.5"}}, 11))
	must(t, b.Apply(false, [][2]string{{"99.8", "0"}}, nil, 11)) // stale: same update id, skipped

	bid, ask, ok := b.Best()
	if !ok || bid != (Level{998, 5}) || ask != (Level{1005, 1.5}) {
		t.Fatalf("best = %v %v %v", bid, ask, ok)
	}
	if b.UpdateID() != 11 {
		t.Fatalf("update id %d", b.UpdateID())
	}
	must(t, b.Apply(true, [][2]string{{"50.0", "1"}}, [][2]string{{"51.0", "1"}}, 1)) // a new snapshot replaces all
	bids, asks := b.Grouped(1, 10)
	if len(bids) != 1 || len(asks) != 1 {
		t.Fatalf("snapshot did not replace the book: %v %v", bids, asks)
	}
}

func TestGroupedRoundsBidsDownAsksUp(t *testing.T) {
	b := New(1) // tick 0.1
	must(t, b.Apply(true,
		[][2]string{{"100.4", "1"}, {"100.0", "2"}, {"99.9", "3"}, {"99.1", "4"}, {"98.0", "5"}},
		[][2]string{{"100.5", "1"}, {"100.9", "2"}, {"101.0", "3"}, {"101.1", "4"}},
		1))

	bids, asks := b.Grouped(10, 10) // step 1.0
	wantBids := []Level{{1000, 3}, {990, 7}, {980, 5}}
	wantAsks := []Level{{1010, 6}, {1020, 4}}
	if !reflect.DeepEqual(bids, wantBids) {
		t.Errorf("bids %v; want %v", bids, wantBids)
	}
	if !reflect.DeepEqual(asks, wantAsks) {
		t.Errorf("asks %v; want %v", asks, wantAsks)
	}

	bids, asks = b.Grouped(1, 2) // depth cap
	if len(bids) != 2 || bids[0].Price != 1004 || len(asks) != 2 || asks[0].Price != 1005 {
		t.Errorf("depth 2: %v %v", bids, asks)
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
