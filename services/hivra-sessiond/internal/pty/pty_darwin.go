//go:build darwin

package pty

import (
	"bytes"
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

const (
	ioctlTIOCPTYGRANT = 0x20007454
	ioctlTIOCPTYUNLK  = 0x20007452
	ioctlTIOCPTYGNAME = 0x40807453
	ioctlTIOCSWINSZ   = 0x80087467
	ioctlTIOCGWINSZ   = 0x40087468
	ioctlTIOCSCTTY    = 0x20007461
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
	var nameBuf [128]byte
	var ioctlErr error
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCPTYGRANT, 0); errno != 0 {
			ioctlErr = fmt.Errorf("TIOCPTYGRANT: %w", errno)
			return
		}
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCPTYUNLK, 0); errno != 0 {
			ioctlErr = fmt.Errorf("TIOCPTYUNLK: %w", errno)
			return
		}
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCPTYGNAME, uintptr(unsafe.Pointer(&nameBuf[0]))); errno != 0 {
			ioctlErr = fmt.Errorf("TIOCPTYGNAME: %w", errno)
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
	n := bytes.IndexByte(nameBuf[:], 0)
	if n < 0 {
		n = len(nameBuf)
	}
	slavePath := string(nameBuf[:n])
	s, err := os.OpenFile(slavePath, os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		m.Close()
		return nil, nil, fmt.Errorf("open slave %s: %w", slavePath, err)
	}
	return m, s, nil
}
