//go:build linux

package pty

import (
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

const (
	ioctlTIOCGPTN   = 0x80045430
	ioctlTIOCSPTLCK = 0x40045431
	ioctlTIOCSWINSZ = 0x5414
	ioctlTIOCGWINSZ = 0x5413
	ioctlTIOCSCTTY  = 0x540e
)

func openPTY() (master *os.File, slave *os.File, err error) {
	m, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	rawConn, err := m.SyscallConn()
	if err != nil {
		m.Close()
		return nil, nil, fmt.Errorf("pty SyscallConn: %w", err)
	}
	var ptn uint32
	var ioctlErr error
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		var lock int32 = 0
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCSPTLCK, uintptr(unsafe.Pointer(&lock))); errno != 0 {
			ioctlErr = fmt.Errorf("TIOCSPTLCK: %w", errno)
			return
		}
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCGPTN, uintptr(unsafe.Pointer(&ptn))); errno != 0 {
			ioctlErr = fmt.Errorf("TIOCGPTN: %w", errno)
			return
		}
	}); ctrlErr != nil {
		m.Close()
		return nil, nil, ctrlErr
	}
	if ioctlErr != nil {
		m.Close()
		return nil, nil, ioctlErr
	}
	slavePath := fmt.Sprintf("/dev/pts/%d", ptn)
	s, err := os.OpenFile(slavePath, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		m.Close()
		return nil, nil, fmt.Errorf("open slave %s: %w", slavePath, err)
	}
	return m, s, nil
}
