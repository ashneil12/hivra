import seccompProfile from "./seccomp-chromium.json";

// Container settings that let the browser sidecar's Chromium run with its own
// sandbox ON. The sidecar browses untrusted sites and never passes
// --no-sandbox (services/browser-sidecar/src/browser/chromium.ts), so without
// these settings its browser refuses to start and /health turns 503.
//
// Docker's default seccomp profile blocks the unprivileged user, PID and
// network namespaces Chromium's sandbox is built on. seccomp-chromium.json is
// Docker's default plus exactly that rule; it is a byte copy of
// services/browser-sidecar/docker/seccomp-chromium.json (a test keeps them
// equal). The deploy script writes it next to docker-compose.yml, because
// compose reads a seccomp profile from a file on the VM.

export const BROWSER_SIDECAR_SECCOMP_FILE = "browser-sidecar-seccomp.json";

export function browserSidecarSeccompProfileJson(): string {
  return `${JSON.stringify(seccompProfile, null, 2)}\n`;
}

export function browserSidecarSecurityOpts(instanceDir: string): string[] {
  return [
    `seccomp=${instanceDir}/${BROWSER_SIDECAR_SECCOMP_FILE}`,
    // The entrypoint only ever drops privileges; nothing may regain them.
    "no-new-privileges:true",
  ];
}

// Multi-arch OCI index digest for willfarrell/autoheal (amd64 + arm64).
// Pinned by digest and container-hardened because this watchdog mounts
// /var/run/docker.sock.
export const AUTOHEAL_IMAGE =
  "willfarrell/autoheal@sha256:e395d19a28aef91e3b8f08299778c5e9ec179ec7c6fb0301fe73ca924392b24b";

export function buildAutohealServiceBlock(containerName: string): string {
  return `  # Watchdog: restarts any sibling container whose healthcheck reports
  # unhealthy. Only labeled containers (autoheal=true) are touched; leaving
  # webui and gateway unlabeled keeps their existing restart semantics
  # unchanged. Tiny image (~20 MB), idle CPU, idle RAM negligible.
  autoheal:
    image: ${AUTOHEAL_IMAGE}
    container_name: ${containerName}-autoheal
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=8m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    pids_limit: 32
    environment:
      - AUTOHEAL_CONTAINER_LABEL=autoheal
      - AUTOHEAL_INTERVAL=60
      - AUTOHEAL_START_PERIOD=120
      - DOCKER_SOCK=/var/run/docker.sock
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    networks:
      - hermes_net
    deploy:
      resources:
        limits:
          cpus: "0.1"
          memory: 64M
    init: true
`;
}
