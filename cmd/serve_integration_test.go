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
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const integrationAPIKey = "synthetic-integration-key"

// wantWriteTools is the authoritative set of tools that may be listed as
// non-read-only, mirrored here on purpose: the test package cannot see
// server/mock_test.go's writeToolNames, so a deliberate copy keeps this check
// independent of the code it guards. Adding or reclassifying a write tool means
// editing this list, server/mock_test.go and server/annotations_test.go
// together. A write tool mislabeled read-only in server code fails the
// inventory assertion below.
var wantWriteTools = []string{
	"truenas_dataset_create",
	"truenas_dataset_delete",
	"truenas_snapshot_create",
	"truenas_snapshot_delete",
	"truenas_snapshot_task_create",
	"truenas_snapshot_task_run",
	"truenas_replication_task_create",
	"truenas_smb_create",
	"truenas_smb_delete",
	"truenas_nfs_create",
	"truenas_nfs_delete",
	"truenas_alert_dismiss",
	"truenas_app_start",
	"truenas_app_stop",
	"truenas_app_restart",
	"truenas_app_update",
	"truenas_app_update_all",
	"truenas_app_configure",
	"truenas_app_compose_update",
	"truenas_app_delete",
}

// The two startup lines on stderr ("Connecting to TrueNAS at …" and "Starting
// MCP server on stdio (read-only mode|writes enabled)…") are not asserted: they
// are user-facing notices whose wording is free to change, and the tool
// inventory and its annotations already prove which mode ran. A test on that
// prose would fail on a cosmetic edit and prove no extra behaviour.
//
// TestServeReadOnlyToolsIntegration runs the real `truenas-mcp serve` binary as a
// subprocess in both modes and lists its tools over the MCP stdio transport. The
// only remote peer is an ephemeral loopback TLS WebSocket that answers the login
// RPC, so no appliance, credential or write call is involved.
func TestServeReadOnlyToolsIntegration(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Second)
	defer cancel()

	bin := buildCLI(t, ctx)

	// The default mode: every tool is read-only and the report tools are there.
	appliance := newMockAppliance(t)
	session, stop := connectServe(t, ctx, bin, appliance.host(), false)
	defaultTools := listAllTools(t, ctx, session)
	stop()
	appliance.wait(t)
	appliance.requireLoginOnly(t)
	appliance.requireNoProtocolErrors(t)

	// The opt-in mode: the full inventory, each tool annotated.
	appliance = newMockAppliance(t)
	session, stop = connectServe(t, ctx, bin, appliance.host(), true)
	optInTools := listAllTools(t, ctx, session)
	stop()
	appliance.wait(t)
	appliance.requireLoginOnly(t)
	appliance.requireNoProtocolErrors(t)

	if len(optInTools) == 0 {
		t.Fatal("tools/list returned no tools with writes enabled")
	}

	defaultInventory, problems := inventory(defaultTools)
	for _, problem := range problems {
		t.Errorf("default mode: %s", problem)
	}
	for name := range defaultInventory {
		if !annotationOf(t, defaultTools, name).ReadOnlyHint {
			t.Errorf("read-only server registered non-read-only tool %q", name)
		}
	}
	optInInventory, problems := inventory(optInTools)
	for _, problem := range problems {
		t.Errorf("writes-enabled mode: %s", problem)
	}

	// The default inventory is exactly the opt-in inventory's read-only tools:
	// no tool is missing from either side, and none is only in one mode.
	optInReadOnly := map[string]bool{}
	for name, tool := range optInInventory {
		if tool.Annotations == nil {
			t.Errorf("tool %q has no annotations; the opt-in listing must classify every tool", name)
			continue
		}
		if tool.Annotations.ReadOnlyHint {
			optInReadOnly[name] = true
		}
	}
	for name := range optInReadOnly {
		if _, ok := defaultInventory[name]; !ok {
			t.Errorf("read-only tool %q is missing from the default inventory", name)
		}
	}
	for name := range defaultInventory {
		if !optInReadOnly[name] {
			t.Errorf("default inventory lists %q, which the opt-in listing does not mark read-only", name)
		}
	}
	for _, name := range []string{"truenas_health_report", "truenas_protection_report"} {
		if _, ok := defaultInventory[name]; !ok {
			t.Errorf("read-only server is missing report tool %q", name)
		}
		if _, ok := optInInventory[name]; !ok || !optInReadOnly[name] {
			t.Errorf("writes-enabled server is missing read-only report tool %q", name)
		}
	}

	// The write set is exactly the authoritative one: a write tool mislabeled
	// read-only, a new write tool, or a stale name fails here by category.
	gotWrites := map[string]bool{}
	for name, tool := range optInInventory {
		if tool.Annotations != nil && !tool.Annotations.ReadOnlyHint {
			gotWrites[name] = true
		}
	}
	for name := range gotWrites {
		if !slices.Contains(wantWriteTools, name) {
			t.Errorf("unexpected non-read-only tool %q; add it to wantWriteTools only if it really writes", name)
		}
	}
	for _, name := range wantWriteTools {
		tool, ok := optInInventory[name]
		if !ok {
			t.Errorf("write tool %q is not listed with writes enabled", name)
			continue
		}
		if tool.Annotations == nil || tool.Annotations.ReadOnlyHint {
			t.Errorf("write tool %q is listed without a non-read-only annotation", name)
		}
	}
	if len(gotWrites) != len(wantWriteTools) {
		t.Errorf("writes-enabled server lists %d non-read-only tools, want %d", len(gotWrites), len(wantWriteTools))
	}
}

// inventory maps the listed tools by name and reports a repeated or unnamed
// tool, so a duplicate or empty entry cannot pass as a complete set.
func inventory(tools []*mcp.Tool) (map[string]*mcp.Tool, []string) {
	byName := make(map[string]*mcp.Tool, len(tools))
	var problems []string
	for _, tool := range tools {
		if tool.Name == "" {
			problems = append(problems, "a listed tool has an empty name")
			continue
		}
		if _, ok := byName[tool.Name]; ok {
			problems = append(problems, fmt.Sprintf("tool %q is listed more than once", tool.Name))
			continue
		}
		byName[tool.Name] = tool
	}
	return byName, problems
}

// annotationOf returns the tool's annotations, failing when it has none.
func annotationOf(t *testing.T, tools []*mcp.Tool, name string) *mcp.ToolAnnotations {
	t.Helper()
	for _, tool := range tools {
		if tool.Name == name {
			if tool.Annotations == nil {
				t.Fatalf("tool %q has no annotations; the read-only listing must classify every tool", name)
			}
			return tool.Annotations
		}
	}
	t.Fatalf("tool %q is missing from the listing", name)
	return nil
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
	problems []string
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
		// Report from the test goroutine once the handler has returned, never
		// from here: testing.T is not to be called from another goroutine.
		a.recordProblem("mock received a non-JSON WebSocket message")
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

// recordProblem keeps a protocol problem for the test goroutine to report.
func (a *mockAppliance) recordProblem(problem string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.problems = append(a.problems, problem)
}

// requireNoProtocolErrors reports the problems the handler recorded, called
// after the client stopped and the handler returned.
func (a *mockAppliance) requireNoProtocolErrors(t *testing.T) {
	t.Helper()
	a.mu.Lock()
	problems := append([]string(nil), a.problems...)
	a.mu.Unlock()
	for _, problem := range problems {
		t.Error(problem)
	}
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
