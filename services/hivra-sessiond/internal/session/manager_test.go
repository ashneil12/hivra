package session

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/osc"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/pty"
)

func TestSessionLifecycleStatusInboxAndRestore(t *testing.T) {
	tmp := t.TempDir()
	stateFile := filepath.Join(tmp, "state.json")
	mgr := NewManager(ManagerConfig{
		ComputerID: "computer:test-box",
		StatePath:  stateFile,
	})
	defer mgr.Close()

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

func TestCloseBlockPreservesActiveWindowOnSplit(t *testing.T) {
	mgr := NewManager(ManagerConfig{ComputerID: "computer:split-test"})
	defer mgr.Close()
	view1, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "work",
		Command: []string{"/bin/sh", "-c", "sleep 5"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	view2, blk2a, err := mgr.RunOrSplitBlock(SpawnOptions{
		SessionTarget: view1.SessionID,
		WindowLabel:   "win2",
		Command:       []string{"/bin/sh", "-c", "sleep 5"},
		Shell:         "none",
		Focus:         true,
	})
	if err != nil {
		t.Fatalf("RunOrSplitBlock new window failed: %v", err)
	}
	win2ID := view2.ActiveWindowID
	_, blk2b, err := mgr.RunOrSplitBlock(SpawnOptions{
		SessionTarget: view1.SessionID,
		AnchorBlock:   blk2a.ID,
		SplitDir:      "right",
		Command:       []string{"/bin/sh", "-c", "sleep 5"},
		Shell:         "none",
		Focus:         true,
	})
	if err != nil {
		t.Fatalf("RunOrSplitBlock split failed: %v", err)
	}

	if err := mgr.CloseBlock(view1.SessionID, blk2b.ID); err != nil {
		t.Fatalf("CloseBlock failed: %v", err)
	}
	sessions := mgr.ListSessions()
	if len(sessions) != 1 {
		t.Fatalf("expected 1 session, got %d", len(sessions))
	}
	if sessions[0].ActiveWindowID != win2ID {
		t.Fatalf("closing split pane in window 2 switched active window to %s, want %s", sessions[0].ActiveWindowID, win2ID)
	}
	_ = mgr.CloseBlock(view1.SessionID, blk2a.ID)
}

func TestConcurrentMutationsAndSinglePassRunAction(t *testing.T) {
	mgr := NewManager(ManagerConfig{
		ComputerID: "computer:race-test",
		Actions: map[string]CustomAction{
			"echo": {
				Name:    "echo",
				Title:   "Echo",
				Args:    map[string]string{"a": "string", "b": "string"},
				Command: []string{"/usr/bin/printf", "%s:%s", "{{a}}", "{{b}}"},
			},
		},
	})
	defer mgr.Close()
	view, blk, err := mgr.CreateSession(SpawnOptions{
		Label:   "race",
		Command: []string{"/bin/sh", "-c", "sleep 5"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	defer func() { _ = mgr.CloseBlock(view.SessionID, blk.ID) }()

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = mgr.RenameSession(view.SessionID, "race-renamed")
			_, _ = mgr.RenameBlock(view.SessionID, blk.ID, "blk-renamed")
			_, _ = mgr.ZoomBlock(view.SessionID, blk.ID)
			_, _ = mgr.ResizeBlock(view.SessionID, blk.ID, 60)
		}()
	}
	wg.Wait()

	for i := 0; i < 20; i++ {
		out, err := mgr.RunAction("echo", map[string]string{"a": "{{b}}", "b": "SECRET"})
		if err != nil {
			t.Fatalf("RunAction failed: %v", err)
		}
		if out != "{{b}}:SECRET" {
			t.Fatalf("expected single-pass output {{b}}:SECRET, got %q", out)
		}
	}
}

func TestManagerDebouncedPersistAndFlush(t *testing.T) {
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "state.json")
	mgr := NewManager(ManagerConfig{StatePath: stateFile})
	defer mgr.Close()

	view, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "burst-a",
		Command: []string{"/bin/sh", "-c", "sleep 0.1"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	_, _ = mgr.RenameSession(view.SessionID, "burst-renamed")
	mgr.FlushState()

	raw, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatalf("expected flushed state file at %s: %v", stateFile, err)
	}
	if !strings.Contains(string(raw), "burst-renamed") {
		t.Fatalf("expected flushed state to contain burst-renamed, got %s", string(raw))
	}
}

func TestManagerClearDoneInboxPreservesBlockedAndWorking(t *testing.T) {
	mgr := NewManager(ManagerConfig{ComputerID: "computer:clear-done"})
	defer mgr.Close()
	subID, ch := mgr.SubscribeEvents()
	defer mgr.UnsubscribeEvents(subID)

	doneMsg := base64.StdEncoding.EncodeToString([]byte("tests passed"))
	errMsg := base64.StdEncoding.EncodeToString([]byte("lint failed"))
	blockedMsg := base64.StdEncoding.EncodeToString([]byte("approve deploy"))

	_, blkDone, err := mgr.CreateSession(SpawnOptions{
		Label:   "done-sess",
		Command: []string{"/bin/sh", "-c", "printf '\\033]7501;state=done:app=vitest:msg=" + doneMsg + "\\033\\\\'"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession done failed: %v", err)
	}
	_, _ = blkDone.Wait()

	_, blkErr, err := mgr.CreateSession(SpawnOptions{
		Label:   "err-sess",
		Command: []string{"/bin/sh", "-c", "printf '\\033]7501;state=error:app=eslint:msg=" + errMsg + "\\033\\\\'"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession err failed: %v", err)
	}
	_, _ = blkErr.Wait()

	_, blkBlocked, err := mgr.CreateSession(SpawnOptions{
		Label:   "blocked-sess",
		Command: []string{"/bin/sh", "-c", "printf '\\033]7501;state=blocked:kind=permission:app=claude:msg=" + blockedMsg + "\\033\\\\'; sleep 2"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession blocked failed: %v", err)
	}
	defer func() { _ = mgr.CloseBlock("", blkBlocked.ID) }()

	deadline := time.Now().Add(2 * time.Second)
	for len(mgr.Inbox()) < 3 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if got := len(mgr.Inbox()); got != 3 {
		t.Fatalf("expected 3 inbox items before clear, got %d", got)
	}

	cleared, blocks := mgr.ClearDoneInbox()
	if cleared != 2 || len(blocks) != 2 {
		t.Fatalf("expected 2 cleared items across 2 blocks, got cleared=%d blocks=%v", cleared, blocks)
	}

	remaining := mgr.Inbox()
	if len(remaining) != 1 || remaining[0].Record.State != osc.StateBlocked || remaining[0].BlockID != blkBlocked.ID {
		t.Fatalf("expected only blocked item to remain, got %+v", remaining)
	}

	sawRemoved := false
	drainDeadline := time.After(300 * time.Millisecond)
	for !sawRemoved {
		select {
		case ev := <-ch:
			if ev.Type == "terminal.program_status_removed" {
				sawRemoved = true
			}
		case <-drainDeadline:
			t.Fatalf("expected terminal.program_status_removed event after ClearDoneInbox")
		}
	}
}

func TestManagerGetSessionViewDirectLookup(t *testing.T) {
	mgr := NewManager(ManagerConfig{ComputerID: "computer:view-direct"})
	defer mgr.Close()
	v1, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "backend",
		Command: []string{"/bin/sh", "-c", "sleep 0.1"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	gotByID, err := mgr.GetSessionView(v1.SessionID)
	if err != nil || gotByID.SessionID != v1.SessionID || gotByID.Label != "backend" {
		t.Fatalf("GetSessionView by ID failed: view=%+v err=%v", gotByID, err)
	}
	gotByLabel, err := mgr.GetSessionView("backend")
	if err != nil || gotByLabel.SessionID != v1.SessionID {
		t.Fatalf("GetSessionView by label failed: view=%+v err=%v", gotByLabel, err)
	}
	if _, err := mgr.GetSessionView("does-not-exist"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing session, got %v", err)
	}
}

func TestSpawnBlockShellAllowlistEnvGuardAndActionSafety(t *testing.T) {
	mgr := NewManager(ManagerConfig{ComputerID: "computer:sec-test"})
	defer mgr.Close()

	if _, _, err := mgr.CreateSession(SpawnOptions{Label: "bad-shell", Shell: "/tmp/not-a-shell"}); err == nil {
		t.Fatal("expected unsupported shell to be rejected")
	}
	if _, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "bad-env",
		Command: []string{"/bin/echo", "ok"},
		Shell:   "none",
		Env:     []string{"LD_PRELOAD=/tmp/evil.so"},
	}); err == nil {
		t.Fatal("expected LD_PRELOAD override to be rejected")
	}
	if _, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "bad-nul",
		Command: []string{"/bin/echo", "a\x00b"},
		Shell:   "none",
	}); err == nil {
		t.Fatal("expected NUL byte in command args to be rejected")
	}

	if err := mgr.RegisterAction(CustomAction{
		Name:    "unsafe_shell",
		Title:   "Unsafe Shell Action",
		Args:    map[string]string{"msg": "string"},
		Command: []string{"/bin/sh", "-c", "echo {{msg}}"},
	}); err == nil {
		t.Fatal("expected shell interpreter action with templated args to be rejected")
	}

	if err := mgr.RegisterAction(CustomAction{
		Name:    "safe_echo",
		Title:   "Safe Echo",
		Args:    map[string]string{"msg": "string"},
		Command: []string{"/bin/echo", "{{msg}}"},
	}); err != nil {
		t.Fatalf("expected non-shell action registration to succeed: %v", err)
	}
	out, err := mgr.RunAction("safe_echo", map[string]string{"msg": "hello; id"})
	if err != nil {
		t.Fatalf("RunAction safe_echo failed: %v", err)
	}
	if strings.TrimSpace(out) != "hello; id" {
		t.Fatalf("expected literal unexpanded arg output, got %q", out)
	}
	if _, err := mgr.RunAction("safe_echo", map[string]string{"msg": "bad\x00arg"}); err == nil {
		t.Fatal("expected NUL byte in action arg to be rejected")
	}

	if _, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "bad-leading-dash",
		Command: []string{"-c", "id"},
		Shell:   "none",
	}); err == nil {
		t.Fatal("expected leading-dash command executable to be rejected")
	}

	if _, _, err := mgr.CreateSession(SpawnOptions{
		Label:   "missing-bin",
		Command: []string{"hivra-nonexistent-binary-test-12345"},
		Shell:   "none",
	}); err == nil {
		t.Fatal("expected missing bare command executable to fail synchronously")
	}

	_, blk, err := mgr.CreateSession(SpawnOptions{
		Label:   "literal-args-none-shell",
		Command: []string{"/bin/echo", "hello; id"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession with shell=none failed: %v", err)
	}
	code, err := blk.Wait()
	if err != nil || code != 0 {
		t.Fatalf("expected exit 0, got code=%d err=%v", code, err)
	}
	screen := blk.Capture(pty.CaptureOptions{Format: "text", Trim: true})
	if !strings.Contains(screen, "hello; id") || strings.Contains(screen, "uid=") {
		t.Fatalf("expected literal unexpanded output for shell=none, got %q", screen)
	}
}

func TestWave10RunActionSanitizesEnvAndOptionalArgsAndLiveSessionCount(t *testing.T) {
	mgr := NewManager(ManagerConfig{ComputerID: "test"})
	t.Setenv("HIVRA_SESSIOND_TOKEN", "super-secret-sessiond-token")
	err := mgr.RegisterAction(CustomAction{
		Name:    "echo_test",
		Title:   "Echo Test",
		Args:    map[string]string{"opt": "string?"},
		Command: []string{"/usr/bin/env"},
	})
	if err != nil {
		t.Fatalf("RegisterAction: %v", err)
	}
	out, err := mgr.RunAction("echo_test", map[string]string{})
	if err != nil {
		t.Fatalf("RunAction env: %v", err)
	}
	if strings.Contains(out, "super-secret-sessiond-token") {
		t.Fatal("RunAction leaked HIVRA_SESSIOND_TOKEN into child env")
	}

	err = mgr.RegisterAction(CustomAction{
		Name:    "opt_arg",
		Title:   "Opt Arg",
		Args:    map[string]string{"opt": "string?"},
		Command: []string{"/bin/echo", "prefix:{{opt}}:suffix"},
	})
	if err != nil {
		t.Fatalf("RegisterAction opt_arg: %v", err)
	}
	out2, err := mgr.RunAction("opt_arg", map[string]string{})
	if err != nil {
		t.Fatalf("RunAction opt_arg: %v", err)
	}
	if strings.TrimSpace(out2) != "prefix::suffix" {
		t.Fatalf("expected omitted optional arg to expand to empty string, got %q", out2)
	}

	// LiveSessionCount drops to 0 after process exits
	_, blk, err := mgr.CreateSession(SpawnOptions{
		Label:   "short",
		Command: []string{"/bin/sh", "-c", "true"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	_, _ = blk.Wait()
	if got := mgr.LiveSessionCount(); got != 0 {
		t.Fatalf("expected LiveSessionCount=0 after child exit, got %d", got)
	}
}

func TestManagerCloseCancelsPersistTimerAndPreventsLateFlush(t *testing.T) {
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "nested", "state.json")
	mgr := NewManager(ManagerConfig{
		ComputerID: "computer:close-test",
		StatePath:  stateFile,
	})

	_, blk, err := mgr.CreateSession(SpawnOptions{
		Label:   "long-lived",
		Command: []string{"/bin/sh", "-c", "sleep 30"},
		Shell:   "none",
	})
	if err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	mgr.Close()
	mgr.FlushState()

	// Wait longer than the 100ms persist debounce to ensure no timer fires after Close.
	time.Sleep(150 * time.Millisecond)

	if _, err := os.Stat(stateFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected no state file after Close, got err=%v", err)
	}
	if _, err := blk.Wait(); err != nil {
		t.Fatalf("expected closed block Wait to complete, got %v", err)
	}
}

func TestCloseForwardRequiresIDForSharedPortNumber(t *testing.T) {
	mgr := NewManager(ManagerConfig{})
	defer mgr.Close()
	first, err := mgr.OpenForward("first", "", 3000, false)
	if err != nil {
		t.Fatal(err)
	}
	second, err := mgr.OpenForward("second", "", 3000, false)
	if err != nil {
		t.Fatal(err)
	}
	var ambiguous *AmbiguousError
	if err := mgr.CloseForward("3000"); !errors.As(err, &ambiguous) {
		t.Fatalf("closing an ambiguous port returned %v", err)
	}
	if len(ambiguous.Matches) != 2 || len(mgr.ListForwards()) != 2 {
		t.Fatal("ambiguous close must identify and preserve both forwards")
	}
	if err := mgr.CloseForward(first.ForwardID); err != nil {
		t.Fatal(err)
	}
	remaining := mgr.ListForwards()
	if len(remaining) != 1 || remaining[0].ForwardID != second.ForwardID {
		t.Fatalf("unexpected forwards after closing by id: %v", remaining)
	}
	if err := mgr.CloseForward("3000"); err != nil {
		t.Fatal(err)
	}
}
