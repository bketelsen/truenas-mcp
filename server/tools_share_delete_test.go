package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestShareDelete_ExactIntegerIDs(t *testing.T) {
	for _, kind := range []string{"smb", "nfs"} {
		for _, tc := range []struct {
			literal string
			want    int64
		}{
			{"-9223372036854775808", math.MinInt64},
			{"9223372036854775807", math.MaxInt64},
			{"9007199254740993", 9007199254740993},
			{"0", 0},
			{"-0", 0},
			{"1", 1},
			{"-1", -1},
		} {
			t.Run(kind+"/"+tc.literal, func(t *testing.T) {
				calls := 0
				mock := &mockCaller{CallFunc: func(method string, params ...interface{}) (json.RawMessage, error) {
					calls++
					if method != "sharing."+kind+".delete" || len(params) != 1 {
						t.Errorf("call = %s %v, want sharing.%s.delete with 1 ID", method, params, kind)
						return nil, fmt.Errorf("unexpected middleware call")
					}
					id, ok := params[0].(int64)
					if !ok || id != tc.want {
						t.Errorf("ID = %v (%T), want int64(%d)", params[0], params[0], tc.want)
					}
					return json.RawMessage(`true`), nil
				}}
				args := json.RawMessage(`{"id": ` + tc.literal + ` }`)
				result, err := callToolRaw(t, mock, false, "truenas_"+kind+"_delete", args)
				if text := callErrorText(t, result, err); text != "" {
					t.Fatalf("unexpected error: %s", text)
				}
				if calls != 1 {
					t.Errorf("middleware calls = %d, want 1", calls)
				}
			})
		}
	}
}

