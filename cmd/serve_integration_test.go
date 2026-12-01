package cmd_test

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	integrationAPIKey = "synthetic-integration-key"
	websocketGUID     = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	maxFrameSize      = 1 << 20
)

// TestServeReadOnlyToolsIntegration runs the real `truenas-mcp serve` binary as a
// subprocess and lists its tools over the MCP stdio transport. The only remote
// peer is an ephemeral loopback TLS WebSocket that answers the login RPC, so no
// appliance, credential or write call is involved.
func TestServeReadOnlyToolsIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()

	appliance := newMockAppliance(t)
	bin := buildCLI(t)

	t.Run("default is read-only", func(t *testing.T) {
		calls := appliance.resetCalls()
		session, stop := connectServe(t, ctx, bin, appliance.host(), false)
		defer stop()

		tools := listAllTools(t, ctx, session)
		if len(tools) == 0 {
			t.Fatal("tools/list returned no tools")
		}

		seen := map[string]bool{}
		for _, tool := range tools {
			seen[tool.Name] = true
			if tool.Annotations == nil {
				t.Fatalf("tool %q has no annotations; the read-only listing must classify every tool", tool.Name)
			}
			if !tool.Annotations.ReadOnlyHint {
				t.Fatalf("read-only server registered non-read-only tool %q", tool.Name)
			}
		}
		for _, name := range []string{"truenas_health_report", "truenas_protection_report"} {
			if !seen[name] {
				t.Fatalf("read-only server is missing report tool %q", name)
			}
		}
		if seen["truenas_dataset_delete"] {
			t.Fatal("read-only server registered a known write tool")
		}
		requireOnlyLoginCalls(t, calls)
	})

	t.Run("explicit opt-in lists write tools", func(t *testing.T) {
		calls := appliance.resetCalls()
		session, stop := connectServe(t, ctx, bin, appliance.host(), true)
		defer stop()

		tools := listAllTools(t, ctx, session)
		var writeTools []string
		for _, tool := range tools {
			if tool.Annotations == nil {
				t.Fatalf("tool %q has no annotations", tool.Name)
			}
			if !tool.Annotations.ReadOnlyHint {
				writeTools = append(writeTools, tool.Name)
			}
		}
		if len(writeTools) == 0 {
			t.Fatal("writes-enabled server listed no non-read-only tool; the read-only assertion would not discriminate")
		}
		requireOnlyLoginCalls(t, calls)
	})
}

// connectServe starts `serve` against the mock and returns an initialized MCP
// session. The environment is scrubbed so no inherited TrueNAS setting changes
// the mode, and writes are requested only through the explicit flag.
func connectServe(t *testing.T, ctx context.Context, bin, host string, enableWrites bool) (*mcp.ClientSession, func()) {
	t.Helper()

	args := []string{"serve", "--host", host, "--api-key", integrationAPIKey, "--tls-insecure"}
	if enableWrites {
		args = append(args, "--enable-writes")
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = scrubbedEnv()
	var stderr strings.Builder
	cmd.Stderr = &stderr

	client := mcp.NewClient(&mcp.Implementation{Name: "cli-integration-test"}, nil)
	session, err := client.Connect(ctx, &mcp.CommandTransport{
		Command:           cmd,
		TerminateDuration: 2 * time.Second,
	}, nil)
	if err != nil {
		t.Fatalf("connect to serve: %v (server stderr: %s)", err, stderr.String())
	}
	return session, func() {
		if err := session.Close(); err != nil {
			t.Errorf("close session: %v (server stderr: %s)", err, stderr.String())
		}
	}
}

func listAllTools(t *testing.T, ctx context.Context, session *mcp.ClientSession) []*mcp.Tool {
	t.Helper()
	var tools []*mcp.Tool
	for tool, err := range session.Tools(ctx, nil) {
		if err != nil {
			t.Fatalf("list tools: %v", err)
		}
		tools = append(tools, tool)
	}
	return tools
}

func requireOnlyLoginCalls(t *testing.T, calls func() []string) {
	t.Helper()
	for _, method := range calls() {
		if method != "auth.login_with_api_key" && method != "core.ping" {
			t.Fatalf("serve made unexpected RPC %q; the test must not call tools", method)
		}
	}
}

func scrubbedEnv() []string {
	drop := map[string]bool{
		"TRUENAS_ENABLE_WRITES": true,
		"TRUENAS_HOST":          true,
		"TRUENAS_API_KEY":       true,
		"TRUENAS_TLS_INSECURE":  true,
	}
	env := make([]string, 0, len(os.Environ()))
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if !drop[key] {
			env = append(env, entry)
		}
	}
	return env
}

