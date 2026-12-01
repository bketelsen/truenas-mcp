package cmd_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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

	"github.com/gorilla/websocket"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const integrationAPIKey = "synthetic-integration-key"

// TestServeReadOnlyToolsIntegration runs the real `truenas-mcp serve` binary as a
// subprocess and lists its tools over the MCP stdio transport. The only remote
// peer is an ephemeral loopback TLS WebSocket that answers the login RPC, so no
// appliance, credential or write call is involved.
func TestServeReadOnlyToolsIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Second)
	defer cancel()

	bin := buildCLI(t, ctx)

	t.Run("default is read-only", func(t *testing.T) {
		appliance := newMockAppliance(t)
		session, stop := connectServe(t, ctx, bin, appliance.host(), false)
		t.Cleanup(stop)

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

		stop()
		appliance.wait(t)
		appliance.requireLoginOnly(t)
	})

	t.Run("explicit opt-in lists write tools", func(t *testing.T) {
		appliance := newMockAppliance(t)
		session, stop := connectServe(t, ctx, bin, appliance.host(), true)
		t.Cleanup(stop)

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

		stop()
		appliance.wait(t)
		appliance.requireLoginOnly(t)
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
	stderr := &lockedBuffer{}
	cmd.Stderr = stderr

	client := mcp.NewClient(&mcp.Implementation{Name: "cli-integration-test"}, nil)
	session, err := client.Connect(ctx, &mcp.CommandTransport{
		Command:           cmd,
		TerminateDuration: 2 * time.Second,
	}, nil)
	if err != nil {
		t.Fatalf("connect to serve: %v (server stderr: %s)", err, stderr.String())
	}

	var once sync.Once
	stop := func() {
		once.Do(func() {
			if err := session.Close(); err != nil {
				t.Errorf("close session: %v (server stderr: %s)", err, stderr.String())
			}
		})
	}
	return session, stop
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

func buildCLI(t *testing.T, ctx context.Context) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "truenas-mcp")
	cmd := exec.CommandContext(ctx, "go", "build", "-trimpath", "-buildvcs=false", "-o", bin, ".")
	cmd.Dir = ".."
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build truenas-mcp: %v: %s", err, output)
	}
	return bin
}

// lockedBuffer is a strings.Builder that the CLI's stderr goroutine and the
// test can use at the same time.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// mockAppliance is an ephemeral loopback TLS WebSocket server for
// /api/current. It answers the API-key login and core.ping RPCs and records
// every method it sees so the test can prove no tool ran.
type mockAppliance struct {
	t        *testing.T
	srv      *httptest.Server
	ended    chan struct{}
	endOnce  sync.Once
	mu       sync.Mutex
	methods  []string
	loginOK  bool
	upgrader websocket.Upgrader
}

func newMockAppliance(t *testing.T) *mockAppliance {
	t.Helper()
	appliance := &mockAppliance{
		t:     t,
		ended: make(chan struct{}),
		upgrader: websocket.Upgrader{
			// The dialer is the test's own loopback client and sends no Origin.
			CheckOrigin: func(*http.Request) bool { return true },
		},
	}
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

// wait blocks until the handler for the single serve connection has returned.
func (a *mockAppliance) wait(t *testing.T) {
	t.Helper()
	select {
	case <-a.ended:
	case <-time.After(10 * time.Second):
		t.Fatal("mock appliance connection did not close")
	}
}

func (a *mockAppliance) markEnded() {
	a.endOnce.Do(func() { close(a.ended) })
}

func (a *mockAppliance) handle(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/current" {
		http.NotFound(w, r)
		return
	}
	conn, err := a.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer a.markEnded()
	defer func() { _ = conn.Close() }()

	for {
		_, payload, err := conn.ReadMessage()
		if err != nil {
			return
		}
		response, ok := a.reply(payload)
		if !ok {
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, response); err != nil {
			return
		}
	}
}

func (a *mockAppliance) reply(payload []byte) ([]byte, bool) {
	var request struct {
		ID     json.RawMessage   `json:"id"`
		Method string            `json:"method"`
		Params []json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(payload, &request); err != nil {
		a.t.Errorf("mock received a non-JSON WebSocket message")
		return nil, false
	}

	a.mu.Lock()
	a.methods = append(a.methods, request.Method)
	if request.Method == "auth.login_with_api_key" && len(request.Params) == 1 {
		var key string
		if json.Unmarshal(request.Params[0], &key) == nil && key == integrationAPIKey {
			a.loginOK = true
		}
	}
	a.mu.Unlock()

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

// requireLoginOnly checks that the CLI authenticated with the synthetic key
// before listing tools, and that nothing but login and ping reached the mock.
func (a *mockAppliance) requireLoginOnly(t *testing.T) {
	t.Helper()
	a.mu.Lock()
	methods := append([]string(nil), a.methods...)
	loginOK := a.loginOK
	a.mu.Unlock()

	loginCount := 0
	for _, method := range methods {
		switch method {
		case "auth.login_with_api_key":
			loginCount++
		case "core.ping":
		default:
			t.Fatalf("serve made unexpected RPC %q; the test must not call tools", method)
		}
	}
	if loginCount == 0 {
		t.Fatal("serve never authenticated with the API key")
	}
	if !loginOK {
		t.Fatal("serve did not authenticate with the synthetic API key")
	}
}
