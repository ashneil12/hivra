package pty

import (
	"html"
	"strings"
	"sync"
)

const DefaultMaxScrollbackBytes = 64 * 1024 * 1024 // 64 MiB per terminal block

type RingBuffer struct {
	mu   sync.RWMutex
	max  int
	buf  []byte
	head int
	size int
}

func NewRingBuffer(maxBytes int) *RingBuffer {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxScrollbackBytes
	}
	return &RingBuffer{max: maxBytes}
}

func (r *RingBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if n == 0 {
		return 0, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	if n >= r.max {
		if len(r.buf) != r.max {
			r.buf = make([]byte, r.max)
		}
		copy(r.buf, p[n-r.max:])
		r.head = 0
		r.size = r.max
		return n, nil
	}

	needed := r.size + n
	if needed <= r.max && needed > len(r.buf) {
		nextCap := len(r.buf)
		if nextCap < 4096 {
			nextCap = 4096
		}
		for nextCap < needed && nextCap < r.max {
			nextCap *= 2
		}
		if nextCap > r.max {
			nextCap = r.max
		}
		nextBuf := make([]byte, nextCap)
		r.copyChronologicalLocked(nextBuf)
		r.buf = nextBuf
		r.head = 0
	} else if len(r.buf) < r.max && needed > len(r.buf) {
		nextBuf := make([]byte, r.max)
		r.copyChronologicalLocked(nextBuf)
		r.buf = nextBuf
		r.head = 0
	}

	capLen := len(r.buf)
	tail := (r.head + r.size) % capLen
	first := capLen - tail
	if first >= n {
		copy(r.buf[tail:], p)
	} else {
		copy(r.buf[tail:], p[:first])
		copy(r.buf[0:], p[first:])
	}

	if r.size+n <= capLen {
		r.size += n
	} else {
		overflow := r.size + n - capLen
		r.head = (r.head + overflow) % capLen
		r.size = capLen
	}
	return n, nil
}

func (r *RingBuffer) copyChronologicalLocked(dst []byte) {
	if r.size == 0 {
		return
	}
	capLen := len(r.buf)
	first := capLen - r.head
	if first >= r.size {
		copy(dst, r.buf[r.head:r.head+r.size])
		return
	}
	copy(dst, r.buf[r.head:])
	copy(dst[first:], r.buf[:r.size-first])
}

func (r *RingBuffer) Bytes() []byte {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.size == 0 {
		return nil
	}
	cp := make([]byte, r.size)
	r.copyChronologicalLocked(cp)
	return cp
}

// TailLines returns at most the trailing slice covering n+16 newlines so large
// scrollback buffers avoid copying all 64 MiB for small captures.
func (r *RingBuffer) TailLines(n int) []byte {
	if n <= 0 {
		return r.Bytes()
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.size == 0 {
		return nil
	}
	capLen := len(r.buf)
	targetNewlines := n + 16
	found := 0
	scanned := 0
	pos := (r.head + r.size - 1) % capLen
	for scanned < r.size {
		if r.buf[pos] == '\n' {
			found++
			if found >= targetNewlines {
				break
			}
		}
		scanned++
		pos--
		if pos < 0 {
			pos = capLen - 1
		}
	}
	if scanned >= r.size {
		cp := make([]byte, r.size)
		r.copyChronologicalLocked(cp)
		return cp
	}
	start := (r.head + r.size - scanned) % capLen
	out := make([]byte, scanned)
	first := capLen - start
	if first >= scanned {
		copy(out, r.buf[start:start+scanned])
	} else {
		copy(out, r.buf[start:])
		copy(out[first:], r.buf[:scanned-first])
	}
	return out
}

func (r *RingBuffer) Size() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.size
}

func (r *RingBuffer) Clear() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.head = 0
	r.size = 0
}

type CaptureOptions struct {
	Format string // "text" (default), "vt"/"ansi", "html"
	Trim   bool
	Unwrap bool
	Lines  int
}