func buildCLI(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "truenas-mcp")
	cmd := exec.Command("go", "build", "-trimpath", "-buildvcs=false", "-o", bin, ".")
	cmd.Dir = ".."
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("build truenas-mcp: %v: %s", err, output)
	}
	return bin
}

// mockAppliance is an ephemeral loopback TLS WebSocket server for
// /api/current. It answers the API-key login and core.ping RPCs and records
// every method it sees so the test can prove no tool ran.
type mockAppliance struct {
	t    *testing.T
	srv  *httptest.Server
	mu   sync.Mutex
	seen []string
}

func newMockAppliance(t *testing.T) *mockAppliance {
	t.Helper()
	appliance := &mockAppliance{t: t}
	appliance.srv = httptest.NewTLSServer(http.HandlerFunc(appliance.handle))
	t.Cleanup(appliance.srv.Close)
	return appliance
}

func (a *mockAppliance) host() string {
	u, err := url.Parse(a.srv.URL)
	if err != nil {
		a.t.Fatalf("parse mock URL: %v", err)
	}
	return u.Host
}

func (a *mockAppliance) resetCalls() func() []string {
	a.mu.Lock()
	a.seen = nil
	a.mu.Unlock()
	return func() []string {
		a.mu.Lock()
		defer a.mu.Unlock()
		return append([]string(nil), a.seen...)
	}
}

func (a *mockAppliance) record(method string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.seen = append(a.seen, method)
}

func (a *mockAppliance) handle(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/current" {
		http.NotFound(w, r)
		return
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || key == "" {
		http.Error(w, "expected a WebSocket upgrade", http.StatusBadRequest)
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking is unavailable", http.StatusInternalServerError)
		return
	}
	conn, rw, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()

	sum := sha1.Sum([]byte(key + websocketGUID)) // #nosec G505 -- RFC 6455 handshake, not a security control
	accept := base64.StdEncoding.EncodeToString(sum[:])
	_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
	if err := rw.Flush(); err != nil {
		return
	}

	for {
		opcode, payload, err := readFrame(rw.Reader)
		if err != nil {
			return
		}
		switch opcode {
		case 0x1:
			if data, ok := a.reply(payload); ok {
				if err := writeFrame(rw.Writer, 0x1, data); err != nil {
					return
				}
			}
		case 0x8:
			return
		case 0x9:
			if err := writeFrame(rw.Writer, 0xA, payload); err != nil {
				return
			}
		}
	}
}

func (a *mockAppliance) reply(payload []byte) ([]byte, bool) {
	var request struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
	}
	if err := json.Unmarshal(payload, &request); err != nil {
		a.t.Errorf("mock received a non-JSON WebSocket message")
		return nil, false
	}
	a.record(request.Method)

	result := "null"
	switch request.Method {
	case "auth.login_with_api_key":
		result = "true"
	case "core.ping":
		result = `"pong"`
	}
	response := fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"result":%s}`, request.ID, result)
	return []byte(response), true
}

func readFrame(r *bufio.Reader) (byte, []byte, error) {
	var header [2]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return 0, nil, err
	}
	opcode := header[0] & 0x0f
	if header[0]&0x80 == 0 {
		return 0, nil, fmt.Errorf("fragmented frames are not supported")
	}
	masked := header[1]&0x80 != 0
	length := int64(header[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = int64(binary.BigEndian.Uint64(ext[:]))
	}
	if length < 0 || length > maxFrameSize {
		return 0, nil, fmt.Errorf("frame length %d out of range", length)
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return opcode, payload, nil
}

func writeFrame(w *bufio.Writer, opcode byte, payload []byte) error {
	header := []byte{0x80 | opcode}
	switch {
	case len(payload) < 126:
		header = append(header, byte(len(payload)))
	case len(payload) <= 65535:
		header = append(header, 126, byte(len(payload)>>8), byte(len(payload)))
	default:
		header = append(header, 127, 0, 0, 0, 0)
		var ext [4]byte
		binary.BigEndian.PutUint32(ext[:], uint32(len(payload)))
		header = append(header, ext[:]...)
	}
	if _, err := w.Write(header); err != nil {
		return err
	}
	if _, err := w.Write(payload); err != nil {
		return err
	}
	return w.Flush()
}
