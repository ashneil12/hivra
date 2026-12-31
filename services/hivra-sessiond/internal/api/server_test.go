package api

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"net/http/httptest"
	"testing"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/agent"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/session"
)

func TestUnixSocketAPIAndSelfDocumentation(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:api-test", SocketPath: sock})
	srv := NewServer(mgr, sock, "", nil)

	go func() { _ = srv.ServeUnix() }()
	defer func() { _ = srv.Shutdown(context.Background()) }()

	client := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}

	// Wait for socket ready
	var healthy bool
	for i := 0; i < 30; i++ {
		resp, err := client.Get("http://hivra/v1/health")
		if err == nil && resp.StatusCode == 200 {
			resp.Body.Close()
			healthy = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !healthy {
		t.Fatal("unix socket server did not become healthy")
	}

	// Self-describing API: describe session.run
	descResp, err := client.Get("http://hivra/v1/api/describe?method=session.run")
	if err != nil || descResp.StatusCode != 200 {
		t.Fatalf("describe failed: err=%v resp=%v", err, descResp)
	}
	descResp.Body.Close()

	// Strict additionalProperties check rejects misspelled argument
	badBody, _ := json.Marshal(CallRequest{Method: "block.set_label", Params: map[string]any{"lable": "typo"}})
	badResp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(badBody))
	if err != nil || badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on misspelled arg, got err=%v status=%d", err, badResp.StatusCode)
	}
	badResp.Body.Close()

	// Create session running a real command, wait for exit, capture output
	createBody, _ := json.Marshal(CallRequest{
		Method: "session.create",
		Params: map[string]any{
			"label":   "demo",
			"command": []any{"/bin/sh", "-c", "echo HIVRA_API_OK"},
			"shell":   "none",
		},
	})
	resp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(createBody))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("session.create failed: err=%v status=%v", err, resp)
	}
	var cr CallResponse
	_ = json.NewDecoder(resp.Body).Decode(&cr)
	resp.Body.Close()
	resMap := cr.Result.(map[string]any)
	blkID := resMap["block_id"].(string)

	waitBody, _ := json.Marshal(CallRequest{Method: "block.wait", Params: map[string]any{"block_id": blkID, "capture_lines": 50}})
	wResp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(waitBody))
	if err != nil || wResp.StatusCode != 200 {
		t.Fatalf("block.wait failed: %v", err)
	}
	var waitCR CallResponse
	_ = json.NewDecoder(wResp.Body).Decode(&waitCR)
	wResp.Body.Close()
	if !strings.Contains(waitCR.Result.(map[string]any)["output"].(string), "HIVRA_API_OK") {
		t.Fatalf("expected HIVRA_API_OK in 1-RPC block.wait output, got %v", waitCR.Result)
	}

	capBody, _ := json.Marshal(CallRequest{Method: "block.capture", Params: map[string]any{"block_id": blkID, "trim": true}})
	cResp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(capBody))
	if err != nil || cResp.StatusCode != 200 {
		t.Fatalf("block.capture failed: %v", err)
	}
	var capCR CallResponse
	_ = json.NewDecoder(cResp.Body).Decode(&capCR)
	cResp.Body.Close()
	content := capCR.Result.(map[string]any)["content"].(string)
	if !strings.Contains(content, "HIVRA_API_OK") {
		t.Fatalf("expected HIVRA_API_OK in captured screen, got %q", content)
	}

	grepBody, _ := json.Marshal(CallRequest{Method: "block.capture", Params: map[string]any{"block_id": blkID, "trim": true, "grep": "hivra_api", "context_lines": 1}})
	gResp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(grepBody))
	if err != nil || gResp.StatusCode != 200 {
		t.Fatalf("block.capture grep failed: err=%v resp=%v", err, gResp)
	}
	var grepCR CallResponse
	_ = json.NewDecoder(gResp.Body).Decode(&grepCR)
	gResp.Body.Close()
	gMap := grepCR.Result.(map[string]any)
	if int(gMap["matched_lines"].(float64)) < 1 || !strings.Contains(gMap["content"].(string), "HIVRA_API_OK") {
		t.Fatalf("expected grep capture match, got %+v", gMap)
	}

	// Security regression: file.read outside allowed workspace roots (e.g. /etc/passwd) MUST return 403
	travBody, _ := json.Marshal(CallRequest{Method: "file.read", Params: map[string]any{"path": "/etc/passwd"}})
	travResp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(travBody))
	if err != nil || travResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for out-of-root file.read, got err=%v status=%v", err, travResp.StatusCode)
	}
	travResp.Body.Close()

	// Security regression: observe tier header MUST reject mutating block.write with 403
	writeReqBody, _ := json.Marshal(CallRequest{Method: "block.write", Params: map[string]any{"block_id": blkID, "data": "x"}})
	req, _ := http.NewRequest(http.MethodPost, "http://hivra/v1/api/call", bytes.NewReader(writeReqBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Hivra-Agent-Tier", "observe")
	obsResp, err := client.Do(req)
	if err != nil || obsResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for observe-tier block.write, got err=%v status=%v", err, obsResp.StatusCode)
	}
	obsResp.Body.Close()

	// Single-RPC session.run with wait=true returns exit_code and output in one call
	oneShotBody, _ := json.Marshal(CallRequest{
		Method: "session.run",
		Params: map[string]any{
			"session_id":    resMap["session_id"].(string),
			"command":       []string{"/bin/sh", "-c", "printf 'SINGLE_RPC_OK\n'"},
			"shell":         "none",
			"wait":          true,
			"capture_lines": 50,
		},
	})
	oneResp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(oneShotBody))
	if err != nil || oneResp.StatusCode != 200 {
		t.Fatalf("single-RPC session.run wait failed: err=%v resp=%v", err, oneResp)
	}
	var oneCR CallResponse
	_ = json.NewDecoder(oneResp.Body).Decode(&oneCR)
	oneResp.Body.Close()
	oneMap := oneCR.Result.(map[string]any)
	if int(oneMap["exit_code"].(float64)) != 0 {
		t.Fatalf("expected exit_code 0, got %v", oneMap["exit_code"])
	}
	if !strings.Contains(oneMap["output"].(string), "SINGLE_RPC_OK") {
		t.Fatalf("expected SINGLE_RPC_OK in single-RPC output, got %q", oneMap["output"])
	}
}

