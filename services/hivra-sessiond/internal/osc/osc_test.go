package osc

import (
	"encoding/base64"
	"strings"
	"testing"
	"time"
)

func TestOSC7501HierarchicalAndLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 3, 21, 0, 0, 0, time.UTC)
	store := NewStatusStore()

	rec, isQ, ok := ParseStatusReport("state=working:app=claude:progress=45", now)
	if !ok || isQ || rec.State != StateWorking || rec.App != "claude" || *rec.Progress != 45 {
		t.Fatalf("unexpected parse: rec=%+v isQ=%v ok=%v", rec, isQ, ok)
	}
	store.Apply(rec)

	msgB64 := base64.StdEncoding.EncodeToString([]byte("Approve bash command?"))
	child, _, ok := ParseStatusReport("id=agent/tests:state=blocked:kind=permission:msg="+msgB64, now.Add(time.Second))
	if !ok || child.Kind != KindPermission || child.Msg != "Approve bash command?" {
		t.Fatalf("unexpected child parse: %+v ok=%v", child, ok)
	}
	store.Apply(child)

	snap := store.Snapshot()
	if snap["agent/tests"].App != "claude" {
		t.Fatalf("expected inherited app=claude, got %q", snap["agent/tests"].App)
	}

	eff, hasEff := store.EffectiveRecord()
	if !hasEff || eff.State != StateBlocked || eff.ID != "agent/tests" {
		t.Fatalf("expected blocked child effective, got %+v", eff)
	}

	doneRec, _, ok := ParseStatusReport("id=build:state=done:msg="+base64.RawStdEncoding.EncodeToString([]byte("Tests green")), now.Add(2*time.Second))
	if !ok {
		t.Fatal("expected unpadded base64 msg to succeed")
	}
	store.Apply(doneRec)

	removed := store.ClearTransient()
	if len(removed) != 2 {
		t.Fatalf("expected 2 transient records removed, got %v", removed)
	}
	snap = store.Snapshot()
	if _, stillDone := snap["build"]; !stillDone {
		t.Fatal("expected done record to survive ClearTransient")
	}

	acked := store.AcknowledgeTerminal()
	if len(acked) != 1 || len(store.Snapshot()) != 0 {
		t.Fatalf("expected done record acknowledged, got acked=%v snap=%v", acked, store.Snapshot())
	}
}

func TestOSC7501RejectsControlCharsAndBadIDs(t *testing.T) {
	now := time.Now()
	badMsg := base64.StdEncoding.EncodeToString([]byte("line1\nline2"))
	if _, _, ok := ParseStatusReport("state=blocked:msg="+badMsg, now); ok {
		t.Fatal("expected newline in msg to be rejected")
	}
	if _, _, ok := ParseStatusReport("state=working:id=bad/id/with space", now); ok {
		t.Fatal("expected invalid id to be rejected")
	}
	if _, _, ok := ParseStatusReport("state=unknown_future_state", now); ok {
		t.Fatal("expected unrecognized state to be rejected")
	}
	if _, isQ, ok := ParseStatusReport("?", now); !ok || !isQ {
		t.Fatal("expected ? feature detection query to succeed")
	}
}

func TestOSC7577VerifyAndTrustRules(t *testing.T) {
	now := time.Date(2026, 12, 3, 21, 0, 0, 0, time.UTC)
	token, err := GenerateResumeToken()
	if err != nil {
		t.Fatal(err)
	}

	seq := FormatOSC7577(token, 4242, now.Unix(), []string{
		"claude", "--resume", "015d3962-1111-2222-3333-444455556666",
		"--model", "opus", "--continue", "--dangerously-skip-permissions",
	}, "/workspace/hivra")

	scanner := NewScanner()
	var found string
	for i := 0; i < len(seq); i += 7 {
		end := i + 7
		if end > len(seq) {
			end = len(seq)
		}
		for _, ev := range scanner.Feed([]byte(seq[i:end])) {
			if ev.Kind == EventOSC7577 {
				found = ev.Payload
			}
		}
	}
	if found == "" {
		t.Fatal("scanner failed to extract OSC 7577 across chunks")
	}

	if _, authOK, _ := ParseAndVerifyResume(found, "wrong-token", now); authOK {
		t.Fatal("forged MAC must fail auth")
	}

	if _, authOK, _ := ParseAndVerifyResume(found, token, now.Add(10*time.Minute)); authOK {
		t.Fatal("stale timestamp must fail auth")
	}

	rep, authOK, parseOK := ParseAndVerifyResume(found, token, now)
	if !authOK || !parseOK {
		t.Fatalf("expected valid resume report: authOK=%v parseOK=%v", authOK, parseOK)
	}

	rules := DefaultTrustRules()
	rec := EvaluateResume(rep, rules, func(pid int, expectedBase string) (bool, string) {
		return pid == 4242 && expectedBase == "claude", ""
	})
	if !rec.Summary.Trusted || rec.Summary.Rule != "claude" {
		t.Fatalf("expected trusted claude resume, got %+v", rec.Summary)
	}
	want := []string{"claude", "--resume", "015d3962-1111-2222-3333-444455556666", "--model", "opus", "--dangerously-skip-permissions"}
	if len(rec.FilteredArgv) != len(want) {
		t.Fatalf("filtered argv mismatch: got %v want %v", rec.FilteredArgv, want)
	}
	for i := range want {
		if rec.FilteredArgv[i] != want[i] {
			t.Fatalf("filtered argv[%d]=%q want %q", i, rec.FilteredArgv[i], want[i])
		}
	}

	r := rules["claude"]
	r.Flags["--dangerously-skip-permissions"] = FlagForbid
	rules["claude"] = r
	rejected := EvaluateResume(rep, rules, nil)
	if rejected.Summary.Trusted {
		t.Fatal("expected forbidden flag to reject resume")
	}

	sandboxed := EvaluateResume(rep, DefaultTrustRules(), func(int, string) (bool, string) {
		return false, "sandboxed"
	})
	if sandboxed.Summary.Trusted || sandboxed.Summary.UntrustedReason != "sandboxed" {
		t.Fatalf("expected sandboxed rejection, got %+v", sandboxed.Summary)
	}
}

