package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/api"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/session"
)

func TestRunTermEventsSendsAuthAndReturnsDeniedOn401(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-cli-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:cli-test", SocketPath: sock})
	defer mgr.Close()
	srv := api.NewServer(mgr, sock, "secret-token-123", nil)

	go func() { _ = srv.ServeUnix() }()
	defer func() { _ = srv.Shutdown(context.Background()) }()

	badCli := &cliClient{
		sockPath:  sock,
		authToken: "wrong-token",
		httpCli: &http.Client{
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", sock)
				},
			},
		},
	}
	for i := 0; i < 30; i++ {
		if badCli.isHealthy() {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	if code := runTerm(badCli, []string{"events"}); code != exitDenied {
		t.Fatalf("expected exitDenied (%d) on 401 from events endpoint, got %d", exitDenied, code)
	}

	goodCli := &cliClient{
		sockPath:  sock,
		authToken: "secret-token-123",
		httpCli:   badCli.httpCli,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	resp, err := goodCli.doRequest(ctx, http.MethodGet, "http://hivra/v1/events", nil, "")
	if err != nil {
		t.Fatalf("authenticated events request failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for authenticated events request, got %d", resp.StatusCode)
	}
}

func TestRunUIPickRejectsMalformedItemsJSON(t *testing.T) {
	cli := &cliClient{}
	if code := runUI(cli, []string{"pick", "--title", "Choose", "--items", "{not-json"}); code != exitBadArgs {
		t.Fatalf("expected exitBadArgs (%d) for malformed --items JSON, got %d", exitBadArgs, code)
	}
}

func captureStdoutRunTerm(t *testing.T, cli *cliClient, args []string) (int, string) {
	t.Helper()
	orig := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	defer func() { os.Stdout = orig }()

	code := runTerm(cli, args)
	_ = w.Close()
	var buf bytes.Buffer
	_, _ = io.Copy(&buf, r)
	_ = r.Close()
	return code, buf.String()
}

func TestRunTermUnorderedFlagsAndJSONFlags(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-term-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:term-flags", SocketPath: sock})
	defer mgr.Close()
	srv := api.NewServer(mgr, sock, "", nil)

	go func() { _ = srv.ServeUnix() }()
	defer func() { _ = srv.Shutdown(context.Background()) }()

	cli := newClient(sock)
	for i := 0; i < 30; i++ {
		if cli.isHealthy() {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	if code, _ := captureStdoutRunTerm(t, cli, []string{"new", "bad-lbl", "--not-a-flag"}); code != exitBadArgs {
		t.Fatalf("expected exitBadArgs for unknown flag after positional arg, got %d", code)
	}

	code1, out1 := captureStdoutRunTerm(t, cli, []string{"new", "lbl-after", "--shell", "none", "--json", "--", "/bin/sh", "-c", "printf 'CAP_LINE_OK\\n'; sleep 2"})
	if code1 != exitOK {
		t.Fatalf("term new (label before flags) failed with code %d: %s", code1, out1)
	}
	var created1 map[string]any
	if err := json.Unmarshal([]byte(out1), &created1); err != nil {
		t.Fatalf("expected valid JSON from term new lbl-after --json, got %q: %v", out1, err)
	}
	sess1, _ := created1["session"].(map[string]any)
	if sess1["label"] != "lbl-after" {
		t.Fatalf("expected label lbl-after, got %v", sess1["label"])
	}
	blk1 := created1["block_id"].(string)

	code2, out2 := captureStdoutRunTerm(t, cli, []string{"new", "--json", "--shell", "none", "lbl-before", "--", "/bin/sh", "-c", "printf 'CAP_LINE_2\\n'; sleep 2"})
	if code2 != exitOK {
		t.Fatalf("term new (flags before label) failed with code %d: %s", code2, out2)
	}
	var created2 map[string]any
	if err := json.Unmarshal([]byte(out2), &created2); err != nil {
		t.Fatalf("expected valid JSON from term new --json lbl-before, got %q: %v", out2, err)
	}
	sess2, _ := created2["session"].(map[string]any)
	if sess2["label"] != "lbl-before" {
		t.Fatalf("expected label lbl-before, got %v", sess2["label"])
	}
	blk2 := created2["block_id"].(string)

	// Wait briefly for child output to land in scrollback.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		c, capOut := captureStdoutRunTerm(t, cli, []string{"capture", blk1, "--trim"})
		if c == exitOK && strings.Contains(capOut, "CAP_LINE_OK") {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	capHumanCode, capHumanOut := captureStdoutRunTerm(t, cli, []string{"capture", blk1, "--trim"})
	if capHumanCode != exitOK {
		t.Fatalf("term capture human failed: %d", capHumanCode)
	}
	if !strings.Contains(capHumanOut, "CAP_LINE_OK") || strings.HasPrefix(strings.TrimSpace(capHumanOut), "{") {
		t.Fatalf("expected plain text output from term capture without --json, got %q", capHumanOut)
	}

	capJSONCode, capJSONOut := captureStdoutRunTerm(t, cli, []string{"capture", blk1, "--trim", "--json"})
	if capJSONCode != exitOK {
		t.Fatalf("term capture --json failed: %d", capJSONCode)
	}
	var capObj map[string]any
	if err := json.Unmarshal([]byte(capJSONOut), &capObj); err != nil {
		t.Fatalf("expected JSON from term capture --json, got %q: %v", capJSONOut, err)
	}
	if capObj["block_id"] != blk1 || !strings.Contains(capObj["content"].(string), "CAP_LINE_OK") {
		t.Fatalf("unexpected capture JSON payload: %+v", capObj)
	}

	capJSONBeforeCode, capJSONBeforeOut := captureStdoutRunTerm(t, cli, []string{"capture", "--json", "--trim", blk1})
	if capJSONBeforeCode != exitOK {
		t.Fatalf("term capture --json <blk> failed: %d", capJSONBeforeCode)
	}
	var capObjBefore map[string]any
	if err := json.Unmarshal([]byte(capJSONBeforeOut), &capObjBefore); err != nil {
		t.Fatalf("expected JSON from term capture --json <blk>, got %q: %v", capJSONBeforeOut, err)
	}
	if capObjBefore["block_id"] != blk1 {
		t.Fatalf("unexpected capture JSON payload: %+v", capObjBefore)
	}

	closeHumanCode, closeHumanOut := captureStdoutRunTerm(t, cli, []string{"close", blk1})
	if closeHumanCode != exitOK {
		t.Fatalf("term close human failed: %d", closeHumanCode)
	}
	if strings.Contains(closeHumanOut, "{") || !strings.Contains(closeHumanOut, blk1) {
		t.Fatalf("expected clean human output from term close without --json, got %q", closeHumanOut)
	}

	closeJSONCode, closeJSONOut := captureStdoutRunTerm(t, cli, []string{"close", blk2, "--json"})
	if closeJSONCode != exitOK {
		t.Fatalf("term close --json failed: %d", closeJSONCode)
	}
	var closeObj map[string]any
	if err := json.Unmarshal([]byte(closeJSONOut), &closeObj); err != nil {
		t.Fatalf("expected JSON from term close --json, got %q: %v", closeJSONOut, err)
	}
	if closeObj["closed"] != true {
		t.Fatalf("expected closed=true in JSON output, got %+v", closeObj)
	}
}
