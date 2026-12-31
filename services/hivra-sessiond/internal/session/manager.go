package session

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/osc"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/pty"
)

var (
	ErrNotFound  = errors.New("target not found")
	ErrAmbiguous = errors.New("target is ambiguous")
)

type AmbiguousError struct {
	Kind    string
	Query   string
	Matches []string
}

func (e *AmbiguousError) Error() string {
	return fmt.Sprintf("%s target %q is ambiguous (%s)", e.Kind, e.Query, strings.Join(e.Matches, ", "))
}

func (e *AmbiguousError) Unwrap() error { return ErrAmbiguous }

func newPrefixedID(prefix string) string {
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	buf[6] = (buf[6] & 0x0f) | 0x40
	buf[8] = (buf[8] & 0x3f) | 0x80
	h := hex.EncodeToString(buf)
	return fmt.Sprintf("%s:%s-%s-%s-%s-%s", prefix, h[0:8], h[8:12], h[12:16], h[16:20], h[20:32])
}

type Event struct {
	Type        string         `json:"type"`
	Timestamp   string         `json:"timestamp"`
	ComputerID  string         `json:"computer_id,omitempty"`
	SessionID   string         `json:"session_id,omitempty"`
	WindowID    string         `json:"window_id,omitempty"`
	BlockID     string         `json:"block_id,omitempty"`
	CreatorName string         `json:"creator_name,omitempty"`
	Payload     map[string]any `json:"payload,omitempty"`
}

type BlockSummary struct {
	BlockID       string                      `json:"block_id"`
	WindowID      string                      `json:"window_id"`
	SessionID     string                      `json:"session_id"`
	CreatorName   string                      `json:"creator_name"`
	Label         string                      `json:"label"`
	Cwd           string                      `json:"cwd,omitempty"`
	Title         string                      `json:"title,omitempty"`
	SplitDir      string                      `json:"split_dir,omitempty"`
	Ratio         int                         `json:"ratio,omitempty"`
	Zoomed        bool                        `json:"zoomed,omitempty"`
	Exited        bool                        `json:"exited"`
	ExitCode      *int                        `json:"exit_code,omitempty"`
	KeepOpen      bool                        `json:"keep_open,omitempty"`
	StatusRecords map[string]osc.StatusRecord `json:"status_records"`
	Effective     *osc.StatusRecord           `json:"effective_status,omitempty"`
	Resume        *osc.ResumeSummary          `json:"resume,omitempty"`
	FileLinks     []string                    `json:"file_links,omitempty"`
}

type WindowSummary struct {
	WindowID      string         `json:"window_id"`
	Label         string         `json:"label"`
	ActiveBlockID string         `json:"active_block_id"`
	Blocks        []BlockSummary `json:"blocks"`
}

type ClientInfo struct {
	ClientID    string `json:"client_id"`
	Label       string `json:"label,omitempty"`
	Kind        string `json:"kind"`
	Platform    string `json:"platform,omitempty"`
	Version     string `json:"version,omitempty"`
	Principal   string `json:"principal,omitempty"`
	ConnectedAt string `json:"connected_at"`
}

type SessionView struct {
	ComputerID     string          `json:"computer_id"`
	SessionID      string          `json:"session_id"`
	Label          string          `json:"label"`
	Revision       int             `json:"revision"`
	ActiveWindowID string          `json:"active_window_id"`
	Windows        []WindowSummary `json:"windows"`
	Clients        []ClientInfo    `json:"clients"`
}

type InboxItem struct {
	ComputerID string           `json:"computer_id"`
	SessionID  string           `json:"session_id"`
	SessionLbl string           `json:"session_label"`
	WindowID   string           `json:"window_id"`
	BlockID    string           `json:"block_id"`
	BlockLbl   string           `json:"block_label"`
	Record     osc.StatusRecord `json:"record"`
}

type PortForward struct {
	ForwardID string `json:"forward_id"`
	SessionID string `json:"session_id,omitempty"`
	BlockID   string `json:"block_id,omitempty"`
	LocalPort int    `json:"local_port"`
	Shared    bool   `json:"shared"`
	URL       string `json:"url"`
	CreatedAt string `json:"created_at"`
}

type PromptKind string

const (
	PromptInput   PromptKind = "input"
	PromptPick    PromptKind = "pick"
	PromptConfirm PromptKind = "confirm"
)

type PickItem struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Subtitle string `json:"subtitle,omitempty"`
	Icon     string `json:"icon,omitempty"`
	Detail   string `json:"detail,omitempty"`
	Selected bool   `json:"selected,omitempty"`
}

type PromptRequest struct {
	PromptID    string     `json:"prompt_id"`
	Kind        PromptKind `json:"kind"`
	Title       string     `json:"title"`
	Placeholder string     `json:"placeholder,omitempty"`
	Value       string     `json:"value,omitempty"`
	ConfirmText string     `json:"confirm,omitempty"`
	Items       []PickItem `json:"items,omitempty"`
	Multiple    bool       `json:"multiple,omitempty"`
	TimeoutSec  int        `json:"timeout_sec"`
	CreatedAt   string     `json:"created_at"`
}

type PromptResponse struct {
	PromptID  string   `json:"prompt_id"`
	Cancelled bool     `json:"cancelled"`
	Reason    string   `json:"reason,omitempty"`
	Value     string   `json:"value,omitempty"`
	Values    []string `json:"values,omitempty"`
	Confirmed bool     `json:"confirmed,omitempty"`
}

type CustomAction struct {
	Name        string            `json:"name"`
	Title       string            `json:"title"`
	Description string            `json:"description,omitempty"`
	Category    string            `json:"category,omitempty"`
	Args        map[string]string `json:"args,omitempty"`
	Command     []string          `json:"command"`
}

type SpawnOptions struct {
	SessionTarget string
	WindowTarget  string
	AnchorBlock   string
	SplitDir      string
	Ratio         int
	Label         string
	WindowLabel   string
	Cwd           string
	Command       []string
	Shell         string
	Interactive   bool
	Env           []string
	KeepOpen      bool
	Focus         bool
	Rows          uint16
	Cols          uint16
}

type Block struct {
	mu          sync.Mutex
	ID          string
	WindowID    string
	SessionID   string
	CreatorName string
	Label       string
	Cwd         string
	Title       string
	SplitDir    string
	Ratio       int
	Zoomed      bool
	KeepOpen    bool
	Exited      bool
	ExitCode    *int

	resumeToken string
	ptyHandle   *pty.Handle
	masterClose sync.Once
	reaping     bool
	scrollback  *pty.RingBuffer
	scanner     *osc.Scanner
	statusStore        *osc.StatusStore
	resumeRec          *osc.ResumeRecord
	restoredResumeArgv []string
	fileLinks          []string

	doneCh        chan struct{}
	streamMu      sync.Mutex
	streams       map[int]chan []byte
	streamsClosed bool
	nextSub       int
}

func (b *Block) SubscribeOutput() (int, <-chan []byte, []byte, bool) {
	b.streamMu.Lock()
	defer b.streamMu.Unlock()
	sb := b.scrollback.Bytes()
	if b.streamsClosed {
		closedCh := make(chan []byte)
		close(closedCh)
		return -1, closedCh, sb, true
	}
	id := b.nextSub
	b.nextSub++
	ch := make(chan []byte, 64)
	b.streams[id] = ch
	return id, ch, sb, false
}

func (b *Block) UnsubscribeOutput(id int) {
	if id < 0 {
		return
	}
	b.streamMu.Lock()
	defer b.streamMu.Unlock()
	if ch, ok := b.streams[id]; ok {
		delete(b.streams, id)
		close(ch)
	}
}

func (b *Block) writeScrollbackAndBroadcast(chunk []byte) {
	b.streamMu.Lock()
	defer b.streamMu.Unlock()
	_, _ = b.scrollback.Write(chunk)
	if len(b.streams) == 0 {
		return
	}
	cp := make([]byte, len(chunk))
	copy(cp, chunk)
	for _, ch := range b.streams {
		select {
		case ch <- cp:
		default:
		}
	}
}

