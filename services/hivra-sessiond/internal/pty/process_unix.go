//go:build darwin || linux

package pty

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

type Winsize struct {
	Rows uint16
	Cols uint16
	X    uint16
	Y    uint16
}

type Handle struct {
	Master *os.File
	Cmd    *exec.Cmd
}

func Start(cmd *exec.Cmd, rows, cols uint16) (*Handle, error) {
	master, slave, err := openPTY()
	if err != nil {
		return nil, err
	}
	if rows == 0 {
		rows = 24
	}
	if cols == 0 {
		cols = 80
	}
	_ = SetWinsize(master, rows, cols)

	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid = true
	cmd.SysProcAttr.Setctty = true
	cmd.SysProcAttr.Ctty = 0

	if err := cmd.Start(); err != nil {
		slave.Close()
		master.Close()
		return nil, fmt.Errorf("start pty command: %w", err)
	}
	slave.Close()
	return &Handle{Master: master, Cmd: cmd}, nil
}

func SetWinsize(f *os.File, rows, cols uint16) error {
	rc, err := f.SyscallConn()
	if err != nil {
		return err
	}
	ws := Winsize{Rows: rows, Cols: cols}
	var ioctlErr error
	if cerr := rc.Control(func(fd uintptr) {
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCSWINSZ, uintptr(unsafe.Pointer(&ws)))
		if errno != 0 {
			ioctlErr = errno
		}
	}); cerr != nil {
		return cerr
	}
	return ioctlErr
}

func GetWinsize(f *os.File) (rows, cols uint16, err error) {
	rc, err := f.SyscallConn()
	if err != nil {
		return 0, 0, err
	}
	var ws Winsize
	var ioctlErr error
	if cerr := rc.Control(func(fd uintptr) {
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlTIOCGWINSZ, uintptr(unsafe.Pointer(&ws)))
		if errno != 0 {
			ioctlErr = errno
		}
	}); cerr != nil {
		return 0, 0, cerr
	}
	if ioctlErr != nil {
		return 0, 0, ioctlErr
	}
	return ws.Rows, ws.Cols, nil
}