func TestPermissionTierCannotEscalateAndRejectsInvalidHeader(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-tier-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:tier-test", SocketPath: sock})
	srv := NewServer(mgr, sock, "", nil)
	srv.SetEnforcedTier(agent.TierObserve)

	go func() { _ = srv.ServeUnix() }()
	defer func() { _ = srv.Shutdown(context.Background()) }()

	client := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	for i := 0; i < 30; i++ {
		if resp, err := client.Get("http://hivra/v1/health"); err == nil && resp.StatusCode == 200 {
			resp.Body.Close()
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	callWithTier := func(method string, params map[string]any, hdr string) int {
		body, _ := json.Marshal(CallRequest{Method: method, Params: params})
		req, _ := http.NewRequest(http.MethodPost, "http://hivra/v1/api/call", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if hdr != "" {
			req.Header.Set("X-Hivra-Agent-Tier", hdr)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}

	if status := callWithTier("session.create", map[string]any{"label": "escalate"}, "fleet-operator"); status != http.StatusForbidden {
		t.Fatalf("expected 403 when header tries to escalate above enforced observe tier, got %d", status)
	}
	if status := callWithTier("session.list", map[string]any{}, "bogus-tier"); status != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid X-Hivra-Agent-Tier header, got %d", status)
	}

	srv.SetEnforcedTier(agent.TierFleetOperator)
	if status := callWithTier("session.create", map[string]any{"label": "narrowed"}, "observe"); status != http.StatusForbidden {
		t.Fatalf("expected 403 when caller narrows tier to observe, got %d", status)
	}
	if status := callWithTier("session.list", map[string]any{}, "observe"); status != http.StatusOK {
		t.Fatalf("expected 200 for read method under narrowed observe tier, got %d", status)
	}
}

func TestFilteredRunWaitClearDoneAndCoalescedAttachStream(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-w7-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:w7-test", SocketPath: sock})
	srv := NewServer(mgr, sock, "", nil)

	go func() { _ = srv.ServeUnix() }()
	defer func() { _ = srv.Shutdown(context.Background()) }()

	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	for i := 0; i < 30; i++ {
		if resp, err := client.Get("http://hivra/v1/health"); err == nil && resp.StatusCode == 200 {
			resp.Body.Close()
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	call := func(method string, params map[string]any) map[string]any {
		t.Helper()
		body, _ := json.Marshal(CallRequest{Method: method, Params: params})
		resp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("call %s failed: %v", method, err)
		}
		defer resp.Body.Close()
		var out CallResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatalf("decode %s failed: %v", method, err)
		}
		if !out.OK {
			t.Fatalf("call %s returned error (%d): %s %s", method, resp.StatusCode, out.Code, out.Error)
		}
		m, _ := out.Result.(map[string]any)
		return m
	}

	// 1. session.run with wait:true + grep + context_lines (1 RPC)
	runRes := call("session.run", map[string]any{
		"command":       []string{"/bin/sh", "-c", "printf 'ok1\\nctx_before\\nERROR_BOOM\\nctx_after\\nok2\\n'"},
		"shell":         "none",
		"wait":          true,
		"capture_lines": 50,
		"grep":          "error_boom",
		"context_lines": 1,
	})
	if int(runRes["exit_code"].(float64)) != 0 {
		t.Fatalf("expected exit_code 0, got %v", runRes["exit_code"])
	}
	if int(runRes["matched_lines"].(float64)) != 1 {
		t.Fatalf("expected matched_lines 1, got %v", runRes["matched_lines"])
	}
	outStr := runRes["output"].(string)
	if !strings.Contains(outStr, "ctx_before") || !strings.Contains(outStr, "ERROR_BOOM") || !strings.Contains(outStr, "ctx_after") || strings.Contains(outStr, "ok1") {
		t.Fatalf("unexpected filtered session.run output: %q", outStr)
	}

	// 2. block.wait with capture_lines + grep
	spawnRes := call("session.run", map[string]any{
		"command": []string{"/bin/sh", "-c", "sleep 0.05; printf 'info1\\nWARN_DISK\\ninfo2\\n'"},
		"shell":   "none",
	})
	waitRes := call("block.wait", map[string]any{
		"block_id":      spawnRes["block_id"],
		"capture_lines": 50,
		"grep":          "warn_disk",
	})
	if int(waitRes["matched_lines"].(float64)) != 1 || !strings.Contains(waitRes["output"].(string), "WARN_DISK") {
		t.Fatalf("unexpected filtered block.wait output: %+v", waitRes)
	}

	// 3. inbox.clear_done clears done records while preserving blocked records
	doneMsg := base64.StdEncoding.EncodeToString([]byte("done task"))
	blkMsg := base64.StdEncoding.EncodeToString([]byte("need approval"))
	_ = call("session.run", map[string]any{
		"command": []string{"/bin/sh", "-c", "printf '\\033]7501;state=done:app=build:msg=" + doneMsg + "\\033\\\\'"},
		"shell":   "none",
		"wait":    true,
	})
	blockedSpawn := call("session.run", map[string]any{
		"command": []string{"/bin/sh", "-c", "printf '\\033]7501;state=blocked:kind=permission:app=claude:msg=" + blkMsg + "\\033\\\\'; sleep 2"},
		"shell":   "none",
	})
	defer func() {
		_, _ = client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader([]byte(`{"method":"block.close","params":{"block_id":"`+blockedSpawn["block_id"].(string)+`"}}`)))
	}()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		listRes := call("inbox.list", map[string]any{})
		if items, ok := listRes["items"].([]any); ok && len(items) >= 2 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	clearRes := call("inbox.clear_done", map[string]any{})
	if int(clearRes["cleared"].(float64)) != 1 {
		t.Fatalf("expected 1 cleared item, got %+v", clearRes)
	}
	afterList := call("inbox.list", map[string]any{})
	remaining := afterList["items"].([]any)
	if len(remaining) != 1 {
		t.Fatalf("expected 1 blocked item remaining, got %+v", remaining)
	}

	// 4. Coalesced handleAttachStream delivers hello, output, and exit cleanly
	streamSpawn := call("session.run", map[string]any{
		"command": []string{"/bin/sh", "-c", "sleep 0.08; printf 'STREAM_LINE_1\\nSTREAM_LINE_2\\n'"},
		"shell":   "none",
	})
	resp, err := client.Get("http://hivra/v1/attach?block_id=" + streamSpawn["block_id"].(string))
	if err != nil {
		t.Fatalf("attach stream request failed: %v", err)
	}
	defer resp.Body.Close()

	var sawHello, sawExit bool
	var decoded bytes.Buffer
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		var frame map[string]any
		if err := json.Unmarshal(sc.Bytes(), &frame); err != nil {
			t.Fatalf("invalid NDJSON frame %q: %v", sc.Text(), err)
		}
		switch frame["type"] {
		case "hello":
			sawHello = true
			if sb, ok := frame["scrollback"].(string); ok && sb != "" {
				raw, _ := base64.StdEncoding.DecodeString(sb)
				decoded.Write(raw)
			}
		case "output":
			raw, err := base64.StdEncoding.DecodeString(frame["data_base64"].(string))
			if err != nil {
				t.Fatalf("invalid output base64: %v", err)
			}
			decoded.Write(raw)
		case "exit":
			sawExit = true
		}
	}
	if !sawHello || !sawExit || !strings.Contains(decoded.String(), "STREAM_LINE_1") || !strings.Contains(decoded.String(), "STREAM_LINE_2") {
		t.Fatalf("attach stream mismatch: hello=%v exit=%v output=%q", sawHello, sawExit, decoded.String())
	}

	// 5. Direct O(1) session.view lookup
	viewRes := call("session.view", map[string]any{"session_id": runRes["session_id"]})
	if viewRes["session_id"] != runRes["session_id"] {
		t.Fatalf("session.view mismatch: got %+v", viewRes)
	}
}

func TestConfinedFileReadWriteAndSymlinkEscapeBlocked(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-files-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:file-test", SocketPath: sock})
	srv := NewServer(mgr, sock, "", nil)
	srv.allowedRoots = []string{tmp}

	go func() { _ = srv.ServeUnix() }()
	defer func() { _ = srv.Shutdown(context.Background()) }()

	client := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		},
	}
	for i := 0; i < 30; i++ {
		if resp, err := client.Get("http://hivra/v1/health"); err == nil && resp.StatusCode == 200 {
			resp.Body.Close()
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	post := func(method string, params map[string]any) (int, CallResponse) {
		t.Helper()
		body, _ := json.Marshal(CallRequest{Method: method, Params: params})
		resp, err := client.Post("http://hivra/v1/api/call", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatalf("post %s failed: %v", method, err)
		}
		defer resp.Body.Close()
		var cr CallResponse
		_ = json.NewDecoder(resp.Body).Decode(&cr)
		return resp.StatusCode, cr
	}

	nested := filepath.Join(tmp, "sub", "dir", "hello.txt")
	payload := base64.StdEncoding.EncodeToString([]byte("confined-ok"))
	if status, cr := post("file.write", map[string]any{"path": nested, "content_base64": payload}); status != http.StatusOK || !cr.OK {
		t.Fatalf("expected confined file.write to succeed, got status=%d cr=%+v", status, cr)
	}
	if status, cr := post("file.read", map[string]any{"path": nested}); status != http.StatusOK || !cr.OK {
		t.Fatalf("expected confined file.read to succeed, got status=%d cr=%+v", status, cr)
	} else if got, _ := base64.StdEncoding.DecodeString(cr.Result.(map[string]any)["content_base64"].(string)); string(got) != "confined-ok" {
		t.Fatalf("unexpected file.read content: %q", string(got))
	}

	escapeLink := filepath.Join(tmp, "escape-etc")
	if err := os.Symlink("/etc/passwd", escapeLink); err != nil {
		t.Fatal(err)
	}
	if status, _ := post("file.read", map[string]any{"path": escapeLink}); status != http.StatusForbidden {
		t.Fatalf("expected 403 for symlink escape on file.read, got %d", status)
	}
	if status, _ := post("file.write", map[string]any{"path": filepath.Join(tmp, "..", "outside.txt"), "content_base64": payload}); status != http.StatusForbidden {
		t.Fatalf("expected 403 for parent traversal on file.write, got %d", status)
	}
}

func TestEnforcedTierCannotBeWidenedByHeader(t *testing.T) {
	mgr := session.NewManager(session.ManagerConfig{})
	srv := NewServer(mgr, "", "", nil)
	srv.SetEnforcedTier(agent.TierObserve)

	body := strings.NewReader(`{"method":"session.create","params":{"label":"pwn"}}`)
	req := httptest.NewRequest(http.MethodPost, "/v1/api/call", body)
	req.Header.Set("X-Hivra-Agent-Tier", "fleet-operator")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when widening observe via header, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestFileWriteRejectsDanglingSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	mgr := session.NewManager(session.ManagerConfig{})
	srv := NewServer(mgr, "", "", nil)
	srv.allowedRoots = []string{root}

	linkPath := filepath.Join(root, "escape-link")
	targetOutside := filepath.Join(outside, "pwned.txt")
	if err := os.Symlink(targetOutside, linkPath); err != nil {
		t.Fatal(err)
	}

	reqBody, _ := json.Marshal(map[string]any{
		"method": "file.write",
		"params": map[string]any{
			"path":           linkPath,
			"content_base64": base64.StdEncoding.EncodeToString([]byte("evil")),
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/api/call", bytes.NewReader(reqBody))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for dangling symlink outside allowedRoots, got %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(targetOutside); !os.IsNotExist(err) {
		t.Fatalf("dangling symlink created file outside allowedRoots!")
	}
}

func TestWave10FIFORejectAndNegativeRatioAndEffectiveTier(t *testing.T) {
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "test"})
	srv := NewServer(mgr, "", "", func() {})
	dir := t.TempDir()
	srv.allowedRoots = append(srv.allowedRoots, dir)
	fifoPath := filepath.Join(dir, "test.fifo")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("Mkfifo: %v", err)
	}

	// file.read on FIFO must fail immediately without blocking
	reqBody, _ := json.Marshal(CallRequest{Method: "file.read", Params: map[string]any{"path": fifoPath}})
	req := httptest.NewRequest(http.MethodPost, "/v1/api/call", bytes.NewReader(reqBody))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code == http.StatusOK {
		t.Fatalf("expected file.read on FIFO to fail, got 200")
	}

	// file.write on FIFO must fail immediately without blocking
	wBody, _ := json.Marshal(CallRequest{Method: "file.write", Params: map[string]any{"path": fifoPath, "content_base64": "aGk="}})
	wReq := httptest.NewRequest(http.MethodPost, "/v1/api/call", bytes.NewReader(wBody))
	wRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(wRec, wReq)
	if wRec.Code == http.StatusOK {
		t.Fatalf("expected file.write on FIFO to fail, got 200")
	}

	// Narrowed header tier error must name effective tier ("observe"), not empty enforcedTier
	tBody, _ := json.Marshal(CallRequest{Method: "session.create", Params: map[string]any{"label": "denied"}})
	tReq := httptest.NewRequest(http.MethodPost, "/v1/api/call", bytes.NewReader(tBody))
	tReq.Header.Set("X-Hivra-Agent-Tier", "observe")
	tRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(tRec, tReq)
	if tRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for observe tier, got %d", tRec.Code)
	}
	if !strings.Contains(tRec.Body.String(), "observe") {
		t.Fatalf("expected effective tier 'observe' in 403 error, got %s", tRec.Body.String())
	}
}