func (b *Block) closeAllStreams() {
	b.streamMu.Lock()
	defer b.streamMu.Unlock()
	if b.streamsClosed {
		return
	}
	b.streamsClosed = true
	for id, ch := range b.streams {
		delete(b.streams, id)
		close(ch)
	}
}

func (b *Block) WriteInput(data []byte) error {
	b.mu.Lock()
	h := b.ptyHandle
	exited := b.Exited
	b.mu.Unlock()
	if exited || h == nil || h.Master == nil {
		return errors.New("terminal process has exited")
	}
	_, err := h.Master.Write(data)
	return err
}

func (b *Block) closeMaster() {
	if b.ptyHandle != nil && b.ptyHandle.Master != nil {
		b.masterClose.Do(func() {
			_ = b.ptyHandle.Master.Close()
		})
	}
}

func (b *Block) Resize(rows, cols uint16) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.Exited || b.reaping || b.ptyHandle == nil || b.ptyHandle.Master == nil {
		return nil
	}
	return pty.SetWinsize(b.ptyHandle.Master, rows, cols)
}

func (b *Block) Capture(opts pty.CaptureOptions) string {
	return b.scrollback.Capture(opts)
}

func (b *Block) Wait() (int, error) {
	return b.WaitContext(context.Background())
}

func (b *Block) WaitContext(ctx context.Context) (int, error) {
	select {
	case <-b.doneCh:
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.ExitCode == nil {
			return 0, nil
		}
		return *b.ExitCode, nil
	case <-ctx.Done():
		return -1, ctx.Err()
	}
}

func (b *Block) Summary() BlockSummary {
	b.mu.Lock()
	defer b.mu.Unlock()
	snap := b.statusStore.Snapshot()
	var effPtr *osc.StatusRecord
	if eff, ok := b.statusStore.EffectiveRecord(); ok {
		effPtr = &eff
	}
	var resPtr *osc.ResumeSummary
	if b.resumeRec != nil {
		cp := b.resumeRec.Summary
		resPtr = &cp
	}
	var ec *int
	if b.ExitCode != nil {
		v := *b.ExitCode
		ec = &v
	}
	links := append([]string(nil), b.fileLinks...)
	return BlockSummary{
		BlockID:       b.ID,
		WindowID:      b.WindowID,
		SessionID:     b.SessionID,
		CreatorName:   b.CreatorName,
		Label:         b.Label,
		Cwd:           b.Cwd,
		Title:         b.Title,
		SplitDir:      b.SplitDir,
		Ratio:         b.Ratio,
		Zoomed:        b.Zoomed,
		Exited:        b.Exited,
		ExitCode:      ec,
		KeepOpen:      b.KeepOpen,
		StatusRecords: snap,
		Effective:     effPtr,
		Resume:        resPtr,
		FileLinks:     links,
	}
}

type Window struct {
	ID            string
	Label         string
	ActiveBlockID string
	Blocks        []*Block
}

type Session struct {
	ID             string
	Label          string
	Revision       int
	ActiveWindowID string
	Windows        []*Window
}

type ManagerConfig struct {
	ComputerID      string
	SocketPath      string
	StatePath       string
	ResumeRules     map[string]osc.ResumeTrustRule
	ProcessVerifier osc.ProcessVerifier
	Actions         map[string]CustomAction
}

type Manager struct {
	mu              sync.RWMutex
	writeMu         sync.Mutex
	persistMu       sync.Mutex
	persistTimer    *time.Timer
	persistDirty    bool
	suppressPersist bool
	closed          bool
	cfg             ManagerConfig
	sessions   []*Session
	clients    map[string]ClientInfo
	forwards   map[string]PortForward
	prompts    map[string]promptEntry
	actions    map[string]CustomAction
	evMu       sync.Mutex
	evSubs     map[int]chan Event
	nextEvSub  int
	startedAt  time.Time
	lastActive time.Time
}

type promptEntry struct {
	req  PromptRequest
	resp chan PromptResponse
}

func NewManager(cfg ManagerConfig) *Manager {
	if cfg.ComputerID == "" {
		host, _ := os.Hostname()
		if host == "" {
			host = "localhost"
		}
		cfg.ComputerID = "computer:" + host
	}
	if cfg.ResumeRules == nil {
		cfg.ResumeRules = osc.DefaultTrustRules()
	}
	actions := make(map[string]CustomAction)
	for k, v := range cfg.Actions {
		actions[k] = v
	}
	now := time.Now().UTC()
	return &Manager{
		cfg:        cfg,
		clients:    make(map[string]ClientInfo),
		forwards:   make(map[string]PortForward),
		prompts:    make(map[string]promptEntry),
		actions:    actions,
		evSubs:     make(map[int]chan Event),
		startedAt:  now,
		lastActive: now,
	}
}

func (m *Manager) ComputerID() string   { return m.cfg.ComputerID }
func (m *Manager) StartedAt() time.Time { return m.startedAt }

func (m *Manager) SubscribeEvents() (int, <-chan Event) {
	m.evMu.Lock()
	defer m.evMu.Unlock()
	id := m.nextEvSub
	m.nextEvSub++
	ch := make(chan Event, 128)
	m.evSubs[id] = ch
	return id, ch
}

func (m *Manager) UnsubscribeEvents(id int) {
	m.evMu.Lock()
	defer m.evMu.Unlock()
	if ch, ok := m.evSubs[id]; ok {
		delete(m.evSubs, id)
		close(ch)
	}
}

func (m *Manager) emit(ev Event) {
	ev.Timestamp = time.Now().UTC().Format(time.RFC3339Nano)
	ev.ComputerID = m.cfg.ComputerID
	m.evMu.Lock()
	defer m.evMu.Unlock()
	for _, ch := range m.evSubs {
		select {
		case ch <- ev:
		default:
		}
	}
}

func (m *Manager) RegisterClient(kind, label, platform, version, principal string) ClientInfo {
	m.mu.Lock()
	info := ClientInfo{
		ClientID:    newPrefixedID("client"),
		Label:       label,
		Kind:        kind,
		Platform:    platform,
		Version:     version,
		Principal:   principal,
		ConnectedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	m.clients[info.ClientID] = info
	m.lastActive = time.Now().UTC()
	m.mu.Unlock()
	m.emit(Event{Type: "client_joined", Payload: map[string]any{"client": info}})
	return info
}

func (m *Manager) UnregisterClient(clientID string) {
	m.mu.Lock()
	delete(m.clients, clientID)
	m.lastActive = time.Now().UTC()
	m.mu.Unlock()
	m.emit(Event{Type: "client_left", Payload: map[string]any{"client_id": clientID}})
}

func (m *Manager) ActiveCounts() (sessions int, clients int, idleFor time.Duration) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.sessions), len(m.clients), time.Since(m.lastActive)
}

func (m *Manager) LiveSessionCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	live := 0
	for _, s := range m.sessions {
		hasLive := false
		for _, w := range s.Windows {
			for _, b := range w.Blocks {
				b.mu.Lock()
				exited := b.Exited
				b.mu.Unlock()
				if !exited {
					hasLive = true
					break
				}
			}
			if hasLive {
				break
			}
		}
		if hasLive {
			live++
		}
	}
	return live
}

func (m *Manager) ListSessions() []SessionView {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]SessionView, 0, len(m.sessions))
	for _, s := range m.sessions {
		out = append(out, m.sessionViewLocked(s))
	}
	return out
}

func (m *Manager) sessionViewLocked(s *Session) SessionView {
	wins := make([]WindowSummary, 0, len(s.Windows))
	for _, w := range s.Windows {
		blocks := make([]BlockSummary, 0, len(w.Blocks))
		for _, b := range w.Blocks {
			blocks = append(blocks, b.Summary())
		}
		wins = append(wins, WindowSummary{
			WindowID:      w.ID,
			Label:         w.Label,
			ActiveBlockID: w.ActiveBlockID,
			Blocks:        blocks,
		})
	}
	clients := make([]ClientInfo, 0, len(m.clients))
	for _, c := range m.clients {
		clients = append(clients, c)
	}
	sort.Slice(clients, func(i, j int) bool { return clients[i].ClientID < clients[j].ClientID })
	return SessionView{
		ComputerID:     m.cfg.ComputerID,
		SessionID:      s.ID,
		Label:          s.Label,
		Revision:       s.Revision,
		ActiveWindowID: s.ActiveWindowID,
		Windows:        wins,
		Clients:        clients,
	}
}

