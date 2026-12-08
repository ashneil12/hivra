package osc

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxOSC7577Bytes     = 16384
	MaxResumeSkewSec    = 300
)

type ResumeReport struct {
	PID        int
	Time       int64
	Argv       []string
	Cwd        string
	Clear      bool
	Need       []string
	ReportedAt time.Time
}

// ResumeSummary is safe to broadcast in events: raw Argv is intentionally omitted.
type ResumeSummary struct {
	OwnerPID        int    `json:"owner_pid"`
	Program         string `json:"program"`
	Cwd             string `json:"cwd,omitempty"`
	ReportedAt      string `json:"reported_at"`
	Trusted         bool   `json:"trusted"`
	Rule            string `json:"rule,omitempty"`
	UntrustedReason string `json:"untrusted_reason,omitempty"`
}

type ResumeRecord struct {
	Summary      ResumeSummary
	FilteredArgv []string // Never broadcast in events; only used on restore or privileged read.
}

type FlagAction string

const (
	FlagKeep   FlagAction = "keep"
	FlagDrop   FlagAction = "drop"
	FlagForbid FlagAction = "forbid"
)

type ResumeTrustRule struct {
	Name          string
	Enabled       bool
	ProgramNames  []string            // Allowed base names (e.g. "claude")
	RequiredArgs  []string            // Prefix tokens after argv[0] before session id, e.g. ["--resume"]
	SessionIDArg  bool                // Expects one non-flag session id token after RequiredArgs
	AllowedDirs   []string            // Optional directory prefixes
	Flags         map[string]FlagAction // Known flag behaviors; unlisted flags fail closed
	FlagsWithVal  map[string]bool     // Flags that consume a following argument token
}

var (
	resumeKeyRe = regexp.MustCompile(`^[a-z]+$`)
	resumeValRe = regexp.MustCompile(`^[A-Za-z0-9_.,+/=-]*$`)
	macHexRe    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	supportedResumeKeys = map[string]bool{
		"pid": true, "time": true, "mac": true,
		"argv": true, "cwd": true, "clear": true, "need": true,
	}
)

func GenerateResumeToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func ComputeResumeMAC(token string, bodyWithoutMAC string) string {
	h := hmac.New(sha256.New, []byte(token))
	h.Write([]byte(bodyWithoutMAC))
	return hex.EncodeToString(h.Sum(nil))
}

func FormatOSC7577(token string, pid int, ts int64, argv []string, cwd string) string {
	b64Args := make([]string, len(argv))
	for i, a := range argv {
		b64Args[i] = base64.StdEncoding.EncodeToString([]byte(a))
	}
	parts := []string{
		"pid=" + strconv.Itoa(pid),
		"time=" + strconv.FormatInt(ts, 10),
		"argv=" + strings.Join(b64Args, ","),
	}
	if cwd != "" {
		parts = append(parts, "cwd="+base64.StdEncoding.EncodeToString([]byte(cwd)))
	}
	body := strings.Join(parts, ":")
	mac := ComputeResumeMAC(token, body)
	return "\x1b]7577;" + body + ":mac=" + mac + "\x1b\\"
}

