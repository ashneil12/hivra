package pty

import (
	"bytes"
	"html"
	"regexp"
	"strings"
	"sync"
)

const DefaultMaxScrollbackBytes = 64 * 1024 * 1024 // 64 MiB per terminal block

var (
	ansiOSCRe = regexp.MustCompile("\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\)")
	ansiCSIRe = regexp.MustCompile("\x1b\\[[0-9;?]*[ -/]*[@-~]")
	ansiEscRe = regexp.MustCompile("\x1b[@-Z\\\\-_]")
)

type RingBuffer struct {
	mu   sync.RWMutex
	max  int
	data []byte
}

func NewRingBuffer(maxBytes int) *RingBuffer {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxScrollbackBytes
	}
	return &RingBuffer{max: maxBytes}
}

func (r *RingBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	if len(p) >= r.max {
		r.data = append(r.data[:0], p[len(p)-r.max:]...)
		return len(p), nil
	}
	if len(r.data)+len(p) > r.max {
		drop := len(r.data) + len(p) - r.max
		copy(r.data, r.data[drop:])
		r.data = r.data[:len(r.data)-drop]
	}
	r.data = append(r.data, p...)
	return len(p), nil
}

func (r *RingBuffer) Bytes() []byte {
	r.mu.RLock()
	defer r.mu.RUnlock()
	cp := make([]byte, len(r.data))
	copy(cp, r.data)
	return cp
}

func (r *RingBuffer) Clear() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.data = r.data[:0]
}

type CaptureOptions struct {
	Format string // "text" (default), "vt", "html"
	Trim   bool
	Unwrap bool
	Lines  int
}

func StripANSI(raw []byte) string {
	s := ansiOSCRe.ReplaceAllString(string(raw), "")
	s = ansiCSIRe.ReplaceAllString(s, "")
	s = ansiEscRe.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	lines := strings.Split(s, "\n")
	for i, line := range lines {
		if idx := strings.LastIndexByte(line, '\r'); idx >= 0 {
			lines[i] = line[idx+1:]
		}
	}
	return strings.Join(lines, "\n")
}

func (r *RingBuffer) Capture(opts CaptureOptions) string {
	raw := r.Bytes()
	switch opts.Format {
	case "vt":
		return string(bytes.Clone(raw))
	case "html":
		plain := r.formatText(raw, opts)
		return "<pre class=\"hivra-terminal-capture\">" + html.EscapeString(plain) + "</pre>"
	default:
		return r.formatText(raw, opts)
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
	if opts.Lines > 0 && len(lines) > opts.Lines {
		lines = lines[len(lines)-opts.Lines:]
	}
	if opts.Trim {
		for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
			lines = lines[:len(lines)-1]
		}
	}
	return strings.Join(lines, "\n")
}
