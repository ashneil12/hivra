package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type PermissionTier string

const (
	TierObserve       PermissionTier = "observe"
	TierWorkspaceCoop PermissionTier = "workspace-coop"
	TierFleetOperator PermissionTier = "fleet-operator"
)

func ParsePermissionTier(raw string) (PermissionTier, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "observe":
		return TierObserve, nil
	case "workspace-coop", "coop":
		return TierWorkspaceCoop, nil
	case "fleet-operator", "fleet":
		return TierFleetOperator, nil
	default:
		return "", fmt.Errorf("invalid permission tier %q (expected: observe, workspace-coop, or fleet-operator)", raw)
	}
}

func tierRank(tier PermissionTier) int {
	switch tier {
	case TierObserve:
		return 1
	case TierWorkspaceCoop:
		return 2
	case TierFleetOperator:
		return 3
	default:
		return 0
	}
}

// NarrowestTier returns the more restrictive of enforced and requested.
// An empty enforced tier allows requested; an empty requested tier keeps enforced.
func NarrowestTier(enforced, requested PermissionTier) PermissionTier {
	if enforced == "" {
		return requested
	}
	if requested == "" {
		return enforced
	}
	if tierRank(requested) < tierRank(enforced) {
		return requested
	}
	return enforced
}

func TierAllowsCategory(tier PermissionTier, category string) bool {
	switch category {
	case "read", "inspect", "events", "docs":
		return true
	case "session.write", "block.write", "cp.workspace", "forward.open", "ui.prompt":
		return tier == TierWorkspaceCoop || tier == TierFleetOperator
	case "fleet.operate":
		return tier == TierFleetOperator
	default:
		return false
	}
}

type AgentPolicy struct {
	Version       int            `json:"version"`
	Tier          PermissionTier `json:"tier"`
	SessionNaming bool           `json:"session_naming"`
	MCPEnabled    bool           `json:"mcp_enabled"`
	ApprovedAt    string         `json:"approved_at"`
	InstalledFor  []string       `json:"installed_for"`
}

type SetupOptions struct {
	HomeDir       string
	ProjectDir    string
	Agents        []string // empty = auto-detect
	Tier          PermissionTier
	SessionNaming bool
	EnableMCP     bool
	DryRun        bool
	Force         bool
}

type FileAction struct {
	Agent  string `json:"agent"`
	Kind   string `json:"kind"` // "skill", "hook", "mcp", "policy"
	Path   string `json:"path"`
	Status string `json:"status"` // "created", "updated", "unchanged", "would_create", "would_update", "skipped_existing"
	Note   string `json:"note,omitempty"`
}

type SetupReport struct {
	Tier    PermissionTier `json:"tier"`
	DryRun  bool           `json:"dry_run"`
	Actions []FileAction   `json:"actions"`
}

const skillMarker = "<!-- managed-by: hivra-agent-setup -->"

func ThinSkillMarkdown(tier PermissionTier, sessionNaming bool) string {
	namingRule := ""
	if sessionNaming {
		namingRule = "\n- Automatically give the current session a short task label with `hivra term rename-session <label>` when starting distinct work."
	}
	return fmt.Sprintf(`---
name: hivra
description: Operate the Hivra stack (durable terminal sessions, splits, status, previews, files, and authorized computers) using the installed hivra CLI.
---

%s
# Hivra Stack Operator Skill

You are connected to Hivra with permission tier: **%s**.

## Live Documentation (Never Rely on Stale Prompts)
Always pull the exact, version-matched guide and JSON Schemas directly from the installed `+"`hivra`"+` binary:
- `+"`hivra skill show`"+` — concise workflow recipes for terminals, splits, captures, previews, files, and fleet ops
- `+"`hivra api list`"+` — list every method on the live daemon
- `+"`hivra api describe <method>`"+` — exact JSON Schema and request examples

## Core Rules
- Inside a Hivra terminal, `+"`HIVRA_COMPUTER`"+`, `+"`HIVRA_SESSION`"+`, and `+"`HIVRA_BLOCK`"+` are already set. Use them by default.
- Target precedence: explicit label/ID always wins over your own block/session.
- Never guess on ambiguous targets (exit code 3 lists matches).
- Respect your granted permission tier (**%s**). Ask the user via `+"`hivra ui confirm`"+` or in chat before crossing computer boundaries, spending money/capacity, sharing public links, or running destructive actions.%s
`, skillMarker, tier, tier, namingRule)
}

