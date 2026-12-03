//go:build darwin

package pty

import (
	"os"
	"syscall"
	"unsafe"
)

const (
	ioctlTIOCGETA = 0x40487413
	ioctlTIOCSETA = 0x80487414
)

// MakeRaw puts a TTY file descriptor into raw mode and returns a restore function.
func MakeRaw(f *os.File) (func(), error) {
	var orig syscall.Termios
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), ioctlTIOCGETA, uintptr(unsafe.Pointer(&orig))); errno != 0 {
		return func() {}, errno
	}
	raw := orig
	raw.Iflag &^= syscall.IGNBRK | syscall.BRKINT | syscall.PARMRK | syscall.ISTRIP | syscall.INLCR | syscall.IGNCR | syscall.ICRNL | syscall.IXON
	raw.Oflag &^= syscall.OPOST
	raw.Lflag &^= syscall.ECHO | syscall.ECHONL | syscall.ICANON | syscall.ISIG | syscall.IEXTEN
	raw.Cflag &^= syscall.CSIZE | syscall.PARENB
	raw.Cflag |= syscall.CS8
	raw.Cc[syscall.VMIN] = 1
	raw.Cc[syscall.VTIME] = 0
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), ioctlTIOCSETA, uintptr(unsafe.Pointer(&raw))); errno != 0 {
		return func() {}, errno
	}
	return func() {
		_, _, _ = syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), ioctlTIOCSETA, uintptr(unsafe.Pointer(&orig)))
	}, nil
}
