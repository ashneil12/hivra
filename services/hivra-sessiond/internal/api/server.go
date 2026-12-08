package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/agent"
	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/pty"
	"github.com/ashneil12/hivra/services/hivra-sessiond/internal/session"
)

const (
	Version           = "1.0.0-hivra"
	MaxFileTransferMB = 16
)

type MethodDoc struct {
	Name            string         `json:"name"`
	Category        string         `json:"category"`
	Description     string         `json:"description"`
	InputSchema     map[string]any `json:"input_schema"`
	OutputSchema    map[string]any `json:"output_schema"`
	RequestExample  map[string]any `json:"request_example,omitempty"`
	ResponseExample map[string]any `json:"response_example,omitempty"`
	Notes           string         `json:"notes,omitempty"`
}

type CallRequest struct {
	Method string         `json:"method"`
	Params map[string]any `json:"params,omitempty"`
}

type CallResponse struct {
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
	Code   string `json:"code,omitempty"`
}

type Server struct {
	mgr          *session.Manager
	mux          *http.ServeMux
	srvMu        sync.Mutex
	httpSrv      *http.Server
	baseCancel   context.CancelFunc
	sockPath     string
	docs         map[string]MethodDoc
	sortedDocs   []MethodDoc
	onStop       func()
	authToken    string
	allowedRoots []string
	lockFile     *os.File
	enforcedTier agent.PermissionTier
}

func NewServer(mgr *session.Manager, sockPath string, authToken string, onStop func()) *Server {
	roots := defaultAllowedRoots()
	docs := buildMethodDocs()
	sortedDocs := make([]MethodDoc, 0, len(docs))
	for _, d := range docs {
		sortedDocs = append(sortedDocs, d)
	}
	sort.Slice(sortedDocs, func(i, j int) bool { return sortedDocs[i].Name < sortedDocs[j].Name })
	s := &Server{
		mgr:          mgr,
		mux:          http.NewServeMux(),
		sockPath:     sockPath,
		docs:         docs,
		sortedDocs:   sortedDocs,
		onStop:       onStop,
		authToken:    authToken,
		allowedRoots: roots,
	}
	s.routes()
	return s
}

func (s *Server) SetEnforcedTier(tier agent.PermissionTier) {
	s.srvMu.Lock()
	s.enforcedTier = tier
	s.srvMu.Unlock()
}

func defaultAllowedRoots() []string {
	var roots []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		roots = append(roots, home)
	}
	if tmp := os.TempDir(); tmp != "" {
		roots = append(roots, tmp)
	}
	roots = append(roots, "/tmp")
	return roots
}

func (s *Server) routes() {
	s.mux.HandleFunc("/v1/api/list", s.withAuth(s.handleList))
	s.mux.HandleFunc("/v1/api/describe", s.withAuth(s.handleDescribe))
	s.mux.HandleFunc("/v1/api/call", s.withAuth(s.handleCall))
	s.mux.HandleFunc("/v1/events", s.withAuth(s.handleEvents))
	s.mux.HandleFunc("/v1/attach", s.withAuth(s.handleAttachStream))
	s.mux.HandleFunc("/v1/health", s.handleHealth)
}

func (s *Server) withAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.authToken != "" {
			hdr := r.Header.Get("Authorization")
			if !strings.HasPrefix(hdr, "Bearer ") {
				writeJSON(w, http.StatusUnauthorized, CallResponse{OK: false, Code: "unauthorized", Error: "missing bearer token"})
				return
			}
			got := strings.TrimPrefix(hdr, "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(s.authToken)) != 1 {
				writeJSON(w, http.StatusUnauthorized, CallResponse{OK: false, Code: "unauthorized", Error: "invalid bearer token"})
				return
			}
		}
		next(w, r)
	}
}

func (s *Server) Handler() http.Handler { return s.mux }

func (s *Server) ServeListener(ln net.Listener) error {
	baseCtx, baseCancel := context.WithCancel(context.Background())
	srv := &http.Server{
		Handler: s.mux,
		BaseContext: func(net.Listener) context.Context {
			return baseCtx
		},
	}
	s.srvMu.Lock()
	s.httpSrv = srv
	s.baseCancel = baseCancel
	s.srvMu.Unlock()
	err := srv.Serve(ln)
	baseCancel()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (s *Server) ServeUnix() error {
	dir := filepath.Dir(s.sockPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if st, err := os.Lstat(dir); err != nil {
		return err
	} else if !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing non-directory/symlink runtime dir %s", dir)
	}
	_ = os.Chmod(dir, 0o700)

	lockPath := s.sockPath + ".lock"
	lf, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	if err := syscall.Flock(int(lf.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lf.Close()
		return fmt.Errorf("another hivra-sessiond holds %s: %w", lockPath, err)
	}
	s.srvMu.Lock()
	s.lockFile = lf
	s.srvMu.Unlock()

	_ = os.Remove(s.sockPath)
	oldMask := syscall.Umask(0o077)
	ln, err := net.Listen("unix", s.sockPath)
	syscall.Umask(oldMask)
	if err != nil {
		s.srvMu.Lock()
		if s.lockFile == lf {
			s.lockFile = nil
		}
		s.srvMu.Unlock()
		_ = syscall.Flock(int(lf.Fd()), syscall.LOCK_UN)
		_ = lf.Close()
		return err
	}
	_ = os.Chmod(s.sockPath, 0o600)
	return s.ServeListener(ln)
}

func (s *Server) Shutdown(ctx context.Context) error {
	s.srvMu.Lock()
	srv := s.httpSrv
	baseCancel := s.baseCancel
	s.baseCancel = nil
	lf := s.lockFile
	s.lockFile = nil
	s.srvMu.Unlock()

	if baseCancel != nil {
		baseCancel()
	}
	var err error
	if srv != nil {
		err = srv.Shutdown(ctx)
		if err != nil {
			_ = srv.Close()
		}
	}
	if lf != nil {
		_ = syscall.Flock(int(lf.Fd()), syscall.LOCK_UN)
		_ = lf.Close()
	}
	return err
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	sessCount, clientCount, idle := s.mgr.ActiveCounts()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"version":      Version,
		"computer_id":  s.mgr.ComputerID(),
		"sessions":     sessCount,
		"clients":      clientCount,
		"idle_seconds": int(idle.Seconds()),
	})
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, CallResponse{OK: true, Result: map[string]any{"methods": s.sortedDocs}})
}