func (m *Manager) ResolveSession(query string) (*Session, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.resolveSessionLocked(query)
}

func (m *Manager) GetSessionView(query string) (SessionView, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, err := m.resolveSessionLocked(query)
	if err != nil {
		return SessionView{}, err
	}
	return m.sessionViewLocked(s), nil
}

func (m *Manager) resolveSessionLocked(query string) (*Session, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		if len(m.sessions) == 0 {
			return nil, ErrNotFound
		}
		return m.sessions[0], nil
	}
	for _, s := range m.sessions {
		if s.ID == q {
			return s, nil
		}
		if strings.HasPrefix(q, "block:") {
			for _, w := range s.Windows {
				for _, b := range w.Blocks {
					if b.ID == q {
						return s, nil
					}
				}
			}
		}
	}
	var labelMatches []*Session
	for _, s := range m.sessions {
		if s.Label != "" && strings.EqualFold(s.Label, q) {
			labelMatches = append(labelMatches, s)
		}
	}
	if len(labelMatches) == 1 {
		return labelMatches[0], nil
	}
	if len(labelMatches) > 1 {
		ids := make([]string, len(labelMatches))
		for i, s := range labelMatches {
			ids[i] = fmt.Sprintf("%s (%s)", s.Label, shortID(s.ID))
		}
		return nil, &AmbiguousError{Kind: "session", Query: q, Matches: ids}
	}
	if pos, err := strconv.Atoi(q); err == nil && pos >= 1 && pos <= len(m.sessions) {
		return m.sessions[pos-1], nil
	}
	if len(q) >= 4 {
		var suffixMatches []*Session
		for _, s := range m.sessions {
			if strings.HasSuffix(strings.ToLower(s.ID), strings.ToLower(q)) {
				suffixMatches = append(suffixMatches, s)
			}
		}
		if len(suffixMatches) == 1 {
			return suffixMatches[0], nil
		}
		if len(suffixMatches) > 1 {
			ids := make([]string, len(suffixMatches))
			for i, s := range suffixMatches {
				ids[i] = shortID(s.ID)
			}
			return nil, &AmbiguousError{Kind: "session", Query: q, Matches: ids}
		}
	}
	return nil, ErrNotFound
}

func (m *Manager) ResolveBlock(sessionQuery, blockQuery string) (*Session, *Window, *Block, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.resolveBlockLocked(sessionQuery, blockQuery)
}

func (m *Manager) resolveBlockLocked(sessionQuery, blockQuery string) (*Session, *Window, *Block, error) {
	bq := strings.TrimSpace(blockQuery)
	if strings.HasPrefix(bq, "block:") {
		for _, s := range m.sessions {
			for _, w := range s.Windows {
				for _, b := range w.Blocks {
					if b.ID == bq {
						return s, w, b, nil
					}
				}
			}
		}
		return nil, nil, nil, ErrNotFound
	}

	var scope []*Session
	if sessionQuery != "" {
		s, err := m.resolveSessionLocked(sessionQuery)
		if err != nil {
			return nil, nil, nil, err
		}
		scope = []*Session{s}
	} else {
		scope = m.sessions
	}

	if bq == "" {
		if len(scope) == 0 {
			return nil, nil, nil, ErrNotFound
		}
		s := scope[0]
		for _, w := range s.Windows {
			if w.ID == s.ActiveWindowID && len(w.Blocks) > 0 {
				for _, b := range w.Blocks {
					if b.ID == w.ActiveBlockID {
						return s, w, b, nil
					}
				}
				return s, w, w.Blocks[0], nil
			}
		}
		return nil, nil, nil, ErrNotFound
	}

	type found struct {
		s *Session
		w *Window
		b *Block
	}
	var labelMatches []found
	for _, s := range scope {
		for _, w := range s.Windows {
			for _, b := range w.Blocks {
				if b.Label != "" && strings.EqualFold(b.Label, bq) {
					labelMatches = append(labelMatches, found{s, w, b})
				}
			}
		}
	}
	if len(labelMatches) == 1 {
		return labelMatches[0].s, labelMatches[0].w, labelMatches[0].b, nil
	}
	if len(labelMatches) > 1 {
		ids := make([]string, len(labelMatches))
		for i, f := range labelMatches {
			ids[i] = fmt.Sprintf("%s (%s)", f.b.Label, shortID(f.b.ID))
		}
		return nil, nil, nil, &AmbiguousError{Kind: "block", Query: bq, Matches: ids}
	}

	if len(bq) >= 4 {
		var suffixMatches []found
		for _, s := range scope {
			for _, w := range s.Windows {
				for _, b := range w.Blocks {
					if strings.HasSuffix(strings.ToLower(b.ID), strings.ToLower(bq)) {
						suffixMatches = append(suffixMatches, found{s, w, b})
					}
				}
			}
		}
		if len(suffixMatches) == 1 {
			return suffixMatches[0].s, suffixMatches[0].w, suffixMatches[0].b, nil
		}
		if len(suffixMatches) > 1 {
			ids := make([]string, len(suffixMatches))
			for i, f := range suffixMatches {
				ids[i] = shortID(f.b.ID)
			}
			return nil, nil, nil, &AmbiguousError{Kind: "block", Query: bq, Matches: ids}
		}
	}
	return nil, nil, nil, ErrNotFound
}

func shortID(id string) string {
	if len(id) <= 6 {
		return id
	}
	return id[len(id)-6:]
}

func (m *Manager) CreateSession(opts SpawnOptions) (SessionView, *Block, error) {
	sessID := newPrefixedID("session")
	winID := newPrefixedID("window")
	sessLabel := opts.Label
	if sessLabel == "" {
		sessLabel = "session-" + shortID(sessID)
	}
	winLabel := opts.WindowLabel
	if winLabel == "" {
		winLabel = "main"
	}

	blk, err := m.spawnBlock(sessID, winID, opts)
	if err != nil {
		return SessionView{}, nil, err
	}

	w := &Window{
		ID:            winID,
		Label:         winLabel,
		ActiveBlockID: blk.ID,
		Blocks:        []*Block{blk},
	}
	s := &Session{
		ID:             sessID,
		Label:          sessLabel,
		Revision:       1,
		ActiveWindowID: winID,
		Windows:        []*Window{w},
	}

	m.mu.Lock()
	m.sessions = append(m.sessions, s)
	m.lastActive = time.Now().UTC()
	view := m.sessionViewLocked(s)
	m.mu.Unlock()

	m.emit(Event{
		Type:      "session_created",
		SessionID: view.SessionID,
		Payload:   map[string]any{"session": map[string]any{"session_id": view.SessionID, "label": view.Label}},
	})
	m.persistState()
	return view, blk, nil
}