func TestShareDelete_MissingID(t *testing.T) {
	for _, kind := range []string{"smb", "nfs"} {
		for _, tc := range []struct {
			name string
			args string
		}{
			{"omitted arguments", ``},
			{"null arguments", `,"arguments":null`},
			{"empty object", `,"arguments":{}`},
			{"null ID", `,"arguments":{"id":null}`},
		} {
			t.Run(kind+"/"+tc.name, func(t *testing.T) {
				caller := &recordingCaller{}
				// Send the literal request: ClientSession.CallTool would replace omitted arguments with {}.
				request := openShareDeleteWire(t, caller)
				var reply struct {
					ID    int
					Error struct{ Message string }
				}
				request(fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":%q%s}}`, "truenas_"+kind+"_delete", tc.args), &reply)
				if reply.ID != 2 {
					t.Errorf("response id = %d, want 2", reply.ID)
				}
				if got, want := reply.Error.Message, `required parameter "id" missing`; !strings.HasSuffix(got, want) {
					t.Errorf("error = %q, want %q", got, want)
				}
				if calls := caller.recorded(); len(calls) != 0 {
					t.Errorf("middleware calls = %v, want none", calls)
				}
			})
		}
	}
}

func TestShareDelete_RejectsInvalidIDs(t *testing.T) {
	for _, kind := range []string{"smb", "nfs"} {
		for _, tc := range []struct {
			name string
			args string
		}{
			{"below minimum", `{"id":-9223372036854775809}`},
			{"above maximum", `{"id":9223372036854775808}`},
			{"fraction", `{"id":1.5}`},
			{"negative fraction", `{"id":-1.5}`},
			{"decimal integer", `{"id":1.0}`},
			{"fraction rounds to integer", `{"id":1.00000000000000000001}`},
			{"fraction underflows", `{"id":0.` + strings.Repeat("0", 400) + `1}`},
			{"negative fraction underflows", `{"id":-0.` + strings.Repeat("0", 400) + `1}`},
			{"exponent integer", `{"id":1e3}`},
			{"zero exponent", `{"id":1e0}`},
			{"uppercase exponent", `{"id":1E0}`},
			{"positive exponent", `{"id":1e+0}`},
			{"negative exponent", `{"id":1e-1}`},
			{"exponent underflows", `{"id":1e-999}`},
			{"zero with large exponent", `{"id":0e999}`},
			{"exponent overflows", `{"id":1e309}`},
			{"string", `{"id":"1"}`},
			{"empty string", `{"id":""}`},
			{"true", `{"id":true}`},
			{"false", `{"id":false}`},
			{"array", `{"id":[1]}`},
			{"object", `{"id":{"value":1}}`},
		} {
			t.Run(kind+"/"+tc.name, func(t *testing.T) {
				caller := &recordingCaller{}
				result, err := callToolRaw(t, caller, false, "truenas_"+kind+"_delete", json.RawMessage(tc.args))
				text := callErrorText(t, result, err)
				if !strings.Contains(text, `"id"`) {
					t.Errorf("error = %q, want an error naming id", text)
				}
				if calls := caller.recorded(); len(calls) != 0 {
					t.Errorf("middleware calls = %v, want none", calls)
				}
			})
		}
	}
}

// shareDeleteWireFrame is the part of a non-reply frame the reader used to
// decide to skip it, recorded so a test can prove the skip happened rather
// than infer it from a passing reply.
type shareDeleteWireFrame struct {
	Method string
	ID     string
}

// shareDeleteWireSkip is one skip decision of the reply-matching reader: the
// identity of the skipped incoming frame and, recorded independently of it,
// the identity of the pending outgoing request whose reply the reader was
// waiting for when the frame arrived.
type shareDeleteWireSkip struct {
	Skipped shareDeleteWireFrame
	Pending shareDeleteWireFrame
}

type shareDeleteWire struct {
	request   func(string, any)
	session   *mcp.ServerSession
	client    net.Conn
	server    net.Conn
	writer    *shareDeleteWireWriter
	skipMu    sync.Mutex
	skipped   []shareDeleteWireSkip
	closeOnce sync.Once
}

func (w *shareDeleteWire) noteSkipped(skip shareDeleteWireSkip) {
	w.skipMu.Lock()
	w.skipped = append(w.skipped, skip)
	w.skipMu.Unlock()
}

func (w *shareDeleteWire) skippedFrames() []shareDeleteWireSkip {
	w.skipMu.Lock()
	defer w.skipMu.Unlock()
	return append([]shareDeleteWireSkip(nil), w.skipped...)
}

func (w *shareDeleteWire) close() {
	w.closeOnce.Do(func() {
		// Close the transport before waiting for the MCP session. A pending
		// notification blocks writing to net.Pipe until its peer is closed;
		// ServerSession.Close would otherwise wait on that write forever.
		_ = w.server.Close()
		_ = w.client.Close()
		if w.session != nil {
			_ = w.session.Close()
		}
	})
}

type shareDeleteWireWriter struct {
	net.Conn
	mu           sync.Mutex
	armed        bool
	once         sync.Once
	started      chan struct{}
	injectMu     sync.Mutex
	injectBefore []string
	injectedMu   sync.Mutex
	injected     []string
}

// injectedFrames returns the raw frames the writer actually put on the wire,
// so a test can fail when injection silently becomes a no-op.
func (w *shareDeleteWireWriter) injectedFrames() []string {
	w.injectedMu.Lock()
	defer w.injectedMu.Unlock()
	return append([]string(nil), w.injected...)
}

func (w *shareDeleteWireWriter) arm() {
	w.mu.Lock()
	w.armed = true
	w.mu.Unlock()
}

// injectBeforeNext queues raw JSON-RPC frames to write on the wire just before
// the next frame the server writes. The SDK serializes its own writes, so the
// queued frames land first and a test can interleave a server notification with
// a reply exactly, without a sleep.
func (w *shareDeleteWireWriter) injectBeforeNext(frames ...string) {
	w.injectMu.Lock()
	w.injectBefore = append(w.injectBefore, frames...)
	w.injectMu.Unlock()
}

func (w *shareDeleteWireWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	armed := w.armed
	w.mu.Unlock()
	if armed {
		// started signals entry to the write path, just before the write to the
		// in-memory pipe. The client stops reading after initialization in this
		// regression test, so the write then blocks until the wire is closed.
		w.once.Do(func() { close(w.started) })
	}
	w.injectMu.Lock()
	frames := w.injectBefore
	w.injectBefore = nil
	w.injectMu.Unlock()
	for _, frame := range frames {
		if _, err := w.Conn.Write([]byte(frame + "\n")); err != nil {
			return 0, err
		}
		w.injectedMu.Lock()
		w.injected = append(w.injected, frame)
		w.injectedMu.Unlock()
	}
	return w.Conn.Write(p)
}

func openShareDeleteWire(t *testing.T, caller *recordingCaller) func(string, any) {
	t.Helper()
	return openShareDeleteWireFixture(t, caller).request
}

func openShareDeleteWireFixture(t *testing.T, caller *recordingCaller) *shareDeleteWire {
	t.Helper()
	return openShareDeleteWireFixtureWith(t, caller)
}

// openShareDeleteWireFixtureWith starts the wire and, when inject is non-empty,
// writes those raw frames just before the initialize reply, so a test can prove
// that a server notification on the wire is not mistaken for the reply.
func openShareDeleteWireFixtureWith(t *testing.T, caller *recordingCaller, inject ...string) *shareDeleteWire {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	client, server := net.Pipe()
	writer := &shareDeleteWireWriter{Conn: server, started: make(chan struct{})}
	wire := &shareDeleteWire{client: client, server: server, writer: writer}
	t.Cleanup(wire.close)
	deadline, _ := ctx.Deadline()
	if err := client.SetDeadline(deadline); err != nil {
		t.Fatal(err)
	}

	s := New(caller, false)
	session, err := s.Connect(ctx, &mcp.IOTransport{Reader: server, Writer: writer}, nil)
	if err != nil {
		t.Fatal(err)
	}
	wire.session = session

	// Read from the transport directly, before an MCP client can decode schema
	// numbers as float64 (which cannot represent MaxInt64).
	dec := json.NewDecoder(client)
	request := func(message string, reply any) {
		t.Helper()
		if _, err := fmt.Fprintln(client, message); err != nil {
			t.Fatal(err)
		}
		if reply == nil {
			return
		}
		var sent struct {
			ID     json.RawMessage
			Method string
		}
		if err := json.Unmarshal([]byte(message), &sent); err != nil {
			t.Fatalf("parse request %s: %v", message, err)
		}
		// The identity of the request this reader is waiting on, recorded with
		// every skip so a skip is attributed to the checkpoint that made it.
		pending := shareDeleteWireFrame{Method: sent.Method, ID: string(sent.ID)}
		for {
			var raw json.RawMessage
			if err := dec.Decode(&raw); err != nil {
				t.Fatalf("decode response to %s: %v", message, err)
			}
			var frame struct {
				ID     json.RawMessage
				Method string
			}
			if err := json.Unmarshal(raw, &frame); err != nil {
				t.Fatalf("parse frame for %s: %v", message, err)
			}
			// A server notification or request is not our reply: skip it and
			// read on. The reply is the frame without a method whose ID matches
			// the request, so an interleaved notification cannot be consumed as
			// the reply.
			if frame.Method != "" || !bytes.Equal(frame.ID, sent.ID) {
				wire.noteSkipped(shareDeleteWireSkip{
					Skipped: shareDeleteWireFrame{Method: frame.Method, ID: string(frame.ID)},
					Pending: pending,
				})
				continue
			}
			if err := json.Unmarshal(raw, reply); err != nil {
				t.Fatalf("decode response to %s: %v", message, err)
			}
			return
		}
	}
	writer.injectBeforeNext(inject...)
	var initialized struct {
		Result json.RawMessage
		Error  json.RawMessage
	}
	request(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"wire-test","version":"1"}}}`, &initialized)
	if len(initialized.Result) == 0 || len(initialized.Error) != 0 {
		t.Fatalf("initialize: result=%s error=%s", initialized.Result, initialized.Error)
	}
	request(`{"jsonrpc":"2.0","method":"notifications/initialized"}`, nil)
	wire.request = request
	return wire
}

func TestShareDelete_WireCleanupWithPendingNotification(t *testing.T) {
	wire := openShareDeleteWireFixture(t, &recordingCaller{})
	wire.writer.arm()
	errCh := make(chan error, 1)
	go func() {
		errCh <- wire.session.NotifyProgress(context.Background(), &mcp.ProgressNotificationParams{
			ProgressToken: "pending",
			Progress:      1,
		})
	}()

	select {
	case <-wire.writer.started:
	case err := <-errCh:
		t.Fatalf("notification returned before it blocked: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("notification did not start")
	}

	closed := make(chan struct{})
	go func() {
		wire.close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		// Unblock the reverted cleanup before failing: t.Cleanup would
		// otherwise wait on the same Close call.
		_ = wire.server.Close()
		_ = wire.client.Close()
		t.Fatal("wire cleanup blocked with a pending notification")
	}
	select {
	case <-errCh:
	case <-time.After(2 * time.Second):
		t.Fatal("pending notification did not return after cleanup")
	}
}

const shareDeleteListChanged = `{"jsonrpc":"2.0","method":"notifications/tools/list_changed","params":{}}`

// A list-changed notification can reach the wire before a reply. go-sdk v1.4.0
// scheduled one on every tool add even when no session existed yet, and its
// 10 ms timer raced the initialize reply; the one-shot decoder then read the
// notification as the reply (empty result and error). This exercises the same
// interleaving for initialize and for a call, and requires the reply to be
// matched by JSON-RPC ID.
func TestShareDelete_WireReplyMatchedAfterNotification(t *testing.T) {
	caller := &recordingCaller{}
	// A failure to skip the notification here fails the fixture's initialize
	// check with "initialize: result= error=", the shape of the CI failure.
	wire := openShareDeleteWireFixtureWith(t, caller, shareDeleteListChanged)
	wire.writer.injectBeforeNext(shareDeleteListChanged)
	var reply struct {
		ID    int
		Error struct{ Message string }
	}
	wire.request(fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":%q,"arguments":null}}`, "truenas_smb_delete"), &reply)
	if reply.ID != 2 {
		t.Errorf("response id = %d, want 2", reply.ID)
	}
	if got, want := reply.Error.Message, `required parameter "id" missing`; !strings.HasSuffix(got, want) {
		t.Errorf("error = %q, want %q", got, want)
	}
	if calls := caller.recorded(); len(calls) != 0 {
		t.Errorf("middleware calls = %v, want none", calls)
	}
}

