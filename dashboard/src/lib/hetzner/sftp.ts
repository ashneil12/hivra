import { Client, type SFTPWrapper, type Stats } from "ssh2";
import { isProxmoxPrivateGuestIp, resolveSshConnectConfig, sshExec, type ProxmoxSshHostConfig } from "./ssh";

export interface FileItem {
    name: string;
    type: 'file' | 'directory' | 'symlink' | 'other';
    size: number;
    modifyTime: number; // Unix timestamp in seconds
}

export class SftpPreviewLimitError extends Error {
    readonly status = 413;

    constructor(maxBytes: number) {
        super(`File too large to preview in browser (max ${formatPreviewMegabytes(maxBytes)})`);
        this.name = 'SftpPreviewLimitError';
    }
}

const SFTP_CONNECT_TIMEOUT_MS = 15_000;
const SFTP_IDLE_TIMEOUT_MS = 20_000;
const PROXMOX_SFTP_TIMEOUT_MS = 60_000;

type PooledSshConnection = {
    conn: Client;
    readyPromise: Promise<Client>;
    state: "connecting" | "ready" | "closed";
    idleTimer: ReturnType<typeof setTimeout> | null;
};

const MAX_POOLED_SFTP_CONNECTIONS = 64;
const connectionPool = new Map<string, PooledSshConnection>();

// Operations running on each pooled client. The idle timer may close a client only
// when none are left, so one operation finishing cannot cut off another.
const activeOperations = new WeakMap<Client, number>();

function trackOperation(conn: Client, delta: 1 | -1) {
    activeOperations.set(conn, (activeOperations.get(conn) ?? 0) + delta);
}

