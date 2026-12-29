#!/usr/bin/env python3
"""In-guest initrd confidential attestation & LUKS2 DEK unsealing agent.

Runs inside an AMD SEV-SNP or Intel TDX Confidential VM before mounting the
encrypted customer workspace:
1. Generates an ephemeral X25519 keypair strictly inside encrypted guest RAM.
2. Fetches a single-use challenge nonce from Hivra KBS (or customer BYO-KBS).
3. Computes report_data = SHA-512(lp(domain) || lp(instance_id) || lp(nonce) || lp(tee_ephem_pub_der) || lp(owner_hash)).
4. Requests a hardware-signed report/quote from /dev/sev-guest or /dev/tdx_guest
   (via a verified absolute-path helper binary or pluggable provider).
5. Submits the quote + X.509 cert chain to KBS and unseals the returned
   x25519-hkdf-sha256-aes-256-gcm DEK envelope in encrypted guest RAM.
6. Unlocks the LUKS2 data volume via stdin (--key-file - -- <device> <mapper>)
   and zeroizes the plaintext DEK and key material in finally blocks.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import ssl
import struct
import subprocess
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Tuple
from urllib.parse import urlparse

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import x25519
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CONFIDENTIAL_REPORT_DATA_DOMAIN = "hivra-confidential-attest-v1"
SEAL_INFO_PREFIX = "hivra-luks2-dek-seal-v1"
SEAL_ENVELOPE_VERSION = 1
SEAL_ALGORITHM = "x25519-hkdf-sha256-aes-256-gcm"
LUKS2_DEK_BYTES = 64
GCM_IV_BYTES = 12
GCM_TAG_BYTES = 16

UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
# Must start with alphanumeric (forbids leading '-' option injection into cryptsetup)
SAFE_MAPPER_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$")
# Excludes OS root disks (/dev/sda, /dev/vda, /dev/nvme0n1)
SAFE_BLOCK_DEV_RE = re.compile(
    r"^/dev/(sd[b-z]|vd[b-z]|nvme0n[2-9]|nvme0n[1-9][0-9]+|nvme[1-9][0-9]*n[1-9][0-9]*)$"
)
# Literal loopback IPs only (never DNS-resolvable "localhost")
LOOPBACK_LITERAL_IPS = frozenset({"127.0.0.1", "::1"})


def zeroize_bytearray(buf: Optional[bytearray]) -> None:
    if buf is None:
        return
    for i in range(len(buf)):
        buf[i] = 0


def _lp(data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + data


def compute_confidential_report_data(
    *,
    instance_id: str,
    nonce: str,
    tee_ephem_pub_der: bytes,
    owner_auth_pubkey_hash: Optional[str] = None,
) -> bytes:
    """Matches dashboard/src/lib/security/confidential-compute/quote-verifier.ts byte-for-byte."""
    clean_id = instance_id.strip().lower()
    if not UUID_RE.match(clean_id):
        raise ValueError("Invalid instance_id (UUID required).")
    clean_nonce = nonce.strip()
    if not clean_nonce or len(clean_nonce) < 16 or len(clean_nonce) > 128 or "\x00" in clean_nonce:
        raise ValueError("Invalid attestation nonce.")
    pub_key = serialization.load_der_public_key(tee_ephem_pub_der)
    if not isinstance(pub_key, x25519.X25519PublicKey):
        raise ValueError("tee_ephem_pub_der must be an X25519 SPKI public key.")
    canonical_pub_der = pub_key.public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    owner_hash = (owner_auth_pubkey_hash or "").strip().lower()
    if owner_hash and not SHA256_HEX_RE.match(owner_hash):
        raise ValueError("Invalid owner_auth_pubkey_hash (expected 64 lowercase hex chars).")
    payload = (
        _lp(CONFIDENTIAL_REPORT_DATA_DOMAIN.encode("utf-8"))
        + _lp(clean_id.encode("utf-8"))
        + _lp(clean_nonce.encode("utf-8"))
        + _lp(canonical_pub_der)
        + _lp(owner_hash.encode("utf-8"))
    )
    return hashlib.sha512(payload).digest()


def _build_dek_seal_context_info(instance_id: str, enrollment_nonce: str) -> bytes:
    clean_id = instance_id.strip().lower()
    clean_nonce = enrollment_nonce.strip()
    if (
        not UUID_RE.match(clean_id)
        or not clean_nonce
        or len(clean_nonce) < 16
        or len(clean_nonce) > 128
        or "\x00" in clean_nonce
    ):
        raise ValueError("Invalid DEK seal context.")
    return (
        _lp(SEAL_INFO_PREFIX.encode("utf-8"))
        + _lp(str(SEAL_ENVELOPE_VERSION).encode("utf-8"))
        + _lp(SEAL_ALGORITHM.encode("utf-8"))
        + _lp(clean_id.encode("utf-8"))
        + _lp(clean_nonce.encode("utf-8"))
    )


def generate_ephemeral_x25519() -> Tuple[x25519.X25519PrivateKey, bytes]:
    priv = x25519.X25519PrivateKey.generate()
    pub_der = priv.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return priv, pub_der


def unseal_dek_envelope(
    envelope: Dict[str, Any],
    recipient_private_key: x25519.X25519PrivateKey,
    *,
    instance_id: str,
    enrollment_nonce: str,
) -> bytearray:
    """Unseals a SealedDekEnvelope produced by dashboard envelope.ts sealDekForGuest()."""
    if (
        envelope.get("version") != SEAL_ENVELOPE_VERSION
        or envelope.get("algorithm") != SEAL_ALGORITHM
    ):
        raise ValueError("Unsupported sealed DEK envelope version or algorithm.")

    sender_pub_der = base64.b64decode(envelope["ephemeralPublicKeyDerBase64"], validate=True)
    sender_pub = serialization.load_der_public_key(sender_pub_der)
    if not isinstance(sender_pub, x25519.X25519PublicKey):
        raise ValueError("Invalid ephemeral sender public key type.")
    canonical_sender_der = sender_pub.public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    canonical_recipient_der = recipient_private_key.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )

    iv = base64.b64decode(envelope["ivBase64"], validate=True)
    tag = base64.b64decode(envelope["tagBase64"], validate=True)
    ciphertext = base64.b64decode(envelope["ciphertextBase64"], validate=True)
    if len(iv) != GCM_IV_BYTES or len(tag) != GCM_TAG_BYTES or len(ciphertext) != LUKS2_DEK_BYTES:
        raise ValueError("Malformed sealed DEK envelope dimensions.")

    shared_secret = bytearray(recipient_private_key.exchange(sender_pub))
    wrapping_key: Optional[bytearray] = None
    plaintext: Optional[bytes] = None
    try:
        salt = canonical_sender_der + canonical_recipient_der
        info = _build_dek_seal_context_info(instance_id, enrollment_nonce)
        hkdf = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=salt,
            info=info,
        )
        wrapping_key = bytearray(hkdf.derive(memoryview(shared_secret)))
        aesgcm = AESGCM(bytes(wrapping_key))
        plaintext = aesgcm.decrypt(iv, ciphertext + tag, info)
        if len(plaintext) != LUKS2_DEK_BYTES:
            raise ValueError("Unsealed DEK has unexpected length.")
        dek_buf = bytearray(plaintext)
        return dek_buf
    finally:
        plaintext = None
        zeroize_bytearray(shared_secret)
        zeroize_bytearray(wrapping_key)


def _parse_validated_kbs_url(kbs_url: str, *, allow_insecure_loopback: bool = False) -> Tuple[str, str, int, str]:
    parsed = urlparse(kbs_url)
    scheme = (parsed.scheme or "").lower()
    host = parsed.hostname or ""
    if not host:
        raise ValueError("KBS URL missing hostname.")
    if scheme == "https":
        port = parsed.port or 443
    elif scheme == "http" and allow_insecure_loopback and host in LOOPBACK_LITERAL_IPS:
        port = parsed.port or 80
    else:
        raise ValueError(
            "KBS URL must use https:// (plaintext http:// requires explicit allow_insecure_loopback on 127.0.0.1/::1)."
        )
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("KBS URL must not embed credentials, query parameters, or fragments.")
    base_path = parsed.path.rstrip("/")
    if (
        "\r" in base_path
        or "\n" in base_path
        or "\x00" in base_path
        or any(ch.isspace() for ch in base_path)
        or ".." in base_path.split("/")
    ):
        raise ValueError("KBS URL path contains forbidden characters.")
    return scheme, host, port, base_path


def _kbs_post_json(
    kbs_url: str,
    endpoint_path: str,
    body: Dict[str, Any],
    *,
    ca_file: Optional[str] = None,
    allow_insecure_loopback: bool = False,
    timeout: float = 15.0,
) -> Dict[str, Any]:
    scheme, host, port, base_path = _parse_validated_kbs_url(
        kbs_url, allow_insecure_loopback=allow_insecure_loopback
    )
    full_path = f"{base_path}{endpoint_path}"
    encoded = json.dumps(body, separators=(",", ":")).encode("utf-8")
    if scheme == "https":
        if ca_file is not None:
            ca_path = Path(ca_file)
            if ca_path.is_symlink() or not ca_path.is_file():
                raise ValueError("KBS ca_file must be a regular non-symlink file.")
        ctx = ssl.create_default_context(cafile=ca_file) if ca_file else ssl.create_default_context()
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        conn: http.client.HTTPConnection = http.client.HTTPSConnection(
            host, port, timeout=timeout, context=ctx
        )
    else:
        conn = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        conn.request(
            "POST",
            full_path,
            body=encoded,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        max_bytes = 2 * 1024 * 1024
        raw = resp.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise RuntimeError("KBS response exceeded 2 MiB size limit.")
        if resp.status < 200 or resp.status >= 300:
            raise RuntimeError(
                f"KBS {endpoint_path} failed with HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:300]}"
            )
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise RuntimeError("KBS response must be a JSON object.")
        return parsed
    finally:
        conn.close()


def collect_hardware_quote_via_helper(
    helper_bin: str,
    hardware: str,
    report_data: bytes,
) -> Tuple[bytes, str]:
    """Invokes a trusted absolute-path hardware attestation helper binary (e.g. snpguest / tdx-quote-gen)."""
    if len(report_data) != 64:
        raise ValueError("report_data must be 64 bytes.")
    helper_path = Path(helper_bin)
    if (
        not helper_path.is_absolute()
        or helper_path.is_symlink()
        or not helper_path.is_file()
        or not os.access(helper_path, os.X_OK)
    ):
        raise ValueError("helper_bin must be an absolute path to a regular non-symlink executable.")
    proc = subprocess.run(
        [str(helper_path), "--hardware", hardware, "--report-data-hex", report_data.hex()],
        capture_output=True,
        check=False,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Hardware quote helper failed (rc={proc.returncode}): {proc.stderr.decode('utf-8', 'replace')[:300]}"
        )
    payload = json.loads(proc.stdout.decode("utf-8"))
    raw_quote = base64.b64decode(payload["rawQuoteBase64"], validate=True)
    cert_chain_pem = str(payload["certChainPem"])
    if "-----BEGIN CERTIFICATE-----" not in cert_chain_pem:
        raise RuntimeError("Hardware quote helper returned invalid PEM certificate chain.")
    return raw_quote, cert_chain_pem


def unlock_luks2_with_dek(
    device: str,
    mapper_name: str,
    dek: bytearray,
    *,
    cryptsetup_bin: str = "cryptsetup",
) -> None:
    if not SAFE_BLOCK_DEV_RE.match(device):
        raise ValueError(f"Refusing unsafe or root block device: {device}")
    if not SAFE_MAPPER_RE.match(mapper_name):
        raise ValueError(f"Invalid LUKS mapper name: {mapper_name}")
    if len(dek) != LUKS2_DEK_BYTES:
        raise ValueError("LUKS2 DEK must be 64 bytes.")
    proc = subprocess.run(
        [cryptsetup_bin, "luksOpen", "--type", "luks2", "--key-file", "-", "--", device, mapper_name],
        input=dek,
        capture_output=True,
        check=False,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"cryptsetup luksOpen failed (rc={proc.returncode}): {proc.stderr.decode('utf-8', 'replace')[:300]}"
        )


def run_attested_unlock(
    *,
    kbs_url: str,
    instance_id: str,
    hardware: str,
    device: str,
    mapper_name: str,
    owner_auth_pubkey_hash: Optional[str] = None,
    ca_file: Optional[str] = None,
    allow_insecure_loopback: bool = False,
    quote_provider: Optional[Callable[[str, bytes], Tuple[bytes, str]]] = None,
    helper_bin: Optional[str] = None,
    luks_opener: Optional[Callable[[str, str, bytearray], None]] = None,
) -> Dict[str, Any]:
    normalized_id = instance_id.strip().lower()
    if not UUID_RE.match(normalized_id):
        raise ValueError("instance_id must be a valid UUID.")
    if hardware not in ("amd-sev-snp", "intel-tdx"):
        raise ValueError(f"Unsupported confidential hardware: {hardware}")
    if quote_provider is None:
        if not helper_bin:
            raise ValueError("Either quote_provider or helper_bin must be supplied.")
        quote_provider = lambda hw, rd: collect_hardware_quote_via_helper(helper_bin, hw, rd)
    if luks_opener is None:
        luks_opener = unlock_luks2_with_dek

    priv_key, pub_der = generate_ephemeral_x25519()
    dek: Optional[bytearray] = None
    try:
        challenge = _kbs_post_json(
            kbs_url,
            "/v1/attest/challenge",
            {"instanceId": normalized_id, "hardware": hardware},
            ca_file=ca_file,
            allow_insecure_loopback=allow_insecure_loopback,
        )
        challenge_id = challenge.get("challengeId")
        nonce = challenge.get("nonce")
        if not isinstance(challenge_id, str) or not challenge_id.strip():
            raise RuntimeError("KBS challenge response missing non-empty challengeId.")
        if not isinstance(nonce, str) or len(nonce.strip()) < 16 or len(nonce.strip()) > 128:
            raise RuntimeError("KBS challenge response missing valid nonce (16..128 chars).")
        nonce = nonce.strip()

        report_data = compute_confidential_report_data(
            instance_id=normalized_id,
            nonce=nonce,
            tee_ephem_pub_der=pub_der,
            owner_auth_pubkey_hash=owner_auth_pubkey_hash,
        )
        raw_quote, cert_chain_pem = quote_provider(hardware, report_data)

        release = _kbs_post_json(
            kbs_url,
            "/v1/attest/release",
            {
                "challengeId": challenge_id.strip(),
                "instanceId": normalized_id,
                "hardware": hardware,
                "rawQuoteBase64": base64.b64encode(raw_quote).decode("ascii"),
                "certChainPem": cert_chain_pem,
                "teeEphemPubDerBase64": base64.b64encode(pub_der).decode("ascii"),
            },
            ca_file=ca_file,
            allow_insecure_loopback=allow_insecure_loopback,
        )
        if not release.get("ok"):
            raise RuntimeError(f"KBS refused key release: {release.get('code')} ({release.get('detail')})")

        dek = unseal_dek_envelope(
            release["sealedDek"],
            priv_key,
            instance_id=normalized_id,
            enrollment_nonce=nonce,
        )
        luks_opener(device, mapper_name, dek)
        receipt = release.get("receipt") or {}
        return {
            "ok": True,
            "instanceId": normalized_id,
            "hardware": hardware,
            "mapperName": mapper_name,
            "measurementDigest": receipt.get("measurementDigest"),
            "tcbVersion": receipt.get("tcbVersion"),
        }
    finally:
        zeroize_bytearray(dek)
        del priv_key


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Hivra Confidential Compute initrd attestation agent")
    parser.add_argument("--kbs-url", required=True)
    parser.add_argument("--instance-id", required=True)
    parser.add_argument("--hardware", choices=("amd-sev-snp", "intel-tdx"), required=True)
    parser.add_argument("--device", required=True)
    parser.add_argument("--mapper-name", default="hivra-workspace")
    parser.add_argument("--owner-auth-pubkey-hash", default=None)
    parser.add_argument("--ca-file", default=None)
    parser.add_argument("--allow-insecure-loopback", action="store_true")
    parser.add_argument("--quote-helper", required=True)
    args = parser.parse_args(argv)
    result = run_attested_unlock(
        kbs_url=args.kbs_url,
        instance_id=args.instance_id,
        hardware=args.hardware,
        device=args.device,
        mapper_name=args.mapper_name,
        owner_auth_pubkey_hash=args.owner_auth_pubkey_hash,
        ca_file=args.ca_file,
        allow_insecure_loopback=args.allow_insecure_loopback,
        helper_bin=args.quote_helper,
    )
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