const (
	// A valid reply for a request the client never sent: only the ID guard
	// can skip it.
	shareDeleteUnrelatedReply = `{"jsonrpc":"2.0","id":99,"result":{}}`
	// A server request that reuses the outstanding call ID: only the method
	// guard can skip it, because its ID matches the pending call.
	shareDeletePingRequest = `{"jsonrpc":"2.0","id":2,"method":"ping"}`
)

// TestShareDelete_WireInitializeNotificationSkipped proves the injected
// list-changed notification reaches the wire before the initialize reply and
// is skipped at the initialize checkpoint. Both facts are recorded directly:
// the writer lists the frame it wrote and the reader lists the frame it
// skipped, so a disabled injection or a disabled guard cannot pass silently.
func TestShareDelete_WireInitializeNotificationSkipped(t *testing.T) {
	wire := openShareDeleteWireFixtureWith(t, &recordingCaller{}, shareDeleteListChanged)

	injected := wire.writer.injectedFrames()
	if len(injected) != 1 || injected[0] != shareDeleteListChanged {
		t.Fatalf("injected frames = %q, want exactly the list-changed notification", injected)
	}
	skipped := wire.skippedFrames()
	// The comparison is exact and ordered: the expected list is the only set
	// of skip records the reader may have produced while reading before the
	// initialize reply (request id 1). Any extra frame the reader had to
	// skip before that reply — an unexpected SDK notification or server
	// request on the wire — appears as an extra record and fails this check,
	// so a regression that makes the SDK emit another frame cannot pass
	// silently. Frames skipped while waiting for the tool-call reply
	// (request id 2) are checked by
	// TestShareDelete_WireCallReplyMatchedAfterInjectedFrames.
	want := []shareDeleteWireSkip{{
		Skipped: shareDeleteWireFrame{Method: "notifications/tools/list_changed"},
		Pending: shareDeleteWireFrame{Method: "initialize", ID: "1"},
	}}
	if !reflect.DeepEqual(skipped, want) {
		t.Fatalf("skipped frames = %+v, want the injected notification at initialize: %+v", skipped, want)
	}
}