func (m *Manager) RunOrSplitBlock(opts SpawnOptions) (SessionView, *Block, error) {
	m.mu.Lock()
	var s *Session
	var targetWin *Window
	var err error

	if opts.AnchorBlock != "" {
		s, targetWin, _, err = m.resolveBlockLocked(opts.SessionTarget, opts.AnchorBlock)
		if err != nil {
			m.mu.Unlock()
			return SessionView{}, nil, err
		}
	} else if opts.SessionTarget != "" {
		s, err = m.resolveSessionLocked(opts.SessionTarget)
		if err != nil {
			m.mu.Unlock()
			return SessionView{}, nil, err
		}
	} else if len(m.sessions) > 0 {
		s = m.sessions[0]
	} else {
		m.mu.Unlock()
		return m.CreateSession(opts)
	}

	if opts.SplitDir != "" && targetWin == nil {
		for _, w := range s.Windows {
			if w.ID == s.ActiveWindowID {
				targetWin = w
				break
			}
		}
		if targetWin == nil && len(s.Windows) > 0 {
			targetWin = s.Windows[0]
		}
	}
	sessID := s.ID
	var winID string
	newWindow := targetWin == nil || opts.SplitDir == ""
	if newWindow {
		winID = newPrefixedID("window")
	} else {
		winID = targetWin.ID
	}
	m.mu.Unlock()

	blk, err := m.spawnBlock(sessID, winID, opts)
	if err != nil {
		return SessionView{}, nil, err
	}

	m.mu.Lock()
	// Re-verify session still exists after unlocked spawnBlock to avoid leaking orphaned PTYs.
	stillAlive := false
	for _, cs := range m.sessions {
		if cs.ID == sessID {
			stillAlive = true
			s = cs
			break
		}
	}
	if !stillAlive {
		m.mu.Unlock()
		blk.mu.Lock()
		if blk.ptyHandle != nil && blk.ptyHandle.Cmd != nil && blk.ptyHandle.Cmd.Process != nil {
			_ = syscall.Kill(-blk.ptyHandle.Cmd.Process.Pid, syscall.SIGKILL)
			blk.closeMaster()
		}
		blk.mu.Unlock()
		return SessionView{}, nil, ErrNotFound
	}
	if newWindow {
		wLbl := opts.WindowLabel
		if wLbl == "" {
			wLbl = blk.Label
		}
		targetWin = &Window{
			ID:            winID,
			Label:         wLbl,
			ActiveBlockID: blk.ID,
			Blocks:        []*Block{blk},
		}
		s.Windows = append(s.Windows, targetWin)
		if opts.Focus {
			s.ActiveWindowID = winID
		}
	} else {
		var matchedWin *Window
		for _, cw := range s.Windows {
			if cw.ID == winID {
				matchedWin = cw
				break
			}
		}
		if matchedWin == nil {
			matchedWin = &Window{ID: winID, Label: blk.Label, ActiveBlockID: blk.ID}
			s.Windows = append(s.Windows, matchedWin)
		}
		targetWin = matchedWin
		targetWin.Blocks = append(targetWin.Blocks, blk)
		if opts.Focus {
			targetWin.ActiveBlockID = blk.ID
		}
	}
	s.Revision++
	m.lastActive = time.Now().UTC()
	view := m.sessionViewLocked(s)
	winLabel := targetWin.Label
	blk.mu.Lock()
	blkLabel := blk.Label
	blk.mu.Unlock()
	m.mu.Unlock()

	if newWindow {
		m.emit(Event{Type: "window_created", SessionID: s.ID, WindowID: targetWin.ID, Payload: map[string]any{"window_id": targetWin.ID, "label": winLabel}})
	}
	m.emit(Event{Type: "block_created", SessionID: s.ID, WindowID: targetWin.ID, BlockID: blk.ID, CreatorName: blk.CreatorName, Payload: map[string]any{"block_id": blk.ID, "label": blkLabel}})
	m.emit(Event{Type: "session_view_changed", SessionID: s.ID, Payload: map[string]any{"revision": view.Revision}})
	m.persistState()
	return view, blk, nil
}

func (m *Manager) spawnBlock(sessID, winID string, opts SpawnOptions) (*Block, error) {
	blkID := newPrefixedID("block")
	token, err := osc.GenerateResumeToken()
	if err != nil {
		return nil, err
	}

	cwd := opts.Cwd
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	if cwd == "" {
		cwd = os.Getenv("HOME")
	}

	shellPath, err := resolveAllowedShell(opts.Shell)
	if err != nil {
		return nil, err
	}
	if err := validateCommandArgv(opts.Command); err != nil {
		return nil, err
	}

	var cmd *exec.Cmd
	if len(opts.Command) == 0 {
		if shellPath == "none" {
			return nil, errors.New("command is required when shell is \"none\"")
		}
		cmd = exec.Command(shellPath, "-l")
	} else if opts.Interactive && shellPath != "none" {
		if filepath.Base(shellPath) == "fish" {
			argv := make([]string, 0, len(opts.Command)+4)
			argv = append(argv, "-li", "-c", "exec $argv", "--")
			argv = append(argv, opts.Command...)
			cmd = exec.Command(shellPath, argv...)
		} else {
			argv := make([]string, 0, len(opts.Command)+3)
			argv = append(argv, "-lic", "exec \"$@\"", "--")
			argv = append(argv, opts.Command...)
			cmd = exec.Command(shellPath, argv...)
		}
	} else {
		cmd = exec.Command(opts.Command[0], opts.Command[1:]...)
	}

	cmd.Dir = cwd
	env := make([]string, 0, len(os.Environ())+6)
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "HIVRA_SESSIOND_TOKEN=") ||
			strings.HasPrefix(entry, "LISTEN_FDS=") ||
			strings.HasPrefix(entry, "LISTEN_PID=") {
			continue
		}
		env = append(env, entry)
	}
	env = append(env,
		"TERM=xterm-256color",
		"HIVRA_COMPUTER="+m.cfg.ComputerID,
		"HIVRA_SESSION="+sessID,
		"HIVRA_BLOCK="+blkID,
		"HIVRA_SERVER="+m.cfg.SocketPath,
		"HIVRA_RESUME_TOKEN="+token,
	)
	for _, kv := range opts.Env {
		if strings.ContainsRune(kv, 0) {
			return nil, errors.New("invalid NUL byte in env entry")
		}
		key := kv
		hasVal := false
		if k, _, ok := strings.Cut(kv, "="); ok {
			key = k
			hasVal = true
		}
		if isBlockedEnvKey(key) {
			return nil, fmt.Errorf("environment variable %q cannot be overridden", key)
		}
		if hasVal {
			env = append(env, kv)
		} else if v, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+v)
		}
	}
	cmd.Env = env

	rows, cols := opts.Rows, opts.Cols
	if rows == 0 {
		rows = 24
	}
	if cols == 0 {
		cols = 80
	}
	h, err := pty.Start(cmd, rows, cols)
	if err != nil {
		return nil, err
	}

	lbl := opts.Label
	if lbl == "" {
		if len(opts.Command) > 0 {
			lbl = filepath.Base(opts.Command[0])
		} else {
			lbl = "shell"
		}
	}
	ratio := opts.Ratio
	if ratio <= 0 || ratio >= 100 {
		ratio = 50
	}

	b := &Block{
		ID:          blkID,
		WindowID:    winID,
		SessionID:   sessID,
		CreatorName: "hivra.terminal",
		Label:       lbl,
		Cwd:         cwd,
		SplitDir:    opts.SplitDir,
		Ratio:       ratio,
		KeepOpen:    opts.KeepOpen,
		resumeToken: token,
		ptyHandle:   h,
		scrollback:  pty.NewRingBuffer(pty.DefaultMaxScrollbackBytes),
		scanner:     osc.NewScanner(),
		statusStore: osc.NewStatusStore(),
		doneCh:      make(chan struct{}),
		streams:     make(map[int]chan []byte),
	}

	go m.pumpBlock(b)
	return b, nil
}

func resolveAllowedShell(requested string) (string, error) {
	trimmed := strings.TrimSpace(requested)
	if trimmed == "" {
		if envShell, ok := canonicalAllowedShell(strings.TrimSpace(os.Getenv("SHELL"))); ok {
			return envShell, nil
		}
		return "/bin/sh", nil
	}
	if trimmed == "none" {
		return "none", nil
	}
	if canonical, ok := canonicalAllowedShell(trimmed); ok {
		return canonical, nil
	}
	return "", fmt.Errorf("unsupported shell %q", trimmed)
}

