// Package wsclient is a small WebSocket (RFC 6455) client built on the standard library: enough to read an
// exchange's public market-data stream. Text and binary messages, fragmentation, ping/pong and close are
// handled; extensions (compression) are never negotiated.
package wsclient

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	OpContinuation = 0x0
	OpText         = 0x1
	OpBinary       = 0x2
	OpClose        = 0x8
	OpPing         = 0x9
	OpPong         = 0xA

	acceptGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

// MaxMessageSize bounds one (reassembled) message; a larger one ends the connection.
var MaxMessageSize = 16 << 20

// ErrClosed is returned by ReadMessage once the server has closed the connection.
var ErrClosed = errors.New("wsclient: connection closed")

// Conn is one client connection. ReadMessage must be called from a single goroutine; the write methods may be
// called from any goroutine.
type Conn struct {
	nc  net.Conn
	br  *bufio.Reader
	wmu sync.Mutex
}

// Dial opens a ws:// or wss:// connection. The context bounds the TCP, TLS and HTTP upgrade steps.
func Dial(ctx context.Context, rawURL string, header http.Header) (*Conn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	var secure bool
	switch u.Scheme {
	case "wss":
		secure = true
	case "ws":
	default:
		return nil, fmt.Errorf("wsclient: unsupported scheme %q", u.Scheme)
	}
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		port = "80"
		if secure {
			port = "443"
		}
	}

	var d net.Dialer
	nc, err := d.DialContext(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = nc.SetDeadline(dl)
	}
	if secure {
		tc := tls.Client(nc, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
		if err := tc.HandshakeContext(ctx); err != nil {
			nc.Close()
			return nil, err
		}
		nc = tc
	}

	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		nc.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)

	path := u.RequestURI()
	var b strings.Builder
	fmt.Fprintf(&b, "GET %s HTTP/1.1\r\nHost: %s\r\n", path, u.Host)
	b.WriteString("Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n")
	fmt.Fprintf(&b, "Sec-WebSocket-Key: %s\r\n", key)
	for k, vs := range header {
		for _, v := range vs {
			fmt.Fprintf(&b, "%s: %s\r\n", k, v)
		}
	}
	b.WriteString("\r\n")
	if _, err := io.WriteString(nc, b.String()); err != nil {
		nc.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(nc, 64<<10)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		nc.Close()
		return nil, err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		nc.Close()
		return nil, fmt.Errorf("wsclient: upgrade refused: %s", resp.Status)
	}
	if !strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") {
		nc.Close()
		return nil, errors.New("wsclient: server did not upgrade to websocket")
	}
	if resp.Header.Get("Sec-WebSocket-Accept") != AcceptKey(key) {
		nc.Close()
		return nil, errors.New("wsclient: bad Sec-WebSocket-Accept")
	}
	_ = nc.SetDeadline(time.Time{})
	return &Conn{nc: nc, br: br}, nil
}

// AcceptKey is the Sec-WebSocket-Accept value a server must answer for the given Sec-WebSocket-Key.
func AcceptKey(key string) string {
	h := sha1.Sum([]byte(key + acceptGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

// SetReadDeadline bounds the next reads; a silent server then fails ReadMessage with a timeout.
func (c *Conn) SetReadDeadline(t time.Time) error { return c.nc.SetReadDeadline(t) }

// ReadMessage returns the next text or binary message. Pings are answered and pongs skipped on the way.
func (c *Conn) ReadMessage() (op byte, data []byte, err error) {
	var msgOp byte
	var buf []byte
	inMessage := false
	for {
		fin, fop, payload, err := c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch fop {
		case OpPing:
			if err := c.writeFrame(OpPong, payload); err != nil {
				return 0, nil, err
			}
			continue
		case OpPong:
			continue
		case OpClose:
			code := []byte{0x03, 0xE8} // 1000, normal closure
			if len(payload) >= 2 {
				code = payload[:2]
			}
			_ = c.writeFrame(OpClose, code)
			c.nc.Close()
			return 0, nil, ErrClosed
		case OpText, OpBinary:
			if inMessage {
				return 0, nil, errors.New("wsclient: new message inside a fragmented one")
			}
			msgOp, buf, inMessage = fop, payload, true
		case OpContinuation:
			if !inMessage {
				return 0, nil, errors.New("wsclient: continuation without a message")
			}
			buf = append(buf, payload...)
		default:
			return 0, nil, fmt.Errorf("wsclient: unknown opcode %#x", fop)
		}
		if len(buf) > MaxMessageSize {
			return 0, nil, errors.New("wsclient: message too large")
		}
		if fin {
			return msgOp, buf, nil
		}
	}
}

func (c *Conn) readFrame() (fin bool, op byte, payload []byte, err error) {
	var h [2]byte
	if _, err = io.ReadFull(c.br, h[:]); err != nil {
		return
	}
	fin = h[0]&0x80 != 0
	if h[0]&0x70 != 0 {
		err = errors.New("wsclient: reserved bits set (no extension was negotiated)")
		return
	}
	op = h[0] & 0x0F
	if h[1]&0x80 != 0 {
		err = errors.New("wsclient: server frames must not be masked")
		return
	}
	n := uint64(h[1] & 0x7F)
	switch n {
	case 126:
		var ext [2]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return
		}
		n = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return
		}
		n = binary.BigEndian.Uint64(ext[:])
	}
	if op >= OpClose && (n > 125 || !fin) {
		err = errors.New("wsclient: bad control frame")
		return
	}
	if n > uint64(MaxMessageSize) {
		err = errors.New("wsclient: frame too large")
		return
	}
	payload = make([]byte, n)
	_, err = io.ReadFull(c.br, payload)
	return
}

// WriteText sends one text message.
func (c *Conn) WriteText(data []byte) error { return c.writeFrame(OpText, data) }

// writeFrame sends one final, masked frame (clients must mask everything they send).
func (c *Conn) writeFrame(op byte, payload []byte) error {
	n := len(payload)
	frame := make([]byte, 0, 14+n)
	frame = append(frame, 0x80|op)
	switch {
	case n <= 125:
		frame = append(frame, 0x80|byte(n))
	case n <= 0xFFFF:
		frame = append(frame, 0x80|126, byte(n>>8), byte(n))
	default:
		frame = append(frame, 0x80|127)
		frame = binary.BigEndian.AppendUint64(frame, uint64(n))
	}
	var mask [4]byte
	if _, err := rand.Read(mask[:]); err != nil {
		return err
	}
	frame = append(frame, mask[:]...)
	for i, b := range payload {
		frame = append(frame, b^mask[i&3])
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.nc.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err := c.nc.Write(frame)
	return err
}

// Close sends a normal close frame and closes the connection.
func (c *Conn) Close() error {
	_ = c.writeFrame(OpClose, []byte{0x03, 0xE8})
	return c.nc.Close()
}