func LiveSkillGuide(topic string) string {
	switch strings.ToLower(strings.TrimSpace(topic)) {
	case "terminal", "term":
		return `# Hivra Terminal Recipes (Rex-Class Sessions)
- Run tests in a split beside the user and block on exit code:
    hivra term run --split=below --ratio=30 --label tests --wait -- npm test
- Read a pane's screen & scrollback:
    hivra term capture -b tests --trim
- Type into an interactive pane (REPL / agent / psql) and press Enter:
    hivra term send -b psql '\dt' && hivra term send-key -b psql enter
- Stream live events (status changes, cwd, exits):
    hivra term events --json
- Close panes you created when finished:
    hivra term close -b tests
`
	case "status", "inbox":
		return `# Hivra Status (OSC 7501) & Needs Attention Inbox
- See every blocked, done, or failed task across sessions:
    hivra inbox --json
- Emit status from your own scripts:
    printf '\033]7501;state=working:app=mytool\033\\'
    printf '\033]7501;state=blocked:kind=permission:msg=%s\033\\' "$(printf 'Approve deploy?' | base64)"
    printf '\033]7501;state=done\033\\'
`
	case "preview", "forward", "files":
		return `# Hivra Previews, Port Forwards & Files
- Expose a running local port as a Hivra preview:
    hivra forward open 3000
- Copy files over the session transport without re-configuring scp:
    hivra cp ./local.env remote:/workspace/.env
`
	default:
		return `# Hivra Stack Live Guide (generated by installed hivra binary)

## 1. Terminal & Co-Piloting (works in any terminal via hivra attach or Hivra Web)
  hivra term ls                                      # list sessions & OSC 7501 statuses
  hivra term new work --cwd ~/repo                   # create durable session
  hivra term run --split=below --label tests --wait -- make test
  hivra term capture -b tests --trim                 # read screen + 64 MiB scrollback
  hivra term send -b codex 'fix api/sync'            # type text
  hivra term send-key -b codex enter                 # send named key (ctrl+c, esc, enter)
  hivra term events --json                           # NDJSON stream of all session/OSC events
  hivra attach [session]                             # attach any local terminal (Ghostty/iTerm/etc.)

## 2. Needs Attention Inbox & Non-Blocking User Prompts
  hivra inbox --json                                 # list blocked/done/error tasks
  hivra ui input --title "Branch name" --value "feat/"
  hivra ui pick --title "Select service" --items '[{"id":"api","title":"API"}]'
  hivra ui confirm --title "Deploy to Canary?"

## 3. Files, Previews & Custom Actions
  hivra cp <src> <dst>                               # copy via session transport
  hivra forward open <port>                          # open preview link
  hivra do <action> [key=value...]                   # run declarative action

## 4. Self-Describing API (always matches live server version)
  hivra api list
  hivra api describe <method>
  hivra api call <method> '{"key":"value"}'

Run 'hivra skill show terminal|status|preview' for focused recipes.
`
	}
}

func PolicyPath(homeDir string) string {
	return filepath.Join(homeDir, ".config", "hivra", "agent-policy.json")
}

func LoadPolicy(homeDir string) (AgentPolicy, error) {
	raw, err := os.ReadFile(PolicyPath(homeDir))
	if err != nil {
		return AgentPolicy{}, err
	}
	var p AgentPolicy
	if err := json.Unmarshal(raw, &p); err != nil {
		return AgentPolicy{}, err
	}
	return p, nil
}

