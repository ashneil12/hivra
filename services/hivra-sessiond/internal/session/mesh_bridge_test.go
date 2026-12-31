package session

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/osc"
)

func TestForwardStatusToMeshPostsPresenceOverUnixSocket(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "hmesh-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "m.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	gotCh := make(chan map[string]any, 1)
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err == nil {
				gotCh <- body
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}),
	}
	go srv.Serve(ln)
	defer srv.Close()

	prev := os.Getenv("HIVRA_MESH_SOCKET")
	_ = os.Setenv("HIVRA_MESH_SOCKET", sock)
	defer func() { _ = os.Setenv("HIVRA_MESH_SOCKET", prev) }()

	forwardStatusToMesh("sess_1", "blk_9", "/tmp/repo", osc.StatusRecord{
		State: "working",
		App:   "claude-code",
		Msg:   "Running test suite",
	})

	select {
	case got := <-gotCh:
		if got["peer_id"] != "local:claude-code:blk_9" {
			t.Fatalf("unexpected peer_id: %v", got["peer_id"])
		}
		if got["state"] != "working" {
			t.Fatalf("unexpected state: %v", got["state"])
		}
	default:
		t.Fatal("expected presence POST on mesh.sock")
	}
}
