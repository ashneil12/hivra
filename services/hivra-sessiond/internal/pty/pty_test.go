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
