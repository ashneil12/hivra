package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAgentSetupPreservesExistingHooksAndEnforcesTier(t *testing.T) {
	home := t.TempDir()
	claudeDir := filepath.Join(home, ".claude")
	codexDir := filepath.Join(home, ".codex")
	_ = os.MkdirAll(claudeDir, 0o755)
	_ = os.MkdirAll(codexDir, 0o755)

	// Pre-populate user's existing Claude settings to prove non-destructive merge
	existing := `{"theme":"dark","hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo custom"}]}]}}`
	_ = os.WriteFile(filepath.Join(claudeDir, "settings.json"), []byte(existing), 0o644)

	// Refuses setup without explicit permission tier (T6)
	if _, err := Setup(SetupOptions{HomeDir: home}); err == nil {
		t.Fatal("expected Setup without explicit tier to fail")
	}

	// Dry run creates nothing
	dryRep, err := Setup(SetupOptions{HomeDir: home, Tier: TierWorkspaceCoop, DryRun: true, EnableMCP: true})
	if err != nil {
		t.Fatalf("dry run failed: %v", err)
	}
	if len(dryRep.Actions) == 0 {
		t.Fatal("expected dry run actions")
	}
	if _, err := os.Stat(PolicyPath(home)); !os.IsNotExist(err) {
		t.Fatal("dry run must not write policy file")
	}

	// Real setup installs thin skill, hooks, MCP (hivra-stack), and policy
	rep, err := Setup(SetupOptions{
		HomeDir:       home,
		Tier:          TierWorkspaceCoop,
		SessionNaming: true,
		EnableMCP:     true,
	})
	if err != nil {
		t.Fatalf("setup failed: %v", err)
	}
	if rep.Tier != TierWorkspaceCoop {
		t.Fatalf("unexpected tier: %v", rep.Tier)
	}

	// Verify existing user hook and theme preserved
	rawSettings, err := os.ReadFile(filepath.Join(claudeDir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(rawSettings, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed["theme"] != "dark" {
		t.Fatalf("existing user setting lost: %v", parsed)
	}
	if !strings.Contains(string(rawSettings), "echo custom") || !strings.Contains(string(rawSettings), "hivra agent context --compact") {
		t.Fatalf("expected both custom and hivra hooks present: %s", string(rawSettings))
	}

	// Verify MCP registered as hivra-stack (not colliding with hivra skill/CLI)
	rawMCP, err := os.ReadFile(filepath.Join(home, ".claude.json"))
	if err != nil || !strings.Contains(string(rawMCP), `"hivra-stack"`) {
		t.Fatalf("expected hivra-stack MCP entry: err=%v body=%s", err, string(rawMCP))
	}

	// Second run is idempotent (all unchanged)
	rep2, err := Setup(SetupOptions{
		HomeDir:       home,
		Tier:          TierWorkspaceCoop,
		SessionNaming: true,
		EnableMCP:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range rep2.Actions {
		if a.Kind != "policy" && a.Status != "unchanged" {
			t.Fatalf("expected idempotent unchanged for %+v", a)
		}
	}

	// Permission tier enforcement check
	if TierAllowsCategory(TierObserve, "block.write") {
		t.Fatal("observe tier must not allow block.write")
	}
	if !TierAllowsCategory(TierWorkspaceCoop, "block.write") || TierAllowsCategory(TierWorkspaceCoop, "fleet.operate") {
		t.Fatal("workspace-coop tier mismatch")
	}
	if !TierAllowsCategory(TierFleetOperator, "fleet.operate") {
		t.Fatal("fleet-operator must allow fleet.operate")
	}
}

func TestMergeHooksRejectsNullJSONWithoutPanic(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(p, []byte("null\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	act := mergeClaudeHooks(p, false)
	if act.Status != "skipped_invalid_json" {
		t.Fatalf("expected skipped_invalid_json for null JSON, got %+v", act)
	}
	act2 := mergeCodexHooks(p, false)
	if act2.Status != "skipped_invalid_json" {
		t.Fatalf("expected skipped_invalid_json for codex null JSON, got %+v", act2)
	}
	act3 := mergeClaudeMCP(p, false)
	if act3.Status != "skipped_invalid_json" {
		t.Fatalf("expected skipped_invalid_json for claude mcp null JSON, got %+v", act3)
	}
}
