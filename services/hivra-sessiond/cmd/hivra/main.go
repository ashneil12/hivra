package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/agent"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/api"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/osc"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/pty"
)

const (
	exitOK        = 0
	exitErr       = 1
	exitBadArgs   = 2
	exitAmbiguous = 3
	exitDenied    = 4
)

type cliClient struct {
	sockPath  string
	authToken string
	agentTier string
	httpCli   *http.Client
}

func defaultSocketPath() string {
	if s := os.Getenv("HIVRA_SERVER"); s != "" {
		return s
	}
	if d := os.Getenv("HIVRA_RUNTIME_DIR"); d != "" {
		return filepath.Join(d, "sessiond.sock")
	}
	if xdg := os.Getenv("XDG_RUNTIME_DIR"); xdg != "" {
		return filepath.Join(xdg, "hivra", "sessiond.sock")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "state", "hivra", "run", "sessiond.sock")
}

func newClient(sock string) *cliClient {
	tier := ""
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if pol, err := agent.LoadPolicy(home); err == nil && pol.Tier != "" {
			tier = string(pol.Tier)
		}
	}
	return &cliClient{
		sockPath:  sock,
		authToken: os.Getenv("HIVRA_SESSIOND_TOKEN"),
		agentTier: tier,
		httpCli: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", sock)
				},
			},
		},
	}
}

func (c *cliClient) doRequest(ctx context.Context, method, rawURL string, body io.Reader, contentType string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if c.authToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.authToken)
	}
	if c.agentTier != "" {
		req.Header.Set("X-Hivra-Agent-Tier", c.agentTier)
	}
	return c.httpCli.Do(req)
}

func (c *cliClient) isHealthy() bool {
	resp, err := c.httpCli.Get("http://hivra/v1/health")
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func (c *cliClient) ensureRunning() error {
	if c.isHealthy() {
		return nil
	}
	if os.Getenv("HIVRA_AUTOSTART") == "0" {
		return fmt.Errorf("hivra-sessiond is not running at %s (HIVRA_AUTOSTART=0)", c.sockPath)
	}
	// Look for sibling hivra-sessiond next to hivra binary, or on PATH
	daemonBin := "hivra-sessiond"
	if exe, err := os.Executable(); err == nil {
		sibling := filepath.Join(filepath.Dir(exe), "hivra-sessiond")
		if st, err := os.Stat(sibling); err == nil && !st.IsDir() {
			daemonBin = sibling
		}
	}
	cmd := exec.Command(daemonBin, "--socket", c.sockPath, "--auto-exit")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to autostart %s: %w", daemonBin, err)
	}
	go func() { _ = cmd.Wait() }()
	backoff := []time.Duration{5 * time.Millisecond, 10 * time.Millisecond, 15 * time.Millisecond, 25 * time.Millisecond}
	for i := 0; i < 45; i++ {
		if c.isHealthy() {
			return nil
		}
		step := backoff[len(backoff)-1]
		if i < len(backoff) {
			step = backoff[i]
		}
		time.Sleep(step)
	}
	return fmt.Errorf("timed out waiting for hivra-sessiond at %s", c.sockPath)
}

func (c *cliClient) call(method string, params map[string]any) (any, int, error) {
	return c.callInternal(method, params, true)
}

func (c *cliClient) callNoAutostart(method string, params map[string]any) (any, int, error) {
	return c.callInternal(method, params, false)
}

func (c *cliClient) callInternal(method string, params map[string]any, autostart bool) (any, int, error) {
	if autostart {
		if err := c.ensureRunning(); err != nil {
			return nil, exitErr, err
		}
	}
	body, _ := json.Marshal(api.CallRequest{Method: method, Params: params})
	resp, err := c.doRequest(context.Background(), http.MethodPost, "http://hivra/v1/api/call", bytes.NewReader(body), "application/json")
	if err != nil {
		return nil, exitErr, err
	}
	defer resp.Body.Close()

	var cr api.CallResponse
	if err := json.NewDecoder(resp.Body).Decode(&cr); err != nil {
		return nil, exitErr, err
	}
	if !cr.OK {
		code := exitErr
		switch cr.Code {
		case "bad_request":
			code = exitBadArgs
		case "ambiguous_target":
			code = exitAmbiguous
		case "unauthorized", "permission_denied":
			code = exitDenied
		}
		return nil, code, fmt.Errorf("%s (code=%s)", cr.Error, cr.Code)
	}
	return cr.Result, exitOK, nil
}

func main() {
	sock := defaultSocketPath()
	args := os.Args[1:]
	// Global -S / --server flag before subcommand
	for len(args) >= 2 && (args[0] == "-S" || args[0] == "--server") {
		sock = args[1]
		args = args[2:]
	}
	if len(args) == 0 {
		printUsage()
		os.Exit(exitOK)
	}

	cli := newClient(sock)
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "version", "--version":
		fmt.Println(api.Version)
	case "help", "-h", "--help":
		printUsage()
	case "term":
		os.Exit(runTerm(cli, rest))
	case "attach":
		os.Exit(runAttach(cli, rest))
	case "inbox":
		os.Exit(runInbox(cli, rest))
	case "cp":
		os.Exit(runCP(cli, rest))
	case "forward":
		os.Exit(runForward(cli, rest))
	case "ui":
		os.Exit(runUI(cli, rest))
	case "do":
		os.Exit(runDo(cli, rest))
	case "api":
		os.Exit(runAPI(cli, rest))
	case "agent":
		os.Exit(runAgent(cli, rest))
	case "skill":
		os.Exit(runSkill(rest))
	case "hook":
		os.Exit(runHook(rest))
	case "mcp":
		os.Exit(runMCP(cli, rest))
	case "server":
		os.Exit(runServer(cli, rest))
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q (run 'hivra help')\n", sub)
		os.Exit(exitBadArgs)
	}
}

