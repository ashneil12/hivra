package main

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/api"
	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/session"
)

func TestRunTermEventsSendsAuthAndReturnsDeniedOn401(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "hs-cli-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tmp)
	sock := filepath.Join(tmp, "s.sock")
	mgr := session.NewManager(session.ManagerConfig{ComputerID: "computer:cli-test", SocketPath: sock})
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
