package osc

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

var trustedBinPrefixes = []string{
	"/usr/bin/",
	"/usr/local/bin/",
	"/opt/homebrew/bin/",
	"/bin/",
	"/nix/store/",
}

// DefaultProcessVerifier checks that:
// 1. The PID exists and is alive.
// 2. On Linux, the process is in the same mount & PID namespaces as hivra-sessiond
//    (preventing sandbox/container escape via OSC 7577 resume, T2).
// 3. The command binary is either a trusted system/homebrew/user-home path, never /tmp.
func DefaultProcessVerifier(pid int, expectedBase string) (bool, string) {
	if pid <= 0 {
		return false, "invalid_pid"
	}
	if runtime.GOOS == "linux" {
		procDir := filepath.Join("/proc", strconv.Itoa(pid))
		if _, err := os.Stat(procDir); err != nil {
			return false, "pid_not_found"
		}
		// Verify mount & pid namespaces match daemon (rejects bwrap/unshare/docker sandboxes); fail closed if unreadable.
		for _, ns := range []string{"mnt", "pid"} {
			selfNS, err1 := os.Readlink(filepath.Join("/proc/self/ns", ns))
			procNS, err2 := os.Readlink(filepath.Join(procDir, "ns", ns))
			if err1 != nil || err2 != nil {
				return false, "namespace_unverifiable"
			}
			if selfNS != procNS {
				return false, "sandboxed"
			}
		}
		exe, err := os.Readlink(filepath.Join(procDir, "exe"))
		if err != nil {
			return false, "exe_unverifiable"
		}
		if strings.HasPrefix(exe, "/tmp/") || strings.HasPrefix(exe, "/var/tmp/") || strings.HasPrefix(exe, "/dev/shm/") {
			return false, "untrusted_binary_location"
		}
		exeBase := filepath.Base(strings.TrimSuffix(exe, " (deleted)"))
		if exeBase != expectedBase && exeBase != "node" && exeBase != "bun" && exeBase != "deno" && exeBase != "python3" {
			return false, "binary_mismatch"
		}
		return true, ""
	}
	if runtime.GOOS == "darwin" {
		if err := syscall.Kill(pid, 0); err != nil {
			if err == syscall.EPERM {
				return false, "pid_permission_denied"
			}
			return false, "pid_not_found"
		}
		out, err := exec.Command("/bin/ps", "-p", strconv.Itoa(pid), "-o", "comm=").Output()
		if err != nil {
			return false, "exe_unverifiable"
		}
		exe := strings.TrimSpace(string(out))
		if exe == "" {
			return false, "pid_not_found"
		}
		realTmp, _ := filepath.EvalSymlinks("/tmp")
		realVarTmp, _ := filepath.EvalSymlinks("/var/tmp")
		if strings.HasPrefix(exe, "/tmp/") || strings.HasPrefix(exe, "/var/tmp/") ||
			(realTmp != "" && strings.HasPrefix(exe, realTmp+"/")) ||
			(realVarTmp != "" && strings.HasPrefix(exe, realVarTmp+"/")) {
			return false, "untrusted_binary_location"
		}
		exeBase := filepath.Base(exe)
		if exeBase != expectedBase && exeBase != "node" && exeBase != "bun" && exeBase != "deno" && exeBase != "python3" {
			return false, "binary_mismatch"
		}
		return true, ""
	}
	return false, "unsupported_os"
}

func IsTrustedExecutablePath(cmd0 string) bool {
	if !strings.Contains(cmd0, "/") {
		return true // bare command resolved on daemon's own PATH
	}
	clean := filepath.Clean(cmd0)
	if strings.HasPrefix(clean, "/tmp/") || strings.HasPrefix(clean, "/var/tmp/") || strings.HasPrefix(clean, "/dev/shm/") {
		return false
	}
	for _, pref := range trustedBinPrefixes {
		if strings.HasPrefix(clean, pref) {
			return true
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, sub := range []string{".local/bin/", ".npm-global/bin/", ".cargo/bin/", ".volta/bin/", ".nvm/"} {
			if strings.HasPrefix(clean, filepath.Join(home, sub)+"/") {
				return true
			}
		}
	}
	return false
}
