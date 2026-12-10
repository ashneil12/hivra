package osc

import (
	"encoding/base64"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxOSC7501Bytes   = 4096
	MaxStatusRecords  = 128
	fixedTimestampFmt = "2006-01-02T15:04:05.000000000Z"
)

type StatusState string

const (
	StateIdle    StatusState = "idle"
	StateWorking StatusState = "working"
	StateDone    StatusState = "done"
	StateBlocked StatusState = "blocked"
	StateError   StatusState = "error"
	StateClear   StatusState = "clear"
)

type BlockedKind string

const (
	KindPermission BlockedKind = "permission"
	KindQuestion   BlockedKind = "question"
	KindAuth       BlockedKind = "auth"
)

type StatusRecord struct {
	ID        string      `json:"id"`
	State     StatusState `json:"state"`
	Kind      BlockedKind `json:"kind,omitempty"`
	App       string      `json:"app,omitempty"`
	Title     string      `json:"title,omitempty"`
	Msg       string      `json:"msg,omitempty"`
	Progress  *int        `json:"progress,omitempty"`
	UpdatedAt string      `json:"updated_at"`
}

var (
	statusKeyRe   = regexp.MustCompile(`^[a-z]+$`)
	statusValRe   = regexp.MustCompile(`^[A-Za-z0-9_.,+/=-]*$`)
	statusIDSegRe = regexp.MustCompile(`^[A-Za-z0-9_.+-]{1,32}$`)
)

func IsValidStatusID(id string) bool {
	if id == "" {
		return true
	}
	if len(id) > 256 {
		return false
	}
	parts := strings.Split(id, "/")
	for _, seg := range parts {
		if !statusIDSegRe.MatchString(seg) {
			return false
		}
	}
	return true
}

func decodeBase64SingleLine(raw string) (string, bool) {
	if raw == "" {
		return "", true
	}
	var decoded []byte
	var err error
	if strings.Contains(raw, "=") {
		decoded, err = base64.StdEncoding.DecodeString(raw)
	} else {
		decoded, err = base64.RawStdEncoding.DecodeString(raw)
	}
	if err != nil || !utf8.Valid(decoded) {
		return "", false
	}
	s := string(decoded)
	for _, r := range s {
		if (r >= 0x00 && r <= 0x1F) || r == 0x7F || (r >= 0x80 && r <= 0x9F) {
			return "", false
		}
	}
	return s, true
}

