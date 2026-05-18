package hub

// Socket.IO-compatible protocol shim layered over the raw Gorilla WS core.
//
// We don't ship the full socket.io-go server because that pulls in a
// large dependency tree (and we want to keep the core gateway lean +
// auditable). Instead, this file implements the subset of the Socket.IO
// v4 frame protocol the dashboard + chat widget actually use:
//
//   • Engine.IO open / close / ping / pong frames (transport health)
//   • Socket.IO connect / disconnect ack frames
//   • Socket.IO event frames (the only payload-carrying type)
//
// Wire format (Socket.IO v4, simplified):
//
//   Engine.IO packet type prefix (digit 0..6) ||
//   Socket.IO packet type prefix (digit 0..6, only when EIO type=4) ||
//   JSON payload
//
//   "0" + "{...}"           open                  (EIO=0, payload=handshake)
//   "2"                     ping                  (EIO=2)
//   "3"                     pong                  (EIO=3)
//   "40" + "namespace"      connect               (EIO=4, SIO=0)
//   "41" + "namespace"      disconnect            (EIO=4, SIO=1)
//   "42" + JSON-array       event                 (EIO=4, SIO=2)
//
// Reference: https://socket.io/docs/v4/socket-io-protocol/
//
// The dashboard chat widget speaks this dialect through socket.io-client,
// which falls back to long-polling on `?transport=polling` — we accept
// both upgrade paths through the same handler in hub.go.

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// Engine.IO packet types (one digit, prefix of every frame).
const (
	eioOpen    = '0'
	eioClose   = '1'
	eioPing    = '2'
	eioPong    = '3'
	eioMessage = '4'
)

// Socket.IO packet types (one digit, only when EIO=4).
const (
	sioConnect    = '0'
	sioDisconnect = '1'
	sioEvent      = '2'
	sioAck        = '3'
)

// HandshakePayload is the JSON body of an EIO=0 frame. The SID becomes
// the session id; the dashboard pings every 25s by default.
type HandshakePayload struct {
	SID          string   `json:"sid"`
	Upgrades     []string `json:"upgrades"`
	PingInterval int      `json:"pingInterval"`
	PingTimeout  int      `json:"pingTimeout"`
	MaxPayload   int      `json:"maxPayload"`
}

// NewHandshake returns the bytes a Gorilla WS handler should send the
// first time a Socket.IO client connects. Defaults match socket.io-client v4.
func NewHandshake(sid string) []byte {
	body, _ := json.Marshal(HandshakePayload{
		SID:          sid,
		Upgrades:     []string{},        // we already accepted the WS upgrade
		PingInterval: 25_000,
		PingTimeout:  20_000,
		MaxPayload:   1_000_000,
	})
	return append([]byte{eioOpen}, body...)
}

// EncodeEvent builds an EIO=4, SIO=2 event frame:
//
//   42["event_name", arg1, arg2, ...]
//
// All event payloads in Com0 are typed JSON; we don't support the
// binary attachments protocol (Socket.IO BINARY_EVENT) — those payloads
// go through the upload API instead.
func EncodeEvent(name string, args ...any) ([]byte, error) {
	out := make([]any, 0, len(args)+1)
	out = append(out, name)
	out = append(out, args...)
	body, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	frame := make([]byte, 0, len(body)+2)
	frame = append(frame, eioMessage, sioEvent)
	frame = append(frame, body...)
	return frame, nil
}

// EncodePong returns the EIO=3 reply to a "2" ping frame.
func EncodePong() []byte { return []byte{eioPong} }

// Decoded carries the parsed shape of one inbound frame.
type Decoded struct {
	EngineType byte
	SocketType byte
	Namespace  string
	Event      string
	Args       []json.RawMessage
}

// Decode parses an inbound Socket.IO frame. Returns ``(Decoded{}, nil)``
// for control frames the caller doesn't need to act on (ping, pong)
// so the hot path stays simple.
func Decode(raw []byte) (Decoded, error) {
	if len(raw) == 0 {
		return Decoded{}, fmt.Errorf("empty frame")
	}
	d := Decoded{EngineType: raw[0]}
	switch d.EngineType {
	case eioPing, eioPong, eioClose:
		return d, nil
	case eioMessage:
		if len(raw) < 2 {
			return d, fmt.Errorf("EIO message without SIO type")
		}
		d.SocketType = raw[1]
		rest := raw[2:]

		// Optional namespace, formatted as "/ns,..." between the SIO
		// type digit and the payload. Default namespace is "/".
		d.Namespace = "/"
		if len(rest) > 0 && rest[0] == '/' {
			i := strings.IndexAny(string(rest), ",[")
			if i == -1 {
				return d, fmt.Errorf("namespace not terminated")
			}
			d.Namespace = string(rest[:i])
			if rest[i] == ',' {
				rest = rest[i+1:]
			} else {
				rest = rest[i:]
			}
		}

		if d.SocketType == sioEvent && len(rest) > 0 {
			// rest is a JSON array: ["event_name", ...args]
			var arr []json.RawMessage
			if err := json.Unmarshal(rest, &arr); err != nil {
				return d, fmt.Errorf("event payload not a JSON array: %w", err)
			}
			if len(arr) == 0 {
				return d, fmt.Errorf("event payload empty array")
			}
			if err := json.Unmarshal(arr[0], &d.Event); err != nil {
				return d, fmt.Errorf("event[0] not a string: %w", err)
			}
			d.Args = arr[1:]
		}
		return d, nil
	default:
		return d, fmt.Errorf("unsupported EIO type %q", string(d.EngineType))
	}
}

// SID generation — short, URL-safe, opaque to clients. We don't reuse
// the auth session id because the same auth principal can hold multiple
// concurrent sockets (mobile + browser tab).
func NewSID(seed int64) string {
	// 8-digit base36 from the seed + a 4-byte process suffix is enough
	// for the dashboard scale; the hub stamps a uniqueness counter on top.
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	n := uint64(seed)
	out := make([]byte, 0, 12)
	if n == 0 {
		out = append(out, '0')
	}
	for n > 0 {
		out = append(out, alphabet[n%36])
		n /= 36
	}
	// reverse
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return string(out)
}

// FormatNamespace returns the canonical namespace string used inside
// frames. "/" or "/conversation/abc" — never an empty string.
func FormatNamespace(ns string) string {
	ns = strings.TrimSpace(ns)
	if ns == "" || ns == "/" {
		return "/"
	}
	if !strings.HasPrefix(ns, "/") {
		return "/" + ns
	}
	return ns
}

// asInt is a tiny helper used by tests to convert the numeric prefix
// of a frame to a debugging-friendly int.
func asInt(b byte) int {
	n, _ := strconv.Atoi(string(b))
	return n
}
