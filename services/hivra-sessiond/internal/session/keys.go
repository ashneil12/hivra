package session

import (
	"fmt"
	"strings"
)

func KeyToBytes(name string) ([]byte, error) {
	k := strings.ToLower(strings.TrimSpace(name))
	switch k {
	case "enter", "return":
		return []byte("\r"), nil
	case "tab":
		return []byte("\t"), nil
	case "esc", "escape":
		return []byte{0x1b}, nil
	case "space":
		return []byte(" "), nil
	case "backspace":
		return []byte{0x7f}, nil
	case "up":
		return []byte("\x1b[A"), nil
	case "down":
		return []byte("\x1b[B"), nil
	case "right":
		return []byte("\x1b[C"), nil
	case "left":
		return []byte("\x1b[D"), nil
	case "home":
		return []byte("\x1b[H"), nil
	case "end":
		return []byte("\x1b[F"), nil
	case "pgup", "pageup":
		return []byte("\x1b[5~"), nil
	case "pgdn", "pagedown":
		return []byte("\x1b[6~"), nil
	}
	if strings.HasPrefix(k, "ctrl+") && len(k) == 6 {
		ch := k[5]
		if ch >= 'a' && ch <= 'z' {
			return []byte{ch - 'a' + 1}, nil
		}
	}
	if strings.HasPrefix(k, "alt+") && len(k) == 5 {
		return []byte{0x1b, k[4]}, nil
	}
	return nil, fmt.Errorf("unknown key name: %q", name)
}