// TestShareDelete_WireCallReplyMatchedAfterInjectedFrames interleaves, before
// the tools/call reply, a reply with an unrelated ID, a server request that
// reuses the outstanding call ID, and a notification. The call must still be
// answered with its own ID and the missing-ID error, and every injected frame
// must be observed on the wire and skipped.
func TestShareDelete_WireCallReplyMatchedAfterInjectedFrames(t *testing.T) {
	caller := &recordingCaller{}
	// Wire injection is available synchronously: the fixture and this test
	// queue frames right before the initialize and tools/call replies.
	wire := openShareDeleteWireFixtureWith(t, caller, shareDeleteListChanged)
	callFrames := []string{shareDeleteUnrelatedReply, shareDeletePingRequest, shareDeleteListChanged}
	wire.writer.injectBeforeNext(callFrames...)

	var reply struct {
		ID    int
		Error struct{ Message string }
	}
	wire.request(fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":%q,"arguments":null}}`, "truenas_smb_delete"), &reply)
	if reply.ID != 2 {
		t.Errorf("response id = %d, want 2", reply.ID)
	}
	if got, want := reply.Error.Message, `required parameter "id" missing`; !strings.HasSuffix(got, want) {
		t.Errorf("error = %q, want %q", got, want)
	}
	if calls := caller.recorded(); len(calls) != 0 {
		t.Errorf("middleware calls = %v, want none", calls)
	}

	// The injected frames must actually have traversed the wire, initialize
	// notification first, then the three frames queued for the call.
	injected := wire.writer.injectedFrames()
	wantInjected := append([]string{shareDeleteListChanged}, callFrames...)
	if !reflect.DeepEqual(injected, wantInjected) {
		t.Fatalf("injected frames = %q, want %q", injected, wantInjected)
	}
	// Each frame must have been skipped at the checkpoint that saw it: the
	// initialize notification first, then the unrelated reply by ID, the ping
	// request by method, and the notification by method before the real reply
	// is accepted.
	skipped := wire.skippedFrames()
	wantSkipped := []shareDeleteWireSkip{
		{Skipped: shareDeleteWireFrame{Method: "notifications/tools/list_changed"}, Pending: shareDeleteWireFrame{Method: "initialize", ID: "1"}},
		{Skipped: shareDeleteWireFrame{ID: "99"}, Pending: shareDeleteWireFrame{Method: "tools/call", ID: "2"}},
		{Skipped: shareDeleteWireFrame{Method: "ping", ID: "2"}, Pending: shareDeleteWireFrame{Method: "tools/call", ID: "2"}},
		{Skipped: shareDeleteWireFrame{Method: "notifications/tools/list_changed"}, Pending: shareDeleteWireFrame{Method: "tools/call", ID: "2"}},
	}
	if !reflect.DeepEqual(skipped, wantSkipped) {
		t.Fatalf("skipped frames = %+v, want %+v", skipped, wantSkipped)
	}
}

func TestShareDelete_IDSchemaWireBounds(t *testing.T) {
	request := openShareDeleteWire(t, &recordingCaller{})
	var listed struct {
		ID     int
		Error  json.RawMessage
		Result struct {
			Tools []struct {
				Name        string
				InputSchema struct {
					Properties map[string]struct {
						Minimum json.RawMessage
						Maximum json.RawMessage
					}
				}
			}
		}
	}
	request(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`, &listed)
	if listed.ID != 2 || len(listed.Error) != 0 {
		t.Fatalf("tools/list: id=%d error=%s", listed.ID, listed.Error)
	}
	for _, name := range []string{"truenas_smb_delete", "truenas_nfs_delete"} {
		t.Run(name, func(t *testing.T) {
			for _, tool := range listed.Result.Tools {
				if tool.Name == name {
					id := tool.InputSchema.Properties["id"]
					if string(id.Minimum) != "-9223372036854775808" || string(id.Maximum) != "9223372036854775807" {
						t.Errorf("wire bounds = [%s, %s], want [-9223372036854775808, 9223372036854775807]", id.Minimum, id.Maximum)
					}
					return
				}
			}
			t.Fatal("tool missing from tools/list response")
		})
	}
}

func TestShareDelete_IDSchema(t *testing.T) {
	// Check the source schema's exact JSON bounds before the SDK client decodes
	// schema numbers as float64. Client-side float64 cannot represent MaxInt64.
	raw, err := json.Marshal(shareIDProp("share ID"))
	if err != nil {
		t.Fatal(err)
	}
	var exact map[string]json.RawMessage
	if err := json.Unmarshal(raw, &exact); err != nil {
		t.Fatal(err)
	}
	if string(exact["minimum"]) != "-9223372036854775808" || string(exact["maximum"]) != "9223372036854775807" {
		t.Fatalf("schema bounds are not exact int64 limits: %s", raw)
	}

	tools := listToolDefs(t, &recordingCaller{}, false)
	for _, name := range []string{"truenas_smb_delete", "truenas_nfs_delete"} {
		t.Run(name, func(t *testing.T) {
			for _, tool := range tools {
				if tool.Name != name {
					continue
				}
				s, ok := tool.InputSchema.(map[string]any)
				if !ok {
					t.Fatalf("input schema is %T, want object", tool.InputSchema)
				}
				if !reflect.DeepEqual(s["required"], []any{"id"}) {
					t.Errorf("required = %v, want [id]", s["required"])
				}
				props := s["properties"].(map[string]any)
				id := props["id"].(map[string]any)
				if id["type"] != "integer" || id["minimum"] != float64(math.MinInt64) || id["maximum"] != float64(math.MaxInt64) {
					t.Errorf("ID schema = %v, want integer with signed int64 bounds", id)
				}
				desc, _ := id["description"].(string)
				for _, term := range []string{"JSON integer literal", "without a decimal point or exponent", "Server's conversion range", "not the Appliance's valid ID range"} {
					if !strings.Contains(desc, term) {
						t.Errorf("ID description %q must contain %q", desc, term)
					}
				}
				return
			}
			t.Fatal("tool not registered")
		})
	}
}