// StripANSI removes OSC, CSI, and 2-byte ESC sequences in a single linear pass
// without regex overhead, normalizes CRLF to LF, and resolves CR overwrites.
func StripANSI(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	out := make([]byte, 0, len(raw))
	const (
		stNormal = iota
		stEsc
		stEscCharset
		stCSI
		stOSC
		stOSCEsc
	)
	state := stNormal
	lineStart := 0
	pendingCR := false
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		switch state {
		case stNormal:
			if b == 0x1b {
				state = stEsc
			} else if b == '\r' {
				pendingCR = true
			} else if b == '\n' {
				pendingCR = false
				out = append(out, '\n')
				lineStart = len(out)
			} else {
				if pendingCR {
					out = out[:lineStart]
					pendingCR = false
				}
				out = append(out, b)
			}
		case stEsc:
			switch b {
			case '[':
				state = stCSI
			case ']':
				state = stOSC
			case '(', ')', '*', '+', '-', '.', '/', '#':
				state = stEscCharset
			default:
				state = stNormal
			}
		case stEscCharset:
			state = stNormal
		case stCSI:
			if b >= 0x40 && b <= 0x7e {
				state = stNormal
			}
		case stOSC:
			if b == 0x07 {
				state = stNormal
			} else if b == 0x1b {
				state = stOSCEsc
			}
		case stOSCEsc:
			if b == '\\' {
				state = stNormal
			} else if b == ']' {
				state = stOSC
			} else {
				state = stNormal
			}
		}
	}
	return string(out)
}

func sliceLastRawLines(raw []byte, n int) string {
	if n <= 0 || len(raw) == 0 {
		return string(raw)
	}
	i := len(raw) - 1
	if raw[i] == '\n' {
		i--
	}
	newlines := 0
	for ; i >= 0; i-- {
		if raw[i] == '\n' {
			newlines++
			if newlines >= n {
				return string(raw[i+1:])
			}
		}
	}
	return string(raw)
}

func countCapturedLines(s string) int {
	if s == "" {
		return 0
	}
	return strings.Count(s, "\n") + 1
}

func (r *RingBuffer) Capture(opts CaptureOptions) string {
	usedTail := false
	var raw []byte
	if opts.Lines > 0 && !opts.Unwrap {
		raw = r.TailLines(opts.Lines)
		usedTail = true
	} else {
		raw = r.Bytes()
	}
	switch opts.Format {
	case "vt", "ansi":
		if opts.Lines > 0 {
			return sliceLastRawLines(raw, opts.Lines)
		}
		return string(raw)
	case "html":
		plain := r.formatText(raw, opts)
		if usedTail && opts.Trim && opts.Lines > 0 && countCapturedLines(plain) < opts.Lines && len(raw) < r.Size() {
			plain = r.formatText(r.Bytes(), opts)
		}
		return "<pre class=\"hivra-terminal-capture\">" + html.EscapeString(plain) + "</pre>"
	default:
		plain := r.formatText(raw, opts)
		if usedTail && opts.Trim && opts.Lines > 0 && countCapturedLines(plain) < opts.Lines && len(raw) < r.Size() {
			plain = r.formatText(r.Bytes(), opts)
		}
		return plain
	}
}

func (r *RingBuffer) formatText(raw []byte, opts CaptureOptions) string {
	text := StripANSI(raw)
	if opts.Unwrap {
		text = strings.ReplaceAll(text, "\n\n", "\x00PARA\x00")
		text = strings.ReplaceAll(text, "\n", " ")
		text = strings.ReplaceAll(text, "\x00PARA\x00", "\n\n")
	}
	lines := strings.Split(text, "\n")
	if opts.Trim {
		for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
			lines = lines[:len(lines)-1]
		}
	}
	if opts.Lines > 0 && len(lines) > opts.Lines {
		lines = lines[len(lines)-opts.Lines:]
	}
	return strings.Join(lines, "\n")
}