func canonicalAllowedShell(candidate string) (string, bool) {
	switch candidate {
	case "/bin/sh", "sh":
		return "/bin/sh", true
	case "/bin/bash", "bash":
		return "/bin/bash", true
	case "/usr/bin/bash":
		return "/usr/bin/bash", true
	case "/bin/zsh", "zsh":
		return "/bin/zsh", true
	case "/usr/bin/zsh":
		return "/usr/bin/zsh", true
	case "/bin/dash", "dash":
		return "/bin/dash", true
	case "/usr/bin/dash":
		return "/usr/bin/dash", true
	case "/usr/bin/fish", "fish":
		return "/usr/bin/fish", true
	case "/opt/homebrew/bin/zsh":
		return "/opt/homebrew/bin/zsh", true
	case "/opt/homebrew/bin/bash":
		return "/opt/homebrew/bin/bash", true
	case "/opt/homebrew/bin/fish":
		return "/opt/homebrew/bin/fish", true
	case "/usr/local/bin/zsh":
		return "/usr/local/bin/zsh", true
	case "/usr/local/bin/bash":
		return "/usr/local/bin/bash", true
	case "/usr/local/bin/fish":
		return "/usr/local/bin/fish", true
	default:
		return "", false
	}
}

func validateCommandArgv(argv []string) error {
	if len(argv) == 0 {
		return nil
	}
	trimmedBin := strings.TrimSpace(argv[0])
	if trimmedBin == "" {
		return errors.New("command executable cannot be empty")
	}
	if strings.HasPrefix(trimmedBin, "-") {
		return errors.New("command executable cannot start with '-'")
	}
	for _, arg := range argv {
		if strings.ContainsRune(arg, 0) {
			return errors.New("command arguments cannot contain NUL bytes")
		}
	}
	return nil
}

func isBlockedEnvKey(key string) bool {
	switch strings.ToUpper(strings.TrimSpace(key)) {
	case "", "HIVRA_SESSIOND_TOKEN", "LISTEN_FDS", "LISTEN_PID",
		"LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT",
		"DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH",
		"BASH_ENV", "ENV", "PROMPT_COMMAND", "IFS", "ZDOTDIR":
		return true
	default:
		return false
	}
}

func isShellInterpreter(bin string) bool {
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(strings.TrimSpace(bin)), ".exe"))
	switch base {
	case "sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "csh", "tcsh", "fish", "cmd", "powershell", "pwsh":
		return true
	default:
		return false
	}
}

func (m *Manager) pumpBlock(b *Block) {
	buf := make([]byte, 32768)
	for {
		n, err := b.ptyHandle.Master.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			b.writeScrollbackAndBroadcast(chunk)
			m.handleStreamEvents(b, b.scanner.Feed(chunk))
		}
		if err != nil {
			if err != io.EOF {
				// Expected EIO on POSIX when slave side closes.
			}
			break
		}
	}

	b.mu.Lock()
	b.reaping = true
	b.mu.Unlock()

	waitErr := b.ptyHandle.Cmd.Wait()
	code := 0
	if waitErr != nil {
		if ee, ok := waitErr.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			code = 1
		}
	}

	b.mu.Lock()
	b.Exited = true
	b.ExitCode = &code
	b.closeMaster()
	removed := b.statusStore.ClearTransient()
	b.mu.Unlock()
	b.closeAllStreams()
	close(b.doneCh)
	m.mu.Lock()
	m.lastActive = time.Now().UTC()
	m.mu.Unlock()

	if len(removed) > 0 {
		m.emit(Event{
			Type:        "terminal.program_status_removed",
			SessionID:   b.SessionID,
			WindowID:    b.WindowID,
			BlockID:     b.ID,
			CreatorName: b.CreatorName,
			Payload:     map[string]any{"ids": removed, "reason": "child_exited"},
		})
	}
	payload := map[string]any{"exit_code": code}
	if code != 0 {
		payload["error"] = fmt.Sprintf("process exited with status %d", code)
	}
	m.emit(Event{
		Type:        "terminal.child_exited",
		SessionID:   b.SessionID,
		WindowID:    b.WindowID,
		BlockID:     b.ID,
		CreatorName: b.CreatorName,
		Payload:     payload,
	})
}

func (m *Manager) handleStreamEvents(b *Block, events []osc.StreamEvent) {
	now := time.Now().UTC()
	for _, ev := range events {
		switch ev.Kind {
		case osc.EventOSC7501:
			rec, isQuery, ok := osc.ParseStatusReport(ev.Payload, now)
			if !ok || isQuery {
				continue
			}
			b.mu.Lock()
			appliedRec, changed, removed := b.statusStore.Apply(rec)
			b.mu.Unlock()
			if !changed {
				continue
			}
			if len(removed) > 0 {
				m.emit(Event{
					Type:        "terminal.program_status_removed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"ids": removed, "reason": "clear"},
				})
			} else {
				m.emit(Event{
					Type:        "terminal.program_status_changed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"id": appliedRec.ID, "record": appliedRec, "reason": "report"},
				})
				enqueueStatusToMesh(b.SessionID, b.ID, b.Cwd, appliedRec)
			}
		case osc.EventOSC7577:
			rep, authOK, parseOK := osc.ParseAndVerifyResume(ev.Payload, b.resumeToken, now)
			if !authOK {
				continue
			}
			if !parseOK {
				b.mu.Lock()
				b.resumeRec = nil
				b.mu.Unlock()
				m.persistState()
				m.emit(Event{
					Type:        "terminal.program_resume_changed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"records": []any{}, "reason": "rejected"},
				})
				continue
			}
			if rep.Clear {
				b.mu.Lock()
				b.resumeRec = nil
				b.mu.Unlock()
				m.persistState()
				m.emit(Event{
					Type:        "terminal.program_resume_changed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"records": []any{}, "reason": "clear"},
				})
				continue
			}
			rec := osc.EvaluateResume(rep, m.cfg.ResumeRules, m.cfg.ProcessVerifier)
			b.mu.Lock()
			b.resumeRec = &rec
			b.mu.Unlock()
			m.emit(Event{
				Type:        "terminal.program_resume_changed",
				SessionID:   b.SessionID,
				WindowID:    b.WindowID,
				BlockID:     b.ID,
				CreatorName: b.CreatorName,
				Payload:     map[string]any{"records": []osc.ResumeSummary{rec.Summary}, "reason": "report"},
			})
			m.persistState()
		case osc.EventOSC133Prompt:
			b.mu.Lock()
			removed := b.statusStore.ClearTransient()
			b.mu.Unlock()
			if len(removed) > 0 {
				m.emit(Event{
					Type:        "terminal.program_status_removed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"ids": removed, "reason": "prompt"},
				})
			}
		case osc.EventRIS:
			b.mu.Lock()
			removed := b.statusStore.FullReset()
			b.mu.Unlock()
			if len(removed) > 0 {
				m.emit(Event{
					Type:        "terminal.program_status_removed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"ids": removed, "reason": "reset"},
				})
			}
		case osc.EventOSC7Cwd:
			decodedCwd := parseOSC7Path(ev.Payload)
			if decodedCwd != "" {
				b.mu.Lock()
				b.Cwd = decodedCwd
				b.mu.Unlock()
				m.emit(Event{
					Type:        "terminal.pwd_changed",
					SessionID:   b.SessionID,
					WindowID:    b.WindowID,
					BlockID:     b.ID,
					CreatorName: b.CreatorName,
					Payload:     map[string]any{"pwd": decodedCwd},
				})
			}
		case osc.EventOSC0Title:
			cleanTitle := stripControlChars(ev.Payload)
			b.mu.Lock()
			b.Title = cleanTitle
			b.mu.Unlock()
			m.emit(Event{
				Type:        "terminal.title_changed",
				SessionID:   b.SessionID,
				WindowID:    b.WindowID,
				BlockID:     b.ID,
				CreatorName: b.CreatorName,
				Payload:     map[string]any{"title": cleanTitle},
			})
		case osc.EventOSC8FileLink:
			cleanLink := stripControlChars(ev.Payload)
			b.mu.Lock()
			if len(b.fileLinks) >= 64 {
				b.fileLinks = b.fileLinks[1:]
			}
			b.fileLinks = append(b.fileLinks, cleanLink)
			b.mu.Unlock()
		case osc.EventBell:
			m.emit(Event{
				Type:        "terminal.bell",
				SessionID:   b.SessionID,
				WindowID:    b.WindowID,
				BlockID:     b.ID,
				CreatorName: b.CreatorName,
			})
		}
	}
}