func printUsage() {
	fmt.Print(`hivra — Rex-class durable sessions, universal terminal attach, and agent stack CLI

Usage:
  hivra [-S <socket>] <command> [flags]

Core commands:
  attach [session] [block]       Turn your current terminal into a durable Hivra client
  term <ls|new|run|split|wait|capture|send|send-key|zoom|resize|rename|inspect|close|ack|events>
  inbox [--clear] [--json]       List or clear finished/failed attention items (keeps waiting items)
  cp <src> <dst>                 Copy files across the session transport (prefix remote:)
  forward <open|share|list|close> Manage local or preview port forwards
  ui <input|pick|confirm|pending|answer> Non-blocking command-palette prompts
  do <action> [key=value...]     Run a declarative custom action
  api <list|describe|call>       Self-documenting server API with JSON Schemas
  agent <setup|context|status>   Install drift-proof skills, hooks, and permission tier
  skill show [topic]             Print live, version-matched agent guide
  hook <osc7501|osc7577>         Emit standard OSC 7501 status or HMAC-signed OSC 7577 resume
  mcp serve                      Start the non-colliding hivra-stack stdio MCP server
  server <start|status|stop>     Manage hivra-sessiond daemon
`)
}

func printJSON(v any) {
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}

type boolFlag interface {
	IsBoolFlag() bool
}

func parseFlagsUnordered(fs *flag.FlagSet, args []string) error {
	var flags []string
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if len(a) > 1 && a[0] == '-' {
			flags = append(flags, a)
			name := a[1:]
			if len(name) > 0 && name[0] == '-' {
				name = name[1:]
			}
			hasEq := false
			if eq := strings.IndexByte(name, '='); eq >= 0 {
				name = name[:eq]
				hasEq = true
			}
			if !hasEq {
				if f := fs.Lookup(name); f != nil {
					if bf, ok := f.Value.(boolFlag); !ok || !bf.IsBoolFlag() {
						if i+1 < len(args) {
							flags = append(flags, args[i+1])
							i++
						}
					}
				}
			}
			continue
		}
		pos = append(pos, a)
	}
	reordered := make([]string, 0, len(flags)+1+len(pos))
	reordered = append(reordered, flags...)
	if len(pos) > 0 {
		reordered = append(reordered, "--")
		reordered = append(reordered, pos...)
	}
	return fs.Parse(reordered)
}

