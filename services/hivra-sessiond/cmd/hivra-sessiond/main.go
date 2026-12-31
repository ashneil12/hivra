package main

import (
	"context"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/agent"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/api"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/osc"
	"github.com/hivra-cloud/hivra/services/hivra-sessiond/internal/session"
)

func defaultRuntimeDir() string {
	if d := os.Getenv("HIVRA_RUNTIME_DIR"); d != "" {
		return d
	}
	if xdg := os.Getenv("XDG_RUNTIME_DIR"); xdg != "" {
		return filepath.Join(xdg, "hivra")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "state", "hivra", "run")
}

func defaultStateFile() string {
	if xdg := os.Getenv("XDG_STATE_HOME"); xdg != "" {
		return filepath.Join(xdg, "hivra", "session-state.json")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "state", "hivra", "session-state.json")
}

func main() {
	sockPath := flag.String("socket", filepath.Join(defaultRuntimeDir(), "sessiond.sock"), "Unix socket path")
	statePath := flag.String("state", defaultStateFile(), "Session restore state file")
	computerID := flag.String("computer-id", os.Getenv("HIVRA_COMPUTER"), "Computer identifier")
	authToken := flag.String("auth-token", os.Getenv("HIVRA_SESSIOND_TOKEN"), "Optional bearer token for TCP/WS")
	autoExit := flag.Bool("auto-exit", false, "Exit ~10s after last session and client close (personal daemon mode)")
	restore := flag.Bool("restore", true, "Restore saved sessions and trusted OSC 7577 programs on boot")
	tierFlag := flag.String("tier", os.Getenv("HIVRA_ENFORCED_TIER"), "Optional enforced permission tier (observe|workspace-coop|fleet-operator)")
	showVersion := flag.Bool("version", false, "Print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Println(api.Version)
		return
	}

	// Consume systemd socket activation (LISTEN_FDS/LISTEN_PID) before restoring
	// sessions so restored child processes never inherit the listening socket FD 3.
	listenPID, _ := strconv.Atoi(os.Getenv("LISTEN_PID"))
	fdsCount, _ := strconv.Atoi(os.Getenv("LISTEN_FDS"))
	_ = os.Unsetenv("LISTEN_FDS")
	_ = os.Unsetenv("LISTEN_PID")
	var activatedLn net.Listener
	if fdsCount >= 1 && (listenPID == 0 || listenPID == os.Getpid()) {
		f := os.NewFile(3, "systemd-socket")
		ln, err := net.FileListener(f)
		_ = f.Close()
		if err != nil {
			fmt.Fprintf(os.Stderr, "hivra-sessiond: socket activation failed: %v\n", err)
			os.Exit(1)
		}
		activatedLn = ln
	}

	mgr := session.NewManager(session.ManagerConfig{
		ComputerID:      *computerID,
		SocketPath:      *sockPath,
		StatePath:       *statePath,
		ProcessVerifier: osc.DefaultProcessVerifier,
	})

	if *restore {
		if n, err := mgr.RestoreFromState(); err == nil && n > 0 {
			fmt.Fprintf(os.Stderr, "hivra-sessiond: restored %d blocks from %s\n", n, *statePath)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := api.NewServer(mgr, *sockPath, *authToken, cancel)
	if *tierFlag != "" {
		parsed, err := agent.ParsePermissionTier(*tierFlag)
		if err != nil {
			fmt.Fprintf(os.Stderr, "hivra-sessiond: invalid --tier %q: %v\n", *tierFlag, err)
			os.Exit(1)
		}
		srv.SetEnforcedTier(parsed)
	}

	// Signal handling
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		cancel()
	}()

	// Personal auto-started server idle exit (~10s after 0 sessions & 0 clients)
	if *autoExit {
		go func() {
			ticker := time.NewTicker(2 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					_, cc, idle := mgr.ActiveCounts()
					if mgr.LiveSessionCount() == 0 && cc == 0 && idle >= 10*time.Second {
						cancel()
						return
					}
				}
			}
		}()
	}

	var serveErrCh = make(chan error, 1)
	if activatedLn != nil {
		ln := activatedLn
		go func() { serveErrCh <- srv.ServeListener(ln) }()
	} else {
		go func() { serveErrCh <- srv.ServeUnix() }()
	}

	select {
	case <-ctx.Done():
		mgr.FlushState()
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	case err := <-serveErrCh:
		if err != nil {
			fmt.Fprintf(os.Stderr, "hivra-sessiond: %v\n", err)
			os.Exit(1)
		}
	}
}
