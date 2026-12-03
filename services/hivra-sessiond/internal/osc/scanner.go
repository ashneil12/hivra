package osc

import "strings"

type EventKind int

const (
	EventOSC7501 EventKind = iota + 1
	EventOSC7577
	EventOSC133Prompt
	EventOSC7Cwd
	EventOSC0Title
	EventOSC52Clipboard
	EventOSC8FileLink
	EventRIS
	EventBell
)

type StreamEvent struct {
	Kind    EventKind
	Payload string
}

type scanState int

const (
	stNormal scanState = iota
	stEsc
	stOsc
	stOscEsc
)

// Scanner incrementally extracts OSC sequences, RIS (\x1bc), and BEL from raw PTY chunks.
type Scanner struct {
	state    scanState
	buf      strings.Builder
	overflow bool
}

func NewScanner() *Scanner {
	return &Scanner{}
}

func (s *Scanner) Feed(chunk []byte) []StreamEvent {
	var events []StreamEvent
	for _, b := range chunk {
		switch s.state {
		case stNormal:
			if b == 0x1b {
				s.state = stEsc
			} else if b == 0x07 {
				events = append(events, StreamEvent{Kind: EventBell})
			}
		case stEsc:
			if b == ']' {
				s.buf.Reset()
				s.overflow = false
				s.state = stOsc
			} else if b == 'c' {
				events = append(events, StreamEvent{Kind: EventRIS})
				s.state = stNormal
			} else if b == 0x1b {
				s.state = stEsc
			} else {
				s.state = stNormal
			}
		case stOsc:
			if b == 0x07 {
				if !s.overflow {
					if ev, ok := classifyOSC(s.buf.String()); ok {
						events = append(events, ev)
					}
				}
				s.buf.Reset()
				s.overflow = false
				s.state = stNormal
			} else if b == 0x1b {
				s.state = stOscEsc
			} else if s.buf.Len() < MaxOSC7577Bytes+64 {
				s.buf.WriteByte(b)
			} else {
				// Abort oversized/unterminated OSC so scanner cannot wedge.
				s.buf.Reset()
				s.overflow = true
				s.state = stNormal
			}
		case stOscEsc:
			if b == '\\' {
				if !s.overflow {
					if ev, ok := classifyOSC(s.buf.String()); ok {
						events = append(events, ev)
					}
				}
				s.buf.Reset()
				s.overflow = false
				s.state = stNormal
			} else if b == ']' {
				s.buf.Reset()
				s.overflow = false
				s.state = stOsc
			} else if b == 0x1b {
				s.buf.Reset()
				s.overflow = false
				s.state = stEsc
			} else {
				s.buf.Reset()
				s.overflow = false
				s.state = stNormal
			}
		}
	}
	return events
}

func classifyOSC(raw string) (StreamEvent, bool) {
	semi := strings.IndexByte(raw, ';')
	if semi <= 0 {
		return StreamEvent{}, false
	}
	code := raw[:semi]
	body := raw[semi+1:]
	switch code {
	case "7501":
		return StreamEvent{Kind: EventOSC7501, Payload: body}, true
	case "7577":
		return StreamEvent{Kind: EventOSC7577, Payload: body}, true
	case "133":
		if body == "A" || strings.HasPrefix(body, "A;") {
			return StreamEvent{Kind: EventOSC133Prompt, Payload: body}, true
		}
	case "7":
		return StreamEvent{Kind: EventOSC7Cwd, Payload: body}, true
	case "0", "2":
		return StreamEvent{Kind: EventOSC0Title, Payload: body}, true
	case "52":
		return StreamEvent{Kind: EventOSC52Clipboard, Payload: body}, true
	case "8":
		if idx := strings.IndexByte(body, ';'); idx >= 0 {
			uri := body[idx+1:]
			if strings.HasPrefix(strings.ToLower(uri), "file://") {
				return StreamEvent{Kind: EventOSC8FileLink, Payload: uri}, true
			}
		}
	}
	return StreamEvent{}, false
}