func DetectInstalledAgents(homeDir string) []string {
	type probe struct {
		name string
		dirs []string
	}
	claudeDir := os.Getenv("CLAUDE_CONFIG_DIR")
	if claudeDir == "" {
		claudeDir = filepath.Join(homeDir, ".claude")
	}
	codexDir := os.Getenv("CODEX_HOME")
	if codexDir == "" {
		codexDir = filepath.Join(homeDir, ".codex")
	}

	probes := []probe{
		{name: "claude", dirs: []string{claudeDir}},
		{name: "codex", dirs: []string{codexDir}},
		{name: "gemini", dirs: []string{filepath.Join(homeDir, ".gemini")}},
		{name: "opencode", dirs: []string{filepath.Join(homeDir, ".config", "opencode")}},
		{name: "pi", dirs: []string{filepath.Join(homeDir, ".pi")}},
		{name: "hermes", dirs: []string{filepath.Join(homeDir, ".hermes")}},
	}
	var found []string
	for _, p := range probes {
		for _, d := range p.dirs {
			if st, err := os.Stat(d); err == nil && st.IsDir() {
				found = append(found, p.name)
				break
			}
		}
	}
	if len(found) == 0 {
		// Default shared ~/.agents target so any agent discovers the skill immediately
		found = []string{"agents"}
	}
	return found
}

func Setup(opts SetupOptions) (SetupReport, error) {
	if opts.HomeDir == "" {
		h, err := os.UserHomeDir()
		if err != nil {
			return SetupReport{}, err
		}
		opts.HomeDir = h
	}
	if opts.Tier == "" {
		return SetupReport{}, fmt.Errorf("explicit permission tier is required (--tier observe|workspace-coop|fleet-operator)")
	}
	if _, err := ParsePermissionTier(string(opts.Tier)); err != nil {
		return SetupReport{}, err
	}

	targets := opts.Agents
	if len(targets) == 0 {
		targets = DetectInstalledAgents(opts.HomeDir)
	}

	report := SetupReport{Tier: opts.Tier, DryRun: opts.DryRun}
	skillContent := ThinSkillMarkdown(opts.Tier, opts.SessionNaming)

	wroteSharedAgentsSkill := false
	for _, ag := range targets {
		ag = strings.ToLower(strings.TrimSpace(ag))
		switch ag {
		case "claude":
			claudeDir := os.Getenv("CLAUDE_CONFIG_DIR")
			if claudeDir == "" {
				claudeDir = filepath.Join(opts.HomeDir, ".claude")
			}
			skillPath := filepath.Join(claudeDir, "skills", "hivra", "SKILL.md")
			if opts.ProjectDir != "" {
				skillPath = filepath.Join(opts.ProjectDir, ".claude", "skills", "hivra", "SKILL.md")
			}
			report.Actions = append(report.Actions, writeManagedFile("claude", "skill", skillPath, skillContent, opts.DryRun, opts.Force))

			if opts.ProjectDir == "" {
				settingsPath := filepath.Join(claudeDir, "settings.json")
				report.Actions = append(report.Actions, mergeClaudeHooks(settingsPath, opts.DryRun))
				if opts.EnableMCP {
					mcpPath := filepath.Join(opts.HomeDir, ".claude.json")
					report.Actions = append(report.Actions, mergeClaudeMCP(mcpPath, opts.DryRun))
				}
			}

		case "codex":
			if !wroteSharedAgentsSkill {
				skillPath := filepath.Join(opts.HomeDir, ".agents", "skills", "hivra", "SKILL.md")
				if opts.ProjectDir != "" {
					skillPath = filepath.Join(opts.ProjectDir, ".agents", "skills", "hivra", "SKILL.md")
				}
				report.Actions = append(report.Actions, writeManagedFile("codex", "skill", skillPath, skillContent, opts.DryRun, opts.Force))
				wroteSharedAgentsSkill = true
			}
			if opts.ProjectDir == "" {
				codexDir := os.Getenv("CODEX_HOME")
				if codexDir == "" {
					codexDir = filepath.Join(opts.HomeDir, ".codex")
				}
				hooksPath := filepath.Join(codexDir, "hooks.json")
				act := mergeCodexHooks(hooksPath, opts.DryRun)
				act.Note = "Approve the hook inside Codex with /hooks"
				report.Actions = append(report.Actions, act)
			}

		case "gemini", "opencode", "pi", "hermes", "agents":
			if !wroteSharedAgentsSkill {
				skillPath := filepath.Join(opts.HomeDir, ".agents", "skills", "hivra", "SKILL.md")
				if opts.ProjectDir != "" {
					skillPath = filepath.Join(opts.ProjectDir, ".agents", "skills", "hivra", "SKILL.md")
				}
				report.Actions = append(report.Actions, writeManagedFile(ag, "skill", skillPath, skillContent, opts.DryRun, opts.Force))
				wroteSharedAgentsSkill = true
			}
		}
	}

	// Write explicit permission policy
	pol := AgentPolicy{
		Version:       1,
		Tier:          opts.Tier,
		SessionNaming: opts.SessionNaming,
		MCPEnabled:    opts.EnableMCP,
		ApprovedAt:    time.Now().UTC().Format(time.RFC3339),
		InstalledFor:  targets,
	}
	polBytes, _ := json.MarshalIndent(pol, "", "  ")
	polPath := PolicyPath(opts.HomeDir)
	report.Actions = append(report.Actions, writeManagedFile("hivra", "policy", polPath, string(polBytes)+"\n", opts.DryRun, true))
	return report, nil
}

