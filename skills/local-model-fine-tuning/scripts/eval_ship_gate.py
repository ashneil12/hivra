#!/usr/bin/env python3
"""Quarantined unseen holdout evaluator, blind A/B packer, and honest SHIP / NO-SHIP gate.

Hard evaluation invariants:
1. Never drops missing, empty, or unparseable outputs: every missing/broken row scores FAIL.
2. Evaluates Baseline vs. Candidate on the exact same quarantined test.jsonl using identical rules.
3. Fails closed if EITHER baseline or candidate has parse errors, duplicate IDs, or missing test IDs.
4. Computes exact deterministic pass rates, paired win/loss/tie counts, and exact two-sided
   sign-test p-value (pure stdlib math.comb, zero external dependencies).
5. Generates a randomized blind A/B grading packet (blind_review_packet.json) and a separate
   sealed answer key (blind_key_sealed.json) ONLY when the candidate passes deterministic gates,
   and removes any stale blind packet files on NO-SHIP.
6. Emits an honest SHIP or NO-SHIP verdict: ties or losses against baseline always yield NO-SHIP.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
from pathlib import Path
from typing import Any

# Allow importing checking_harness_template from the same scripts/ folder
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from checking_harness_template import audit_output  # noqa: E402


def _extract_input_from_test_row(row: dict[str, Any]) -> str:
    if "input" in row:
        return str(row["input"])
    if "messages" in row and isinstance(row["messages"], list):
        for msg in row["messages"]:
            if isinstance(msg, dict) and msg.get("role") == "user":
                return str(msg.get("content", ""))
    return ""


def _load_test_rows(test_file: Path) -> list[tuple[str, dict[str, Any]]]:
    rows: list[tuple[str, dict[str, Any]]] = []
    seen_ids: set[str] = set()
    record_idx = 0
    for line_no, raw_line in enumerate(test_file.read_text(encoding="utf-8").split("\n"), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        record_idx += 1
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Quarantined test file has invalid JSON on line {line_no}: {exc.msg}") from exc
        if not isinstance(obj, dict):
            raise ValueError(f"Quarantined test file line {line_no} is not a JSON object")
        row_id = str(obj.get("id", f"row_{record_idx}"))
        if row_id in seen_ids:
            raise ValueError(f"Quarantined test file has duplicate row id '{row_id}'")
        seen_ids.add(row_id)
        rows.append((row_id, obj))
    if not rows:
        raise ValueError(f"Quarantined test file is empty: {test_file}")
    return rows


def _load_outputs_map(path: Path) -> tuple[dict[str, str], int, list[str]]:
    """Load JSONL outputs mapped by row id; count unparseable lines and duplicate IDs."""
    mapping: dict[str, str] = {}
    parse_errors = 0
    duplicate_ids: list[str] = []
    record_idx = 0
    for line in path.read_text(encoding="utf-8").split("\n"):
        stripped = line.strip()
        if not stripped:
            continue
        record_idx += 1
        try:
            obj = json.loads(stripped)
            if not isinstance(obj, dict):
                parse_errors += 1
                continue
            row_id = str(obj.get("id", f"row_{record_idx}"))
            if row_id in mapping:
                duplicate_ids.append(row_id)
                continue
            raw_out = obj.get("output")
            if raw_out is None:
                mapping[row_id] = ""
            elif isinstance(raw_out, (dict, list)):
                mapping[row_id] = json.dumps(raw_out, ensure_ascii=False)
            else:
                mapping[row_id] = str(raw_out)
        except json.JSONDecodeError:
            parse_errors += 1
    return mapping, parse_errors, sorted(set(duplicate_ids))


def exact_two_sided_sign_test_p(wins: int, losses: int) -> float:
    """Exact two-sided binomial sign test p-value (p=0.5) using stdlib math.comb."""
    n = wins + losses
    if n == 0:
        return 1.0
    k = min(wins, losses)
    tail = sum(math.comb(n, i) for i in range(0, k + 1)) / (2**n)
    return min(1.0, 2.0 * tail)


def evaluate_holdout(
    test_file: Path,
    rules_file: Path,
    baseline_outputs_file: Path,
    candidate_outputs_file: Path,
    out_dir: Path,
    min_candidate_pass_rate: float = 0.90,
    min_improvement_pp: float = 0.01,
    seed: int = 42,
) -> dict[str, Any]:
    rules = json.loads(rules_file.read_text(encoding="utf-8"))
    test_rows = _load_test_rows(test_file)

    base_map, base_parse_errors, base_duplicate_ids = _load_outputs_map(baseline_outputs_file)
    cand_map, cand_parse_errors, cand_duplicate_ids = _load_outputs_map(candidate_outputs_file)

    expected_ids = [row_id for row_id, _ in test_rows]
    missing_baseline_ids = [row_id for row_id in expected_ids if row_id not in base_map]
    missing_candidate_ids = [row_id for row_id in expected_ids if row_id not in cand_map]

    base_passes = 0
    cand_passes = 0
    cand_wins = 0
    cand_losses = 0
    ties = 0
    per_item: list[dict[str, Any]] = []
    weak_slices: dict[str, int] = {}

    for row_id, row in test_rows:
        input_text = _extract_input_from_test_row(row)

        base_out = base_map.get(row_id, "")
        cand_out = cand_map.get(row_id, "")

        base_res = audit_output(input_text, base_out, rules)
        cand_res = audit_output(input_text, cand_out, rules)

        b_pass = bool(base_res["passed"])
        c_pass = bool(cand_res["passed"])

        if b_pass:
            base_passes += 1
        if c_pass:
            cand_passes += 1

        if c_pass and not b_pass:
            cand_wins += 1
            paired = "candidate_win"
        elif b_pass and not c_pass:
            cand_losses += 1
            paired = "baseline_win"
        else:
            ties += 1
            paired = "tie_pass" if c_pass else "tie_fail"

        for f in cand_res["failures"]:
            gate = f["gate"]
            weak_slices[gate] = weak_slices.get(gate, 0) + 1

        per_item.append(
            {
                "id": row_id,
                "baseline_passed": b_pass,
                "candidate_passed": c_pass,
                "paired_outcome": paired,
                "baseline_failures": base_res["failures"],
                "candidate_failures": cand_res["failures"],
            }
        )

    n = len(test_rows)
    base_rate = base_passes / n
    cand_rate = cand_passes / n
    delta = cand_rate - base_rate
    p_value = exact_two_sided_sign_test_p(cand_wins, cand_losses)

    # Honest Ship Gate: both arms must be uncorrupted and complete, candidate must clear
    # minimum deterministic pass rate, AND candidate must strictly beat baseline (no ties).
    reasons: list[str] = []
    if base_parse_errors > 0:
        reasons.append(f"Baseline file had {base_parse_errors} unparseable JSONL line(s)")
    if cand_parse_errors > 0:
        reasons.append(f"Candidate file had {cand_parse_errors} unparseable JSONL line(s)")
    if base_duplicate_ids:
        reasons.append(f"Baseline file had duplicate row id(s): {', '.join(base_duplicate_ids[:5])}")
    if cand_duplicate_ids:
        reasons.append(f"Candidate file had duplicate row id(s): {', '.join(cand_duplicate_ids[:5])}")
    if missing_baseline_ids:
        reasons.append(
            f"Baseline file is missing {len(missing_baseline_ids)} expected test row id(s): "
            f"{', '.join(missing_baseline_ids[:5])}"
        )
    if missing_candidate_ids:
        reasons.append(
            f"Candidate file is missing {len(missing_candidate_ids)} expected test row id(s): "
            f"{', '.join(missing_candidate_ids[:5])}"
        )
    if cand_rate < min_candidate_pass_rate:
        reasons.append(
            f"Candidate pass rate {cand_rate:.1%} is below minimum ship threshold {min_candidate_pass_rate:.1%}"
        )
    if delta < min_improvement_pp:
        reasons.append(
            f"Candidate did not beat baseline by at least {min_improvement_pp:.1%} "
            f"(candidate={cand_rate:.1%} vs baseline={base_rate:.1%})"
        )
    if cand_wins <= cand_losses:
        reasons.append(
            f"Candidate did not strictly beat baseline on paired items ({cand_wins}W / {cand_losses}L / {ties}T)"
        )

    verdict = "SHIP_ELIGIBLE_FOR_BLIND_REVIEW" if not reasons else "NO-SHIP"

    out_dir.mkdir(parents=True, exist_ok=True)
    bp = out_dir / "blind_review_packet.json"
    sk = out_dir / "blind_key_sealed.json"
    blind_packet_path: str | None = None
    sealed_key_path: str | None = None

    # Only emit human blind A/B grading packet when internal automated gates pass;
    # always remove stale blind packets from earlier runs on NO-SHIP.
    if verdict == "SHIP_ELIGIBLE_FOR_BLIND_REVIEW":
        rng = random.Random(seed)
        blind_items: list[dict[str, Any]] = []
        sealed_key: list[dict[str, str]] = []
        for row_id, row in test_rows:
            input_text = _extract_input_from_test_row(row)
            flip = rng.choice([True, False])
            if flip:
                opt_a, opt_b = cand_map.get(row_id, ""), base_map.get(row_id, "")
                key_a, key_b = "candidate", "baseline"
            else:
                opt_a, opt_b = base_map.get(row_id, ""), cand_map.get(row_id, "")
                key_a, key_b = "baseline", "candidate"
            blind_items.append(
                {
                    "id": row_id,
                    "input": input_text,
                    "Option_A": opt_a,
                    "Option_B": opt_b,
                    "grade": {"winner": "", "notes": ""},
                }
            )
            sealed_key.append({"id": row_id, "Option_A": key_a, "Option_B": key_b})

        bp.write_text(json.dumps(blind_items, indent=2) + "\n", encoding="utf-8")
        sk.write_text(json.dumps(sealed_key, indent=2) + "\n", encoding="utf-8")
        blind_packet_path = str(bp)
        sealed_key_path = str(sk)
    else:
        bp.unlink(missing_ok=True)
        sk.unlink(missing_ok=True)

    summary = {
        "verdict": verdict,
        "test_file": str(test_file),
        "test_file_sha256": hashlib.sha256(test_file.read_bytes()).hexdigest(),
        "total_items": n,
        "baseline": {
            "passes": base_passes,
            "pass_rate": round(base_rate, 4),
            "parse_errors": base_parse_errors,
            "duplicate_ids": base_duplicate_ids,
            "missing_ids": missing_baseline_ids,
        },
        "candidate": {
            "passes": cand_passes,
            "pass_rate": round(cand_rate, 4),
            "parse_errors": cand_parse_errors,
            "duplicate_ids": cand_duplicate_ids,
            "missing_ids": missing_candidate_ids,
        },
        "paired_comparison": {
            "candidate_wins": cand_wins,
            "baseline_wins": cand_losses,
            "ties": ties,
            "delta_pass_rate": round(delta, 4),
            "exact_sign_test_p_value": round(p_value, 6),
        },
        "ranked_weak_slices": dict(sorted(weak_slices.items(), key=lambda kv: (-kv[1], kv[0]))),
        "gate_reasons": reasons,
        "blind_review_packet": blind_packet_path,
        "blind_key_sealed": sealed_key_path,
        "items": per_item,
    }

    summary_path = out_dir / "ship_gate_summary.json"
    summary_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Quarantined holdout evaluator and honest SHIP / NO-SHIP gate."
    )
    parser.add_argument("--test-file", required=True, type=Path, help="Quarantined test.jsonl")
    parser.add_argument("--rules", required=True, type=Path, help="Checking harness JSON rules")
    parser.add_argument("--baseline-outputs", required=True, type=Path, help="Baseline model outputs JSONL")
    parser.add_argument("--candidate-outputs", required=True, type=Path, help="Candidate model outputs JSONL")
    parser.add_argument("--out-dir", required=True, type=Path, help="Directory for eval summary and blind packet")
    parser.add_argument(
        "--min-pass-rate",
        type=float,
        default=0.90,
        help="Minimum candidate deterministic pass rate (default: 0.90)",
    )
    parser.add_argument(
        "--min-improvement",
        type=float,
        default=0.01,
        help="Minimum pass-rate gain over baseline (default: 0.01)",
    )
    parser.add_argument("--seed", type=int, default=42, help="Seed for blind A/B randomization")
    args = parser.parse_args(argv)

    try:
        summary = evaluate_holdout(
            test_file=args.test_file,
            rules_file=args.rules,
            baseline_outputs_file=args.baseline_outputs,
            candidate_outputs_file=args.candidate_outputs,
            out_dir=args.out_dir,
            min_candidate_pass_rate=args.min_pass_rate,
            min_improvement_pp=args.min_improvement,
            seed=args.seed,
        )
    except Exception as exc:
        print(f"EVAL FAILED: {exc}", file=sys.stderr)
        return 2

    b = summary["baseline"]
    c = summary["candidate"]
    p = summary["paired_comparison"]
    if summary["verdict"] != "SHIP_ELIGIBLE_FOR_BLIND_REVIEW":
        print(
            f"NO-SHIP: candidate={c['passes']}/{summary['total_items']} ({c['pass_rate']:.1%}) vs "
            f"baseline={b['passes']}/{summary['total_items']} ({b['pass_rate']:.1%}) | "
            f"reasons: {'; '.join(summary['gate_reasons'])}",
            file=sys.stderr,
        )
        return 2

    print(
        f"SHIP_ELIGIBLE_FOR_BLIND_REVIEW: candidate={c['passes']}/{summary['total_items']} "
        f"({c['pass_rate']:.1%}) vs baseline={b['passes']}/{summary['total_items']} ({b['pass_rate']:.1%}), "
        f"paired={p['candidate_wins']}W/{p['baseline_wins']}L/{p['ties']}T "
        f"(p={p['exact_sign_test_p_value']:.4f}). Blind packet written to {summary['blind_review_packet']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
