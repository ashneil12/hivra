package pty

import (
	"io"
	"os/exec"
	"strings"
	"testing"
)

func TestStartRealPTYAndCapture(t *testing.T) {
	cmd := exec.Command("/bin/sh", "-c", "printf 'hello-hivra-pty\n'")
	h, err := Start(cmd, 24, 80)
	if err != nil {
		t.Fatalf("pty start failed: %v", err)
	}
	defer h.Master.Close()

	rb := NewRingBuffer(1024 * 64)
	buf := make([]byte, 4096)
	for {
		n, rerr := h.Master.Read(buf)
		if n > 0 {
			_, _ = rb.Write(buf[:n])
		}
		if rerr != nil {
			if rerr == io.EOF {
				break
			}
			break
		}
	}
	_ = h.Cmd.Wait()

	captured := rb.Capture(CaptureOptions{Format: "text", Trim: true})
	if !strings.Contains(captured, "hello-hivra-pty") {
		t.Fatalf("expected captured output to contain hello-hivra-pty, got %q", captured)
	}
}

func TestRingBufferCircularWrap(t *testing.T) {
	rb := NewRingBuffer(16)
	_, _ = rb.Write([]byte("0123456789"))
	_, _ = rb.Write([]byte("abcdef"))
	if got := string(rb.Bytes()); got != "0123456789abcdef" {
		t.Fatalf("exact fill mismatch: got %q", got)
	}
	_, _ = rb.Write([]byte("GHIJ"))
	if got := string(rb.Bytes()); got != "456789abcdefGHIJ" {
		t.Fatalf("wrap mismatch: got %q", got)
	}
	_, _ = rb.Write([]byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"))
	if got := string(rb.Bytes()); got != "KLMNOPQRSTUVWXYZ" {
		t.Fatalf("oversized write mismatch: got %q", got)
	}
}

func TestRingBufferTailLinesAndAnsiFormat(t *testing.T) {
	rb := NewRingBuffer(4096)
	for i := 0; i < 80; i++ {
		_, _ = rb.Write([]byte("\x1b[32mline-ok\x1b[0m\r\n"))
	}
	_, _ = rb.Write([]byte("\x1b]7501;state=done\x07progress 10%\rprogress 100%\r\n"))

	plain := rb.Capture(CaptureOptions{Format: "text", Lines: 2, Trim: true})
	if !strings.Contains(plain, "progress 100%") || strings.Contains(plain, "progress 10%") || strings.Contains(plain, "\x1b") {
		t.Fatalf("unexpected plain capture: %q", plain)
	}
	ansi := rb.Capture(CaptureOptions{Format: "ansi", Lines: 2})
	if !strings.Contains(ansi, "\x1b[32m") {
		t.Fatalf("expected ansi format to preserve escape sequences, got %q", ansi)
	}
}

func BenchmarkRingBufferWriteFull(b *testing.B) {
	rb := NewRingBuffer(4 * 1024 * 1024)
	chunk := []byte(strings.Repeat("build output line with ansi \x1b[32mok\x1b[0m\n", 100))
	for i := 0; i < 1500; i++ {
		_, _ = rb.Write(chunk)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _ = rb.Write(chunk)
	}
}

func BenchmarkCaptureTailLines(b *testing.B) {
	rb := NewRingBuffer(4 * 1024 * 1024)
	chunk := []byte(strings.Repeat("build output line with ansi \x1b[32mok\x1b[0m\n", 100))
	for i := 0; i < 1200; i++ {
		_, _ = rb.Write(chunk)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = rb.Capture(CaptureOptions{Format: "text", Lines: 120, Trim: true})
	}
}

func TestCaptureTrailingBlanksAnsiLineCountAndCharsetStrip(t *testing.T) {
	rb := NewRingBuffer(8192)
	_, _ = rb.Write([]byte("line-one\nline-two\nline-three\n"))
	for i := 0; i < 25; i++ {
		_, _ = rb.Write([]byte("\n"))
	}
	got := rb.Capture(CaptureOptions{Format: "text", Lines: 2, Trim: true})
	if got != "line-two\nline-three" {
		t.Fatalf("expected last 2 non-empty lines despite 25 trailing blanks, got %q", got)
	}

	rbAnsi := NewRingBuffer(8192)
	for i := 0; i < 30; i++ {
		_, _ = rbAnsi.Write([]byte("\x1b[32mitem\x1b[0m\r\n"))
	}
	ansiTwo := rbAnsi.Capture(CaptureOptions{Format: "ansi", Lines: 2})
	if count := strings.Count(ansiTwo, "\n"); count != 2 {
		t.Fatalf("expected ansi Lines=2 to return 2 lines, got %d (%q)", count, ansiTwo)
	}

	stripped := StripANSI([]byte("\x1b(Bhello\x1b)0 world\x1b[0m"))
	if stripped != "hello world" {
		t.Fatalf("expected charset sequences stripped cleanly, got %q", stripped)
	}
}

func TestRingBufferTrimBeforeLines(t *testing.T) {
	rb := NewRingBuffer(4096)
	rb.Write([]byte("line1\nline2\nline3\n\n\n"))
	got := rb.Capture(CaptureOptions{Format: "text", Lines: 2, Trim: true})
	if got != "line2\nline3" {
		t.Fatalf("expected trim-before-lines to return 'line2\\nline3', got %q", got)
	}
}

func TestWave10StripANSIPendingCR(t *testing.T) {
	got := StripANSI([]byte("hello\r\r\nworld\r\x1b[0m\nnext"))
	if got != "hello\nworld\nnext" {
		t.Fatalf("expected preserved lines across CR-CR-LF and CR-ANSI-LF, got %q", got)
	}
	overwrite := StripANSI([]byte("old\rnew\n"))
	if overwrite != "new\n" {
		t.Fatalf("expected CR followed by printable text to overwrite line, got %q", overwrite)
	}
}