func (s *Server) handleDescribe(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimSpace(r.URL.Query().Get("method"))
	doc, ok := s.docs[name]
	if !ok {
		writeJSON(w, http.StatusNotFound, CallResponse{OK: false, Code: "method_not_found", Error: fmt.Sprintf("unknown method %q", name)})
		return
	}
	writeJSON(w, http.StatusOK, CallResponse{OK: true, Result: doc})
}

func (s *Server) handleCall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, CallResponse{OK: false, Code: "method_not_allowed", Error: "use POST"})
		return
	}
	var req CallRequest
	const maxCallBodyBytes = (MaxFileTransferMB*4/3 + 2) * 1024 * 1024
	if err := json.NewDecoder(io.LimitReader(r.Body, maxCallBodyBytes)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, CallResponse{OK: false, Code: "bad_request", Error: "invalid JSON body: " + err.Error()})
		return
	}
	if req.Params == nil {
		req.Params = map[string]any{}
	}
	doc, known := s.docs[req.Method]
	if !known {
		writeJSON(w, http.StatusNotFound, CallResponse{OK: false, Code: "method_not_found", Error: fmt.Sprintf("unknown method %q", req.Method)})
		return
	}
	if err := validateStrictParams(doc.InputSchema, req.Params); err != nil {
		writeJSON(w, http.StatusBadRequest, CallResponse{OK: false, Code: "bad_request", Error: err.Error()})
		return
	}
	// Enforce permission tier; caller header may only narrow enforcedTier, never widen it.
	s.srvMu.Lock()
	enforced := s.enforcedTier
	s.srvMu.Unlock()
	tier := enforced
	if hdrTier := strings.TrimSpace(r.Header.Get("X-Hivra-Agent-Tier")); hdrTier != "" {
		parsed, err := agent.ParsePermissionTier(hdrTier)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, CallResponse{
				OK:    false,
				Code:  "bad_request",
				Error: err.Error(),
			})
			return
		}
		tier = agent.NarrowestTier(enforced, parsed)
	}
	if tier != "" && !agent.TierAllowsCategory(tier, doc.Category) {
		writeJSON(w, http.StatusForbidden, CallResponse{
			OK:    false,
			Code:  "permission_denied",
			Error: fmt.Sprintf("permission tier %q does not allow %s (%s)", tier, doc.Name, doc.Category),
		})
		return
	}

	res, status, code, err := s.dispatch(r.Context(), req.Method, req.Params)
	if err != nil {
		writeJSON(w, status, CallResponse{OK: false, Code: code, Error: err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, CallResponse{OK: true, Result: res})
}

func validateStrictParams(schema map[string]any, params map[string]any) error {
	props, _ := schema["properties"].(map[string]any)
	if addl, ok := schema["additionalProperties"].(bool); ok && !addl {
		for k := range params {
			if _, ok := props[k]; !ok {
				return fmt.Errorf("input: unknown property %q", k)
			}
		}
	}
	if reqList, ok := schema["required"].([]string); ok {
		for _, rk := range reqList {
			if _, present := params[rk]; !present {
				return fmt.Errorf("input: %s is required", rk)
			}
		}
	}
	return nil
}

func (s *Server) dispatch(ctx context.Context, method string, p map[string]any) (any, int, string, error) {
	switch method {
	case "server.version":
		return map[string]any{
			"hivra_sessiond_version": Version,
			"platform":               runtime.GOOS + "_" + runtime.GOARCH,
			"computer_id":            s.mgr.ComputerID(),
		}, http.StatusOK, "", nil

	case "server.status":
		sess, cli, idle := s.mgr.ActiveCounts()
		return map[string]any{
			"version":      Version,
			"computer_id":  s.mgr.ComputerID(),
			"socket_path":  s.sockPath,
			"started_at":   s.mgr.StartedAt().Format(time.RFC3339),
			"sessions":     sess,
			"clients":      cli,
			"idle_seconds": int(idle.Seconds()),
		}, http.StatusOK, "", nil

	case "server.stop":
		if s.onStop != nil {
			go func() {
				time.Sleep(50 * time.Millisecond)
				s.onStop()
			}()
		}
		return map[string]any{"stopping": true}, http.StatusOK, "", nil

	case "session.list":
		return map[string]any{"sessions": s.mgr.ListSessions()}, http.StatusOK, "", nil

	case "session.create":
		opts := parseSpawnOpts(p)
		view, blk, err := s.mgr.CreateSession(opts)
		if err != nil {
			return nil, http.StatusInternalServerError, "spawn_failed", err
		}
		return map[string]any{
			"session_id": view.SessionID,
			"window_id":  view.ActiveWindowID,
			"block_id":   blk.ID,
			"session":    view,
		}, http.StatusOK, "", nil

	case "session.view":
		v, err := s.mgr.GetSessionView(strParam(p, "session_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return v, http.StatusOK, "", nil

	case "session.set_label":
		view, err := s.mgr.RenameSession(strParam(p, "session_id"), strParam(p, "label"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return map[string]any{"session_id": view.SessionID, "label": view.Label, "revision": view.Revision}, http.StatusOK, "", nil

	case "session.run":
		opts := parseSpawnOpts(p)
		view, blk, err := s.mgr.RunOrSplitBlock(opts)
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		result := map[string]any{
			"session_id": view.SessionID,
			"window_id":  blk.WindowID,
			"block_id":   blk.ID,
			"block_ids":  []string{blk.ID},
			"revision":   view.Revision,
		}
		if boolParam(p, "wait", false) {
			exitCode, werr := blk.WaitContext(ctx)
			if werr != nil {
				return nil, http.StatusRequestTimeout, "wait_cancelled", werr
			}
			lines := intParam(p, "capture_lines", 200)
			out := blk.Capture(pty.CaptureOptions{Format: "text", Trim: true, Lines: lines})
			result["exit_code"] = exitCode
			if filtered, matched, total, active := applyCaptureGrep(out, p); active {
				result["output"] = filtered
				result["matched_lines"] = matched
				result["total_lines"] = total
			} else {
				result["output"] = out
			}
		}
		return result, http.StatusOK, "", nil

	case "block.inspect":
		_, _, blk, err := s.mgr.ResolveBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return blk.Summary(), http.StatusOK, "", nil

	case "block.write":
		_, _, blk, err := s.mgr.ResolveBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		var payload []byte
		if b64 := strParam(p, "data_base64"); b64 != "" {
			decoded, decErr := base64.StdEncoding.DecodeString(b64)
			if decErr != nil {
				return nil, http.StatusBadRequest, "bad_request", decErr
			}
			payload = decoded
		} else {
			payload = []byte(strParam(p, "data"))
		}
		if err := blk.WriteInput(payload); err != nil {
			return nil, http.StatusConflict, "block_exited", err
		}
		return map[string]any{"block_id": blk.ID, "bytes": len(payload)}, http.StatusOK, "", nil

	case "block.send_key":
		_, _, blk, err := s.mgr.ResolveBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		b, err := session.KeyToBytes(strParam(p, "key"))
		if err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		if err := blk.WriteInput(b); err != nil {
			return nil, http.StatusConflict, "block_exited", err
		}
		return map[string]any{"block_id": blk.ID, "bytes": len(b)}, http.StatusOK, "", nil

	case "block.capture":
		_, _, blk, err := s.mgr.ResolveBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		out := blk.Capture(pty.CaptureOptions{
			Format: strParam(p, "format"),
			Trim:   boolParam(p, "trim", false),
			Unwrap: boolParam(p, "unwrap", false),
			Lines:  intParam(p, "lines", 0),
		})
		if filtered, matched, total, active := applyCaptureGrep(out, p); active {
			return map[string]any{
				"block_id":      blk.ID,
				"content":       filtered,
				"matched_lines": matched,
				"total_lines":   total,
			}, http.StatusOK, "", nil
		}
		return map[string]any{"block_id": blk.ID, "content": out}, http.StatusOK, "", nil

	case "block.wait":
		_, _, blk, err := s.mgr.ResolveBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		code, err := blk.WaitContext(ctx)
		if err != nil {
			return nil, http.StatusRequestTimeout, "wait_cancelled", err
		}
		res := map[string]any{"block_id": blk.ID, "exit_code": code}
		if lines := intParam(p, "capture_lines", 0); lines > 0 {
			out := blk.Capture(pty.CaptureOptions{Format: "text", Trim: true, Lines: lines})
			if filtered, matched, total, active := applyCaptureGrep(out, p); active {
				res["output"] = filtered
				res["matched_lines"] = matched
				res["total_lines"] = total
			} else {
				res["output"] = out
			}
		}
		return res, http.StatusOK, "", nil

	case "block.resize":
		_, _, blk, err := s.mgr.ResolveBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		_, hasRows := p["rows"]
		_, hasCols := p["cols"]
		_, hasRatio := p["ratio"]
		rowsVal := intParam(p, "rows", 24)
		colsVal := intParam(p, "cols", 80)
		if rowsVal < 1 || rowsVal > 500 || colsVal < 1 || colsVal > 500 {
			return nil, http.StatusBadRequest, "bad_request", fmt.Errorf("rows and cols must be within 1..500")
		}
		rows := uint16(rowsVal)
		cols := uint16(colsVal)
		if hasRatio {
			ratio := intParam(p, "ratio", -1)
			sum, err := s.mgr.ResizeBlock(strParam(p, "session_id"), blk.ID, ratio)
			if err != nil {
				return nil, http.StatusBadRequest, "bad_request", err
			}
			if hasRows || hasCols {
				if err := blk.Resize(rows, cols); err != nil {
					return nil, http.StatusInternalServerError, "resize_failed", err
				}
			}
			return sum, http.StatusOK, "", nil
		}
		if err := blk.Resize(rows, cols); err != nil {
			return nil, http.StatusInternalServerError, "resize_failed", err
		}
		return map[string]any{"block_id": blk.ID, "rows": rows, "cols": cols}, http.StatusOK, "", nil

	case "block.set_label":
		sum, err := s.mgr.RenameBlock(strParam(p, "session_id"), strParam(p, "block_id"), strParam(p, "label"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return sum, http.StatusOK, "", nil

	case "block.zoom":
		sum, err := s.mgr.ZoomBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return sum, http.StatusOK, "", nil

	case "block.close":
		if err := s.mgr.CloseBlock(strParam(p, "session_id"), strParam(p, "block_id")); err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return map[string]any{"closed": true}, http.StatusOK, "", nil

	case "block.acknowledge":
		removed, err := s.mgr.AcknowledgeBlock(strParam(p, "session_id"), strParam(p, "block_id"))
		if err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return map[string]any{"cleared_ids": removed}, http.StatusOK, "", nil

	case "inbox.list":
		return map[string]any{"items": s.mgr.Inbox()}, http.StatusOK, "", nil

	case "inbox.clear_done":
		cleared, blocks := s.mgr.ClearDoneInbox()
		return map[string]any{"cleared": cleared, "block_ids": blocks}, http.StatusOK, "", nil

	case "forward.open":
		fwd, err := s.mgr.OpenForward(strParam(p, "session_id"), strParam(p, "block_id"), intParam(p, "port", 0), boolParam(p, "shared", false))
		if err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		return fwd, http.StatusOK, "", nil

	case "forward.list":
		return map[string]any{"forwards": s.mgr.ListForwards()}, http.StatusOK, "", nil

	case "forward.close":
		if err := s.mgr.CloseForward(strParam(p, "target")); err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return map[string]any{"closed": true}, http.StatusOK, "", nil

	case "ui.prompt":
		raw, err := json.Marshal(p)
		if err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		var req session.PromptRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		resp, err := s.mgr.RequestPromptContext(ctx, req)
		if err != nil {
			return nil, http.StatusInternalServerError, "prompt_failed", err
		}
		return resp, http.StatusOK, "", nil

	case "ui.pending":
		return map[string]any{"prompts": s.mgr.PendingPrompts()}, http.StatusOK, "", nil

	case "ui.answer":
		raw, err := json.Marshal(p)
		if err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		var resp session.PromptResponse
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		if err := s.mgr.AnswerPrompt(resp); err != nil {
			return nil, errStatus(err), errCode(err), err
		}
		return map[string]any{"answered": true}, http.StatusOK, "", nil

	case "action.list":
		return map[string]any{"actions": s.mgr.ListActions()}, http.StatusOK, "", nil

	case "action.run":
		args := map[string]string{}
		if rawArgs, ok := p["args"].(map[string]any); ok {
			for k, v := range rawArgs {
				args[k] = fmt.Sprint(v)
			}
		}
		out, err := s.mgr.RunAction(strParam(p, "name"), args)
		if err != nil {
			return nil, http.StatusBadRequest, "action_failed", err
		}
		return map[string]any{"output": out}, http.StatusOK, "", nil

	case "file.read":
		root, rel, target, err := s.openConfinedRoot(strParam(p, "path"), false)
		if err != nil {
			return nil, http.StatusForbidden, "permission_denied", err
		}
		defer root.Close()
		if preSt, err := root.Stat(rel); err != nil {
			return nil, http.StatusBadRequest, "file_error", err
		} else if !preSt.Mode().IsRegular() {
			return nil, http.StatusBadRequest, "file_error", errors.New("refusing to read non-regular file")
		}
		f, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return nil, http.StatusBadRequest, "file_error", err
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			return nil, http.StatusBadRequest, "file_error", err
		}
		if !st.Mode().IsRegular() {
			return nil, http.StatusBadRequest, "file_error", errors.New("refusing to read non-regular file")
		}
		maxBytes := int64(MaxFileTransferMB * 1024 * 1024)
		if st.Size() > maxBytes {
			return nil, http.StatusRequestEntityTooLarge, "file_too_large", fmt.Errorf("file exceeds %d MiB limit", MaxFileTransferMB)
		}
		data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
		if err != nil {
			return nil, http.StatusBadRequest, "file_error", err
		}
		if int64(len(data)) > maxBytes {
			return nil, http.StatusRequestEntityTooLarge, "file_too_large", fmt.Errorf("file exceeds %d MiB limit", MaxFileTransferMB)
		}
		return map[string]any{"path": target, "bytes": len(data), "content_base64": base64.StdEncoding.EncodeToString(data)}, http.StatusOK, "", nil

	case "file.write":
		root, rel, target, err := s.openConfinedRoot(strParam(p, "path"), true)
		if err != nil {
			return nil, http.StatusForbidden, "permission_denied", err
		}
		defer root.Close()
		rawB64 := strParam(p, "content_base64")
		data, err := base64.StdEncoding.DecodeString(rawB64)
		if err != nil {
			return nil, http.StatusBadRequest, "bad_request", err
		}
		if len(data) > MaxFileTransferMB*1024*1024 {
			return nil, http.StatusRequestEntityTooLarge, "file_too_large", fmt.Errorf("payload exceeds %d MiB limit", MaxFileTransferMB)
		}
		if dir := filepath.Dir(rel); dir != "." && dir != "" {
			if err := mkdirAllInRoot(root, dir, 0o700); err != nil {
				return nil, http.StatusInternalServerError, "file_error", err
			}
		}
		if preSt, lerr := root.Lstat(rel); lerr == nil && !preSt.Mode().IsRegular() {
			return nil, http.StatusBadRequest, "file_error", errors.New("refusing to write non-regular file")
		}
		f, err := root.OpenFile(rel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC|syscall.O_NONBLOCK, 0o600)
		if err != nil {
			return nil, http.StatusInternalServerError, "file_error", err
		}
		if st, serr := f.Stat(); serr != nil || !st.Mode().IsRegular() {
			_ = f.Close()
			return nil, http.StatusBadRequest, "file_error", errors.New("refusing to write non-regular file")
		}
		if _, err := f.Write(data); err != nil {
			_ = f.Close()
			return nil, http.StatusInternalServerError, "file_error", err
		}
		if err := f.Close(); err != nil {
			return nil, http.StatusInternalServerError, "file_error", err
		}
		return map[string]any{"path": target, "bytes": len(data)}, http.StatusOK, "", nil
	}

	return nil, http.StatusNotFound, "method_not_found", fmt.Errorf("method %q not implemented", method)
}

func (s *Server) openConfinedRoot(raw string, forWrite bool) (*os.Root, string, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) || !filepath.IsAbs(trimmed) {
		return nil, "", "", errors.New("path must be a non-empty absolute path")
	}
	clean := filepath.Clean(trimmed)
	var resolved string
	if !forWrite {
		r, err := filepath.EvalSymlinks(clean)
		if err != nil {
			return nil, "", "", err
		}
		resolved = r
	} else {
		// Resolve deepest existing ancestor while rejecting dangling symlinks along the path.
		cur := clean
		var tail []string
		for {
			if st, lerr := os.Lstat(cur); lerr == nil && st.Mode()&os.ModeSymlink != 0 {
				if r, err := filepath.EvalSymlinks(cur); err == nil {
					resolved = filepath.Join(append([]string{r}, tail...)...)
					break
				}
				return nil, "", "", fmt.Errorf("refusing dangling symlink target %q", clean)
			}
			if r, err := filepath.EvalSymlinks(cur); err == nil {
				resolved = filepath.Join(append([]string{r}, tail...)...)
				break
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				return nil, "", "", errors.New("cannot resolve parent directory")
			}
			tail = append([]string{filepath.Base(cur)}, tail...)
			cur = parent
		}
	}
	for _, allowed := range s.allowedRoots {
		realRoot, err := filepath.EvalSymlinks(allowed)
		if err != nil {
			realRoot = filepath.Clean(allowed)
		}
		if resolved == realRoot || !strings.HasPrefix(resolved, realRoot+string(filepath.Separator)) {
			continue
		}
		rel, err := filepath.Rel(realRoot, resolved)
		if err != nil || rel == "." || !filepath.IsLocal(rel) {
			continue
		}
		root, err := os.OpenRoot(realRoot)
		if err != nil {
			return nil, "", "", err
		}
		return root, rel, filepath.Join(realRoot, rel), nil
	}
	return nil, "", "", fmt.Errorf("path %q is outside allowed workspace roots", clean)
}

func mkdirAllInRoot(root *os.Root, relDir string, perm os.FileMode) error {
	cleanDir := filepath.Clean(relDir)
	if cleanDir == "." || cleanDir == "" {
		return nil
	}
	if !filepath.IsLocal(cleanDir) {
		return errors.New("directory path must stay inside root")
	}
	parts := strings.Split(cleanDir, string(filepath.Separator))
	cur := ""
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if cur == "" {
			cur = part
		} else {
			cur = filepath.Join(cur, part)
		}
		if err := root.Mkdir(cur, perm); err != nil && !errors.Is(err, os.ErrExist) {
			if st, statErr := root.Stat(cur); statErr == nil && st.IsDir() {
				continue
			}
			return err
		}
	}
	return nil
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	sessionFilter := strings.TrimSpace(r.URL.Query().Get("session"))
	var resolvedSessID string
	if sessionFilter != "" {
		sess, err := s.mgr.ResolveSession(sessionFilter)
		if err != nil {
			writeJSON(w, errStatus(err), CallResponse{OK: false, Code: errCode(err), Error: err.Error()})
			return
		}
		resolvedSessID = sess.ID
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, CallResponse{OK: false, Code: "streaming_unsupported", Error: "flusher unavailable"})
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	subID, ch := s.mgr.SubscribeEvents()
	defer s.mgr.UnsubscribeEvents(subID)

	enc := json.NewEncoder(w)
	for {
		select {
		case <-r.Context().Done():
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			if resolvedSessID != "" && ev.SessionID != "" && ev.SessionID != resolvedSessID {
				continue
			}
			if err := enc.Encode(ev); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// handleAttachStream streams scrollback + live PTY output as NDJSON frames for BYOT clients (`hivra attach`).
func (s *Server) handleAttachStream(w http.ResponseWriter, r *http.Request) {
	sessQ := r.URL.Query().Get("session")
	if sessQ == "" {
		sessQ = r.URL.Query().Get("session_id")
	}
	blkQ := r.URL.Query().Get("block")
	if blkQ == "" {
		blkQ = r.URL.Query().Get("block_id")
	}
	_, _, blk, err := s.mgr.ResolveBlock(sessQ, blkQ)
	if err != nil {
		writeJSON(w, errStatus(err), CallResponse{OK: false, Code: errCode(err), Error: err.Error()})
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, CallResponse{OK: false, Code: "streaming_unsupported", Error: "flusher unavailable"})
		return
	}

	client := s.mgr.RegisterClient("attach", r.URL.Query().Get("label"), runtime.GOOS, Version, "local")
	defer s.mgr.UnregisterClient(client.ClientID)

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)

	subID, ch, scrollback, alreadyClosed := blk.SubscribeOutput()
	defer blk.UnsubscribeOutput(subID)

	bw := bufio.NewWriter(w)
	writeFrame := func(kind string, payload map[string]any) bool {
		payload["type"] = kind
		b, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		_, _ = bw.Write(b)
		_ = bw.WriteByte('\n')
		if err := bw.Flush(); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	const inlineScrollbackLimit = 64 * 1024
	inlineSB := scrollback
	var remainingSB []byte
	if len(scrollback) > inlineScrollbackLimit {
		inlineSB = nil
		remainingSB = scrollback
	}
	if !writeFrame("hello", map[string]any{
		"client_id":  client.ClientID,
		"session_id": blk.SessionID,
		"block_id":   blk.ID,
		"scrollback": base64.StdEncoding.EncodeToString(inlineSB),
		"exited":     alreadyClosed,
	}) {
		return
	}
	for off := 0; off < len(remainingSB); off += inlineScrollbackLimit {
		end := off + inlineScrollbackLimit
		if end > len(remainingSB) {
			end = len(remainingSB)
		}
		if !writeFrame("output", map[string]any{
			"data_base64": base64.StdEncoding.EncodeToString(remainingSB[off:end]),
		}) {
			return
		}
	}
	if alreadyClosed {
		_ = writeFrame("exit", map[string]any{"block_id": blk.ID})
		return
	}

	const maxCoalesceBytes = 64 * 1024
	var coalesced []byte
	var frameBuf bytes.Buffer

	writeOutputFrame := func(data []byte) bool {
		encLen := base64.StdEncoding.EncodedLen(len(data))
		frameBuf.Reset()
		frameBuf.Grow(34 + encLen)
		frameBuf.WriteString(`{"type":"output","data_base64":"`)
		encStart := frameBuf.Len()
		frameBuf.Write(make([]byte, encLen))
		base64.StdEncoding.Encode(frameBuf.Bytes()[encStart:], data)
		frameBuf.WriteString("\"}\n")
		if _, err := bw.Write(frameBuf.Bytes()); err != nil {
			return false
		}
		if err := bw.Flush(); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case chunk, open := <-ch:
			if !open {
				_ = writeFrame("exit", map[string]any{"block_id": blk.ID})
				return
			}
			coalesced = append(coalesced[:0], chunk...)
			closedDuringDrain := false
		drainLoop:
			for len(coalesced) < maxCoalesceBytes {
				select {
				case extra, ok := <-ch:
					if !ok {
						closedDuringDrain = true
						break drainLoop
					}
					coalesced = append(coalesced, extra...)
				default:
					break drainLoop
				}
			}
			if !writeOutputFrame(coalesced) {
				return
			}
			if closedDuringDrain {
				_ = writeFrame("exit", map[string]any{"block_id": blk.ID})
				return
			}
		}
	}
}

func parseSpawnOpts(p map[string]any) session.SpawnOptions {
	var cmd []string
	if rawCmd, ok := p["command"].([]any); ok {
		for _, item := range rawCmd {
			cmd = append(cmd, fmt.Sprint(item))
		}
	}
	var env []string
	if rawEnv, ok := p["env"].([]any); ok {
		for _, item := range rawEnv {
			env = append(env, fmt.Sprint(item))
		}
	}
	return session.SpawnOptions{
		SessionTarget: strParam(p, "session_id"),
		WindowTarget:  strParam(p, "window_id"),
		AnchorBlock:   strParam(p, "block_id"),
		SplitDir:      strParam(p, "split"),
		Ratio:         intParam(p, "ratio", 50),
		Label:         strParam(p, "label"),
		WindowLabel:   strParam(p, "window_label"),
		Cwd:           strParam(p, "cwd"),
		Command:       cmd,
		Shell:         strParam(p, "shell"),
		Interactive:   boolParam(p, "interactive", false),
		Env:           env,
		KeepOpen:      boolParam(p, "keep_open", false),
		Focus:         boolParam(p, "focus", true),
		Rows:          clampDimension(intParam(p, "rows", 24), 24),
		Cols:          clampDimension(intParam(p, "cols", 80), 80),
	}
}

func clampDimension(v, def int) uint16 {
	if v <= 0 {
		return uint16(def)
	}
	if v > 500 {
		return 500
	}
	return uint16(v)
}

func strParam(p map[string]any, key string) string {
	if v, ok := p[key]; ok && v != nil {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

func boolParam(p map[string]any, key string, def bool) bool {
	if v, ok := p[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return def
}

func intParam(p map[string]any, key string, def int) int {
	if v, ok := p[key]; ok {
		switch n := v.(type) {
		case float64:
			return int(n)
		case int:
			return n
		}
	}
	return def
}

func errStatus(err error) int {
	if errors.Is(err, session.ErrAmbiguous) {
		return http.StatusConflict
	}
	if errors.Is(err, session.ErrNotFound) {
		return http.StatusNotFound
	}
	return http.StatusBadRequest
}

func errCode(err error) string {
	if errors.Is(err, session.ErrAmbiguous) {
		return "ambiguous_target"
	}
	if errors.Is(err, session.ErrNotFound) {
		return "not_found"
	}
	return "bad_request"
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func objSchema(props map[string]any, required ...string) map[string]any {
	s := map[string]any{
		"type":                 "object",
		"properties":           props,
		"additionalProperties": false,
	}
	if len(required) > 0 {
		s["required"] = required
	}
	return s
}

func buildMethodDocs() map[string]MethodDoc {
	list := []MethodDoc{
		{
			Name: "server.version", Category: "read", Description: "Return hivra-sessiond version, platform, and computer ID.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"hivra_sessiond_version": map[string]any{"type": "string"}}),
		},
		{
			Name: "server.status", Category: "read", Description: "Return daemon status, uptime, active sessions, and connected clients.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"sessions": map[string]any{"type": "integer"}}),
		},
		{
			Name: "server.stop", Category: "session.write", Description: "Gracefully stop the local session daemon.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"stopping": map[string]any{"type": "boolean"}}),
		},
		{
			Name: "session.list", Category: "read", Description: "List all active sessions, windows, blocks, and OSC 7501 status.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"sessions": map[string]any{"type": "array"}}),
		},
		{
			Name: "session.create", Category: "session.write", Description: "Create a new durable session with one window and one terminal block.",
			InputSchema: objSchema(map[string]any{
				"label": map[string]any{"type": "string"}, "window_label": map[string]any{"type": "string"},
				"cwd": map[string]any{"type": "string"}, "command": map[string]any{"type": "array"},
				"shell": map[string]any{"type": "string"}, "interactive": map[string]any{"type": "boolean"},
				"env": map[string]any{"type": "array"}, "keep_open": map[string]any{"type": "boolean"},
				"rows": map[string]any{"type": "integer"}, "cols": map[string]any{"type": "integer"},
			}),
			OutputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}}),
			RequestExample: map[string]any{"label": "api", "cwd": "/workspace"},
		},
		{
			Name: "session.view", Category: "inspect", Description: "Inspect a session layout, windows, blocks, and connected clients.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}}),
			OutputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "revision": map[string]any{"type": "integer"}}),
		},
		{
			Name: "session.set_label", Category: "session.write", Description: "Rename a session.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "label": map[string]any{"type": "string"}}, "label"),
			OutputSchema: objSchema(map[string]any{"revision": map[string]any{"type": "integer"}}),
		},
		{
			Name: "session.run", Category: "block.write", Description: "Run a command in a new window or split beside an anchor block.",
			InputSchema: objSchema(map[string]any{
				"session_id": map[string]any{"type": "string"}, "window_id": map[string]any{"type": "string"},
				"block_id": map[string]any{"type": "string"}, "split": map[string]any{"type": "string"},
				"ratio": map[string]any{"type": "integer"}, "label": map[string]any{"type": "string"},
				"window_label": map[string]any{"type": "string"}, "cwd": map[string]any{"type": "string"},
				"command": map[string]any{"type": "array"}, "shell": map[string]any{"type": "string"},
				"interactive": map[string]any{"type": "boolean"}, "env": map[string]any{"type": "array"},
				"keep_open": map[string]any{"type": "boolean"}, "focus": map[string]any{"type": "boolean"},
				"rows": map[string]any{"type": "integer"}, "cols": map[string]any{"type": "integer"},
				"wait": map[string]any{"type": "boolean"}, "capture_lines": map[string]any{"type": "integer"},
				"grep": map[string]any{"type": "string"}, "context_lines": map[string]any{"type": "integer"},
			}),
			OutputSchema: objSchema(map[string]any{
				"block_id": map[string]any{"type": "string"}, "revision": map[string]any{"type": "integer"},
				"exit_code": map[string]any{"type": "integer"}, "output": map[string]any{"type": "string"},
				"matched_lines": map[string]any{"type": "integer"}, "total_lines": map[string]any{"type": "integer"},
			}),
			RequestExample: map[string]any{"label": "tests", "split": "below", "command": []string{"npm", "test"}},
		},
		{
			Name: "block.inspect", Category: "inspect", Description: "Inspect one block's status, cwd, title, file links, and resume summary.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}}),
			OutputSchema: objSchema(map[string]any{"block_id": map[string]any{"type": "string"}}),
		},
		{
			Name: "block.write", Category: "block.write", Description: "Type raw text bytes into a terminal block.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "data": map[string]any{"type": "string"}, "data_base64": map[string]any{"type": "string"}}),
			OutputSchema: objSchema(map[string]any{"bytes": map[string]any{"type": "integer"}}),
		},
		{
			Name: "block.send_key", Category: "block.write", Description: "Send a named key (enter, ctrl+c, esc, up, etc.) into a terminal block.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "key": map[string]any{"type": "string"}}, "key"),
			OutputSchema: objSchema(map[string]any{"bytes": map[string]any{"type": "integer"}}),
		},
		{
			Name: "block.capture", Category: "read", Description: "Capture a terminal block's screen and scrollback (text, vt, or html).",
			InputSchema: objSchema(map[string]any{
				"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"},
				"format": map[string]any{"type": "string"}, "trim": map[string]any{"type": "boolean"},
				"unwrap": map[string]any{"type": "boolean"}, "lines": map[string]any{"type": "integer"},
				"grep": map[string]any{"type": "string"}, "context_lines": map[string]any{"type": "integer"},
			}),
			OutputSchema: objSchema(map[string]any{
				"content": map[string]any{"type": "string"}, "matched_lines": map[string]any{"type": "integer"}, "total_lines": map[string]any{"type": "integer"},
			}),
		},
		{
			Name: "block.wait", Category: "read", Description: "Block until a terminal block's command exits and return its exit code (and optional captured output).",
			InputSchema: objSchema(map[string]any{
				"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"},
				"capture_lines": map[string]any{"type": "integer"},
				"grep": map[string]any{"type": "string"}, "context_lines": map[string]any{"type": "integer"},
			}),
			OutputSchema: objSchema(map[string]any{
				"exit_code": map[string]any{"type": "integer"}, "output": map[string]any{"type": "string"},
				"matched_lines": map[string]any{"type": "integer"}, "total_lines": map[string]any{"type": "integer"},
			}),
		},
		{
			Name: "block.resize", Category: "block.write", Description: "Resize a block's PTY dimensions or split ratio.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "rows": map[string]any{"type": "integer"}, "cols": map[string]any{"type": "integer"}, "ratio": map[string]any{"type": "integer"}}),
			OutputSchema: objSchema(map[string]any{"block_id": map[string]any{"type": "string"}}),
		},
		{
			Name: "block.set_label", Category: "block.write", Description: "Rename a terminal block.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "label": map[string]any{"type": "string"}}, "label"),
			OutputSchema: objSchema(map[string]any{"block_id": map[string]any{"type": "string"}}),
		},
		{
			Name: "block.zoom", Category: "block.write", Description: "Toggle zoom on a terminal block.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}}),
			OutputSchema: objSchema(map[string]any{"zoomed": map[string]any{"type": "boolean"}}),
		},
		{
			Name: "block.close", Category: "block.write", Description: "Terminate and close a terminal block.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}}),
			OutputSchema: objSchema(map[string]any{"closed": map[string]any{"type": "boolean"}}),
		},
		{
			Name: "block.acknowledge", Category: "block.write", Description: "Clear done/error OSC 7501 status records on a block once seen.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}}),
			OutputSchema: objSchema(map[string]any{"cleared_ids": map[string]any{"type": "array"}}),
		},
		{
			Name: "inbox.list", Category: "read", Description: "List all blocked, done, and error OSC 7501 records needing attention.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"items": map[string]any{"type": "array"}}),
		},
		{
			Name: "inbox.clear_done", Category: "block.write", Description: "Clear all finished and failed inbox items across sessions while keeping waiting/blocked items.",
			InputSchema: objSchema(map[string]any{}),
			OutputSchema: objSchema(map[string]any{
				"cleared":   map[string]any{"type": "integer"},
				"block_ids": map[string]any{"type": "array"},
			}),
		},
		{
			Name: "forward.open", Category: "forward.open", Description: "Open a local or Hivra preview port forward for a running service.",
			InputSchema: objSchema(map[string]any{"session_id": map[string]any{"type": "string"}, "block_id": map[string]any{"type": "string"}, "port": map[string]any{"type": "integer"}, "shared": map[string]any{"type": "boolean"}}, "port"),
			OutputSchema: objSchema(map[string]any{"forward_id": map[string]any{"type": "string"}, "url": map[string]any{"type": "string"}}),
		},
		{
			Name: "forward.list", Category: "read", Description: "List active port forwards and preview links.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"forwards": map[string]any{"type": "array"}}),
		},
		{
			Name: "forward.close", Category: "forward.open", Description: "Close a port forward by forward_id or port number.",
			InputSchema: objSchema(map[string]any{"target": map[string]any{"type": "string"}}, "target"),
			OutputSchema: objSchema(map[string]any{"closed": map[string]any{"type": "boolean"}}),
		},
		{
			Name: "ui.prompt", Category: "ui.prompt", Description: "Ask the user a non-blocking input, pick, or confirm question in Hivra's command palette.",
			InputSchema: objSchema(map[string]any{
				"kind": map[string]any{"type": "string"}, "title": map[string]any{"type": "string"},
				"placeholder": map[string]any{"type": "string"}, "value": map[string]any{"type": "string"},
				"confirm": map[string]any{"type": "string"}, "items": map[string]any{"type": "array"},
				"multiple": map[string]any{"type": "boolean"}, "timeout_sec": map[string]any{"type": "integer"},
			}, "kind", "title"),
			OutputSchema: objSchema(map[string]any{"cancelled": map[string]any{"type": "boolean"}}),
		},
		{
			Name: "ui.pending", Category: "read", Description: "List pending command-palette prompts awaiting user input.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"prompts": map[string]any{"type": "array"}}),
		},
		{
			Name: "ui.answer", Category: "ui.prompt", Description: "Submit a user's answer or cancellation for a pending palette prompt.",
			InputSchema: objSchema(map[string]any{
				"prompt_id": map[string]any{"type": "string"}, "cancelled": map[string]any{"type": "boolean"},
				"reason": map[string]any{"type": "string"}, "value": map[string]any{"type": "string"},
				"values": map[string]any{"type": "array"}, "confirmed": map[string]any{"type": "boolean"},
			}, "prompt_id"),
			OutputSchema: objSchema(map[string]any{"answered": map[string]any{"type": "boolean"}}),
		},
		{
			Name: "action.list", Category: "read", Description: "List declarative custom actions registered with the daemon.",
			InputSchema: objSchema(map[string]any{}), OutputSchema: objSchema(map[string]any{"actions": map[string]any{"type": "array"}}),
		},
		{
			Name: "action.run", Category: "block.write", Description: "Run a named custom action with strictly validated arguments.",
			InputSchema: objSchema(map[string]any{"name": map[string]any{"type": "string"}, "args": map[string]any{"type": "object"}}, "name"),
			OutputSchema: objSchema(map[string]any{"output": map[string]any{"type": "string"}}),
		},
		{
			Name: "file.read", Category: "cp.workspace", Description: "Read a file from the host/computer over the session transport.",
			InputSchema: objSchema(map[string]any{"path": map[string]any{"type": "string"}}, "path"),
			OutputSchema: objSchema(map[string]any{"content_base64": map[string]any{"type": "string"}}),
		},
		{
			Name: "file.write", Category: "cp.workspace", Description: "Write a file to the host/computer over the session transport.",
			InputSchema: objSchema(map[string]any{"path": map[string]any{"type": "string"}, "content_base64": map[string]any{"type": "string"}}, "path", "content_base64"),
			OutputSchema: objSchema(map[string]any{"bytes": map[string]any{"type": "integer"}}),
		},
	}

	out := make(map[string]MethodDoc, len(list))
	for _, d := range list {
		out[d.Name] = d
	}
	return out
}

func applyCaptureGrep(out string, p map[string]any) (string, int, int, bool) {
	needle := strings.TrimSpace(strParam(p, "grep"))
	if needle == "" {
		return out, 0, 0, false
	}
	ctxLines := intParam(p, "context_lines", 0)
	if ctxLines < 0 {
		ctxLines = 0
	} else if ctxLines > 10 {
		ctxLines = 10
	}
	filtered, matched, total := filterCapturedLines(out, needle, ctxLines)
	return filtered, matched, total, true
}

func filterCapturedLines(content, needle string, contextLines int) (string, int, int) {
	if content == "" {
		return "", 0, 0
	}
	lines := strings.Split(content, "\n")
	lowerNeedle := strings.ToLower(needle)
	keep := make([]bool, len(lines))
	matched := 0
	for i, line := range lines {
		if strings.Contains(strings.ToLower(line), lowerNeedle) {
			matched++
			start := i - contextLines
			if start < 0 {
				start = 0
			}
			end := i + contextLines
			if end >= len(lines) {
				end = len(lines) - 1
			}
			for j := start; j <= end; j++ {
				keep[j] = true
			}
		}
	}
	if matched == 0 {
		return "", 0, len(lines)
	}
	var out []string
	for i, line := range lines {
		if keep[i] {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n"), matched, len(lines)
}