func (m *Manager) AcknowledgeBlock(sessionQuery, blockQuery string) ([]string, error) {
	_, _, b, err := m.ResolveBlock(sessionQuery, blockQuery)
	if err != nil {
		return nil, err
	}
	b.mu.Lock()
	removed := b.statusStore.AcknowledgeTerminal()
	b.mu.Unlock()
	if len(removed) > 0 {
		m.emit(Event{
			Type:        "terminal.program_status_removed",
			SessionID:   b.SessionID,
			WindowID:    b.WindowID,
			BlockID:     b.ID,
			CreatorName: b.CreatorName,
			Payload:     map[string]any{"ids": removed, "reason": "acknowledged"},
		})
	}
	return removed, nil
}

func (m *Manager) RenameSession(query, label string) (SessionView, error) {
	m.mu.Lock()
	s, err := m.resolveSessionLocked(query)
	if err != nil {
		m.mu.Unlock()
		return SessionView{}, err
	}
	s.Label = strings.TrimSpace(label)
	s.Revision++
	view := m.sessionViewLocked(s)
	m.mu.Unlock()
	m.emit(Event{Type: "session_label_changed", SessionID: s.ID, Payload: map[string]any{"label": view.Label}})
	m.persistState()
	return view, nil
}

func (m *Manager) RenameBlock(sessionQuery, blockQuery, label string) (BlockSummary, error) {
	m.mu.Lock()
	s, _, b, err := m.resolveBlockLocked(sessionQuery, blockQuery)
	if err != nil {
		m.mu.Unlock()
		return BlockSummary{}, err
	}
	b.mu.Lock()
	b.Label = strings.TrimSpace(label)
	b.mu.Unlock()
	s.Revision++
	rev := s.Revision
	sum := b.Summary()
	m.mu.Unlock()
	m.emit(Event{Type: "session_view_changed", SessionID: s.ID, Payload: map[string]any{"revision": rev}})
	m.persistState()
	return sum, nil
}

func (m *Manager) ZoomBlock(sessionQuery, blockQuery string) (BlockSummary, error) {
	m.mu.Lock()
	s, _, b, err := m.resolveBlockLocked(sessionQuery, blockQuery)
	if err != nil {
		m.mu.Unlock()
		return BlockSummary{}, err
	}
	b.mu.Lock()
	b.Zoomed = !b.Zoomed
	b.mu.Unlock()
	s.Revision++
	rev := s.Revision
	sum := b.Summary()
	m.mu.Unlock()
	m.emit(Event{Type: "session_view_changed", SessionID: s.ID, Payload: map[string]any{"revision": rev}})
	return sum, nil
}

func (m *Manager) ResizeBlock(sessionQuery, blockQuery string, ratio int) (BlockSummary, error) {
	if ratio < 10 || ratio > 90 {
		return BlockSummary{}, fmt.Errorf("ratio must be between 10 and 90")
	}
	m.mu.Lock()
	s, _, b, err := m.resolveBlockLocked(sessionQuery, blockQuery)
	if err != nil {
		m.mu.Unlock()
		return BlockSummary{}, err
	}
	b.mu.Lock()
	b.Ratio = ratio
	b.mu.Unlock()
	s.Revision++
	rev := s.Revision
	sum := b.Summary()
	m.mu.Unlock()
	m.emit(Event{Type: "session_view_changed", SessionID: s.ID, Payload: map[string]any{"revision": rev}})
	return sum, nil
}

func (m *Manager) CloseBlock(sessionQuery, blockQuery string) error {
	m.mu.Lock()
	s, w, b, err := m.resolveBlockLocked(sessionQuery, blockQuery)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	b.mu.Lock()
	if !b.Exited && b.ptyHandle != nil && b.ptyHandle.Cmd != nil && b.ptyHandle.Cmd.Process != nil {
		_ = syscall.Kill(-b.ptyHandle.Cmd.Process.Pid, syscall.SIGTERM)
		_ = syscall.Kill(-b.ptyHandle.Cmd.Process.Pid, syscall.SIGKILL)
		b.closeMaster()
	}
	b.mu.Unlock()
	b.closeAllStreams()

	for i, cand := range w.Blocks {
		if cand.ID == b.ID {
			w.Blocks = append(w.Blocks[:i], w.Blocks[i+1:]...)
			break
		}
	}
	windowRemoved := false
	if len(w.Blocks) == 0 {
		windowRemoved = true
		for i, cw := range s.Windows {
			if cw.ID == w.ID {
				s.Windows = append(s.Windows[:i], s.Windows[i+1:]...)
				windowRemoved = true
				break
			}
		}
	} else if w.ActiveBlockID == b.ID {
		w.ActiveBlockID = w.Blocks[0].ID
	}
	sessionDestroyed := false
	if len(s.Windows) == 0 {
		for i, cs := range m.sessions {
			if cs.ID == s.ID {
				m.sessions = append(m.sessions[:i], m.sessions[i+1:]...)
				sessionDestroyed = true
				break
			}
		}
	} else if windowRemoved && s.ActiveWindowID == w.ID {
		s.ActiveWindowID = s.Windows[0].ID
	}
	s.Revision++
	m.lastActive = time.Now().UTC()
	m.mu.Unlock()

	m.emit(Event{Type: "block_closed", SessionID: s.ID, WindowID: w.ID, BlockID: b.ID, Payload: map[string]any{"block_id": b.ID}})
	if sessionDestroyed {
		m.emit(Event{Type: "session_destroyed", SessionID: s.ID, Payload: map[string]any{"session_id": s.ID}})
	}
	m.persistState()
	return nil
}

func (m *Manager) Inbox() []InboxItem {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var items []InboxItem
	for _, s := range m.sessions {
		for _, w := range s.Windows {
			for _, b := range w.Blocks {
				b.mu.Lock()
				for _, rec := range b.statusStore.Snapshot() {
					if rec.State == osc.StateBlocked || rec.State == osc.StateDone || rec.State == osc.StateError {
						items = append(items, InboxItem{
							ComputerID: m.cfg.ComputerID,
							SessionID:  s.ID,
							SessionLbl: s.Label,
							WindowID:   w.ID,
							BlockID:    b.ID,
							BlockLbl:   b.Label,
							Record:     rec,
						})
					}
				}
				b.mu.Unlock()
			}
		}
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].Record.UpdatedAt > items[j].Record.UpdatedAt
	})
	return items
}

func (m *Manager) ClearDoneInbox() (int, []string) {
	m.mu.RLock()
	var clearedCount int
	var clearedBlocks []string
	var events []Event
	for _, s := range m.sessions {
		for _, w := range s.Windows {
			for _, b := range w.Blocks {
				b.mu.Lock()
				removed := b.statusStore.AcknowledgeTerminal()
				b.mu.Unlock()
				if len(removed) > 0 {
					clearedCount += len(removed)
					clearedBlocks = append(clearedBlocks, b.ID)
					events = append(events, Event{
						Type:        "terminal.program_status_removed",
						SessionID:   b.SessionID,
						WindowID:    b.WindowID,
						BlockID:     b.ID,
						CreatorName: b.CreatorName,
						Payload:     map[string]any{"ids": removed, "reason": "cleared_done"},
					})
				}
			}
		}
	}
	m.mu.RUnlock()

	sort.Strings(clearedBlocks)
	for _, ev := range events {
		m.emit(ev)
	}
	if clearedBlocks == nil {
		clearedBlocks = []string{}
	}
	return clearedCount, clearedBlocks
}

