#!/usr/bin/env python3
"""Path B: Offline, zero-dependency local synthetic anonymizer / rewriter.

Replaces real identifiable fields (URLs, emails, people, companies, clients, roles,
phone numbers, addresses, postcodes, IDs/account codes, ISO dates, and currency amounts)
with internally consistent, realistic random placeholder values while preserving document
structure, formatting, and task difficulty.

Enforces a fail-closed leak check confirming zero original configured sensitive entities,
original PII values, or forbidden_after_scrub patterns survive in the rewritten output.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import random
import re
import sys
from pathlib import Path
from typing import Any

FIRST_NAMES = [
    "Jordan", "Priya", "Callum", "Hannah", "Tariq", "Naomi", "Gavin", "Elena",
    "Owen", "Mei", "Samira", "Declan", "Tessa", "Kieran", "Rohan", "Claire",
    "Nadia", "Bram", "Leah", "Victor", "Amina", "Fraser", "Sonia", "Daniel",
]

LAST_NAMES = [
    "Mercer", "Nair", "Whitaker", "Benson", "Haddad", "Gallagher", "Okafor", "Lindholm",
    "Kowalski", "Sato", "Patel", "Donovan", "Bramwell", "Choudhury", "Kerr", "Sorensen",
    "Vargas", "Aldridge", "Holloway", "Finch", "Cunningham", "Mori", "Kemp", "Delgado",
]

COMPANY_PREFIXES = [
    "Northbridge", "Alder & Shaw", "Redwood", "Kestrel", "Brampton", "Cairn",
    "Harbourview", "Meridian", "Ashford", "Quarryline", "Stonegate", "Thornfield",
    "Waverley", "Broadmoor", "Crestline", "Larkspur",
]

COMPANY_SUFFIXES = [
    "Advisory Ltd", "Precision Group", "Partners LLP", "Systems Ltd",
    "Logistics PLC", "Manufacturing Ltd", "Consulting Group", "Services Ltd",
]

STREETS = [
    "14 Station Road", "28 Mill Lane", "7 Kingfisher Way", "42 Orchard Crescent",
    "91 Harbour Street", "5 Cedar Terrace", "63 Market Square", "19 Bridge View",
]

CITIES = [
    "Bristol", "Leeds", "Sheffield", "Norwich", "Exeter", "York", "Cardiff", "Glasgow",
]

ROLE_REPLACEMENTS = [
    "Senior Operations Manager", "Regional Delivery Lead", "Commercial Director",
    "Principal Systems Analyst", "Finance Controller", "Client Account Lead",
    "Practice Manager", "Head of Engineering", "Compliance Specialist", "Project Coordinator",
]

CODENAME_WORDS = [
    "Cedar", "Harbor", "Granite", "Beacon", "Summit", "Meadow",
    "Timber", "Quarry", "Vesper", "Orchard", "Linden", "Bridge",
]

URL_RE = re.compile(r"\bhttps?://[^\s<>\"')\]]+(?<![.,;:!?])", re.IGNORECASE)
EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
IBAN_RE = re.compile(
    r"\b[A-Z]{2}\d{2}(?=(?:[ ]?[A-Z0-9]){11,30}\b)(?=(?:[ A-Z]*\d){4})"
    r"(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b"
)
UK_NI_RE = re.compile(r"\b[A-CEGHJ-PR-TW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b", re.IGNORECASE)
US_SSN_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
PAYMENT_CARD_RE = re.compile(r"\b(?:(?:\d{4}[-\s]?){3}\d{4}|3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5})\b")
IPV4_RE = re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b")
PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9])(?:"
    r"\+[1-9]\d{7,14}"
    r"|(?:\+?\d{1,3}[\s.-]?(?:\(0\)[\s.-]?)?)?(?:\(\d{2,5}\)[\s.-]?|\d{2,5}[\s.-])\d{3,4}[\s.-]?\d{3,4}"
    r")(?![A-Za-z0-9])"
)
UK_POSTCODE_RE = re.compile(r"\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b", re.IGNORECASE)
ISO_DATE_RE = re.compile(r"\b(20\d{2}|19\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b")
CURRENCY_RE = re.compile(r"(£|\$|€)\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?!(?:\.\d|\d|,\d))")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sanitize_unicode(text: str) -> str:
    return text.replace("\u2028", "\n").replace("\u2029", "\n\n")


def _literal_regex(term: str, case_sensitive: bool = False) -> re.Pattern[str]:
    stripped = term.strip()
    parts = re.split(r"\s+", stripped)
    escaped = r"\s+".join(re.escape(p) for p in parts)
    flags = 0 if case_sensitive else re.IGNORECASE
    prefix = r"(?<![A-Za-z0-9])" if stripped and stripped[0].isalnum() else ""
    suffix = r"(?![A-Za-z0-9])" if stripped and stripped[-1].isalnum() else ""
    return re.compile(f"{prefix}{escaped}{suffix}", flags)


def _format_preserving_id(original: str, rng: random.Random) -> str:
    """Replace digits and trailing alphanumerics while keeping structural prefix & separators."""
    out_chars: list[str] = []
    seen_digit = False
    for ch in original:
        if ch.isdigit():
            seen_digit = True
            out_chars.append(str(rng.randint(0, 9)))
        elif seen_digit and ch.isalpha():
            base = "A" if ch.isupper() else "a"
            out_chars.append(chr(ord(base) + rng.randint(0, 25)))
        else:
            out_chars.append(ch)
    candidate = "".join(out_chars)
    if candidate == original:
        chars = list(candidate)
        flipped = False
        for i in range(len(chars) - 1, -1, -1):
            if chars[i].isdigit():
                chars[i] = str((int(chars[i]) + 3) % 10)
                flipped = True
                break
        if flipped:
            candidate = "".join(chars)
        else:
            candidate = f"Initiative {rng.choice(CODENAME_WORDS)}-{rng.randint(10, 99)}"
    return candidate


class SyntheticAnonymizer:
    """Consistent offline synthetic placeholder rewriter with fail-closed leak verification."""

    def __init__(self, config: dict[str, Any], seed: int = 42) -> None:
        self.config = config
        self.seed = seed
        self.rng = random.Random(seed)
        self.case_sensitive = bool(config.get("case_sensitive", False))
        self.shift_dates = bool(config.get("shift_dates", True))
        self.scale_currency = bool(config.get("scale_currency", True))

        # Global consistent pools so identical entities map consistently across a dataset
        self._entity_map: dict[tuple[str, str], str] = {}
        self._used_replacements: set[str] = set()
        self._original_sensitive_values: set[str] = set()

        # Pre-seed configured entity pools
        self._literal_rules: list[tuple[str, str, re.Pattern[str]]] = []
        for category in ("companies", "clients", "people", "roles", "addresses", "custom_terms"):
            for raw_term in config.get(category, []):
                if isinstance(raw_term, str) and raw_term.strip():
                    term = raw_term.strip()
                    self._original_sensitive_values.add(term)
                    self._literal_rules.append((category, term, _literal_regex(term, self.case_sensitive)))
        # Longest-first prevents partial overlapping replacement
        self._literal_rules.sort(key=lambda item: len(item[1]), reverse=True)

        self._custom_regex_rules: list[tuple[str, re.Pattern[str]]] = []
        for idx, rule in enumerate(config.get("custom_regex", [])):
            name = str(rule.get("name") or f"custom_id_{idx}")
            flags = 0 if rule.get("case_sensitive", False) else re.IGNORECASE
            self._custom_regex_rules.append((name, re.compile(str(rule["pattern"]), flags)))

        self._forbidden_after_patterns: list[re.Pattern[str]] = [
            re.compile(str(pat), re.IGNORECASE) for pat in config.get("forbidden_after_scrub", [])
        ]

    def _contains_original_sensitive(self, candidate: str) -> bool:
        for _cat, _term, pat in self._literal_rules:
            if pat.search(candidate):
                return True
        return False

    def _pick_unique(self, generator) -> str:
        for _ in range(100):
            val = generator()
            if (
                val not in self._used_replacements
                and val not in self._original_sensitive_values
                and not self._contains_original_sensitive(val)
            ):
                self._used_replacements.add(val)
                return val
        fallback = f"{generator()}-{self.rng.randint(100, 999)}"
        self._used_replacements.add(fallback)
        return fallback

    def _replacement_for(self, category: str, original: str) -> str:
        norm_key = original if self.case_sensitive else original.lower()
        map_key = (category, norm_key)
        if map_key in self._entity_map:
            return self._entity_map[map_key]

        if category == "people":
            repl = self._pick_unique(
                lambda: f"{self.rng.choice(FIRST_NAMES)} {self.rng.choice(LAST_NAMES)}"
            )
        elif category in ("companies", "clients"):
            repl = self._pick_unique(
                lambda: f"{self.rng.choice(COMPANY_PREFIXES)} {self.rng.choice(COMPANY_SUFFIXES)}"
            )
        elif category == "roles":
            repl = self._pick_unique(lambda: self.rng.choice(ROLE_REPLACEMENTS))
        elif category == "addresses":
            repl = self._pick_unique(
                lambda: f"{self.rng.choice(STREETS)}, {self.rng.choice(CITIES)}"
            )
        elif category == "email":
            repl = self._pick_unique(
                lambda: (
                    f"{self.rng.choice(FIRST_NAMES).lower()}."
                    f"{self.rng.choice(LAST_NAMES).lower()}"
                    f"@synthetic-firm-{self.rng.randint(10, 99)}.example"
                )
            )
        elif category == "url":
            repl = self._pick_unique(
                lambda: f"https://portal-{self.rng.randint(100, 999)}.example/docs"
            )
        elif category == "phone":
            # UK Ofcom drama range +44 1632 960xxx (reserved non-routable)
            repl = self._pick_unique(lambda: f"+44 1632 960{self.rng.randint(100, 999)}")
        elif category == "iban":
            repl = self._pick_unique(
                lambda: f"XX00EXMP{self.rng.randint(100000000000, 999999999999)}"
            )
        elif category == "uk_ni":
            # Synthetic HMRC dummy prefix QQ (never issued to real individuals)
            repl = self._pick_unique(
                lambda: (
                    f"QQ {self.rng.randint(10, 99)} {self.rng.randint(10, 99)} "
                    f"{self.rng.randint(10, 99)} A"
                )
            )
        elif category == "us_ssn":
            # Synthetic SSA unallocated 900-series area number
            repl = self._pick_unique(
                lambda: f"900-{self.rng.randint(10, 99)}-{self.rng.randint(1000, 9999)}"
            )
        elif category == "payment_card":
            # Clearly synthetic test-format 0000-prefixed number
            repl = self._pick_unique(
                lambda: f"0000-0000-{self.rng.randint(1000, 9999)}-{self.rng.randint(1000, 9999)}"
            )
        elif category == "ipv4":
            # RFC 5737 TEST-NET-1 documentation block (192.0.2.x)
            repl = self._pick_unique(lambda: f"192.0.2.{self.rng.randint(10, 240)}")
        elif category == "custom_terms":
            repl = self._pick_unique(
                lambda: f"Initiative {self.rng.choice(CODENAME_WORDS)}"
            )
        elif category == "postcode":
            # Clearly synthetic reserved-style postcode pattern
            repl = self._pick_unique(
                lambda: f"EX{self.rng.randint(1, 9)} {self.rng.randint(1, 9)}ZZ"
            )
        else:
            repl = self._pick_unique(lambda: _format_preserving_id(original, self.rng))

        self._entity_map[map_key] = repl
        return repl

    def rewrite_text(
        self,
        text: str,
        doc_date_shift_days: int,
        doc_currency_factor: float,
    ) -> tuple[str, dict[str, int], set[str]]:
        rewritten = _sanitize_unicode(text)
        counts: dict[str, int] = {}
        matched_originals: set[str] = set()

        # Stage each replacement behind a unique sentinel token so later regex passes
        # (e.g. PHONE_RE after PAYMENT_CARD_RE) can never partially re-match or corrupt
        # synthetic values generated by earlier passes.
        sentinel = "\x1fSYN"
        while sentinel in rewritten:
            sentinel += "_"
        staged: list[str] = []

        def _stage(replacement: str) -> str:
            idx = len(staged)
            staged.append(replacement)
            return f"{sentinel}{idx}\x1f"

        # 1. URLs and emails FIRST so company/person names inside domains or local parts
        # never fracture URL/email structure before replacement.
        for cat, pat in (("url", URL_RE), ("email", EMAIL_RE)):
            def _sub_early(match: re.Match[str], c: str = cat) -> str:
                orig = match.group(0)
                if orig in self._used_replacements:
                    return _stage(orig)
                matched_originals.add(orig)
                return _stage(self._replacement_for(c, orig))

            rewritten, n = pat.subn(_sub_early, rewritten)
            if n:
                counts[cat] = counts.get(cat, 0) + n

        # 2. Custom structured IDs/codes
        for name, pattern in self._custom_regex_rules:
            def _sub_custom(match: re.Match[str], rule_name: str = name) -> str:
                orig = match.group(0)
                if orig in self._used_replacements:
                    return _stage(orig)
                matched_originals.add(orig)
                return _stage(self._replacement_for(rule_name, orig))

            rewritten, n = pattern.subn(_sub_custom, rewritten)
            if n:
                counts[name] = counts.get(name, 0) + n

        # 3. Explicit entities (longest-first)
        for category, _term, pattern in self._literal_rules:
            def _sub_literal(match: re.Match[str], cat: str = category) -> str:
                orig = match.group(0)
                if orig in self._used_replacements:
                    return _stage(orig)
                matched_originals.add(orig)
                return _stage(self._replacement_for(cat, orig))

            rewritten, n = pattern.subn(_sub_literal, rewritten)
            if n:
                counts[category] = counts.get(category, 0) + n

        # 4. Remaining structured PII (financial/gov IDs, IPs, phones, postcodes)
        # Skip ONLY values explicitly generated by this anonymizer (never heuristic prefixes
        # that could accidentally skip real UK postcodes ending in ZZ or real addresses).
        for cat, pat in (
            ("iban", IBAN_RE),
            ("uk_ni", UK_NI_RE),
            ("us_ssn", US_SSN_RE),
            ("payment_card", PAYMENT_CARD_RE),
            ("ipv4", IPV4_RE),
            ("phone", PHONE_RE),
            ("postcode", UK_POSTCODE_RE),
        ):
            def _sub_pii(match: re.Match[str], c: str = cat) -> str:
                orig = match.group(0)
                if orig in self._used_replacements:
                    return _stage(orig)
                matched_originals.add(orig)
                return _stage(self._replacement_for(c, orig))

            rewritten, n = pat.subn(_sub_pii, rewritten)
            if n:
                counts[cat] = counts.get(cat, 0) + n

        # 5. Consistent per-document ISO date shift (keeps timelines & intervals intact)
        if self.shift_dates and doc_date_shift_days != 0:
            def _sub_date(match: re.Match[str]) -> str:
                year, month, day = int(match.group(1)), int(match.group(2)), int(match.group(3))
                try:
                    shifted = dt.date(year, month, day) + dt.timedelta(days=doc_date_shift_days)
                    return _stage(shifted.isoformat())
                except ValueError:
                    return match.group(0)

            rewritten, n = ISO_DATE_RE.subn(_sub_date, rewritten)
            if n:
                counts["iso_date_shifted"] = counts.get("iso_date_shifted", 0) + n

        # 6. Consistent per-document currency scaling (keeps ratios & totals realistic)
        if self.scale_currency and abs(doc_currency_factor - 1.0) > 1e-6:
            def _sub_currency(match: re.Match[str]) -> str:
                symbol = match.group(1)
                whole_raw = match.group(2)
                dec = match.group(3)
                value = float(whole_raw.replace(",", "") + (f".{dec}" if dec is not None else ""))
                scaled = value * doc_currency_factor
                use_commas = "," in whole_raw or scaled >= 1000
                if dec is not None:
                    places = max(2, len(dec)) if len(dec) <= 2 else len(dec)
                    formatted = f"{scaled:,.{places}f}" if use_commas else f"{scaled:.{places}f}"
                else:
                    rounded = max(1, int(round(scaled)))
                    formatted = f"{rounded:,}" if use_commas else str(rounded)
                return _stage(f"{symbol}{formatted}")

            rewritten, n = CURRENCY_RE.subn(_sub_currency, rewritten)
            if n:
                counts["currency_scaled"] = counts.get("currency_scaled", 0) + n

        for idx, replacement in enumerate(staged):
            rewritten = rewritten.replace(f"{sentinel}{idx}\x1f", replacement)

        return rewritten, counts, matched_originals

    def rewrite_record(self, obj: Any) -> tuple[Any, dict[str, int], set[str]]:
        # Pick one consistent date shift and currency scale factor per document so
        # internal math and timelines inside input+output pairs stay 100% consistent.
        date_shift = self.rng.choice([d for d in range(-90, 91) if abs(d) >= 14])
        currency_factor = round(self.rng.uniform(0.82, 1.18), 3)
        if abs(currency_factor - 1.0) < 0.03:
            currency_factor = 1.09

        total_counts: dict[str, int] = {}
        originals_seen: set[str] = set()

        def _walk(node: Any) -> Any:
            if isinstance(node, str):
                rw, counts, origs = self.rewrite_text(node, date_shift, currency_factor)
                for k, v in counts.items():
                    total_counts[k] = total_counts.get(k, 0) + v
                originals_seen.update(origs)
                return rw
            if isinstance(node, list):
                return [_walk(x) for x in node]
            if isinstance(node, dict):
                return {k: _walk(v) for k, v in node.items()}
            return node

        return _walk(obj), total_counts, originals_seen

    def verify_no_original_leaks(self, obj: Any, originals_seen: set[str]) -> list[dict[str, str]]:
        leaks: list[dict[str, str]] = []
        # Check every configured literal entity + every original PII/ID string caught in this doc
        check_terms = set(self._original_sensitive_values) | set(originals_seen)
        compiled_checks = [
            (term, _literal_regex(term, self.case_sensitive))
            for term in check_terms
            if len(term.strip()) >= 2
        ]

        def _scan_text(text: str, path: str) -> None:
            for term, pat in compiled_checks:
                if pat.search(text):
                    leaks.append({"path": path, "leak_len": str(len(term))})
            for idx, fpat in enumerate(self._forbidden_after_patterns):
                for match in fpat.finditer(text):
                    leaks.append({"path": path, "rule": f"forbidden_{idx}", "leak_len": str(len(match.group(0)))})

        def _scan(node: Any, path: str) -> None:
            if isinstance(node, str):
                _scan_text(node, path)
            elif isinstance(node, list):
                for i, item in enumerate(node):
                    _scan(item, f"{path}[{i}]")
            elif isinstance(node, dict):
                for k, v in node.items():
                    if isinstance(k, str):
                        _scan_text(k, f"{path}.<key:{k}>")
                    _scan(v, f"{path}.{k}")

        _scan(obj, "$")
        return leaks


def process_file(
    input_path: Path,
    config_path: Path,
    output_path: Path,
    report_path: Path | None,
    seed: int = 42,
    save_map_path: Path | None = None,
) -> dict[str, Any]:
    config = json.loads(config_path.read_text(encoding="utf-8"))
    anonymizer = SyntheticAnonymizer(config, seed=seed)
    raw_text = input_path.read_text(encoding="utf-8")
    is_jsonl = input_path.suffix.lower() == ".jsonl"

    total_counts: dict[str, int] = {}
    out_lines: list[str] = []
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
            rewritten, counts, originals_seen = anonymizer.rewrite_record(record)
            for k, v in counts.items():
                total_counts[k] = total_counts.get(k, 0) + v
            leaks = anonymizer.verify_no_original_leaks(rewritten, originals_seen)
            if leaks:
                leak_details.append({"line": line_no, "leak_count": len(leaks), "leaks": leaks})
            else:
                out_lines.append(json.dumps(rewritten, ensure_ascii=False))
    else:
        record_count = 1
        rewritten, counts, originals_seen = anonymizer.rewrite_record(raw_text)
        total_counts = counts
        leaks = anonymizer.verify_no_original_leaks(rewritten, originals_seen)
        if leaks:
            leak_details.append({"line": 1, "leak_count": len(leaks), "leaks": leaks})
        else:
            out_lines.append(str(rewritten))

    post_leaks = sum(item["leak_count"] for item in leak_details)
    passed = post_leaks == 0

    output_sha256 = None
    if passed:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        payload = ("\n".join(out_lines) + ("\n" if out_lines else "")).encode("utf-8")
        output_path.write_bytes(payload)
        output_sha256 = _sha256_bytes(payload)
        if save_map_path is not None:
            save_map_path.parent.mkdir(parents=True, exist_ok=True)
            serializable_map = {
                f"{cat}::{orig}": repl for (cat, orig), repl in sorted(anonymizer._entity_map.items())
            }
            save_map_path.write_text(json.dumps(serializable_map, indent=2) + "\n", encoding="utf-8")
    else:
        if output_path.exists() and output_path.resolve() != input_path.resolve():
            output_path.unlink()
        if save_map_path is not None and save_map_path.exists() and save_map_path.resolve() != input_path.resolve():
            save_map_path.unlink()

    report = {
        "mode": "synthetic_anonymize",
        "seed": seed,
        "input_file": str(input_path),
        "input_sha256": _sha256_bytes(raw_text.encode("utf-8")),
        "output_file": str(output_path) if passed else None,
        "output_sha256": output_sha256,
        "records_processed": record_count,
        "records_written": len(out_lines) if passed else 0,
        "replacements_by_category": total_counts,
        "unique_entities_mapped": len(anonymizer._entity_map),
        "post_rewrite_leaks": post_leaks,
        "fail_closed_passed": passed,
        "reverse_map_saved": str(save_map_path) if (passed and save_map_path) else None,
        "human_inspection_required": (
            "MANDATORY: Visually inspect a sample of the synthetic output to verify structure, "
            "difficulty, and zero subtle context leakage before fine-tuning."
        ),
    }

    if report_path is not None:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Offline local synthetic anonymizer preserving structure and task difficulty."
    )
    parser.add_argument("--input", required=True, type=Path, help="Input JSONL or text file")
    parser.add_argument("--config", required=True, type=Path, help="Sensitive entities JSON config")
    parser.add_argument("--output", required=True, type=Path, help="Destination path for synthetic output")
    parser.add_argument("--report", type=Path, help="Destination path for JSON audit report")
    parser.add_argument("--seed", type=int, default=42, help="Deterministic RNG seed (default: 42)")
    parser.add_argument(
        "--save-map",
        type=Path,
        default=None,
        help="Optional LOCAL-ONLY reverse mapping JSON (keep strictly outside training folders)",
    )
    args = parser.parse_args(argv)

    try:
        report = process_file(
            input_path=args.input,
            config_path=args.config,
            output_path=args.output,
            report_path=args.report,
            seed=args.seed,
            save_map_path=args.save_map,
        )
    except Exception as exc:
        print(f"SYNTHETIC ANONYMIZE FAILED: {exc}", file=sys.stderr)
        return 2

    if not report["fail_closed_passed"]:
        print(
            f"FAIL-CLOSED: {report['post_rewrite_leaks']} original sensitive value(s) survived rewrite.",
            file=sys.stderr,
        )
        return 2

    print(
        f"PASS: Rewrote {report['records_written']}/{report['records_processed']} records "
        f"({report['unique_entities_mapped']} unique synthetic mappings, post_rewrite_leaks=0). "
        "Next step: visually inspect a sample before fine-tuning."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
