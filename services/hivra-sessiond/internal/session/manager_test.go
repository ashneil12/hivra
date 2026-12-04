package session

import (
	"encoding/base64"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/osc"
	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/pty"
)

func TestSessionLifecycleStatusInboxAndRestore(t *testing.T) {
	tmp := t.TempDir()
	stateFile := filepath.Join(tmp, "state.json")
	mgr := NewManager(ManagerConfig{
		ComputerID: "computer:test-box",
		StatePath:  stateFile,
	})

	msgB64 := base64.StdEncoding.EncodeToString([]byte("All 12 tests passed"))
	script := "printf '\\033]7501;state=working:app=vitest\\033\\\\'; sleep 0.05; printf 'RESULT_OK\\n'; printf '\\033]7501;state=done:app=vitest:msg=" + msgB64 + "\\033\\\\'"
	view, blk, err := mgr.CreateSession(SpawnOptions{
		Label:   "api",
		Command: []string{"/bin/sh", "-c", script},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	code, err := blk.Wait()
	if err != nil || code != 0 {
		t.Fatalf("expected exit 0, got code=%d err=%v", code, err)
	}

	out := blk.Capture(pty.CaptureOptions{Format: "text", Trim: true})
	if !strings.Contains(out, "RESULT_OK") {
		t.Fatalf("expected RESULT_OK in capture, got %q", out)
	}

	inbox := mgr.Inbox()
	if len(inbox) != 1 || inbox[0].Record.State != osc.StateDone || inbox[0].Record.Msg != "All 12 tests passed" {
		t.Fatalf("expected 1 done item in inbox, got %+v", inbox)
	}

	if _, err := mgr.AcknowledgeBlock(view.SessionID, blk.ID); err != nil {
		t.Fatalf("AcknowledgeBlock failed: %v", err)
	}
	if len(mgr.Inbox()) != 0 {
		t.Fatalf("expected empty inbox after ack, got %+v", mgr.Inbox())
	}

	_, _, err = mgr.CreateSession(SpawnOptions{Label: "api", Command: []string{"/bin/sh", "-c", "sleep 0.1"}, Shell: "none"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ResolveSession("api"); !errors.Is(err, ErrAmbiguous) {
		t.Fatalf("expected ErrAmbiguous for duplicate label 'api', got %v", err)
	}

	go func() {
		time.Sleep(30 * time.Millisecond)
		pending := mgr.PendingPrompts()
		if len(pending) == 1 {
			_ = mgr.AnswerPrompt(PromptResponse{PromptID: pending[0].PromptID, Value: "feature/rex"})
		}
	}()
	resp, err := mgr.RequestPrompt(PromptRequest{Kind: PromptInput, Title: "Branch name", TimeoutSec: 5})
	if err != nil || resp.Cancelled || resp.Value != "feature/rex" {
		t.Fatalf("unexpected prompt response: %+v err=%v", resp, err)
	}

	fwd, err := mgr.OpenForward(view.SessionID, blk.ID, 3000, false)
	if err != nil || fwd.LocalPort != 3000 {
		t.Fatalf("unexpected forward: %+v err=%v", fwd, err)
	}
	if err := mgr.CloseForward("3000"); err != nil {
		t.Fatalf("CloseForward failed: %v", err)
	}
}