func runTerm(cli *cliClient, args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: hivra term <ls|new|run|split|wait|capture|send|send-key|zoom|resize|rename|inspect|close|ack|events>")
		return exitBadArgs
	}
	sub := args[0]
	rest := args[1:]
	defaultSess := os.Getenv("HIVRA_SESSION")
	defaultBlk := os.Getenv("HIVRA_BLOCK")

	switch sub {
	case "ls":
		fs := flag.NewFlagSet("term ls", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "JSON output")
		if err := parseFlagsUnordered(fs, rest); err != nil {
			return exitBadArgs
		}
		res, code, err := cli.call("session.list", map[string]any{})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		if *asJSON {
			printJSON(res)
			return exitOK
		}
		m := res.(map[string]any)
		sessions, _ := m["sessions"].([]any)
		if len(sessions) == 0 {
			fmt.Println("No active sessions.")
			return exitOK
		}
		for _, item := range sessions {
			sm := item.(map[string]any)
			fmt.Printf("%s  %s  windows=%d\n", sm["session_id"], sm["label"], len(sm["windows"].([]any)))
		}
		return exitOK

	case "new":
		fs := flag.NewFlagSet("term new", flag.ContinueOnError)
		cwd := fs.String("cwd", "", "Working directory")
		winLbl := fs.String("window", "", "Window label")
		shellOpt := fs.String("shell", "", "Shell")
		keepOpen := fs.Bool("keep-open", false, "Keep open after exit")
		asJSON := fs.Bool("json", false, "JSON output")
		flagPart := rest
		var cmdArgs []string
		for i, a := range rest {
			if a == "--" {
				flagPart = rest[:i]
				cmdArgs = rest[i+1:]
				break
			}
		}
		if err := parseFlagsUnordered(fs, flagPart); err != nil {
			return exitBadArgs
		}
		pos := fs.Args()
		label := ""
		if len(pos) > 0 {
			label = pos[0]
		}
		params := map[string]any{}
		if label != "" {
			params["label"] = label
		}
		if *cwd != "" {
			params["cwd"] = *cwd
		}
		if *winLbl != "" {
			params["window_label"] = *winLbl
		}
		if *shellOpt != "" {
			params["shell"] = *shellOpt
		}
		if *keepOpen {
			params["keep_open"] = true
		}
		if len(cmdArgs) > 0 {
			params["command"] = cmdArgs
		}
		res, code, err := cli.call("session.create", params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		if *asJSON {
			printJSON(res)
		} else {
			fmt.Println(res.(map[string]any)["session_id"])
		}
		return exitOK

	case "run", "split":
		fs := flag.NewFlagSet("term "+sub, flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		blk := fs.String("b", defaultBlk, "Anchor block")
		splitDir := fs.String("split", "", "Split direction (right|left|above|below)")
		ratio := fs.Int("ratio", 50, "Split ratio percent")
		label := fs.String("label", "", "Block label")
		cwd := fs.String("cwd", "", "Working directory")
		shellOpt := fs.String("shell", "", "Shell")
		interactive := fs.Bool("interactive", false, "Interactive shell startup")
		focus := fs.Bool("focus", true, "Focus new block")
		keepOpen := fs.Bool("keep-open", false, "Keep open after exit")
		waitFlag := fs.Bool("wait", false, "Wait and return child exit code")
		showOutput := fs.Bool("output", false, "Print captured output when used with --wait")
		capLines := fs.Int("lines", 200, "Max trailing lines to capture with --wait")
		grep := fs.String("grep", "", "Case-insensitive substring filter for captured output (with --wait)")
		ctxLines := fs.Int("context", 0, "Context lines around --grep matches (0-10)")
		asJSON := fs.Bool("json", false, "JSON output")
		if err := fs.Parse(rest); err != nil {
			return exitBadArgs
		}
		cmdArgs := fs.Args()
		if len(cmdArgs) > 0 && cmdArgs[0] == "--" {
			cmdArgs = cmdArgs[1:]
		}
		if sub == "split" && *splitDir == "" {
			*splitDir = "right"
		}
		params := map[string]any{
			"focus":       *focus,
			"ratio":       *ratio,
			"keep_open":   *keepOpen,
			"interactive": *interactive,
		}
		if *sess != "" {
			params["session_id"] = *sess
		}
		if *blk != "" {
			params["block_id"] = *blk
		}
		if *splitDir != "" {
			params["split"] = *splitDir
		}
		if *label != "" {
			params["label"] = *label
		}
		if *cwd != "" {
			params["cwd"] = *cwd
		}
		if *shellOpt != "" {
			params["shell"] = *shellOpt
		}
		if len(cmdArgs) > 0 {
			params["command"] = cmdArgs
		}
		if *waitFlag {
			params["wait"] = true
			if *capLines > 0 {
				params["capture_lines"] = *capLines
			}
			if strings.TrimSpace(*grep) != "" {
				params["grep"] = strings.TrimSpace(*grep)
				params["context_lines"] = *ctxLines
			}
		}
		res, code, err := cli.call("session.run", params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		resMap := res.(map[string]any)
		if *asJSON {
			printJSON(res)
		} else if *waitFlag && (*showOutput || strings.TrimSpace(*grep) != "") {
			if out, ok := resMap["output"].(string); ok && out != "" {
				fmt.Print(out)
				if !strings.HasSuffix(out, "\n") {
					fmt.Println()
				}
			}
		} else {
			fmt.Println(resMap["block_id"])
		}
		if *waitFlag {
			if ec, ok := resMap["exit_code"].(float64); ok {
				return int(ec)
			}
			createdBlk := resMap["block_id"].(string)
			wRes, wCode, wErr := cli.call("block.wait", map[string]any{"block_id": createdBlk})
			if wErr != nil {
				fmt.Fprintln(os.Stderr, "Error:", wErr)
				return wCode
			}
			return int(wRes.(map[string]any)["exit_code"].(float64))
		}
		return exitOK

	case "wait":
		fs := flag.NewFlagSet("term wait", flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		showOutput := fs.Bool("output", false, "Print captured output on exit")
		capLines := fs.Int("lines", 200, "Max trailing lines to capture")
		grep := fs.String("grep", "", "Case-insensitive substring filter for captured output")
		ctxLines := fs.Int("context", 0, "Context lines around --grep matches (0-10)")
		asJSON := fs.Bool("json", false, "JSON output")
		if err := parseFlagsUnordered(fs, rest); err != nil {
			return exitBadArgs
		}
		blkTarget := defaultBlk
		if fs.NArg() > 0 {
			blkTarget = fs.Arg(0)
		}
		params := map[string]any{"session_id": *sess, "block_id": blkTarget}
		if *showOutput || strings.TrimSpace(*grep) != "" || *asJSON {
			if *capLines > 0 {
				params["capture_lines"] = *capLines
			}
			if strings.TrimSpace(*grep) != "" {
				params["grep"] = strings.TrimSpace(*grep)
				params["context_lines"] = *ctxLines
			}
		}
		res, code, err := cli.call("block.wait", params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		resMap := res.(map[string]any)
		if *asJSON {
			printJSON(res)
		} else if *showOutput || strings.TrimSpace(*grep) != "" {
			if out, ok := resMap["output"].(string); ok && out != "" {
				fmt.Print(out)
				if !strings.HasSuffix(out, "\n") {
					fmt.Println()
				}
			}
		}
		return int(resMap["exit_code"].(float64))

	case "capture":
		fs := flag.NewFlagSet("term capture", flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		blk := fs.String("b", defaultBlk, "Block")
		trim := fs.Bool("trim", false, "Trim trailing blank lines")
		unwrap := fs.Bool("unwrap", false, "Unwrap soft lines")
		format := fs.String("format", "text", "Format: text|vt|html")
		lines := fs.Int("lines", 0, "Limit tail lines")
		grep := fs.String("grep", "", "Case-insensitive substring filter")
		ctxLines := fs.Int("context", 0, "Context lines around --grep matches (0-10)")
		asJSON := fs.Bool("json", false, "JSON output")
		if err := parseFlagsUnordered(fs, rest); err != nil {
			return exitBadArgs
		}
		if fs.NArg() > 0 && *blk == defaultBlk {
			*blk = fs.Arg(0)
		}
		capParams := map[string]any{
			"session_id": *sess, "block_id": *blk,
			"trim": *trim, "unwrap": *unwrap, "format": *format, "lines": *lines,
		}
		if strings.TrimSpace(*grep) != "" {
			capParams["grep"] = strings.TrimSpace(*grep)
			capParams["context_lines"] = *ctxLines
		}
		res, code, err := cli.call("block.capture", capParams)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		if *asJSON {
			printJSON(res)
			return exitOK
		}
		fmt.Print(res.(map[string]any)["content"].(string))
		return exitOK

	case "send":
		fs := flag.NewFlagSet("term send", flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		blk := fs.String("b", defaultBlk, "Block")
		if err := fs.Parse(rest); err != nil {
			return exitBadArgs
		}
		var data string
		if fs.NArg() > 0 {
			data = strings.Join(fs.Args(), " ")
		} else {
			const maxTermSendBytes = 4 * 1024 * 1024
			b, rerr := io.ReadAll(io.LimitReader(os.Stdin, maxTermSendBytes+1))
			if rerr != nil {
				fmt.Fprintln(os.Stderr, "Error reading stdin:", rerr)
				return exitErr
			}
			if len(b) > maxTermSendBytes {
				fmt.Fprintln(os.Stderr, "Error: stdin input exceeds 4 MiB limit")
				return exitBadArgs
			}
			data = string(b)
		}
		_, code, err := cli.call("block.write", map[string]any{"session_id": *sess, "block_id": *blk, "data": data})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		return exitOK

	case "send-key":
		fs := flag.NewFlagSet("term send-key", flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		blk := fs.String("b", defaultBlk, "Block")
		if err := parseFlagsUnordered(fs, rest); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: hivra term send-key [-b block] <key>")
			return exitBadArgs
		}
		_, code, err := cli.call("block.send_key", map[string]any{"session_id": *sess, "block_id": *blk, "key": fs.Arg(0)})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		return exitOK

	case "zoom", "close", "ack", "inspect":
		fs := flag.NewFlagSet("term "+sub, flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		blk := fs.String("b", defaultBlk, "Block")
		asJSON := fs.Bool("json", false, "JSON output")
		if err := parseFlagsUnordered(fs, rest); err != nil {
			return exitBadArgs
		}
		if fs.NArg() > 0 {
			*blk = fs.Arg(0)
		}
		method := map[string]string{"zoom": "block.zoom", "close": "block.close", "ack": "block.acknowledge", "inspect": "block.inspect"}[sub]
		res, code, err := cli.call(method, map[string]any{"session_id": *sess, "block_id": *blk})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		if sub == "close" && !*asJSON {
			if *blk != "" {
				fmt.Printf("Closed %s\n", *blk)
			} else {
				fmt.Println("Closed.")
			}
			return exitOK
		}
		printJSON(res)
		return exitOK

	case "rename", "rename-session":
		fs := flag.NewFlagSet("term "+sub, flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session")
		blk := fs.String("b", defaultBlk, "Block")
		if err := parseFlagsUnordered(fs, rest); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: hivra term rename [-b block] <label>")
			return exitBadArgs
		}
		method := "block.set_label"
		params := map[string]any{"session_id": *sess, "block_id": *blk, "label": fs.Arg(0)}
		if sub == "rename-session" {
			method = "session.set_label"
			params = map[string]any{"session_id": *sess, "label": fs.Arg(0)}
		}
		res, code, err := cli.call(method, params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK

	case "resize":
		fs := flag.NewFlagSet("term resize", flag.ContinueOnError)
		sess := fs.String("s", defaultSess, "Session target")
		blk := fs.String("b", defaultBlk, "Block target")
		rows := fs.Int("rows", 0, "Terminal rows (1..500)")
		cols := fs.Int("cols", 0, "Terminal columns (1..500)")
		ratio := fs.Int("ratio", 0, "Split ratio (10..90)")
		if err := parseFlagsUnordered(fs, rest); err != nil {
			return exitBadArgs
		}
		params := map[string]any{}
		if *sess != "" {
			params["session_id"] = *sess
		}
		if *blk != "" {
			params["block_id"] = *blk
		}
		if *rows > 0 {
			params["rows"] = *rows
		}
		if *cols > 0 {
			params["cols"] = *cols
		}
		if *ratio > 0 {
			params["ratio"] = *ratio
		}
		res, code, err := cli.call("block.resize", params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK

	case "events":
		fs := flag.NewFlagSet("term events", flag.ContinueOnError)
		sess := fs.String("s", "", "Session filter")
		_ = fs.Bool("json", true, "Emit NDJSON event stream")
		if err := parseFlagsUnordered(fs, rest); err != nil {
			return exitBadArgs
		}
		if err := cli.ensureRunning(); err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		u := "http://hivra/v1/events"
		if *sess != "" {
			u += "?session=" + url.QueryEscape(*sess)
		}
		resp, err := cli.doRequest(context.Background(), http.MethodGet, u, nil, "")
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			fmt.Fprintf(os.Stderr, "Error (%d): %s\n", resp.StatusCode, strings.TrimSpace(string(b)))
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				return exitDenied
			}
			return exitErr
		}
		_, _ = io.Copy(os.Stdout, resp.Body)
		return exitOK
	}

	fmt.Fprintf(os.Stderr, "unknown term subcommand %q\n", sub)
	return exitBadArgs
}

func runAttach(cli *cliClient, args []string) int {
	fs := flag.NewFlagSet("attach", flag.ContinueOnError)
	sessTarget := fs.String("s", "", "Session target")
	blkTarget := fs.String("b", "", "Block target")
	if err := fs.Parse(args); err != nil {
		return exitBadArgs
	}
	if *sessTarget == "" && fs.NArg() > 0 {
		*sessTarget = fs.Arg(0)
	}
	if *blkTarget == "" && fs.NArg() > 1 {
		*blkTarget = fs.Arg(1)
	}
	if err := cli.ensureRunning(); err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return exitErr
	}
	// If no sessions exist yet, create one automatically (just like Rex personal mode)
	res, code, err := cli.call("session.list", map[string]any{})
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return code
	}
	sessions, _ := res.(map[string]any)["sessions"].([]any)
	if len(sessions) == 0 {
		label := *sessTarget
		if label == "" {
			label = "main"
		}
		cRes, cCode, cErr := cli.call("session.create", map[string]any{"label": label})
		if cErr != nil {
			fmt.Fprintln(os.Stderr, "Error:", cErr)
			return cCode
		}
		*sessTarget = cRes.(map[string]any)["session_id"].(string)
		*blkTarget = cRes.(map[string]any)["block_id"].(string)
	}

	q := url.Values{}
	if *sessTarget != "" {
		q.Set("session", *sessTarget)
	}
	if *blkTarget != "" {
		q.Set("block", *blkTarget)
	}
	attachCtx, cancelAttach := context.WithCancel(context.Background())
	defer cancelAttach()

	resp, err := cli.doRequest(attachCtx, http.MethodGet, "http://hivra/v1/attach?"+q.Encode(), nil, "")
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return exitErr
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		fmt.Fprintf(os.Stderr, "Attach failed (%d): %s\n", resp.StatusCode, string(b))
		return exitErr
	}

	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64*1024), 96*1024*1024)
	if !sc.Scan() {
		if serr := sc.Err(); serr != nil {
			fmt.Fprintln(os.Stderr, "Attach stream error:", serr)
		}
		return exitErr
	}
	var hello struct {
		SessionID  string `json:"session_id"`
		BlockID    string `json:"block_id"`
		Scrollback string `json:"scrollback"`
		Exited     bool   `json:"exited"`
	}
	if err := json.Unmarshal(sc.Bytes(), &hello); err != nil {
		fmt.Fprintln(os.Stderr, "Error parsing attach handshake:", err)
		return exitErr
	}

	// Put stdin into raw mode when attached to an interactive TTY and always restore on exit.
	if restoreTTY, err := pty.MakeRaw(os.Stdin); err == nil {
		defer restoreTTY()
	}

	if !hello.Exited {
		if rows, cols, err := pty.GetWinsize(os.Stdin); err == nil && rows > 0 && cols > 0 {
			_, _, _ = cli.callNoAutostart("block.resize", map[string]any{"block_id": hello.BlockID, "rows": int(rows), "cols": int(cols)})
		}
	}
	if sb, err := base64.StdEncoding.DecodeString(hello.Scrollback); err == nil && len(sb) > 0 {
		_, _ = os.Stdout.Write(sb)
	}
	if hello.Exited {
		for sc.Scan() {
			var frame struct {
				Type       string `json:"type"`
				DataBase64 string `json:"data_base64"`
			}
			if err := json.Unmarshal(sc.Bytes(), &frame); err != nil {
				continue
			}
			if frame.Type == "output" {
				if raw, err := base64.StdEncoding.DecodeString(frame.DataBase64); err == nil {
					_, _ = os.Stdout.Write(raw)
				}
			} else if frame.Type == "exit" {
				break
			}
		}
		return exitOK
	}

	sigCh := make(chan os.Signal, 4)
	signal.Notify(sigCh, syscall.SIGWINCH, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(sigCh)
	go func() {
		for {
			select {
			case <-attachCtx.Done():
				return
			case sig := <-sigCh:
				if sig == syscall.SIGTERM || sig == syscall.SIGHUP {
					cancelAttach()
					return
				}
				if rows, cols, err := pty.GetWinsize(os.Stdin); err == nil && rows > 0 && cols > 0 {
					_, _, _ = cli.callNoAutostart("block.resize", map[string]any{"block_id": hello.BlockID, "rows": int(rows), "cols": int(cols)})
				}
			}
		}
	}()

	// Forward stdin to block.write (Ctrl+] detaches immediately by cancelling attachCtx)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rerr := os.Stdin.Read(buf)
			if n > 0 {
				if bytes.IndexByte(buf[:n], 0x1d) >= 0 {
					cancelAttach()
					return
				}
				if _, _, werr := cli.callNoAutostart("block.write", map[string]any{
					"block_id":    hello.BlockID,
					"data_base64": base64.StdEncoding.EncodeToString(buf[:n]),
				}); werr != nil {
					cancelAttach()
					return
				}
			}
			if rerr != nil {
				if !errors.Is(rerr, io.EOF) {
					cancelAttach()
				}
				return
			}
		}
	}()

	for sc.Scan() {
		var frame struct {
			Type       string `json:"type"`
			DataBase64 string `json:"data_base64"`
		}
		if err := json.Unmarshal(sc.Bytes(), &frame); err != nil {
			continue
		}
		if frame.Type == "exit" {
			return exitOK
		}
		if frame.Type == "output" {
			if raw, err := base64.StdEncoding.DecodeString(frame.DataBase64); err == nil {
				_, _ = os.Stdout.Write(raw)
			}
		}
	}
	return exitOK
}

func runInbox(cli *cliClient, args []string) int {
	fs := flag.NewFlagSet("inbox", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "JSON output")
	clearDone := fs.Bool("clear", false, "Clear finished and failed items (keeps waiting items)")
	if err := fs.Parse(args); err != nil {
		return exitBadArgs
	}
	if *clearDone {
		res, code, err := cli.call("inbox.clear_done", map[string]any{})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		if *asJSON {
			printJSON(res)
			return exitOK
		}
		cleared := 0
		if n, ok := res.(map[string]any)["cleared"].(float64); ok {
			cleared = int(n)
		}
		if cleared == 0 {
			fmt.Println("No completed inbox items to clear.")
		} else {
			fmt.Printf("Cleared %d completed inbox item(s) (waiting items kept).\n", cleared)
		}
		return exitOK
	}
	res, code, err := cli.call("inbox.list", map[string]any{})
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return code
	}
	if *asJSON {
		printJSON(res)
		return exitOK
	}
	items, _ := res.(map[string]any)["items"].([]any)
	if len(items) == 0 {
		fmt.Println("Inbox clear — no blocked, done, or failed tasks.")
		return exitOK
	}
	for _, raw := range items {
		it := raw.(map[string]any)
		rec := it["record"].(map[string]any)
		fmt.Printf("[%s] %s/%s  app=%v  msg=%v\n", rec["state"], it["session_label"], it["block_label"], rec["app"], rec["msg"])
	}
	return exitOK
}