// ParseAndVerifyResume strictly verifies HMAC + timestamp FIRST, then parses OSC 7577.
// Returns (report, authValid, parseValid).
// Per spec: if authValid is false, the report MUST be ignored (no state change).
// If authValid is true and parseValid is false, the report is rejected (owner records cleared).
func ParseAndVerifyResume(body string, token string, now time.Time) (ResumeReport, bool, bool) {
	if body == "?" || len(body) == 0 || len(body) > MaxOSC7577Bytes || token == "" {
		return ResumeReport{}, false, false
	}
	macIdx := strings.LastIndex(body, ":mac=")
	if macIdx <= 0 {
		return ResumeReport{}, false, false
	}
	macVal := body[macIdx+5:]
	if !macHexRe.MatchString(macVal) {
		return ResumeReport{}, false, false
	}
	prefix := body[:macIdx]
	expected := ComputeResumeMAC(token, prefix)
	if !hmac.Equal([]byte(macVal), []byte(expected)) {
		return ResumeReport{}, false, false
	}

	// Parse pairs strictly (no duplicates, valid charset)
	kv := make(map[string]string)
	for _, rawPair := range strings.Split(prefix, ":") {
		eq := strings.IndexByte(rawPair, '=')
		if eq <= 0 {
			return ResumeReport{}, true, false
		}
		k := rawPair[:eq]
		v := rawPair[eq+1:]
		if !resumeKeyRe.MatchString(k) || !resumeValRe.MatchString(v) {
			return ResumeReport{}, true, false
		}
		if _, dup := kv[k]; dup {
			return ResumeReport{}, true, false
		}
		kv[k] = v
	}

	tsStr, hasTime := kv["time"]
	if !hasTime || len(tsStr) == 0 || tsStr[0] == '0' {
		return ResumeReport{}, false, false
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil || ts <= 0 {
		return ResumeReport{}, false, false
	}
	skew := now.Unix() - ts
	if skew < -MaxResumeSkewSec || skew > MaxResumeSkewSec {
		return ResumeReport{}, false, false
	}

	pidStr, hasPID := kv["pid"]
	if !hasPID || len(pidStr) == 0 || pidStr[0] == '0' {
		return ResumeReport{}, true, false
	}
	pid, err := strconv.Atoi(pidStr)
	if err != nil || pid <= 0 {
		return ResumeReport{}, true, false
	}

	// Enforce "need" forward-compatibility contract
	var needs []string
	if rawNeed, ok := kv["need"]; ok && rawNeed != "" {
		for _, nk := range strings.Split(rawNeed, ",") {
			if !supportedResumeKeys[nk] {
				return ResumeReport{}, true, false
			}
			needs = append(needs, nk)
		}
	}

	rawArgv, hasArgv := kv["argv"]
	rawClear, hasClear := kv["clear"]
	if hasArgv == hasClear {
		return ResumeReport{}, true, false
	}

	rep := ResumeReport{
		PID:        pid,
		Time:       ts,
		Need:       needs,
		ReportedAt: now.UTC(),
	}

	if hasClear {
		if rawClear != "1" {
			return ResumeReport{}, true, false
		}
		rep.Clear = true
		return rep, true, true
	}

	if rawArgv == "" {
		return ResumeReport{}, true, false
	}
	argParts := strings.Split(rawArgv, ",")
	argv := make([]string, 0, len(argParts))
	for _, part := range argParts {
		dec, ok := decodeBase64SingleLine(part)
		if !ok {
			return ResumeReport{}, true, false
		}
		argv = append(argv, dec)
	}
	if len(argv) == 0 || argv[0] == "" {
		return ResumeReport{}, true, false
	}
	// argv[0] must be a bare command name (not starting with '-') or an absolute path.
	cmd0 := argv[0]
	if strings.HasPrefix(cmd0, "-") {
		return ResumeReport{}, true, false
	}
	if strings.Contains(cmd0, "/") && !strings.HasPrefix(cmd0, "/") {
		return ResumeReport{}, true, false
	}
	rep.Argv = argv

	if rawCwd, ok := kv["cwd"]; ok {
		cwd, valid := decodeBase64SingleLine(rawCwd)
		if !valid || !strings.HasPrefix(cwd, "/") || !utf8.ValidString(cwd) {
			return ResumeReport{}, true, false
		}
		rep.Cwd = cwd
	}

	return rep, true, true
}

func DefaultTrustRules() map[string]ResumeTrustRule {
	return map[string]ResumeTrustRule{
		"claude": {
			Name:         "claude",
			Enabled:      true,
			ProgramNames: []string{"claude"},
			RequiredArgs: []string{"--resume"},
			SessionIDArg: true,
			Flags: map[string]FlagAction{
				"--model":                        FlagKeep,
				"--permission-mode":              FlagKeep,
				"--dangerously-skip-permissions": FlagKeep,
				"--verbose":                      FlagKeep,
				"--continue":                     FlagDrop,
				"-c":                             FlagDrop,
				"--print":                        FlagForbid,
				"-p":                             FlagForbid,
			},
			FlagsWithVal: map[string]bool{
				"--model":           true,
				"--permission-mode": true,
			},
		},
		"codex": {
			Name:         "codex",
			Enabled:      true,
			ProgramNames: []string{"codex"},
			RequiredArgs: []string{"resume"},
			SessionIDArg: true,
			Flags: map[string]FlagAction{
				"--model":  FlagKeep,
				"-m":       FlagKeep,
				"--yolo":   FlagKeep,
				"--full-auto": FlagKeep,
			},
			FlagsWithVal: map[string]bool{
				"--model": true,
				"-m":      true,
			},
		},
		"gemini": {
			Name:         "gemini",
			Enabled:      true,
			ProgramNames: []string{"gemini"},
			RequiredArgs: []string{"--resume"},
			SessionIDArg: true,
			Flags: map[string]FlagAction{
				"--model": FlagKeep,
				"-m":      FlagKeep,
				"--yolo":  FlagKeep,
				"-y":      FlagKeep,
			},
			FlagsWithVal: map[string]bool{
				"--model": true,
				"-m":      true,
			},
		},
		"opencode": {
			Name:         "opencode",
			Enabled:      true,
			ProgramNames: []string{"opencode"},
			RequiredArgs: []string{"--session"},
			SessionIDArg: true,
			Flags:        map[string]FlagAction{},
			FlagsWithVal: map[string]bool{},
		},
		"pi": {
			Name:         "pi",
			Enabled:      true,
			ProgramNames: []string{"pi"},
			RequiredArgs: []string{"--session"},
			SessionIDArg: true,
			Flags:        map[string]FlagAction{},
			FlagsWithVal: map[string]bool{},
		},
		"copilot": {
			Name:         "copilot",
			Enabled:      true,
			ProgramNames: []string{"copilot"},
			RequiredArgs: []string{"--resume"},
			SessionIDArg: true,
			Flags: map[string]FlagAction{
				"--yolo": FlagKeep,
			},
			FlagsWithVal: map[string]bool{},
		},
		"crush": {
			Name:         "crush",
			Enabled:      true,
			ProgramNames: []string{"crush"},
			RequiredArgs: []string{"--session"},
			SessionIDArg: true,
			Flags: map[string]FlagAction{
				"--yolo": FlagKeep,
			},
			FlagsWithVal: map[string]bool{},
		},
	}
}

// ProcessVerifier checks that the reporting PID matches the command and is not sandboxed.
type ProcessVerifier func(pid int, expectedBase string) (ok bool, reason string)

// EvaluateResume validates a parsed report against trust rules and process verification.
func EvaluateResume(rep ResumeReport, rules map[string]ResumeTrustRule, verify ProcessVerifier) ResumeRecord {
	if len(rep.Argv) == 0 || rep.Argv[0] == "" {
		return ResumeRecord{Summary: ResumeSummary{
			OwnerPID:        rep.PID,
			ReportedAt:      rep.ReportedAt.UTC().Format(time.RFC3339Nano),
			UntrustedReason: "empty_argv",
		}}
	}
	base := filepath.Base(rep.Argv[0])
	summary := ResumeSummary{
		OwnerPID:   rep.PID,
		Program:    base,
		Cwd:        rep.Cwd,
		ReportedAt: rep.ReportedAt.UTC().Format(time.RFC3339Nano),
	}

	if !IsTrustedExecutablePath(rep.Argv[0]) {
		summary.UntrustedReason = "untrusted_binary_location"
		return ResumeRecord{Summary: summary}
	}

	if verify != nil {
		if ok, reason := verify(rep.PID, base); !ok {
			if reason == "" {
				reason = "process_verification_failed"
			}
			summary.UntrustedReason = reason
			return ResumeRecord{Summary: summary}
		}
	}

	var matched *ResumeTrustRule
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		for _, pname := range r.ProgramNames {
			if pname == base {
				rc := r
				matched = &rc
				break
			}
		}
		if matched != nil {
			break
		}
	}
	if matched == nil {
		summary.UntrustedReason = "no_matching_trust_rule"
		return ResumeRecord{Summary: summary}
	}
	summary.Rule = matched.Name

	// Check directory allowlist if set
	if len(matched.AllowedDirs) > 0 {
		dirOK := false
		for _, allowed := range matched.AllowedDirs {
			cleanAllowed := filepath.Clean(allowed)
			cleanCwd := filepath.Clean(rep.Cwd)
			if cleanCwd == cleanAllowed || strings.HasPrefix(cleanCwd, cleanAllowed+"/") {
				dirOK = true
				break
			}
		}
		if !dirOK {
			summary.UntrustedReason = "directory_not_allowed"
			return ResumeRecord{Summary: summary}
		}
	}

	// Verify required command prefix & session id
	idx := 1
	for _, req := range matched.RequiredArgs {
		if idx >= len(rep.Argv) || rep.Argv[idx] != req {
			summary.UntrustedReason = "command_shape_mismatch"
			return ResumeRecord{Summary: summary}
		}
		idx++
	}
	if matched.SessionIDArg {
		if idx >= len(rep.Argv) || strings.HasPrefix(rep.Argv[idx], "-") || rep.Argv[idx] == "" {
			summary.UntrustedReason = "missing_session_id"
			return ResumeRecord{Summary: summary}
		}
		idx++
	}

	filtered := append([]string{}, rep.Argv[:idx]...)
	for idx < len(rep.Argv) {
		tok := rep.Argv[idx]
		flagName := tok
		inlineVal := ""
		hasInline := false
		if eq := strings.IndexByte(tok, '='); eq > 0 && strings.HasPrefix(tok, "-") {
			flagName = tok[:eq]
			inlineVal = tok[eq+1:]
			hasInline = true
		}

		action, known := matched.Flags[flagName]
		if !known {
			summary.UntrustedReason = "unlisted_flag:" + flagName
			return ResumeRecord{Summary: summary}
		}
		if action == FlagForbid {
			summary.UntrustedReason = "forbidden_flag:" + flagName
			return ResumeRecord{Summary: summary}
		}

		takesVal := matched.FlagsWithVal[flagName]
		var val string
		if takesVal {
			if hasInline {
				val = inlineVal
				idx++
			} else {
				if idx+1 >= len(rep.Argv) {
					summary.UntrustedReason = "missing_flag_value:" + flagName
					return ResumeRecord{Summary: summary}
				}
				val = rep.Argv[idx+1]
				idx += 2
			}
			if action == FlagKeep {
				filtered = append(filtered, flagName, val)
			}
		} else {
			if hasInline {
				summary.UntrustedReason = "unexpected_flag_value:" + flagName
				return ResumeRecord{Summary: summary}
			}
			idx++
			if action == FlagKeep {
				filtered = append(filtered, tok)
			}
		}
	}

	summary.Trusted = true
	return ResumeRecord{
		Summary:      summary,
		FilteredArgv: filtered,
	}
}
