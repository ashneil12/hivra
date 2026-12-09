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
	rawConn, err := f.SyscallConn()
	if err != nil {
		return func() {}, err
	}
	var orig syscall.Termios
	var ioctlErr error
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCGETA, uintptr(unsafe.Pointer(&orig))); errno != 0 {
			ioctlErr = errno
			return
		}
		raw := orig
		raw.Iflag &^= syscall.IGNBRK | syscall.BRKINT | syscall.PARMRK | syscall.ISTRIP | syscall.INLCR | syscall.IGNCR | syscall.ICRNL | syscall.IXON
		raw.Oflag &^= syscall.OPOST
		raw.Lflag &^= syscall.ECHO | syscall.ECHONL | syscall.ICANON | syscall.ISIG | syscall.IEXTEN
		raw.Cflag &^= syscall.CSIZE | syscall.PARENB
		raw.Cflag |= syscall.CS8
		raw.Cc[syscall.VMIN] = 1
		raw.Cc[syscall.VTIME] = 0
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCSETA, uintptr(unsafe.Pointer(&raw))); errno != 0 {
			ioctlErr = errno
		}
	}); ctrlErr != nil {
		return func() {}, ctrlErr
	}
	if ioctlErr != nil {
		return func() {}, ioctlErr
	}
	return func() {
		if rc, err := f.SyscallConn(); err == nil {
			_ = rc.Control(func(fd uintptr) {
				_, _, _ = syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCSETA, uintptr(unsafe.Pointer(&orig)))
			})
		}
	}, nil
}