// ParseStatusReport parses the body of an OSC 7501 sequence (after "7501;").
// Returns (record, isQuery, ok).
func ParseStatusReport(body string, now time.Time) (StatusRecord, bool, bool) {
	trimmed := strings.TrimSpace(body)
	if trimmed == "?" {
		return StatusRecord{}, true, true
	}
	if len(body) > MaxOSC7501Bytes || trimmed == "" {
		return StatusRecord{}, false, false
	}

	kv := make(map[string]string)
	for _, rawPair := range strings.Split(body, ":") {
		eq := strings.IndexByte(rawPair, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(rawPair[:eq])
		v := strings.TrimSpace(rawPair[eq+1:])
		if !statusKeyRe.MatchString(k) {
			continue
		}
		if !statusValRe.MatchString(v) {
			if k == "id" || k == "state" || k == "msg" || k == "title" {
				return StatusRecord{}, false, false
			}
			continue
		}
		kv[k] = v
	}

	rawState, hasState := kv["state"]
	if !hasState {
		return StatusRecord{}, false, false
	}
	state := StatusState(rawState)
	switch state {
	case StateIdle, StateWorking, StateDone, StateBlocked, StateError, StateClear:
	default:
		return StatusRecord{}, false, false
	}

	id := kv["id"]
	if !IsValidStatusID(id) {
		return StatusRecord{}, false, false
	}

	rec := StatusRecord{
		ID:        id,
		State:     state,
		App:       kv["app"],
		UpdatedAt: now.UTC().Format(fixedTimestampFmt),
	}

	if state == StateBlocked {
		switch BlockedKind(kv["kind"]) {
		case KindPermission, KindQuestion, KindAuth:
			rec.Kind = BlockedKind(kv["kind"])
		}
	}

	if rawTitle, ok := kv["title"]; ok {
		decoded, valid := decodeBase64SingleLine(rawTitle)
		if !valid {
			return StatusRecord{}, false, false
		}
		rec.Title = decoded
	}

	if rawMsg, ok := kv["msg"]; ok {
		decoded, valid := decodeBase64SingleLine(rawMsg)
		if !valid {
			return StatusRecord{}, false, false
		}
		rec.Msg = decoded
	}

	if rawProg, ok := kv["progress"]; ok && rawProg != "" {
		n, err := strconv.Atoi(rawProg)
		if err != nil || n < 0 || n > 100 {
			return StatusRecord{}, false, false
		}
		rec.Progress = &n
	}

	return rec, false, true
}

// StatusStore tracks hierarchical OSC 7501 records for one terminal block.
type StatusStore struct {
	records map[string]StatusRecord
}

func NewStatusStore() *StatusStore {
	return &StatusStore{records: make(map[string]StatusRecord)}
}

func (s *StatusStore) Apply(rec StatusRecord) (applied StatusRecord, changed bool, removedIDs []string) {
	if rec.State == StateClear {
		if rec.ID == "" {
			if len(s.records) == 0 {
				return rec, false, nil
			}
			for id := range s.records {
				removedIDs = append(removedIDs, id)
			}
			s.records = make(map[string]StatusRecord)
			return rec, true, removedIDs
		}
		prefix := rec.ID + "/"
		for id := range s.records {
			if id == rec.ID || strings.HasPrefix(id, prefix) {
				delete(s.records, id)
				removedIDs = append(removedIDs, id)
			}
		}
		return rec, len(removedIDs) > 0, removedIDs
	}

	// Inherit app from nearest ancestor when absent.
	if rec.App == "" && rec.ID != "" {
		cur := rec.ID
		for {
			idx := strings.LastIndexByte(cur, '/')
			if idx < 0 {
				if root, ok := s.records[""]; ok && root.App != "" {
					rec.App = root.App
				}
				break
			}
			cur = cur[:idx]
			if parent, ok := s.records[cur]; ok && parent.App != "" {
				rec.App = parent.App
				break
			}
		}
	}

	if _, exists := s.records[rec.ID]; !exists && len(s.records) >= MaxStatusRecords {
		// Evict oldest record to bound memory against DoS.
		var oldestKey, oldestTS string
		found := false
		for k, v := range s.records {
			if !found || v.UpdatedAt < oldestTS {
				oldestKey = k
				oldestTS = v.UpdatedAt
				found = true
			}
		}
		if found {
			delete(s.records, oldestKey)
		}
	}
	s.records[rec.ID] = rec
	return rec, true, nil
}

// ClearTransient drops working and blocked records on child exit or OSC 133 A shell prompt.
// Done and error survive until acknowledged by human interaction.
func (s *StatusStore) ClearTransient() []string {
	var removed []string
	for id, rec := range s.records {
		if rec.State == StateWorking || rec.State == StateBlocked {
			delete(s.records, id)
			removed = append(removed, id)
		}
	}
	return removed
}

// AcknowledgeTerminal clears done and error records when the user focuses and interacts.
func (s *StatusStore) AcknowledgeTerminal() []string {
	var removed []string
	for id, rec := range s.records {
		if rec.State == StateDone || rec.State == StateError {
			delete(s.records, id)
			removed = append(removed, id)
		}
	}
	return removed
}

// FullReset clears every record (RIS).
func (s *StatusStore) FullReset() []string {
	var removed []string
	for id := range s.records {
		removed = append(removed, id)
	}
	s.records = make(map[string]StatusRecord)
	return removed
}

func (s *StatusStore) Snapshot() map[string]StatusRecord {
	out := make(map[string]StatusRecord, len(s.records))
	for k, v := range s.records {
		out[k] = v
	}
	return out
}

// EffectiveRecord returns the highest-priority active record across root & children.
// Priority: blocked > error > working > done > idle.
func (s *StatusStore) EffectiveRecord() (StatusRecord, bool) {
	priority := func(st StatusState) int {
		switch st {
		case StateBlocked:
			return 5
		case StateError:
			return 4
		case StateWorking:
			return 3
		case StateDone:
			return 2
		case StateIdle:
			return 1
		default:
			return 0
		}
	}
	var best StatusRecord
	bestPrio := -1
	for _, rec := range s.records {
		p := priority(rec.State)
		if p > bestPrio || (p == bestPrio && rec.UpdatedAt > best.UpdatedAt) {
			best = rec
			bestPrio = p
		}
	}
	return best, bestPrio >= 0
}