function formatPreviewMegabytes(maxBytes: number) {
    return `${(maxBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getType(attrs: Stats): 'file' | 'directory' | 'symlink' | 'other' {
    if (attrs.isDirectory()) return 'directory';
    if (attrs.isFile()) return 'file';
    if (attrs.isSymbolicLink()) return 'symlink';
    return 'other';
}

function clearIdleTimer(entry: PooledSshConnection) {
    if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
    }
}

function closeClient(conn: Client) {
    try {
        conn.end();
    } catch {
        try {
            (conn as Client & { destroy?: () => void }).destroy?.();
        } catch {
            // ignore shutdown cleanup failures
        }
    }
}

function destroyConnection(ip: string, entry = connectionPool.get(ip)) {
    if (!entry) return;
    if (connectionPool.get(ip) === entry) {
        connectionPool.delete(ip);
    }
    entry.state = "closed";
    clearIdleTimer(entry);
    closeClient(entry.conn);
}

function scheduleIdleCleanup(ip: string, entry: PooledSshConnection) {
    clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
        if (connectionPool.get(ip) === entry) {
            destroyConnection(ip, entry);
        }
    }, SFTP_IDLE_TIMEOUT_MS);
    entry.idleTimer.unref?.();
}

function getErrorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

const PROXMOX_SFTP_HELPER_SCRIPT = String.raw`
import base64
import errno
import json
import os
import stat
import sys

def emit(value):
    sys.stdout.write(json.dumps(value, separators=(",", ":")))

def error_code(exc):
    code = getattr(exc, "errno", None)
    if code is not None:
        return errno.errorcode.get(code, str(code))
    return type(exc).__name__

def file_type(mode):
    if stat.S_ISDIR(mode):
        return "directory"
    if stat.S_ISREG(mode):
        return "file"
    if stat.S_ISLNK(mode):
        return "symlink"
    return "other"

try:
    payload = json.load(sys.stdin)
    action = payload.get("action")
    target_path = payload.get("path")
    if not isinstance(target_path, str) or not target_path:
        raise ValueError("Missing path")

    if action == "realpath":
        emit({"ok": True, "path": os.path.realpath(target_path)})
    elif action == "list":
        files = []
        with os.scandir(target_path) as entries:
            for entry in entries:
                try:
                    attrs = entry.stat(follow_symlinks=False)
                except FileNotFoundError:
                    continue
                item_type = file_type(attrs.st_mode)
                files.append({
                    "name": entry.name,
                    "type": item_type,
                    "size": int(attrs.st_size or 0),
                    "modifyTime": int(attrs.st_mtime or 0),
                })
        files.sort(key=lambda item: (0 if item["type"] == "directory" else 1, item["name"].casefold()))
        emit({"ok": True, "files": files})
    elif action == "read":
        max_bytes = max(1, min(int(payload.get("maxBytes", 2 * 1024 * 1024)), 16 * 1024 * 1024))
        fd = os.open(target_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise PermissionError("Refusing to read non-regular file")
            if st.st_size > max_bytes:
                emit({"ok": False, "code": "EFBIG", "error": "File too large to read in browser (max 2MB)"})
            else:
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    data = handle.read(max_bytes + 1)
                if len(data) > max_bytes:
                    emit({"ok": False, "code": "EFBIG", "error": "File too large to read in browser (max 2MB)"})
                else:
                    emit({"ok": True, "content": data.decode("utf-8", errors="replace")})
        finally:
            if fd >= 0:
                os.close(fd)
    elif action == "readBinary":
        max_bytes = max(1, min(int(payload.get("maxBytes", 8 * 1024 * 1024)), 16 * 1024 * 1024))
        fd = os.open(target_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise PermissionError("Refusing to preview non-regular file")
            if st.st_size > max_bytes:
                emit({"ok": False, "code": "EFBIG", "error": "File too large to preview"})
            else:
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    data = handle.read(max_bytes + 1)
                if len(data) > max_bytes:
                    emit({"ok": False, "code": "EFBIG", "error": "File too large to preview"})
                else:
                    emit({"ok": True, "contentBase64": base64.b64encode(data).decode("ascii")})
        finally:
            if fd >= 0:
                os.close(fd)
    elif action == "write":
        content = payload.get("content", "")
        if not isinstance(content, str):
            raise ValueError("Content must be a string")
        fd = os.open(target_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise PermissionError("Refusing to write non-regular file")
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                fd = -1
                handle.write(content)
        finally:
            if fd >= 0:
                os.close(fd)
        emit({"ok": True})
    else:
        raise ValueError("Unsupported action")
except Exception as exc:
    emit({"ok": False, "code": error_code(exc), "error": str(exc)})
`;

type ProxmoxSftpPayload =
    | { action: "list"; path: string }
    | { action: "realpath"; path: string }
    | { action: "read"; path: string; maxBytes: number }
    | { action: "readBinary"; path: string; maxBytes: number }
    | { action: "write"; path: string; content: string };

type ProxmoxSftpResponse =
    | { ok: true; files?: FileItem[]; path?: string; content?: string; contentBase64?: string }
    | { ok: false; code?: string; error?: string };

function parseProxmoxSftpResponse(stdout: string): ProxmoxSftpResponse {
    const jsonLine = stdout
        .trim()
        .split(/\r?\n/)
        .reverse()
        .find((line) => line.trim().startsWith("{") && line.trim().endsWith("}"));

    if (!jsonLine) {
        throw new Error("Proxmox SFTP helper returned invalid JSON");
    }

    try {
        return JSON.parse(jsonLine) as ProxmoxSftpResponse;
    } catch {
        throw new Error("Proxmox SFTP helper returned invalid JSON");
    }
}

function throwProxmoxSftpError(response: Extract<ProxmoxSftpResponse, { ok: false }>): never {
    const err = new Error(response.error || "Remote filesystem operation failed") as Error & { code?: string };
    if (response.code) {
        err.code = response.code;
    }
    throw err;
}

async function runProxmoxSftpOperation(
    ip: string,
    payload: ProxmoxSftpPayload,
    guestTarget: ProxmoxSshHostConfig | null | undefined
): Promise<ProxmoxSftpResponse> {
    const result = await sshExec(ip, `python3 -c ${shellQuote(PROXMOX_SFTP_HELPER_SCRIPT)}`, {
        timeoutMs: PROXMOX_SFTP_TIMEOUT_MS,
        stdin: JSON.stringify(payload),
        ...(guestTarget ? { proxmoxHostConfig: guestTarget } : {}),
    });

    if (!result.ok) {
        throw new Error(result.stderr?.trim() || result.error?.trim() || "Remote filesystem operation failed");
    }

    return parseProxmoxSftpResponse(result.stdout);
}

function isRetryableConnectionError(err: unknown): boolean {
    const message = getErrorMessage(err).toLowerCase();
    return (
        message.includes("timed out") ||
        message.includes("timeout") ||
        message.includes("connection lost") ||
        message.includes("connection reset") ||
        message.includes("socket closed") ||
        message.includes("not connected") ||
        message.includes("channel") ||
        message.includes("econnreset") ||
        message.includes("econnrefused") ||
        message.includes("ehostunreach") ||
        message.includes("enetunreach")
    );
}

function createConnection(ip: string): Promise<Client> {
    const conn = new Client();
    let readySettled = false;
    const {
        promise: readyPromise,
        resolve: settleReady,
        reject: settleError,
    } = Promise.withResolvers<Client>();

    const entry: PooledSshConnection = {
        conn,
        readyPromise,
        state: "connecting",
        idleTimer: null,
    };

    if (connectionPool.size >= MAX_POOLED_SFTP_CONNECTIONS && !connectionPool.has(ip)) {
        for (const [pooledIp, pooledEntry] of connectionPool) {
            if ((activeOperations.get(pooledEntry.conn) ?? 0) === 0) {
                destroyConnection(pooledIp, pooledEntry);
                break;
            }
        }
    }
    connectionPool.set(ip, entry);

    const settleReject = (reason: unknown) => {
        if (readySettled) return;
        readySettled = true;
        settleError(reason);
    };

    const settleResolve = (client: Client) => {
        if (readySettled) return;
        readySettled = true;
        settleReady(client);
    };

    const connectTimeout = setTimeout(() => {
        destroyConnection(ip, entry);
        settleReject(new Error("SSH connection timed out"));
    }, SFTP_CONNECT_TIMEOUT_MS);
    connectTimeout.unref?.();

    const clearConnectTimeout = () => clearTimeout(connectTimeout);

    conn.on("ready", () => {
        clearConnectTimeout();
        entry.state = "ready";
        scheduleIdleCleanup(ip, entry);
        settleResolve(conn);
    });

    conn.on("error", (err) => {
        clearConnectTimeout();
        if (entry.state !== "ready") {
            destroyConnection(ip, entry);
            settleReject(err);
            return;
        }

        destroyConnection(ip, entry);
    });

    conn.on("close", () => {
        clearConnectTimeout();
        if (entry.state !== "ready") {
            destroyConnection(ip, entry);
            settleReject(new Error("SSH connection closed before it became ready"));
            return;
        }

        destroyConnection(ip, entry);
    });

    void resolveSshConnectConfig(ip, SFTP_CONNECT_TIMEOUT_MS)
        .then((connectConfig) => {
            if (entry.state === "closed") return;
            conn.connect(connectConfig);
        })
        .catch((err) => {
            clearConnectTimeout();
            destroyConnection(ip, entry);
            settleReject(err);
        });

    return readyPromise.catch((err) => {
        destroyConnection(ip, entry);
        throw err;
    });
}

async function getConnection(ip: string): Promise<Client> {
    const existing = connectionPool.get(ip);
    if (existing && existing.state !== "closed") {
        clearIdleTimer(existing);
        return existing.readyPromise;
    }

    return createConnection(ip);
}

async function withSftpChannel<T>(
    ip: string,
    operation: (sftp: SFTPWrapper) => Promise<T>,
    attempt = 0,
): Promise<T> {
    let conn: Client | null = null;

    try {
        conn = await getConnection(ip);
        const client = conn;
        const pooled = connectionPool.get(ip);
        if (pooled && pooled.conn === client) clearIdleTimer(pooled);
        trackOperation(client, 1);

        const SFTP_OPERATION_TIMEOUT_MS = 60_000;
        const result = await new Promise<T>((resolve, reject) => {
            let settled = false;
            let activeSftp: SFTPWrapper | null = null;
            const emitterClient = client as Client & {
                off?: (event: string, listener: (...args: unknown[]) => void) => void;
                removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
            };
            const detachListener = (
                target: { off?: (e: string, l: (...a: unknown[]) => void) => void; removeListener?: (e: string, l: (...a: unknown[]) => void) => void } | null,
                event: string,
                listener: (...args: unknown[]) => void,
            ) => {
                if (!target) return;
                if (typeof target.off === "function") target.off(event, listener);
                else if (typeof target.removeListener === "function") target.removeListener(event, listener);
            };

            const onConnClose = () => finish(new Error("SSH connection closed during SFTP operation"));
            const onConnError = (connErr: unknown) =>
                finish(connErr instanceof Error ? connErr : new Error(String(connErr)));
            const onSftpError = (wrapperError: unknown) => finish(wrapperError);
            const onSftpClose = () => finish(new Error("SFTP channel closed before operation completed"));

            const opTimer = setTimeout(() => {
                finish(new Error(`SFTP operation timed out after ${SFTP_OPERATION_TIMEOUT_MS}ms`));
            }, SFTP_OPERATION_TIMEOUT_MS);
            opTimer.unref?.();

            const finish = (error: unknown | null, value?: T) => {
                if (settled) return;
                settled = true;
                clearTimeout(opTimer);
                detachListener(emitterClient, "close", onConnClose);
                detachListener(emitterClient, "error", onConnError);
                const sftpTarget = activeSftp as (SFTPWrapper & {
                    end?: () => void;
                    off?: (e: string, l: (...a: unknown[]) => void) => void;
                    removeListener?: (e: string, l: (...a: unknown[]) => void) => void;
                }) | null;
                detachListener(sftpTarget, "error", onSftpError);
                detachListener(sftpTarget, "close", onSftpClose);

                try {
                    sftpTarget?.end?.();
                } catch {
                    // ignore wrapper shutdown failures
                }

                if (error) {
                    reject(error);
                    return;
                }

                resolve(value as T);
            };

            client.on("close", onConnClose);
            client.on("error", onConnError);

            conn!.sftp((err, sftp) => {
                if (settled) {
                    try {
                        (sftp as (SFTPWrapper & { end?: () => void }) | undefined)?.end?.();
                    } catch {
                        // ignore
                    }
                    return;
                }
                if (err || !sftp) {
                    finish(err ?? new Error("Failed to open SFTP session"));
                    return;
                }

                activeSftp = sftp;
                const sftpEvents = sftp as SFTPWrapper & {
                    on?: (event: string, listener: (...args: unknown[]) => void) => void;
                };
                sftpEvents.on?.("error", onSftpError);
                sftpEvents.on?.("close", onSftpClose);

                void operation(sftp).then(
                    (value) => finish(null, value),
                    (error) => finish(error),
                );
            });
        }).finally(() => {
            trackOperation(client, -1);
        });

        // Re-arm the idle timer only once nothing else is still using this client.
        const entry = connectionPool.get(ip);
        if (entry && entry.conn === client && entry.state === "ready" && !activeOperations.get(client)) {
            scheduleIdleCleanup(ip, entry);
        }

        return result;
    } catch (err) {
        // Only a connection-level failure tears down the shared client. An application
        // error (for example a readdir ENOENT) leaves it usable for the other operations
        // running on it.
        const entry = conn ? connectionPool.get(ip) : undefined;
        if (entry && entry.conn === conn && (entry.state !== "ready" || isRetryableConnectionError(err))) {
            destroyConnection(ip, entry);
        } else if (entry && entry.conn === conn && entry.state === "ready" && !activeOperations.get(entry.conn)) {
            // The client stays pooled after an application error, so it needs its idle
            // timer back or it would stay open until some later operation succeeds.
            scheduleIdleCleanup(ip, entry);
        }

        if (attempt === 0 && isRetryableConnectionError(err)) {
            return withSftpChannel(ip, operation, attempt + 1);
        }

        throw err;
    }
}

export async function sftpList(
    ip: string,
    targetPath: string,
    guestTarget?: ProxmoxSshHostConfig | null
): Promise<FileItem[]> {
    if (guestTarget || isProxmoxPrivateGuestIp(ip)) {
        const response = await runProxmoxSftpOperation(ip, { action: "list", path: targetPath }, guestTarget);
        if (!response.ok) {
            throwProxmoxSftpError(response);
        }
        return response.files ?? [];
    }

    return withSftpChannel(ip, (sftp) =>
        new Promise((resolve, reject) => {
            sftp.readdir(targetPath, (err, list) => {
                if (err) return reject(err);

                const files: FileItem[] = list.map(item => ({
                    name: item.filename,
                    type: getType(item.attrs),
                    size: item.attrs.size || 0,
                    modifyTime: item.attrs.mtime || 0
                })).sort((a, b) => {
                    // Directories first, then alphabetical
                    if (a.type === 'directory' && b.type !== 'directory') return -1;
                    if (b.type === 'directory' && a.type !== 'directory') return 1;
                    return a.name.localeCompare(b.name);
                });

                resolve(files);
            });
        })
    );
}

export async function sftpRealpath(
    ip: string,
    targetPath: string,
    guestTarget?: ProxmoxSshHostConfig | null
): Promise<string> {
    if (guestTarget || isProxmoxPrivateGuestIp(ip)) {
        const response = await runProxmoxSftpOperation(ip, { action: "realpath", path: targetPath }, guestTarget);
        if (!response.ok) {
            throwProxmoxSftpError(response);
        }
        return response.path ?? targetPath;
    }

    return withSftpChannel(ip, (sftp) =>
        new Promise((resolve, reject) => {
            sftp.realpath(targetPath, (err, resolvedPath) => {
                if (err) return reject(err);
                resolve(resolvedPath);
            });
        })
    );
}

export async function sftpRead(
    ip: string,
    filePath: string,
    guestTarget?: ProxmoxSshHostConfig | null
): Promise<string> {
    if (guestTarget || isProxmoxPrivateGuestIp(ip)) {
        const response = await runProxmoxSftpOperation(ip, {
            action: "read",
            path: filePath,
            maxBytes: 2 * 1024 * 1024,
        }, guestTarget);
        if (!response.ok) {
            throwProxmoxSftpError(response);
        }
        return response.content ?? "";
    }

    const maxTextBytes = 2 * 1024 * 1024;
    return withSftpChannel(ip, (sftp) =>
        new Promise((resolve, reject) => {
            sftp.stat(filePath, (err, stats) => {
                if (err) {
                    return reject(err);
                }
                if (typeof stats.isFile === "function" && !stats.isFile()) {
                    return reject(new Error("Refusing to read non-regular file"));
                }
                if (stats.size > maxTextBytes) {
                    return reject(new Error("File too large to read in browser (max 2MB)"));
                }

                if (typeof sftp.createReadStream === "function") {
                    const stream = sftp.createReadStream(filePath);
                    const chunks: Buffer[] = [];
                    let total = 0;
                    let done = false;
                    const fail = (streamErr: Error) => {
                        if (done) return;
                        done = true;
                        stream.destroy?.();
                        reject(streamErr);
                    };
                    stream.on("data", (chunk: Buffer | string) => {
                        if (done) return;
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        total += buf.length;
                        if (total > maxTextBytes) {
                            fail(new Error("File too large to read in browser (max 2MB)"));
                            return;
                        }
                        chunks.push(buf);
                    });
                    stream.on("error", (streamErr: Error) => fail(streamErr));
                    stream.on("end", () => {
                        if (done) return;
                        done = true;
                        resolve(Buffer.concat(chunks, total).toString("utf8"));
                    });
                    return;
                }

                sftp.readFile(filePath, 'utf8', (readErr, data) => {
                    if (readErr) return reject(readErr);
                    const text = data.toString();
                    if (Buffer.byteLength(text, "utf8") > maxTextBytes) {
                        return reject(new Error("File too large to read in browser (max 2MB)"));
                    }
                    resolve(text);
                });
            });
        })
    );
}

export async function sftpReadBinary(
    ip: string,
    filePath: string,
    maxBytes = 8 * 1024 * 1024,
    guestTarget?: ProxmoxSshHostConfig | null
): Promise<Buffer> {
    if (guestTarget || isProxmoxPrivateGuestIp(ip)) {
        const response = await runProxmoxSftpOperation(ip, {
            action: "readBinary",
            path: filePath,
            maxBytes,
        }, guestTarget);
        if (!response.ok) {
            if (response.code === "EFBIG") {
                throw new SftpPreviewLimitError(maxBytes);
            }
            throwProxmoxSftpError(response);
        }
        return Buffer.from(response.contentBase64 ?? "", "base64");
    }

    return withSftpChannel(ip, (sftp) =>
        new Promise((resolve, reject) => {
            sftp.stat(filePath, (err, stats) => {
                if (err) {
                    return reject(err);
                }
                if (typeof stats.isFile === "function" && !stats.isFile()) {
                    return reject(new Error("Refusing to read non-regular file"));
                }
                if (stats.size > maxBytes) {
                    return reject(new SftpPreviewLimitError(maxBytes));
                }

                if (typeof sftp.createReadStream === "function") {
                    const stream = sftp.createReadStream(filePath);
                    const chunks: Buffer[] = [];
                    let total = 0;
                    let done = false;
                    const fail = (streamErr: Error) => {
                        if (done) return;
                        done = true;
                        stream.destroy?.();
                        reject(streamErr);
                    };
                    stream.on("data", (chunk: Buffer | string) => {
                        if (done) return;
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        total += buf.length;
                        if (total > maxBytes) {
                            fail(new SftpPreviewLimitError(maxBytes));
                            return;
                        }
                        chunks.push(buf);
                    });
                    stream.on("error", (streamErr: Error) => fail(streamErr));
                    stream.on("end", () => {
                        if (done) return;
                        done = true;
                        resolve(Buffer.concat(chunks, total));
                    });
                    return;
                }

                sftp.readFile(filePath, (readErr, data) => {
                    if (readErr) return reject(readErr);
                    if (data.length > maxBytes) {
                        return reject(new SftpPreviewLimitError(maxBytes));
                    }
                    resolve(data);
                });
            });
        })
    );
}

export async function sftpWrite(
    ip: string,
    filePath: string,
    content: string,
    guestTarget?: ProxmoxSshHostConfig | null
): Promise<void> {
    if (guestTarget || isProxmoxPrivateGuestIp(ip)) {
        const response = await runProxmoxSftpOperation(ip, {
            action: "write",
            path: filePath,
            content,
        }, guestTarget);
        if (!response.ok) {
            throwProxmoxSftpError(response);
        }
        return;
    }

    return withSftpChannel(ip, (sftp) =>
        new Promise((resolve, reject) => {
            const doWrite = () => {
                sftp.writeFile(filePath, content, 'utf8', (err) => {
                    if (err) return reject(err);
                    resolve();
                });
            };
            if (typeof sftp.lstat !== "function") {
                doWrite();
                return;
            }
            sftp.lstat(filePath, (lstatErr, stats) => {
                if (!lstatErr && stats) {
                    if (typeof stats.isSymbolicLink === "function" && stats.isSymbolicLink()) {
                        return reject(new Error("Refusing to write through symbolic link"));
                    }
                    if (typeof stats.isFile === "function" && !stats.isFile()) {
                        return reject(new Error("Refusing to write to non-regular file"));
                    }
                }
                doWrite();
            });
        })
    );
}