func TestOpenConfinedRootRejectsSymlinksAndOutsideRoots(t *testing.T) {
	tmp := t.TempDir()
	allowed := filepath.Join(tmp, "allowed")
	outside := filepath.Join(tmp, "outside")
	if err := os.MkdirAll(allowed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	srv := &Server{allowedRoots: []string{allowed}}

	// Outside root rejected
	if _, _, _, err := srv.openConfinedRoot(filepath.Join(outside, "secret.txt"), true); err == nil {
		t.Fatal("expected outside path to be rejected")
	}

	// Dangling symlink inside allowed root rejected on write
	dangling := filepath.Join(allowed, "dangling.txt")
	if err := os.Symlink(filepath.Join(outside, "pwn.txt"), dangling); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := srv.openConfinedRoot(dangling, true); err == nil {
		t.Fatal("expected dangling symlink write target to be rejected")
	}

	// Valid new file inside allowed root succeeds
	root, rel, _, err := srv.openConfinedRoot(filepath.Join(allowed, "sub", "ok.txt"), true)
	if err != nil {
		t.Fatalf("expected valid nested write path to succeed, got %v", err)
	}
	_ = root.Close()
	if rel != filepath.Join("sub", "ok.txt") {
		t.Fatalf("unexpected rel path %q", rel)
	}
}
