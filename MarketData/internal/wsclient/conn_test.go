package wsclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// testServer upgrades the connection and hands it to fn.
func testServer(t *testing.T, fn func(nc net.Conn, br *bufio.Reader)) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Sec-WebSocket-Version") != "13" || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "not a websocket request", http.StatusBadRequest)
			return
		}
		nc, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		io.WriteString(nc, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"+
			"Sec-WebSocket-Accept: "+AcceptKey(r.Header.Get("Sec-WebSocket-Key"))+"\r\n\r\n")
		fn(nc, rw.Reader)
	}))
	t.Cleanup(srv.Close)
	return "ws" + strings.TrimPrefix(srv.URL, "http") + "/stream?x=1"
}

// serverFrame writes an unmasked frame, as a server does.
func serverFrame(w io.Writer, fin bool, op byte, payload []byte) {
	b0 := op
	if fin {
		b0 |= 0x80
	}
	h := []byte{b0}
	switch n := len(payload); {
	case n <= 125:
		h = append(h, byte(n))
	case n <= 0xFFFF:
		h = append(h, 126, byte(n>>8), byte(n))
	default:
		h = append(h, 127)
		h = binary.BigEndian.AppendUint64(h, uint64(n))
	}
	w.Write(append(h, payload...))
}

// readClientFrame reads one masked client frame.
func readClientFrame(br *bufio.Reader) (op byte, payload []byte, err error) {
	var h [2]byte
	if _, err = io.ReadFull(br, h[:]); err != nil {
		return
	}
	if h[1]&0x80 == 0 {
		return 0, nil, errors.New("client frame not masked")
	}
	op = h[0] & 0x0F
	n := uint64(h[1] & 0x7F)
	if n == 126 {
		var ext [2]byte
		io.ReadFull(br, ext[:])
		n = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if n == 127 {
		var ext [8]byte
		io.ReadFull(br, ext[:])
		n = binary.BigEndian.Uint64(ext[:])
	}
	var mask [4]byte
	io.ReadFull(br, mask[:])
	payload = make([]byte, n)
	io.ReadFull(br, payload)
	for i := range payload {
		payload[i] ^= mask[i&3]
	}
	return
}

func dial(t *testing.T, url string) *Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := Dial(ctx, url, http.Header{"User-Agent": {"test"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestEchoTextOfEverySizeClass(t *testing.T) {
	url := testServer(t, func(nc net.Conn, br *bufio.Reader) {
		for {
			op, p, err := readClientFrame(br)
			if err != nil || op == OpClose {
				return
			}
			serverFrame(nc, true, op, p)
		}
	})
	c := dial(t, url)
	for _, n := range []int{0, 5, 125, 126, 300, 70000} {
		msg := bytes.Repeat([]byte("a"), n)
		if err := c.WriteText(msg); err != nil {
			t.Fatal(err)
		}
		op, got, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("size %d: %v", n, err)
		}
		if op != OpText || !bytes.Equal(got, msg) {
			t.Fatalf("size %d: got op %d len %d", n, op, len(got))
		}
	}
}

func TestFragmentsPingAndClose(t *testing.T) {
	pong := make(chan []byte, 1)
	url := testServer(t, func(nc net.Conn, br *bufio.Reader) {
		serverFrame(nc, false, OpText, []byte(`{"a":`))
		serverFrame(nc, true, OpPing, []byte("hb")) // control frames may sit between fragments
		serverFrame(nc, true, OpContinuation, []byte(`1}`))
		op, p, err := readClientFrame(br)
		if err == nil && op == OpPong {
			pong <- p
		}
		serverFrame(nc, true, OpClose, []byte{0x03, 0xE8})
		readClientFrame(br) // the client's close reply
	})
	c := dial(t, url)
	op, got, err := c.ReadMessage()
	if err != nil || op != OpText || string(got) != `{"a":1}` {
		t.Fatalf("got %d %q %v", op, got, err)
	}
	select {
	case p := <-pong:
		if string(p) != "hb" {
			t.Fatalf("pong payload %q", p)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no pong")
	}
	if _, _, err := c.ReadMessage(); !errors.Is(err, ErrClosed) {
		t.Fatalf("want ErrClosed, got %v", err)
	}
}

func TestRejectsBadAccept(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nc, _, _ := w.(http.Hijacker).Hijack()
		io.WriteString(nc, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: nope\r\n\r\n")
		nc.Close()
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil); err == nil {
		t.Fatal("want an error for a wrong accept key")
	}
}