func (m *Manager) OpenForward(sessionID, blockID string, port int, shared bool) (PortForward, error) {
	if port < 1 || port > 65535 {
		return PortForward{}, fmt.Errorf("invalid port: %d", port)
	}
	id := newPrefixedID("fwd")
	scheme := "http"
	host := fmt.Sprintf("127.0.0.1:%d", port)
	if shared {
		scheme = "https"
		host = fmt.Sprintf("preview-%s.hivra.cloud", shortID(id))
	}
	fwd := PortForward{
		ForwardID: id,
		SessionID: sessionID,
		BlockID:   blockID,
		LocalPort: port,
		Shared:    shared,
		URL:       fmt.Sprintf("%s://%s", scheme, host),
		CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	m.mu.Lock()
	m.forwards[id] = fwd
	m.mu.Unlock()
	m.emit(Event{Type: "preview.opened", SessionID: sessionID, BlockID: blockID, Payload: map[string]any{"forward": fwd}})
	return fwd, nil
}

func (m *Manager) ListForwards() []PortForward {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]PortForward, 0, len(m.forwards))
	for _, f := range m.forwards {
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out
}

func (m *Manager) CloseForward(idOrPort string) error {
	m.mu.Lock()
	id := idOrPort
	if port, err := strconv.Atoi(idOrPort); err == nil {
		var matches []string
		for key, forward := range m.forwards {
			if forward.LocalPort == port {
				matches = append(matches, key)
			}
		}
		if len(matches) > 1 {
			m.mu.Unlock()
			sort.Strings(matches)
			return &AmbiguousError{Kind: "forward", Query: idOrPort, Matches: matches}
		}
		if len(matches) == 1 {
			id = matches[0]
		}
	}
	closed, ok := m.forwards[id]
	if !ok {
		m.mu.Unlock()
		return ErrNotFound
	}
	delete(m.forwards, id)
	m.mu.Unlock()
	m.emit(Event{Type: "preview.closed", SessionID: closed.SessionID, BlockID: closed.BlockID, Payload: map[string]any{"forward_id": closed.ForwardID}})
	return nil
}

func (m *Manager) RequestPrompt(req PromptRequest) (PromptResponse, error) {
	return m.RequestPromptContext(context.Background(), req)
}

func (m *Manager) RequestPromptContext(ctx context.Context, req PromptRequest) (PromptResponse, error) {
	if req.PromptID == "" {
		req.PromptID = newPrefixedID("prompt")
	}
	if req.TimeoutSec <= 0 {
		req.TimeoutSec = 300
	}
	if req.TimeoutSec > 3600 {
		req.TimeoutSec = 3600
	}
	req.CreatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	ch := make(chan PromptResponse, 1)

	m.mu.Lock()
	m.prompts[req.PromptID] = promptEntry{req: req, resp: ch}
	m.mu.Unlock()

	m.emit(Event{Type: "ui.prompt_requested", Payload: map[string]any{"prompt": req}})

	timer := time.NewTimer(time.Duration(req.TimeoutSec) * time.Second)
	defer timer.Stop()

	select {
	case resp := <-ch:
		return resp, nil
	case <-ctx.Done():
		m.mu.Lock()
		_, existed := m.prompts[req.PromptID]
		delete(m.prompts, req.PromptID)
		m.mu.Unlock()
		if existed {
			m.emit(Event{Type: "ui.prompt_resolved", Payload: map[string]any{"prompt_id": req.PromptID, "cancelled": true, "reason": "client_disconnected"}})
		}
		return PromptResponse{PromptID: req.PromptID, Cancelled: true, Reason: "client_disconnected"}, nil
	case <-timer.C:
		m.mu.Lock()
		_, existed := m.prompts[req.PromptID]
		delete(m.prompts, req.PromptID)
		m.mu.Unlock()
		if existed {
			m.emit(Event{Type: "ui.prompt_resolved", Payload: map[string]any{"prompt_id": req.PromptID, "cancelled": true, "reason": "timeout"}})
		}
		return PromptResponse{PromptID: req.PromptID, Cancelled: true, Reason: "timeout"}, nil
	}
}

func (m *Manager) PendingPrompts() []PromptRequest {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]PromptRequest, 0, len(m.prompts))
	for _, p := range m.prompts {
		out = append(out, p.req)
	}
	return out
}

func (m *Manager) AnswerPrompt(resp PromptResponse) error {
	m.mu.Lock()
	entry, ok := m.prompts[resp.PromptID]
	if ok {
		delete(m.prompts, resp.PromptID)
	}
	m.mu.Unlock()
	if !ok {
		return ErrNotFound
	}
	entry.resp <- resp
	m.emit(Event{Type: "ui.prompt_resolved", Payload: map[string]any{"prompt_id": resp.PromptID, "cancelled": resp.Cancelled}})
	return nil
}

func (m *Manager) RegisterAction(act CustomAction) error {
	if act.Name == "" || strings.Contains(act.Name, ".") || len(act.Command) == 0 || strings.TrimSpace(act.Command[0]) == "" {
		return errors.New("invalid action: name (without dots) and command required")
	}
	if err := validateCommandArgv(act.Command); err != nil {
		return err
	}
	if strings.Contains(act.Command[0], "{{") {
		return fmt.Errorf("action %q command binary cannot be templated", act.Name)
	}
	if len(act.Args) > 0 && isShellInterpreter(act.Command[0]) {
		return fmt.Errorf("action %q cannot use shell interpreter %q with templated arguments", act.Name, act.Command[0])
	}
	m.mu.Lock()
	m.actions[act.Name] = act
	m.mu.Unlock()
	return nil
}

func (m *Manager) ListActions() []CustomAction {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]CustomAction, 0, len(m.actions))
	for _, a := range m.actions {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (m *Manager) RunAction(name string, args map[string]string) (string, error) {
	m.mu.RLock()
	act, ok := m.actions[name]
	m.mu.RUnlock()
	if !ok {
		return "", fmt.Errorf("unknown action %q", name)
	}
	for k := range args {
		if _, declared := act.Args[k]; !declared {
			return "", fmt.Errorf("no argument named %q for action %q", k, name)
		}
	}
	for k, typ := range act.Args {
		if !strings.HasSuffix(typ, "?") {
			if _, provided := args[k]; !provided {
				return "", fmt.Errorf("missing required argument %q for action %q", k, name)
			}
		}
	}
	bin := strings.TrimSpace(act.Command[0])
	if bin == "" || strings.ContainsRune(bin, 0) || strings.Contains(bin, "{{") {
		return "", fmt.Errorf("action %q command binary is invalid", name)
	}
	if len(act.Args) > 0 && isShellInterpreter(bin) {
		return "", fmt.Errorf("action %q cannot use shell interpreter %q with templated arguments", name, bin)
	}
	keys := make([]string, 0, len(act.Args))
	for k, v := range args {
		if strings.ContainsRune(v, 0) {
			return "", fmt.Errorf("argument %q contains invalid NUL byte", k)
		}
	}
	for k := range act.Args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	pairs := make([]string, 0, len(keys)*2)
	for _, k := range keys {
		pairs = append(pairs, "{{"+k+"}}", args[k])
	}
	replacer := strings.NewReplacer(pairs...)
	cmdArgs := make([]string, 0, len(act.Command)-1)
	for i := 1; i < len(act.Command); i++ {
		cmdArgs = append(cmdArgs, replacer.Replace(act.Command[i]))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, cmdArgs...)
	actionEnv := make([]string, 0, len(os.Environ()))
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "HIVRA_SESSIOND_TOKEN=") ||
			strings.HasPrefix(entry, "LISTEN_FDS=") ||
			strings.HasPrefix(entry, "LISTEN_PID=") {
			continue
		}
		actionEnv = append(actionEnv, entry)
	}
	cmd.Env = actionEnv
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		return nil
	}
	cmd.WaitDelay = 2 * time.Second
	outBuf := &cappedWriter{limit: 1024 * 1024}
	cmd.Stdout = outBuf
	cmd.Stderr = outBuf
	err := cmd.Run()
	return outBuf.String(), err
}

type persistedState struct {
	Version  int                `json:"version"`
	SavedAt  string             `json:"saved_at"`
	Sessions []persistedSession `json:"sessions"`
}

