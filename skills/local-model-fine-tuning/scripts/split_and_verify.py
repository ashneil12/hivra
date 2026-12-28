#!/usr/bin/env python3
"""Entity-disjoint train/valid/test JSONL splitter with SHA-256 conservation receipt.

Prevents data leakage by keeping every document from the same group (client, domain,
author, or account) strictly inside one split. Strips Unicode line separators
(\\u2028/\\u2029), validates ChatML or input/output schema, and refuses to write splits
if conservation or zero-overlap invariants fail.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _sanitize_obj(obj: Any) -> Any:
    if isinstance(obj, str):
        return obj.replace("\u2028", "\n").replace("\u2029", "\n\n")
    if isinstance(obj, list):
        return [_sanitize_obj(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _sanitize_obj(v) for k, v in obj.items()}
    return obj


def _to_chatml(record: dict[str, Any], system_prompt: str | None = None) -> dict[str, Any]:
    """Normalize record into ChatML `messages` format while preserving metadata if present."""
    if "messages" in record and isinstance(record["messages"], list) and record["messages"]:
        return record
    if "input" in record and "output" in record:
        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        elif record.get("system"):
            messages.append({"role": "system", "content": str(record["system"])})
        messages.append({"role": "user", "content": str(record["input"])})
        messages.append({"role": "assistant", "content": str(record["output"])})
        out = {k: v for k, v in record.items() if k not in ("input", "output", "system")}
        out["messages"] = messages
        return out
    raise ValueError("Record must contain either 'messages' list or both 'input' and 'output' fields")


def split_dataset(
    input_path: Path,
    out_dir: Path,
    group_field: str = "group_id",
    valid_ratio: float = 0.15,
    test_ratio: float = 0.15,
    seed: int = 42,
    format_chatml: bool = True,
    system_prompt: str | None = None,
) -> dict[str, Any]:
    if not (0.0 < valid_ratio < 0.5) or not (0.0 < test_ratio < 0.5):
        raise ValueError("valid_ratio and test_ratio must each be between 0 and 0.5")
    if valid_ratio + test_ratio >= 0.8:
        raise ValueError("valid_ratio + test_ratio must leave at least 20% for training")

    raw_lines = [line for line in input_path.read_text(encoding="utf-8").split("\n") if line.strip()]
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for idx, line in enumerate(raw_lines, start=1):
        rec = _sanitize_obj(json.loads(line))
        if not isinstance(rec, dict):
            raise ValueError(f"Line {idx} is not a JSON object")
        group_val = rec.get(group_field)
        if group_val is None or str(group_val).strip() == "":
            raise ValueError(f"Line {idx} is missing required group field '{group_field}'")
        normalized = _to_chatml(rec, system_prompt=system_prompt) if format_chatml else rec
        grouped[str(group_val).strip()].append(normalized)

    groups = sorted(grouped.keys())
    if len(groups) < 3:
        raise ValueError(
            f"Need at least 3 distinct '{group_field}' groups for disjoint train/valid/test splits "
            f"(found {len(groups)})"
        )

    rng = random.Random(seed)
    rng.shuffle(groups)

    n_groups = len(groups)
    n_test = max(1, int(round(n_groups * test_ratio)))
    n_valid = max(1, int(round(n_groups * valid_ratio)))
    if n_test + n_valid >= n_groups:
        n_test = 1
        n_valid = 1

    test_groups = set(groups[:n_test])
    valid_groups = set(groups[n_test : n_test + n_valid])
    train_groups = set(groups[n_test + n_valid :])

    # Hard fail-closed disjointness invariants
    assert train_groups.isdisjoint(valid_groups), "train/valid group overlap"
    assert train_groups.isdisjoint(test_groups), "train/test group overlap"
    assert valid_groups.isdisjoint(test_groups), "valid/test group overlap"

    splits: dict[str, list[dict[str, Any]]] = {"train": [], "valid": [], "test": []}
    for g in sorted(train_groups):
        splits["train"].extend(grouped[g])
    for g in sorted(valid_groups):
        splits["valid"].extend(grouped[g])
    for g in sorted(test_groups):
        splits["test"].extend(grouped[g])

    total_written = sum(len(v) for v in splits.values())
    assert total_written == len(raw_lines), "Row conservation violated"

    out_dir.mkdir(parents=True, exist_ok=True)
    split_digests: dict[str, str] = {}
    for split_name, rows in splits.items():
        path = out_dir / f"{split_name}.jsonl"
        content = "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n"
        path.write_text(content, encoding="utf-8")
        split_digests[split_name] = _sha256_file(path)

    receipt = {
        "input_file": str(input_path),
        "input_sha256": _sha256_file(input_path),
        "group_field": group_field,
        "seed": seed,
        "total_input_rows": len(raw_lines),
        "total_output_rows": total_written,
        "conservation_ok": total_written == len(raw_lines),
        "zero_group_overlap_verified": True,
        "counts": {
            "train_rows": len(splits["train"]),
            "valid_rows": len(splits["valid"]),
            "test_rows": len(splits["test"]),
            "train_groups": len(train_groups),
            "valid_groups": len(valid_groups),
            "test_groups": len(test_groups),
        },
        "sha256": split_digests,
        "quarantine_notice": (
            "Lock test.jsonl now. Do not inspect test errors to tune prompts or training data."
        ),
    }

    receipt_path = out_dir / "split_receipt.json"
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    return receipt


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build strictly group-disjoint train/valid/test JSONL splits with SHA-256 receipt."
    )
    parser.add_argument("--input", required=True, type=Path, help="Cleaned input JSONL file")
    parser.add_argument("--out-dir", required=True, type=Path, help="Output directory for splits")
    parser.add_argument("--group-field", default="group_id", help="Field to keep disjoint across splits")
    parser.add_argument("--valid-ratio", type=float, default=0.15, help="Validation group ratio")
    parser.add_argument("--test-ratio", type=float, default=0.15, help="Holdout test group ratio")
    parser.add_argument("--seed", type=int, default=42, help="Deterministic shuffle seed")
    parser.add_argument("--system-prompt", default=None, help="Optional system prompt for ChatML rows")
    parser.add_argument(
        "--keep-raw-schema",
        action="store_true",
        help="Keep original JSON keys instead of converting input/output to ChatML messages",
    )
    args = parser.parse_args(argv)

    try:
        receipt = split_dataset(
            input_path=args.input,
            out_dir=args.out_dir,
            group_field=args.group_field,
            valid_ratio=args.valid_ratio,
            test_ratio=args.test_ratio,
            seed=args.seed,
            format_chatml=not args.keep_raw_schema,
            system_prompt=args.system_prompt,
        )
    except Exception as exc:
        print(f"SPLIT FAILED: {exc}", file=sys.stderr)
        return 1

    c = receipt["counts"]
    print(
        f"PASS: Disjoint splits written to {args.out_dir} "
        f"(train={c['train_rows']}/{c['train_groups']}g, "
        f"valid={c['valid_rows']}/{c['valid_groups']}g, "
        f"test={c['test_rows']}/{c['test_groups']}g; zero overlap verified)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
