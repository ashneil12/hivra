export function getHostFingerprintEnvKey(ip: string): string {
    return `HETZNER_SSH_HOST_FINGERPRINT_${ip.replace(/\./g, "_")}`;
}

export function normalizeHostFingerprint(fingerprint: string): string {
    const trimmed = fingerprint.trim();
    if (!trimmed) {
        throw new Error("SSH host fingerprint is empty.");
    }

    const withoutPrefix = trimmed.replace(/^sha256:/i, "").trim();
    const compactHex = withoutPrefix.replace(/[\s:]+/g, "");
    if (/^[a-f0-9:\s]+$/i.test(withoutPrefix)) {
        if (compactHex.length !== 64) {
            throw new Error(
                `Invalid SSH host fingerprint hex digest length (${compactHex.length}). Expected 64 hex characters.`
            );
        }
        return compactHex.toLowerCase();
    }

    const compactBase64 = withoutPrefix.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compactBase64)) {
        throw new Error(
            "Invalid SSH host fingerprint format. Expected SHA256:BASE64 or a 64-character hex digest."
        );
    }

    const padding = compactBase64.length % 4;
    const paddedBase64 = compactBase64 + (padding === 0 ? "" : "=".repeat(4 - padding));
    const digest = Buffer.from(paddedBase64, "base64");
    if (digest.length !== 32) {
        throw new Error(
            `Invalid SSH host fingerprint digest length (${digest.length} bytes). Expected a SHA-256 digest.`
        );
    }

    const trimEq = (s: string) => { let e = s.length; while (e > 0 && s.charCodeAt(e - 1) === 61) e -= 1; return s.slice(0, e); };
    const canonicalBase64 = trimEq(digest.toString("base64"));
    if (canonicalBase64 !== trimEq(compactBase64)) {
        throw new Error(
            "Invalid SSH host fingerprint encoding. Expected a canonical SHA256:BASE64 fingerprint."
        );
    }

    return digest.toString("hex");
}

export function isSshHostVerificationFailure(message: string): boolean {
    const normalized = message.toLowerCase();
    return (
        normalized.includes("verification failed") ||
        normalized.includes("host denied") ||
        normalized.includes("fingerprint mismatch")
    );
}

export function isMissingFingerprintColumnError(error: { message?: string | null } | null | undefined): boolean {
    const message = error?.message?.toLowerCase() ?? "";
    return message.includes("ssh_host_fingerprint_sha256") && message.includes("does not exist");
}
