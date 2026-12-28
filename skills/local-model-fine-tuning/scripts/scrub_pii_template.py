#!/usr/bin/env python3
"""Path A: Offline, zero-dependency, fail-closed deterministic PII & confidential entity scrubber.

Runs 100% locally with Python 3 standard library only (zero network calls, zero LLM calls).
Scrubs URLs/emails first (so entity names inside domains/addresses never break pattern matching),
then configured custom regexes, explicit client/person/role/address entities, and remaining
built-in PII patterns. Re-scans every output field (and dict keys) to enforce
post_scrub_leaks == 0 before writing the final cleaned dataset.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

# Built-in high-precision PII patterns.
# url and email run first so company/person names inside URLs or email addresses are scrubbed
# cleanly as a single token instead of leaving partial fragments behind.
EARLY_BUILTIN_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "url",
        re.compile(r"\bhttps?://[^\s<>\"')\]]+(?<![.,;:!?])", re.IGNORECASE),
        "[REDACTED_URL]",
    ),
    (
        "email",
        re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
        "[REDACTED_EMAIL]",
    ),
]

LATE_BUILTIN_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "iban",
        re.compile(
            r"\b[A-Z]{2}\d{2}(?=(?:[ ]?[A-Z0-9]){11,30}\b)(?=(?:[ A-Z]*\d){4})"
            r"(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b"
        ),
        "[REDACTED_IBAN]",
    ),
    (
        "uk_ni",
        re.compile(r"\b[A-CEGHJ-PR-TW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b", re.IGNORECASE),
        "[REDACTED_NI_NUMBER]",
    ),
    (
        "us_ssn",
        re.compile(r"\b\d{3}-\d{2}-\d{4}\b"),
        "[REDACTED_SSN]",
    ),
    (
        "payment_card",
        re.compile(r"\b(?:(?:\d{4}[-\s]?){3}\d{4}|3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5})\b"),
        "[REDACTED_CARD]",
    ),
    (
        "ipv4",
        re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b"),
        "[REDACTED_IP]",
    ),
    (
        "uk_postcode",
        re.compile(r"\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b", re.IGNORECASE),
        "[REDACTED_POSTCODE]",
    ),
    (
        "phone",
        re.compile(
            r"(?<![A-Za-z0-9])(?:"
            r"\+[1-9]\d{7,14}"
            r"|(?:\+?\d{1,3}[\s.-]?(?:\(0\)[\s.-]?)?)?(?:\(\d{2,5}\)[\s.-]?|\d{2,5}[\s.-])\d{3,4}[\s.-]?\d{3,4}"
            r")(?![A-Za-z0-9])"
        ),
        "[REDACTED_PHONE]",
    ),
]

BUILTIN_PATTERNS: list[tuple[str, re.Pattern[str], str]] = EARLY_BUILTIN_PATTERNS + LATE_BUILTIN_PATTERNS


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sanitize_unicode_separators(text: str) -> str:
    return text.replace("\u2028", "\n").replace("\u2029", "\n\n")


def _compile_literal_pattern(term: str, case_sensitive: bool = False) -> re.Pattern[str]:
    stripped = term.strip()
    parts = re.split(r"\s+", stripped)
    escaped = r"\s+".join(re.escape(p) for p in parts)
    flags = 0 if case_sensitive else re.IGNORECASE
    # Use alphanumeric boundaries so underscore-joined tokens (e.g. file_Acme_2026.pdf) still scrub
    prefix = r"(?<![A-Za-z0-9])" if stripped and stripped[0].isalnum() else ""
    suffix = r"(?![A-Za-z0-9])" if stripped and stripped[-1].isalnum() else ""
    return re.compile(f"{prefix}{escaped}{suffix}", flags)


class DeterministicScrubber:
    """Deterministic offline scrubber with fail-closed post-scrub leak verification."""

    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.case_sensitive = bool(config.get("case_sensitive", False))
        self.enabled_builtins = set(
            config.get(
                "builtin_patterns",
                [name for name, _, _ in BUILTIN_PATTERNS],
            )
        )
        self.rules: list[tuple[str, re.Pattern[str], str]] = []
        self._build_rules()

    def _build_rules(self) -> None:
        # 1. URLs and emails first so entity names inside domains/emails scrub whole
        for name, pattern, replacement in EARLY_BUILTIN_PATTERNS:
            if name in self.enabled_builtins:
                self.rules.append((name, pattern, replacement))

        # 2. User-defined custom regex rules (account numbers, matter codes, invoice prefixes)
        for idx, rule in enumerate(self.config.get("custom_regex", [])):
            name = str(rule.get("name") or f"custom_regex_{idx}")
            pattern_str = str(rule["pattern"])
            replacement = str(rule.get("replacement") or f"[REDACTED_{name.upper()}]")
            flags = 0 if rule.get("case_sensitive", False) else re.IGNORECASE
            self.rules.append((name, re.compile(pattern_str, flags), replacement))

        # 3. Explicit exact entities sorted longest-first to avoid partial sub-matches
        entity_groups: list[tuple[str, str, str]] = [
            ("companies", "company", "[REDACTED_COMPANY]"),
            ("clients", "client", "[REDACTED_CLIENT]"),
            ("people", "person", "[REDACTED_PERSON]"),
            ("roles", "role", "[REDACTED_ROLE]"),
            ("addresses", "address", "[REDACTED_ADDRESS]"),
            ("custom_terms", "custom_term", "[REDACTED_TERM]"),
        ]
        literal_entries: list[tuple[str, str, str]] = []
        for key, label, default_token in entity_groups:
            token = self.config.get("tokens", {}).get(key, default_token)
            for item in self.config.get(key, []):
                if isinstance(item, str) and item.strip():
                    literal_entries.append((item.strip(), label, token))
        # Sort longest-first so "Acme Holdings Ltd" scrubs before "Acme"
        literal_entries.sort(key=lambda x: len(x[0]), reverse=True)
        for term, label, token in literal_entries:
            self.rules.append((label, _compile_literal_pattern(term, self.case_sensitive), token))

        # 4. Remaining built-in high-precision PII patterns
        for name, pattern, replacement in LATE_BUILTIN_PATTERNS:
            if name in self.enabled_builtins:
                self.rules.append((name, pattern, replacement))

    def scrub_text(self, text: str) -> tuple[str, dict[str, int]]:
        cleaned = _sanitize_unicode_separators(text)
        counts: dict[str, int] = {}
        for label, pattern, replacement in self.rules:
            cleaned, n = pattern.subn(replacement, cleaned)
            if n:
                counts[label] = counts.get(label, 0) + n
        return cleaned, counts

    def find_leaks(self, text: str) -> list[dict[str, str]]:
        leaks: list[dict[str, str]] = []
        for label, pattern, _ in self.rules:
            for match in pattern.finditer(text):
                leaks.append({"rule": label, "snippet_len": str(len(match.group(0)))})
        # Also verify explicit forbidden_after_scrub patterns if provided
        for idx, pat in enumerate(self.config.get("forbidden_after_scrub", [])):
            compiled = re.compile(str(pat), re.IGNORECASE)
            for match in compiled.finditer(text):
                leaks.append({"rule": f"forbidden_{idx}", "snippet_len": str(len(match.group(0)))})
        return leaks

    def scrub_obj(self, obj: Any) -> tuple[Any, dict[str, int]]:
        total_counts: dict[str, int] = {}

        def _walk(node: Any) -> Any:
            if isinstance(node, str):
                cleaned, counts = self.scrub_text(node)
                for k, v in counts.items():
                    total_counts[k] = total_counts.get(k, 0) + v
                return cleaned
            if isinstance(node, list):
                return [_walk(x) for x in node]
            if isinstance(node, dict):
                return {k: _walk(v) for k, v in node.items()}
            return node

        return _walk(obj), total_counts

    def scan_obj_leaks(self, obj: Any, path: str = "$") -> list[dict[str, str]]:
        leaks: list[dict[str, str]] = []
        if isinstance(obj, str):
            for leak in self.find_leaks(obj):
                leaks.append({"path": path, **leak})
        elif isinstance(obj, list):
            for i, item in enumerate(obj):
                leaks.extend(self.scan_obj_leaks(item, f"{path}[{i}]"))
        elif isinstance(obj, dict):
            for k, v in obj.items():
                if isinstance(k, str):
                    for leak in self.find_leaks(k):
                        leaks.append({"path": f"{path}.<key:{k}>", **leak})
                leaks.extend(self.scan_obj_leaks(v, f"{path}.{k}"))
        return leaks


def process_file(
    input_path: Path,
    config_path: Path,
    output_path: Path | None,
    report_path: Path | None,
    verify_only: bool = False,
    quarantine_path: Path | None = None,
) -> dict[str, Any]:
    config = json.loads(config_path.read_text(encoding="utf-8"))
    scrubber = DeterministicScrubber(config)
    raw_text = input_path.read_text(encoding="utf-8")
    is_jsonl = input_path.suffix.lower() == ".jsonl"

    total_replacements: dict[str, int] = {}
    clean_lines: list[str] = []
    quarantined_lines: list[str] = []
    leak_details: list[dict[str, Any]] = []
    record_count = 0

    if is_jsonl:
        for line_no, raw_line in enumerate(raw_text.split("\n"), start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            record_count += 1
            try:
                record = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid JSON on line {line_no} of {input_path}: {exc.msg}") from exc
            if verify_only:
                leaks = scrubber.scan_obj_leaks(record)
                if leaks:
                    leak_details.append({"line": line_no, "leak_count": len(leaks), "leaks": leaks})
                continue

            scrubbed_record, counts = scrubber.scrub_obj(record)
            for k, v in counts.items():
                total_replacements[k] = total_replacements.get(k, 0) + v

            post_leaks = scrubber.scan_obj_leaks(scrubbed_record)
            serialized = json.dumps(scrubbed_record, ensure_ascii=False)
            if post_leaks:
                leak_details.append({"line": line_no, "leak_count": len(post_leaks), "leaks": post_leaks})
                quarantined_lines.append(serialized)
            else:
                clean_lines.append(serialized)
    else:
        record_count = 1
        if verify_only:
            leaks = scrubber.find_leaks(raw_text)
            if leaks:
                leak_details.append({"line": 1, "leak_count": len(leaks), "leaks": leaks})
        else:
            cleaned, counts = scrubber.scrub_text(raw_text)
            total_replacements = counts
            post_leaks = scrubber.find_leaks(cleaned)
            if post_leaks:
                leak_details.append({"line": 1, "leak_count": len(post_leaks), "leaks": post_leaks})
                quarantined_lines.append(cleaned)
            else:
                clean_lines.append(cleaned)

    post_scrub_leaks = sum(item["leak_count"] for item in leak_details)
    passed = post_scrub_leaks == 0

    output_sha256 = None
    if not verify_only and output_path is not None:
        if passed or quarantine_path is not None:
            output_path.parent.mkdir(parents=True, exist_ok=True)
            payload = ("\n".join(clean_lines) + ("\n" if clean_lines else "")).encode("utf-8")
            output_path.write_bytes(payload)
            output_sha256 = _sha256_bytes(payload)
        elif output_path.exists() and output_path.resolve() != input_path.resolve():
            # Prevent stale output from a prior run surviving a fail-closed check
            output_path.unlink()

        if quarantine_path is not None:
            if quarantined_lines:
                quarantine_path.parent.mkdir(parents=True, exist_ok=True)
                quarantine_path.write_text("\n".join(quarantined_lines) + "\n", encoding="utf-8")
            elif quarantine_path.exists() and quarantine_path.resolve() != input_path.resolve():
                quarantine_path.unlink()

    report = {
        "mode": "verify_only" if verify_only else "scrub_and_verify",
        "input_file": str(input_path),
        "input_sha256": _sha256_bytes(raw_text.encode("utf-8")),
        "output_file": str(output_path) if (output_path and (passed or quarantine_path is not None)) else None,
        "output_sha256": output_sha256,
        "records_processed": record_count,
        "records_clean": len(clean_lines) if not verify_only else (record_count - len(leak_details)),
        "records_quarantined": len(quarantined_lines),
        "replacements_by_rule": total_replacements,
        "post_scrub_leaks": post_scrub_leaks,
        "fail_closed_passed": passed,
        "leak_summary": leak_details,
        "human_inspection_required": (
            "MANDATORY: Visually inspect a sample of the scrubbed output yourself before "
            "training or sharing. Regex scrubbing catches known patterns, not subtle context clues."
        ),
    }

    if report_path is not None:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Offline fail-closed deterministic PII & confidential entity scrubber."
    )
    parser.add_argument("--input", required=True, type=Path, help="Input JSONL or text file")
    parser.add_argument("--config", required=True, type=Path, help="Sensitive entities JSON config")
    parser.add_argument("--output", type=Path, help="Destination path for scrubbed file")
    parser.add_argument("--report", type=Path, help="Destination path for JSON audit report")
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Scan input file only without rewriting; exits non-zero if any leak is found",
    )
    parser.add_argument(
        "--quarantine-leaks",
        type=Path,
        help="Optional path to isolate any rows that still match after scrubbing",
    )
    args = parser.parse_args(argv)

    if not args.verify_only and args.output is None:
        parser.error("--output is required unless --verify-only is set")

    try:
        report = process_file(
            input_path=args.input,
            config_path=args.config,
            output_path=args.output,
            report_path=args.report,
            verify_only=args.verify_only,
            quarantine_path=args.quarantine_leaks,
        )
    except Exception as exc:
        print(f"SCRUB FAILED: {exc}", file=sys.stderr)
        return 2

    if not report["fail_closed_passed"]:
        print(
            f"FAIL-CLOSED: {report['post_scrub_leaks']} post-scrub leak(s) detected. "
            "Fix config patterns and re-run before using this dataset.",
            file=sys.stderr,
        )
        return 2

    print(
        f"PASS: {report['records_clean']}/{report['records_processed']} records clean "
        f"(post_scrub_leaks=0). Next step: visually inspect a sample of the output yourself."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