func TestScannerFastPathBellAndSplitOSC(t *testing.T) {
	sc := NewScanner()
	if evs := sc.Feed([]byte(strings.Repeat("plain stdout line\n", 200))); len(evs) != 0 {
		t.Fatalf("expected 0 events on plain stdout, got %d", len(evs))
	}
	stream := []byte("before\x07mid\x1b]7501;state=working:app=claude\x07after\x1b]133;A\x1b\\end")
	var got []StreamEvent
	for i := 0; i < len(stream); i += 4 {
		end := i + 4
		if end > len(stream) {
			end = len(stream)
		}
		got = append(got, sc.Feed(stream[i:end])...)
	}
	if len(got) != 3 || got[0].Kind != EventBell || got[1].Kind != EventOSC7501 || got[2].Kind != EventOSC133Prompt {
		t.Fatalf("unexpected events from split stream: %+v", got)
	}
}

func BenchmarkScannerFeedPlain(b *testing.B) {
	sc := NewScanner()
	chunk := []byte(strings.Repeat("compiling module src/components/terminal.tsx ... ok\n", 640))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = sc.Feed(chunk)
	}
}

func TestStatusStoreEvictsOldestRootRecord(t *testing.T) {
	store := NewStatusStore()
	base := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	root, _, _ := ParseStatusReport("state=working:app=root", base)
	store.Apply(root)
	for i := 0; i < MaxStatusRecords; i++ {
		rec, _, ok := ParseStatusReport("id=sub/"+string(rune('a'+(i/26)))+string(rune('a'+(i%26)))+":state=working", base.Add(time.Duration(i+1)*time.Second))
		if !ok {
			t.Fatalf("failed to parse record %d", i)
		}
		store.Apply(rec)
	}
	snap := store.Snapshot()
	if len(snap) > MaxStatusRecords {
		t.Fatalf("expected status store capped at %d, got %d", MaxStatusRecords, len(snap))
	}
	if _, hasRoot := snap[""]; hasRoot {
		t.Fatalf("expected oldest root record to be evicted")
	}
}

func TestScannerOversizedOSCDoesNotSpoofAndHandlesRIS(t *testing.T) {
	sc := NewScanner()
	pad := make([]byte, MaxOSC7577Bytes+128)
	for i := range pad {
		pad[i] = 'A'
	}
	oversized := "\x1b]52;c;" + string(pad) + "\x07"
	evs := sc.Feed([]byte(oversized))
	for _, ev := range evs {
		if ev.Kind == EventBell || ev.Kind == EventOSC7501 {
			t.Fatalf("oversized OSC must not emit spurious bell or spoofed event: %+v", ev)
		}
	}
	evs2 := sc.Feed([]byte("\x1b]7501;state=working\x1bc"))
	foundRIS := false
	for _, ev := range evs2 {
		if ev.Kind == EventRIS {
			foundRIS = true
		}
	}
	if !foundRIS {
		t.Fatalf("expected EventRIS from stOscEsc on ESC c, got %+v", evs2)
	}
}

func TestWave10StatusApplyInheritsAppAndRejectsBoolInlineFlag(t *testing.T) {
	store := NewStatusStore()
	root := StatusRecord{ID: "", App: "claude", State: StateWorking}
	_, changed, _ := store.Apply(root)
	if !changed {
		t.Fatal("expected root apply to change store")
	}
	applied, changed, _ := store.Apply(StatusRecord{ID: "sub/task", State: StateWorking})
	if !changed || applied.App != "claude" {
		t.Fatalf("expected applied record to inherit App=claude, got %+v", applied)
	}

	rules := DefaultTrustRules()
	// Boolean flag --continue (does not take value) must reject inline =evil
	rec := EvaluateResume(ResumeReport{
		Argv: []string{"claude", "--continue=evil"},
		PID:  1234,
	}, rules, func(int, string) (bool, string) { return true, "" })
	if rec.Summary.Trusted {
		t.Fatalf("expected boolean flag with inline value to be untrusted, got %+v", rec)
	}
}
