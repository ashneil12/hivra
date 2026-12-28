#!/usr/bin/env python3
"""Starter deterministic checking harness for local or private AI model outputs.

Plain, predictable code that audits every model output before a human sees it:
- Non-empty / valid JSON schema check (if json_required)
- Required sections or headings check
- Word count bounds (min_words / max_words)
- Banned phrases, clichés, and forbidden punctuation (e.g., em-dashes)
- Source-document grounding check (every ISO date, currency amount with sign & magnitude,
  percentage with sign, or structured reference ID cited in the output must appear in
  the input brief/document)
- Builds a compact 1-shot surgical repair instruction when any check fails
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

WORD_RE = re.compile(r"\b\w+(?:['-]\w+)*\b", re.UNICODE)
ISO_DATE_RE = re.compile(r"\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b")
CURRENCY_RE = re.compile(
    r"(?:(?:(?<=^)|(?<=[\s(\[{:=,;\"'/]))([+-])\s*)?"
    r"(£|\$|€)\s?(?:([+-])\s*)?"
    r"(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:([kKmMbB])(?![A-Za-z0-9]))?(?!(?:\.\d|\d|,\d))"
)
PERCENT_RE = re.compile(
    r"(?:(?:(?<=^)|(?<=[\s(\[{:=,;\"'/]))([+-])\s*)?(?<![\d.])(\d+(?:\.\d+)?)%"
)


def _norm_token(token: str) -> str:
    return re.sub(r"\s+", "", token).replace(",", "").lower()


def _norm_currency_match(match: re.Match[str]) -> str:
    sign = match.group(1) or match.group(3) or ""
    symbol = match.group(2)
    whole = match.group(4).replace(",", "")
    dec = match.group(5)
    mag = (match.group(6) or "").lower()
    return f"{sign}{symbol}{whole}{('.' + dec) if dec else ''}{mag}"


def _norm_percent_match(match: re.Match[str]) -> str:
    sign = match.group(1) or ""
    num = match.group(2)
    return f"{sign}{num}%"


def _extract_grounding_tokens(text: str, id_patterns: list[str]) -> dict[str, set[str]]:
    tokens: dict[str, set[str]] = {
        "dates": {_norm_token(m.group(0)) for m in ISO_DATE_RE.finditer(text)},
        "currency": {_norm_currency_match(m) for m in CURRENCY_RE.finditer(text)},
        "percentages": {_norm_percent_match(m) for m in PERCENT_RE.finditer(text)},
        "ids": set(),
    }
    for pat in id_patterns:
        compiled = re.compile(pat, re.IGNORECASE)
        for m in compiled.finditer(text):
            tokens["ids"].add(_norm_token(m.group(0)))
    return tokens


def audit_output(
    input_text: str,
    output_text: str,
    rules: dict[str, Any],
) -> dict[str, Any]:
    failures: list[dict[str, str]] = []
    stripped = output_text.strip()

    # 1. Non-empty check
    if not stripped:
        failures.append({"gate": "NON_EMPTY", "detail": "Model output is empty"})
        return {
            "passed": False,
            "word_count": 0,
            "failure_count": len(failures),
            "failures": failures,
            "repair_prompt": build_repair_prompt(failures),
        }

    # 2. Optional JSON schema check
    parsed_json: Any = None
    if rules.get("json_required", False):
        try:
            parsed_json = json.loads(stripped)
            if not isinstance(parsed_json, dict):
                failures.append({"gate": "JSON_OBJECT", "detail": "JSON output must be an object"})
            else:
                for key in rules.get("required_json_keys", []):
                    val = parsed_json.get(key)
                    if val is None or (isinstance(val, str) and not val.strip()):
                        failures.append(
                            {"gate": "REQUIRED_JSON_KEY", "detail": f"Missing or empty JSON key '{key}'"}
                        )
        except json.JSONDecodeError as exc:
            failures.append({"gate": "VALID_JSON", "detail": f"Invalid JSON output: {exc.msg}"})

    # 3. Word count bounds
    words = WORD_RE.findall(stripped)
    word_count = len(words)
    min_words = rules.get("min_words")
    max_words = rules.get("max_words")
    if min_words is not None and word_count < int(min_words):
        failures.append(
            {"gate": "MIN_WORDS", "detail": f"Word count {word_count} is below minimum {min_words}"}
        )
    if max_words is not None and word_count > int(max_words):
        failures.append(
            {"gate": "MAX_WORDS", "detail": f"Word count {word_count} exceeds maximum {max_words}"}
        )

    # 4. Required sections / headings
    lower_out = stripped.lower()
    for section in rules.get("required_sections", []):
        if str(section).lower() not in lower_out:
            failures.append(
                {"gate": "REQUIRED_SECTION", "detail": f"Missing required section '{section}'"}
            )

    # 5. Forbidden punctuation / characters (e.g., em-dash, en-dash)
    for ch in rules.get("banned_characters", []):
        if ch in stripped:
            failures.append(
                {"gate": "BANNED_CHAR", "detail": f"Forbidden character {repr(ch)} found in output"}
            )

    # 6. Banned phrases / clichés / compliance claims
    for raw_phrase in rules.get("banned_phrases", []):
        phrase = str(raw_phrase)
        if not phrase:
            continue
        prefix = r"(?<!\w)" if phrase[0].isalnum() else ""
        suffix = r"(?!\w)" if phrase[-1].isalnum() else ""
        pat = re.compile(prefix + re.escape(phrase) + suffix, re.IGNORECASE)
        if pat.search(stripped):
            failures.append(
                {"gate": "BANNED_PHRASE", "detail": f"Forbidden phrase '{phrase}' found in output"}
            )

    # 7. Source-document grounding check (catches hallucinated dates, currency, percentages, IDs)
    if rules.get("check_source_grounding", True):
        id_patterns = [str(p) for p in rules.get("grounding_id_patterns", [])]
        src_tokens = _extract_grounding_tokens(input_text, id_patterns)
        out_tokens = _extract_grounding_tokens(stripped, id_patterns)
        allowed_extra = {_norm_token(str(x)) for x in rules.get("allowed_ungrounded_tokens", [])}

        for kind in ("dates", "currency", "percentages", "ids"):
            ungrounded = sorted(out_tokens[kind] - src_tokens[kind] - allowed_extra)
            for tok in ungrounded:
                failures.append(
                    {
                        "gate": f"UNGROUNDED_{kind.upper()}",
                        "detail": f"Output cites '{tok}' ({kind}) which does not appear in source input",
                    }
                )

    passed = len(failures) == 0
    return {
        "passed": passed,
        "word_count": word_count,
        "failure_count": len(failures),
        "failures": failures,
        "repair_prompt": None if passed else build_repair_prompt(failures),
    }


def build_repair_prompt(failures: list[dict[str, str]]) -> str:
    bullet_lines = "\n".join(f"- [{f['gate']}] {f['detail']}" for f in failures)
    return (
        "Your previous draft failed the deterministic checks listed below. "
        "Fix ONLY those exact issues while keeping every grounded fact and section structure intact. "
        "Do not invent new dates, figures, or IDs.\n\n"
        f"Failing checks:\n{bullet_lines}\n\n"
        "Return only the corrected final output."
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministic checking harness for validating model outputs against source inputs and rules."
    )
    parser.add_argument("--rules", required=True, type=Path, help="JSON rules file")
    parser.add_argument("--input-file", required=True, type=Path, help="Source input brief/document file")
    parser.add_argument("--output-file", required=True, type=Path, help="Candidate model output file")
    parser.add_argument("--receipt", type=Path, default=None, help="Optional JSON audit receipt output path")
    args = parser.parse_args(argv)

    rules = json.loads(args.rules.read_text(encoding="utf-8"))
    input_text = args.input_file.read_text(encoding="utf-8")
    output_text = args.output_file.read_text(encoding="utf-8")

    result = audit_output(input_text=input_text, output_text=output_text, rules=rules)

    if args.receipt is not None:
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        args.receipt.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")

    if not result["passed"]:
        print(
            f"FAIL ({result['failure_count']} check(s) failed): "
            + "; ".join(f"{f['gate']}={f['detail']}" for f in result["failures"]),
            file=sys.stderr,
        )
        return 2

    print(f"PASS: All deterministic checks green (word_count={result['word_count']}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