func runCP(cli *cliClient, args []string) int {
	if len(args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: hivra cp <src> <dst> (prefix remote path with remote:)")
		return exitBadArgs
	}
	src, dst := args[0], args[1]
	if strings.HasPrefix(src, "remote:") && !strings.HasPrefix(dst, "remote:") {
		res, code, err := cli.call("file.read", map[string]any{"path": strings.TrimPrefix(src, "remote:")})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		raw, err := base64.StdEncoding.DecodeString(res.(map[string]any)["content_base64"].(string))
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		if err := os.WriteFile(dst, raw, 0o600); err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		fmt.Printf("Copied %d bytes -> %s\n", len(raw), dst)
		return exitOK
	}
	if !strings.HasPrefix(src, "remote:") && strings.HasPrefix(dst, "remote:") {
		raw, err := os.ReadFile(src)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		_, code, err := cli.call("file.write", map[string]any{
			"path":           strings.TrimPrefix(dst, "remote:"),
			"content_base64": base64.StdEncoding.EncodeToString(raw),
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		fmt.Printf("Copied %d bytes -> %s\n", len(raw), dst)
		return exitOK
	}
	fmt.Fprintln(os.Stderr, "one of src or dst must be prefixed with remote:")
	return exitBadArgs
}

func runForward(cli *cliClient, args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: hivra forward <open|share|list|close> [port|id]")
		return exitBadArgs
	}
	switch args[0] {
	case "open", "share":
		if len(args) < 2 {
			fmt.Fprintln(os.Stderr, "usage: hivra forward open <port>")
			return exitBadArgs
		}
		port, err := strconv.Atoi(args[1])
		if err != nil {
			fmt.Fprintln(os.Stderr, "invalid port:", args[1])
			return exitBadArgs
		}
		res, code, err := cli.call("forward.open", map[string]any{
			"session_id": os.Getenv("HIVRA_SESSION"),
			"block_id":   os.Getenv("HIVRA_BLOCK"),
			"port":       port,
			"shared":     args[0] == "share",
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	case "list":
		res, code, err := cli.call("forward.list", map[string]any{})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	case "close":
		if len(args) < 2 {
			return exitBadArgs
		}
		res, code, err := cli.call("forward.close", map[string]any{"target": args[1]})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	}
	return exitBadArgs
}

func runUI(cli *cliClient, args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: hivra ui <input|pick|confirm|pending|answer>")
		return exitBadArgs
	}
	switch args[0] {
	case "input", "pick", "confirm":
		fs := flag.NewFlagSet("ui "+args[0], flag.ContinueOnError)
		title := fs.String("title", "", "Prompt title")
		placeholder := fs.String("placeholder", "", "Placeholder")
		val := fs.String("value", "", "Initial value")
		itemsJSON := fs.String("items", "[]", "JSON array of pick items")
		timeout := fs.Int("timeout", 300, "Timeout seconds")
		if err := fs.Parse(args[1:]); err != nil || *title == "" {
			fmt.Fprintln(os.Stderr, "usage: hivra ui", args[0], "--title '...'")
			return exitBadArgs
		}
		var items []any
		if args[0] == "pick" {
			if err := json.Unmarshal([]byte(*itemsJSON), &items); err != nil {
				fmt.Fprintln(os.Stderr, "Error: invalid --items JSON:", err)
				return exitBadArgs
			}
		}
		params := map[string]any{
			"kind":        args[0],
			"title":       *title,
			"placeholder": *placeholder,
			"value":       *val,
			"timeout_sec": *timeout,
		}
		if args[0] == "pick" {
			params["items"] = items
		}
		res, code, err := cli.call("ui.prompt", params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	case "pending":
		res, code, err := cli.call("ui.pending", map[string]any{})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	case "answer":
		fs := flag.NewFlagSet("ui answer", flag.ContinueOnError)
		id := fs.String("id", "", "Prompt ID")
		val := fs.String("value", "", "Answer value")
		cancel := fs.Bool("cancel", false, "Cancel prompt")
		confirmed := fs.Bool("confirm", false, "Confirm boolean")
		if err := fs.Parse(args[1:]); err != nil || *id == "" {
			return exitBadArgs
		}
		res, code, err := cli.call("ui.answer", map[string]any{
			"prompt_id": *id, "value": *val, "cancelled": *cancel, "confirmed": *confirmed,
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	}
	return exitBadArgs
}

func runDo(cli *cliClient, args []string) int {
	if len(args) == 0 {
		res, code, err := cli.call("action.list", map[string]any{})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	}
	name := args[0]
	kv := map[string]any{}
	for _, raw := range args[1:] {
		eq := strings.IndexByte(raw, '=')
		if eq <= 0 {
			fmt.Fprintf(os.Stderr, "invalid argument %q (expected key=value)\n", raw)
			return exitBadArgs
		}
		kv[raw[:eq]] = raw[eq+1:]
	}
	res, code, err := cli.call("action.run", map[string]any{"name": name, "args": kv})
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return code
	}
	printJSON(res)
	return exitOK
}

func runAPI(cli *cliClient, args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: hivra api <list|describe|call>")
		return exitBadArgs
	}
	if err := cli.ensureRunning(); err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return exitErr
	}
	switch args[0] {
	case "list":
		resp, err := cli.doRequest(context.Background(), http.MethodGet, "http://hivra/v1/api/list", nil, "")
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		defer resp.Body.Close()
		var cr api.CallResponse
		if err := json.NewDecoder(resp.Body).Decode(&cr); err != nil || !cr.OK {
			fmt.Fprintln(os.Stderr, "Error:", cr.Error)
			return exitErr
		}
		quiet := len(args) > 1 && args[1] == "-q"
		resMap, ok := cr.Result.(map[string]any)
		if !ok {
			return exitErr
		}
		methods, _ := resMap["methods"].([]any)
		for _, raw := range methods {
			m, _ := raw.(map[string]any)
			if quiet {
				fmt.Println(m["name"])
			} else {
				fmt.Printf("%-22s %s\n", m["name"], m["description"])
			}
		}
		return exitOK
	case "describe":
		if len(args) < 2 {
			return exitBadArgs
		}
		resp, err := cli.doRequest(context.Background(), http.MethodGet, "http://hivra/v1/api/describe?method="+url.QueryEscape(args[1]), nil, "")
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		defer resp.Body.Close()
		var cr api.CallResponse
		_ = json.NewDecoder(resp.Body).Decode(&cr)
		if !cr.OK {
			fmt.Fprintln(os.Stderr, "Error:", cr.Error)
			return exitErr
		}
		printJSON(cr.Result)
		return exitOK
	case "call":
		if len(args) < 2 {
			return exitBadArgs
		}
		method := args[1]
		params := map[string]any{}
		if len(args) >= 3 {
			rawArg := args[2]
			var rawBytes []byte
			var err error
			if rawArg == "-" {
				const maxRpcStdinBytes = 16 * 1024 * 1024
				rawBytes, err = io.ReadAll(io.LimitReader(os.Stdin, maxRpcStdinBytes+1))
				if err == nil && len(rawBytes) > maxRpcStdinBytes {
					fmt.Fprintln(os.Stderr, "Error: RPC JSON input exceeds 16 MiB limit")
					return exitBadArgs
				}
			} else if strings.HasPrefix(rawArg, "@") {
				rawBytes, err = os.ReadFile(strings.TrimPrefix(rawArg, "@"))
			} else {
				rawBytes = []byte(rawArg)
			}
			if err != nil || json.Unmarshal(rawBytes, &params) != nil {
				fmt.Fprintln(os.Stderr, "Error: invalid JSON parameters")
				return exitBadArgs
			}
		}
		res, code, err := cli.call(method, params)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	}
	return exitBadArgs
}

func runAgent(cli *cliClient, args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: hivra agent <setup|context|status>")
		return exitBadArgs
	}
	home, _ := os.UserHomeDir()
	switch args[0] {
	case "setup":
		fs := flag.NewFlagSet("agent setup", flag.ContinueOnError)
		tierStr := fs.String("tier", "", "Permission tier: observe | workspace-coop | fleet-operator (required)")
		agentName := fs.String("agent", "", "Comma-separated agents to configure (default: auto-detect)")
		project := fs.String("project", "", "Install project-scoped skill into directory")
		sessionNaming := fs.Bool("session-naming", true, "Let agents auto-name sessions after their task")
		enableMCP := fs.Bool("mcp", false, "Also register non-colliding hivra-stack MCP server")
		dryRun := fs.Bool("dry-run", false, "Preview changes without writing files")
		force := fs.Bool("force", false, "Overwrite unmanaged hivra skill")
		asJSON := fs.Bool("json", false, "JSON output")
		if err := fs.Parse(args[1:]); err != nil {
			return exitBadArgs
		}
		if *tierStr == "" {
			fmt.Fprintln(os.Stderr, "Error: explicit --tier is required (observe | workspace-coop | fleet-operator)")
			return exitBadArgs
		}
		tier, err := agent.ParsePermissionTier(*tierStr)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitBadArgs
		}
		var agents []string
		if *agentName != "" {
			for _, a := range strings.Split(*agentName, ",") {
				if t := strings.TrimSpace(a); t != "" {
					agents = append(agents, t)
				}
			}
		}
		rep, err := agent.Setup(agent.SetupOptions{
			HomeDir:       home,
			ProjectDir:    *project,
			Agents:        agents,
			Tier:          tier,
			SessionNaming: *sessionNaming,
			EnableMCP:     *enableMCP,
			DryRun:        *dryRun,
			Force:         *force,
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		if *asJSON {
			printJSON(rep)
			return exitOK
		}
		fmt.Printf("Hivra agent setup (tier=%s, dry_run=%v):\n", rep.Tier, rep.DryRun)
		for _, a := range rep.Actions {
			fmt.Printf("  %-8s %-6s %-14s %s\n", a.Agent, a.Kind, a.Status, a.Path)
			if a.Note != "" {
				fmt.Printf("           note: %s\n", a.Note)
			}
		}
		return exitOK

	case "context":
		sessCount, inboxCount := 0, 0
		if cli.isHealthy() {
			if res, _, err := cli.call("session.list", map[string]any{}); err == nil {
				if list, ok := res.(map[string]any)["sessions"].([]any); ok {
					sessCount = len(list)
				}
			}
			if res, _, err := cli.call("inbox.list", map[string]any{}); err == nil {
				if list, ok := res.(map[string]any)["items"].([]any); ok {
					inboxCount = len(list)
				}
			}
		}
		fmt.Println(agent.CompactContext(home, inboxCount, sessCount))
		return exitOK

	case "status":
		pol, err := agent.LoadPolicy(home)
		if err != nil {
			fmt.Println("Not configured. Run: hivra agent setup --tier workspace-coop")
			return exitOK
		}
		printJSON(pol)
		return exitOK
	}
	return exitBadArgs
}

func runSkill(args []string) int {
	if len(args) > 0 && args[0] == "show" {
		topic := ""
		if len(args) > 1 {
			topic = args[1]
		}
		fmt.Print(agent.LiveSkillGuide(topic))
		return exitOK
	}
	fmt.Fprintln(os.Stderr, "usage: hivra skill show [terminal|status|preview]")
	return exitBadArgs
}

func runHook(args []string) int {
	if len(args) == 0 {
		return exitBadArgs
	}
	switch args[0] {
	case "osc7501":
		if len(args) < 2 {
			fmt.Fprintln(os.Stderr, "usage: hivra hook osc7501 <idle|working|done|blocked|error|clear> [--app ...] [--kind ...] [--id ...] [--msg ...]")
			return exitBadArgs
		}
		state := args[1]
		switch osc.StatusState(state) {
		case osc.StateIdle, osc.StateWorking, osc.StateDone, osc.StateBlocked, osc.StateError, osc.StateClear:
		default:
			fmt.Fprintf(os.Stderr, "invalid OSC 7501 state %q\n", state)
			return exitBadArgs
		}
		fs := flag.NewFlagSet("hook osc7501", flag.ContinueOnError)
		app := fs.String("app", "", "App name")
		kind := fs.String("kind", "", "Blocked kind (permission|question|auth)")
		id := fs.String("id", "", "Optional hierarchical id")
		msg := fs.String("msg", "", "Optional single-line message")
		if err := fs.Parse(args[2:]); err != nil {
			return exitBadArgs
		}
		if *id != "" && !osc.IsValidStatusID(*id) {
			return exitBadArgs
		}
		parts := []string{"state=" + state}
		if *id != "" {
			parts = append(parts, "id="+*id)
		}
		if *app != "" {
			parts = append(parts, "app="+strings.ReplaceAll(*app, ":", ""))
		}
		if *kind != "" {
			parts = append(parts, "kind="+strings.ReplaceAll(*kind, ":", ""))
		}
		if *msg != "" {
			parts = append(parts, "msg="+base64.StdEncoding.EncodeToString([]byte(*msg)))
		}
		seq := fmt.Sprintf("\x1b]7501;%s\x1b\\", strings.Join(parts, ":"))
		// When run inside captured hooks (e.g. Claude Code PreToolUse), write to /dev/tty so the PTY receives OSC 7501.
		if tty, err := os.OpenFile("/dev/tty", os.O_WRONLY, 0); err == nil {
			_, _ = tty.WriteString(seq)
			_ = tty.Close()
		} else {
			fmt.Print(seq)
		}
		return exitOK

	case "osc7577":
		token := os.Getenv("HIVRA_RESUME_TOKEN")
		if token == "" {
			return exitOK
		}
		fs := flag.NewFlagSet("hook osc7577", flag.ContinueOnError)
		pid := fs.Int("pid", os.Getppid(), "Owning PID")
		cwd := fs.String("cwd", "", "Working directory")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() == 0 {
			return exitBadArgs
		}
		if *cwd == "" {
			*cwd, _ = os.Getwd()
		}
		seq := osc.FormatOSC7577(token, *pid, time.Now().Unix(), fs.Args(), *cwd)
		if tty, err := os.OpenFile("/dev/tty", os.O_WRONLY, 0); err == nil {
			_, _ = tty.WriteString(seq)
			_ = tty.Close()
		} else {
			fmt.Print(seq)
		}
		return exitOK
	}
	return exitBadArgs
}

func runMCP(cli *cliClient, args []string) int {
	if len(args) == 0 || args[0] != "serve" {
		fmt.Fprintln(os.Stderr, "usage: hivra mcp serve")
		return exitBadArgs
	}
	home, _ := os.UserHomeDir()
	tier := agent.TierObserve
	if pol, err := agent.LoadPolicy(home); err == nil && pol.Tier != "" {
		tier = pol.Tier
	}
	err := agent.ServeMCP(os.Stdin, os.Stdout, tier, func(method string, params map[string]any) (any, error) {
		res, _, err := cli.call(method, params)
		return res, err
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		return exitErr
	}
	return exitOK
}

func runServer(cli *cliClient, args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: hivra server <start|status|stop>")
		return exitBadArgs
	}
	switch args[0] {
	case "start":
		if cli.isHealthy() {
			fmt.Println("hivra-sessiond already running at", cli.sockPath)
			return exitOK
		}
		if err := cli.ensureRunning(); err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return exitErr
		}
		fmt.Println("hivra-sessiond started at", cli.sockPath)
		return exitOK
	case "status":
		res, code, err := cli.callNoAutostart("server.status", map[string]any{})
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	case "stop":
		res, code, err := cli.callNoAutostart("server.stop", map[string]any{})
		if err != nil && !errors.Is(err, io.EOF) {
			fmt.Fprintln(os.Stderr, "Error:", err)
			return code
		}
		printJSON(res)
		return exitOK
	}
	return exitBadArgs
}