func writeManagedFile(agent, kind, targetPath, content string, dryRun, force bool) FileAction {
	mode := os.FileMode(0o644)
	if kind == "policy" {
		mode = 0o600
	}
	existing, err := os.ReadFile(targetPath)
	if err == nil {
		if string(existing) == content {
			return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "unchanged"}
		}
		if kind == "skill" && !force && !strings.Contains(string(existing), skillMarker) {
			return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "skipped_existing", Note: "Pass --force to replace unmanaged skill"}
		}
		if dryRun {
			return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "would_update"}
		}
		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "error", Note: err.Error()}
		}
		if err := writeFileAtomic(targetPath, []byte(content), mode); err != nil {
			return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "error", Note: err.Error()}
		}
		return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "updated"}
	}
	if dryRun {
		return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "would_create"}
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "error", Note: err.Error()}
	}
	if err := writeFileAtomic(targetPath, []byte(content), mode); err != nil {
		return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "error", Note: err.Error()}
	}
	return FileAction{Agent: agent, Kind: kind, Path: targetPath, Status: "created"}
}

func mergeClaudeHooks(settingsPath string, dryRun bool) FileAction {
	root := map[string]any{}
	existed := false
	if raw, err := os.ReadFile(settingsPath); err == nil {
		existed = true
		if err := json.Unmarshal(raw, &root); err != nil || root == nil {
			note := "Refusing to overwrite non-object JSON"
			if err != nil {
				note = "Refusing to overwrite malformed JSON: " + err.Error()
			}
			return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "skipped_invalid_json", Note: note}
		}
	}
	hooks, _ := root["hooks"].(map[string]any)
	if hooks == nil {
		hooks = map[string]any{}
	}
	hivraHookCmd := "hivra agent context --compact"
	statusWorkCmd := "hivra hook osc7501 working --app claude"
	statusWaitCmd := "hivra hook osc7501 blocked --kind permission --app claude"
	statusDoneCmd := "hivra hook osc7501 done --app claude"

	changed := false
	changed = ensureHookCommand(hooks, "SessionStart", hivraHookCmd) || changed
	changed = ensureHookCommand(hooks, "PreToolUse", statusWorkCmd) || changed
	changed = ensureHookCommand(hooks, "PermissionRequest", statusWaitCmd) || changed
	changed = ensureHookCommand(hooks, "Stop", statusDoneCmd) || changed
	root["hooks"] = hooks

	if !changed && existed {
		return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "unchanged"}
	}
	if dryRun {
		st := "would_create"
		if existed {
			st = "would_update"
		}
		return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: st}
	}
	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
		return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "error", Note: err.Error()}
	}
	out, merr := json.MarshalIndent(root, "", "  ")
	if merr != nil {
		return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "error", Note: merr.Error()}
	}
	if err := writeFileAtomic(settingsPath, append(out, '\n'), 0o644); err != nil {
		return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "error", Note: err.Error()}
	}
	if existed {
		return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "updated"}
	}
	return FileAction{Agent: "claude", Kind: "hook", Path: settingsPath, Status: "created"}
}

func ensureHookCommand(hooks map[string]any, eventName, command string) bool {
	existing, _ := hooks[eventName].([]any)
	for _, item := range existing {
		m, _ := item.(map[string]any)
		inner, _ := m["hooks"].([]any)
		for _, h := range inner {
			hm, _ := h.(map[string]any)
			if hm["command"] == command {
				return false
			}
		}
	}
	entry := map[string]any{
		"hooks": []any{
			map[string]any{"type": "command", "command": command},
		},
	}
	hooks[eventName] = append(existing, entry)
	return true
}

