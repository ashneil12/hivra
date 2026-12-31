package session

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/osc"
)

func resolveMeshSocketPath() string {
	if raw := strings.TrimSpace(os.Getenv("HIVRA_MESH_SOCKET")); raw != "" {
		return raw
	}
	if rt := strings.TrimSpace(os.Getenv("HIVRA_RUNTIME_DIR")); rt != "" {
		return filepath.Join(rt, "mesh.sock")
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")); xdg != "" {
		return filepath.Join(xdg, "hivra", "mesh.sock")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "state", "hivra", "run", "mesh.sock")
}

type meshStatusJob struct {
	sessionID string
	blockID   string
	cwd       string
	rec       osc.StatusRecord
}

var (
	meshQueueOnce sync.Once
	meshQueue     chan meshStatusJob
)

func enqueueStatusToMesh(sessionID, blockID, cwd string, rec osc.StatusRecord) {
	meshQueueOnce.Do(func() {
		meshQueue = make(chan meshStatusJob, 64)
		go func() {
			for job := range meshQueue {
				forwardStatusToMesh(job.sessionID, job.blockID, job.cwd, job.rec)
			}
		}()
	})
	select {
	case meshQueue <- meshStatusJob{sessionID: sessionID, blockID: blockID, cwd: cwd, rec: rec}:
	default:
		// Drop oldest/overflow event under extreme burst rather than spawning unbounded goroutines.
	}
}

// forwardStatusToMesh publishes OSC 7501 program status transitions to the local
// Hivra Agent Mesh socket synchronously within the bounded FIFO worker (100ms timeout).
func forwardStatusToMesh(sessionID, blockID, cwd string, rec osc.StatusRecord) {
	sock := resolveMeshSocketPath()
	if sock == "" {
		return
	}
	if _, err := os.Stat(sock); err != nil {
		return
	}
	state := string(rec.State)
	if state == "error" {
		state = "blocked"
	}
	switch state {
	case "working", "idle", "blocked", "done", "offline":
	default:
		state = "idle"
	}
	runtime := strings.TrimSpace(rec.App)
	if runtime == "" {
		runtime = "sessiond"
	}
	summary := strings.TrimSpace(rec.Msg)
	if summary == "" {
		summary = strings.TrimSpace(rec.Title)
	}
	host, _ := os.Hostname()
	payload := map[string]any{
		"peer_id":      "local:" + strings.ToLower(runtime) + ":" + blockID,
		"runtime":      strings.ToLower(runtime),
		"location":     "local",
		"host_label":   host,
		"repo_root":    cwd,
		"session_ref":  sessionID,
		"state":        state,
		"summary":      summary,
		"capabilities": []string{"memory", "mesh_inbox", "sessiond"},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	tr := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Timeout:   100 * time.Millisecond,
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, err := http.NewRequest(http.MethodPost, "http://hivra.local/v1/presence", bytes.NewReader(raw))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err == nil && resp != nil {
		_ = resp.Body.Close()
	}
}