type persistedSession struct {
	Label   string            `json:"label"`
	Windows []persistedWindow `json:"windows"`
}

type persistedWindow struct {
	Label  string           `json:"label"`
	Blocks []persistedBlock `json:"blocks"`
}

type persistedBlock struct {
	Label      string   `json:"label"`
	Cwd        string   `json:"cwd"`
	SplitDir   string   `json:"split_dir,omitempty"`
	Ratio      int      `json:"ratio,omitempty"`
	ResumeArgv []string `json:"resume_argv,omitempty"`
}

type cappedWriter struct {
	mu    sync.Mutex
	buf   []byte
	limit int
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if rem := w.limit - len(w.buf); rem > 0 {
		if len(p) > rem {
			w.buf = append(w.buf, p[:rem]...)
		} else {
			w.buf = append(w.buf, p...)
		}
	}
	return len(p), nil
}

func (w *cappedWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.buf)
}

func (m *Manager) persistState() {
	if m.cfg.StatePath == "" {
		return
	}
	m.persistMu.Lock()
	if m.closed {
		m.persistMu.Unlock()
		return
	}
	m.persistDirty = true
	if m.persistTimer == nil {
		m.persistTimer = time.AfterFunc(100*time.Millisecond, func() {
			m.FlushState()
		})
	}
	m.persistMu.Unlock()
}

// FlushState immediately persists any pending state changes to disk.
func (m *Manager) FlushState() {
	if m.cfg.StatePath == "" {
		return
	}
	m.persistMu.Lock()
	if m.persistTimer != nil {
		m.persistTimer.Stop()
		m.persistTimer = nil
	}
	if m.closed || !m.persistDirty {
		m.persistDirty = false
		m.persistMu.Unlock()
		return
	}
	m.persistDirty = false
	m.persistMu.Unlock()

	m.writeStateNow()
}

// Close cancels pending persistence timers, prevents late flushes, and terminates active session blocks.
func (m *Manager) Close() {
	m.persistMu.Lock()
	m.closed = true
	if m.persistTimer != nil {
		m.persistTimer.Stop()
		m.persistTimer = nil
	}
	m.persistDirty = false
	m.persistMu.Unlock()

	m.mu.Lock()
	var blocks []*Block
	for _, s := range m.sessions {
		for _, w := range s.Windows {
			blocks = append(blocks, w.Blocks...)
		}
	}
	m.sessions = nil
	m.mu.Unlock()

	for _, b := range blocks {
		b.mu.Lock()
		if !b.Exited && !b.reaping && b.ptyHandle != nil && b.ptyHandle.Cmd != nil && b.ptyHandle.Cmd.Process != nil {
			_ = syscall.Kill(-b.ptyHandle.Cmd.Process.Pid, syscall.SIGTERM)
			_ = syscall.Kill(-b.ptyHandle.Cmd.Process.Pid, syscall.SIGKILL)
			b.closeMaster()
		}
		b.mu.Unlock()
		b.closeAllStreams()
	}

	if len(blocks) > 0 {
		deadline := time.NewTimer(2 * time.Second)
		defer deadline.Stop()
		for _, b := range blocks {
			select {
			case <-b.doneCh:
			case <-deadline.C:
				return
			}
		}
	}
}

func (m *Manager) writeStateNow() {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.mu.RLock()
	if m.suppressPersist {
		m.mu.RUnlock()
		return
	}
	st := persistedState{
		Version: 1,
		SavedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	for _, s := range m.sessions {
		ps := persistedSession{Label: s.Label}
		for _, w := range s.Windows {
			pw := persistedWindow{Label: w.Label}
			for _, b := range w.Blocks {
				b.mu.Lock()
				pb := persistedBlock{
					Label:    b.Label,
					Cwd:      b.Cwd,
					SplitDir: b.SplitDir,
					Ratio:    b.Ratio,
				}
				if b.resumeRec != nil && b.resumeRec.Summary.Trusted && len(b.resumeRec.FilteredArgv) > 0 {
					pb.ResumeArgv = append([]string(nil), b.resumeRec.FilteredArgv...)
				} else if b.resumeRec == nil && len(b.restoredResumeArgv) > 0 {
					pb.ResumeArgv = append([]string(nil), b.restoredResumeArgv...)
				}
				b.mu.Unlock()
				pw.Blocks = append(pw.Blocks, pb)
			}
			ps.Windows = append(ps.Windows, pw)
		}
		st.Sessions = append(st.Sessions, ps)
	}
	m.mu.RUnlock()

	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	if m.closed {
		return
	}
	dir := filepath.Dir(m.cfg.StatePath)
	_ = os.MkdirAll(dir, 0o700)
	data, err := json.Marshal(st)
	if err != nil {
		return
	}
	f, err := os.CreateTemp(dir, "state-*.tmp")
	if err != nil {
		return
	}
	tmp := f.Name()
	_ = f.Chmod(0o600)
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr == nil && cerr == nil {
		_ = os.Rename(tmp, m.cfg.StatePath)
	} else {
		_ = os.Remove(tmp)
	}
}

func parseOSC7Path(raw string) string {
	s := stripControlChars(strings.TrimSpace(raw))
	if strings.HasPrefix(strings.ToLower(s), "file://") {
		if u, err := url.Parse(s); err == nil && u.Path != "" {
			if p, err := url.PathUnescape(u.Path); err == nil && filepath.IsAbs(p) {
				return filepath.Clean(p)
			}
		}
		return ""
	}
	if filepath.IsAbs(s) {
		return filepath.Clean(s)
	}
	return ""
}

func stripControlChars(s string) string {
	return strings.Map(func(r rune) rune {
		if (r >= 0x00 && r <= 0x1f) || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return -1
		}
		return r
	}, s)
}

func (m *Manager) RestoreFromState() (int, error) {
	if m.cfg.StatePath == "" {
		return 0, nil
	}
	raw, err := os.ReadFile(m.cfg.StatePath)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		return 0, err
	}
	m.mu.Lock()
	m.suppressPersist = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.suppressPersist = false
		m.mu.Unlock()
	}()

	restored := 0
	for _, ps := range st.Sessions {
		var sessID string
		for _, pw := range ps.Windows {
			windowCreated := false
			for _, pb := range pw.Blocks {
				restoreCwd := pb.Cwd
				if restoreCwd != "" {
					if stInfo, err := os.Stat(restoreCwd); err != nil || !stInfo.IsDir() {
						restoreCwd = os.Getenv("HOME")
					}
				}
				opts := SpawnOptions{
					Label:       pb.Label,
					WindowLabel: pw.Label,
					Cwd:         restoreCwd,
					Command:     pb.ResumeArgv,
					Shell:       "none",
					Focus:       true,
				}
				if len(pb.ResumeArgv) == 0 {
					opts.Shell = ""
				}
				if sessID == "" {
					opts.Label = ps.Label
					view, blk, err := m.CreateSession(opts)
					if err == nil {
						if len(pb.ResumeArgv) > 0 {
							blk.mu.Lock()
							blk.restoredResumeArgv = append([]string(nil), pb.ResumeArgv...)
							blk.mu.Unlock()
						}
						sessID = view.SessionID
						windowCreated = true
						_, _ = m.RenameBlock(sessID, blk.ID, pb.Label)
						restored++
					}
				} else {
					opts.SessionTarget = sessID
					if windowCreated {
						opts.SplitDir = pb.SplitDir
						if opts.SplitDir == "" {
							opts.SplitDir = "right"
						}
						opts.Ratio = pb.Ratio
					}
					if _, blk, err := m.RunOrSplitBlock(opts); err == nil {
						if len(pb.ResumeArgv) > 0 && blk != nil {
							blk.mu.Lock()
							blk.restoredResumeArgv = append([]string(nil), pb.ResumeArgv...)
							blk.mu.Unlock()
						}
						windowCreated = true
						restored++
					}
				}
			}
		}
	}
	m.mu.Lock()
	m.suppressPersist = false
	m.mu.Unlock()
	if restored > 0 {
		m.persistState()
	}
	return restored, nil
}