func mergeCodexHooks(hooksPath string, dryRun bool) FileAction {
	root := map[string]any{}
	existed := false
	if raw, err := os.ReadFile(hooksPath); err == nil {
		existed = true
		if err := json.Unmarshal(raw, &root); err != nil || root == nil {
			note := "Refusing to overwrite non-object JSON"
			if err != nil {
				note = "Refusing to overwrite malformed JSON: " + err.Error()
			}
			return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "skipped_invalid_json", Note: note}
		}
	}
	hooks, _ := root["hooks"].(map[string]any)
	if hooks == nil {
		hooks = map[string]any{}
	}
	changed := ensureHookCommand(hooks, "SessionStart", "hivra agent context --compact")
	root["hooks"] = hooks
	if !changed && existed {
		return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "unchanged"}
	}
	if dryRun {
		st := "would_create"
		if existed {
			st = "would_update"
		}
		return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: st}
	}
	if err := os.MkdirAll(filepath.Dir(hooksPath), 0o755); err != nil {
		return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "error", Note: err.Error()}
	}
	out, merr := json.MarshalIndent(root, "", "  ")
	if merr != nil {
		return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "error", Note: merr.Error()}
	}
	if err := writeFileAtomic(hooksPath, append(out, '\n'), 0o644); err != nil {
		return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "error", Note: err.Error()}
	}
	if existed {
		return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "updated"}
	}
	return FileAction{Agent: "codex", Kind: "hook", Path: hooksPath, Status: "created"}
}

func mergeClaudeMCP(claudeJSONPath string, dryRun bool) FileAction {
	root := map[string]any{}
	existed := false
	if raw, err := os.ReadFile(claudeJSONPath); err == nil {
		existed = true
		if err := json.Unmarshal(raw, &root); err != nil || root == nil {
			note := "Refusing to overwrite non-object JSON"
			if err != nil {
				note = "Refusing to overwrite malformed JSON: " + err.Error()
			}
			return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: "skipped_invalid_json", Note: note}
		}
	}
	servers, _ := root["mcpServers"].(map[string]any)
	if servers == nil {
		servers = map[string]any{}
	}
	if _, already := servers["hivra-stack"]; already {
		return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: "unchanged"}
	}
	servers["hivra-stack"] = map[string]any{
		"command": "hivra",
		"args":    []string{"mcp", "serve"},
	}
	root["mcpServers"] = servers
	if dryRun {
		st := "would_create"
		if existed {
			st = "would_update"
		}
		return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: st}
	}
	out, merr := json.MarshalIndent(root, "", "  ")
	if merr != nil {
		return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: "error", Note: merr.Error()}
	}
	if err := writeFileAtomic(claudeJSONPath, append(out, '\n'), 0o600); err != nil {
		return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: "error", Note: err.Error()}
	}
	if existed {
		return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: "updated"}
	}
	return FileAction{Agent: "claude", Kind: "mcp", Path: claudeJSONPath, Status: "created"}
}

func writeFileAtomic(targetPath string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(targetPath)
	tmp, err := os.CreateTemp(dir, ".hivra-tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, targetPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// CompactContext generates the zero-token session-start context injected by agent hooks.
func CompactContext(homeDir string, inboxCount int, sessionCount int) string {
	tier := TierObserve
	if pol, err := LoadPolicy(homeDir); err == nil && pol.Tier != "" {
		tier = pol.Tier
	}
	comp := os.Getenv("HIVRA_COMPUTER")
	if comp == "" {
		host, _ := os.Hostname()
		comp = "computer:" + host
	}
	sess := os.Getenv("HIVRA_SESSION")
	blk := os.Getenv("HIVRA_BLOCK")

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("[hivra] computer=%s tier=%s sessions=%d inbox_attention=%d", comp, tier, sessionCount, inboxCount))
	if sess != "" {
		sb.WriteString(" session=" + sess)
	}
	if blk != "" {
		sb.WriteString(" block=" + blk)
	}
	sb.WriteString("\n[hivra] Live docs: `hivra skill show` | Self-describing API: `hivra api list` & `hivra api describe <method>`")
	return sb.String()
}
