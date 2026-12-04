package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/agent"
	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/session"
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
