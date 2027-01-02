# Hivra CLI Cert-Verified Installer & Dual-Key Rotation Runbook

`scripts/install.sh` installs `@hivra/cli` into `~/.hivra/cli` and links `~/.local/bin/hivra` after verifying an atomic ECDSA P-256 (`prime256v1`) + SHA-256 signed manifest (`release.signed`) against public keys pinned inline inside `release_keys()`.

## Trust Boundary

- **What `release.signed` protects against:** Compromised GitHub Releases, mirrors, CDN tampering, or download MITM *given an authentic `install.sh`*.
- **Honest origin boundary:** Compromising the `hivra.cloud` origin could replace both `install.sh` and its embedded keys. Security-sensitive operators can inspect first (`curl -fsSL https://hivra.cloud/install.sh | less`), compare against `https://hivra.cloud/install.sh.sha256`, or install via `npm install -g @hivra/cli` with npm provenance.
- **Zero `.pem` files in Git:** Public keys live strictly inline inside `release_keys()` in `scripts/install.sh`. Private keys never touch the repository and live strictly inside the tag-protected GitHub Actions Environment `cli-release` (restricted to `hivra-cli-v*` tags only).

## 5-Step Dual-Key Rotation Runbook (`cli-release` Environment)

1. Generate the new ECDSA P-256 (`prime256v1`) keypair offline:
   ```sh
   openssl ecparam -name prime256v1 -genkey -noout -out kid-next.key
   openssl pkey -in kid-next.key -pubout -out kid-next.pub
   ```
   Store the private key PEM as `HIVRA_CLI_RELEASE_SIGNING_KEY_PEM` and the key ID (for example `kid-2027-02`) as `HIVRA_CLI_RELEASE_SIGNING_KID` inside the tag-protected `cli-release` Environment (keep the previous private key backed up offline until step 5).
2. Add the new SPKI public key block (`# kid:<kid-next>` + `-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----`) to `release_keys()` in `scripts/install.sh` **alongside** `kid-current`, and ship the updated installer to `hivra.cloud`.
3. Switch `cli-release` Environment secrets to `kid-next`, cut a new `hivra-cli-v<x.y.z>` tag, and verify fresh installs on both macOS (LibreSSL) and Linux (OpenSSL).
4. Once rollout completes, raise `HIVRA_RELEASE_MIN_VERSION` in `scripts/install.sh` past the last version signed by `kid-current` (anti-downgrade floor).
5. Remove `kid-current` from `release_keys()` in `scripts/install.sh` and destroy/revoke the retired private key.
