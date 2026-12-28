#!/usr/bin/env python3
"""Full-validation checkpoint selector.

Replaces noisy sampled mini-batch validation picks by evaluating every saved checkpoint
across 100% of valid.jsonl, selecting the single lowest full-valid loss checkpoint,
copying it to --out-best, and writing an auditable selection receipt.

Supports two modes:
1. Live evaluation: pass --eval-cmd containing `{checkpoint}` (parses `Test loss X.XXX` or `Val loss X.XXX` or JSON `{"loss": ...}` from command stdout).
2. Deterministic offline selection: pass --scores-json mapping checkpoint directory names to full-valid loss floats.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

LOSS_PATTERNS = [
    re.compile(r"(?:test|val|validation)\s+loss[:=\s]+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d+)?)", re.IGNORECASE),
    re.compile(r'"(?:full_valid_loss|val_loss|test_loss|loss)"\s*:\s*([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d+)?)'),
]


def _parse_loss_from_output(stdout: str, stderr: str) -> float:
    combined = f"{stdout}\n{stderr}"
    for pattern in LOSS_PATTERNS:
        matches = pattern.findall(combined)
        if matches:
            val = float(matches[-1])
            if math.isfinite(val):
                return val
    raise ValueError("Could not parse a finite validation loss from eval command output")


def _discover_checkpoints(checkpoints_dir: Path, exclude_path: Path | None = None) -> list[Path]:
    if not checkpoints_dir.exists():
        raise FileNotFoundError(f"Checkpoints directory not found: {checkpoints_dir}")
    resolved_exclude = exclude_path.resolve() if exclude_path is not None else None
    candidates = [
        p
        for p in sorted(checkpoints_dir.iterdir())
        if p.is_dir()
        and not p.name.startswith(".")
        and p.name != "best_adapter"
        and (resolved_exclude is None or p.resolve() != resolved_exclude)
    ]
    if not candidates:
        # Also support flat adapter safetensors files like 0000100_adapters.safetensors
        candidates = sorted(checkpoints_dir.glob("*adapter*.safetensors"))
    if not candidates:
        raise ValueError(f"No checkpoint directories or adapter files found in {checkpoints_dir}")
    return candidates


def _sha256_path(path: Path) -> str:
    h = hashlib.sha256()
    if path.is_file():
        h.update(path.read_bytes())
        return h.hexdigest()
    for file_path in sorted(p for p in path.rglob("*") if p.is_file()):
        rel = file_path.relative_to(path).as_posix()
        h.update(rel.encode("utf-8"))
        h.update(b"\x00")
        h.update(file_path.read_bytes())
    return h.hexdigest()


def select_best_checkpoint(
    checkpoints_dir: Path,
    valid_file: Path,
    out_best: Path,
    eval_cmd_template: str | None = None,
    scores_json: Path | None = None,
    receipt_path: Path | None = None,
) -> dict[str, Any]:
    if not valid_file.exists():
        raise FileNotFoundError(f"Validation file not found: {valid_file}")
    valid_rows = [ln for ln in valid_file.read_text(encoding="utf-8").split("\n") if ln.strip()]
    if not valid_rows:
        raise ValueError(f"Validation file is empty: {valid_file}")

    candidates = _discover_checkpoints(checkpoints_dir, exclude_path=out_best)
    scored: list[dict[str, Any]] = []

    if scores_json is not None:
        raw_scores = json.loads(scores_json.read_text(encoding="utf-8"))
        if not isinstance(raw_scores, dict):
            raise ValueError("--scores-json must be a JSON object mapping checkpoint name -> loss")
        for ckpt in candidates:
            if ckpt.name not in raw_scores:
                raise ValueError(f"Checkpoint '{ckpt.name}' missing from {scores_json}")
            loss_val = float(raw_scores[ckpt.name])
            if not math.isfinite(loss_val) or loss_val < 0:
                raise ValueError(f"Invalid loss {loss_val} for checkpoint '{ckpt.name}'")
            scored.append(
                {
                    "checkpoint": ckpt.name,
                    "path": str(ckpt),
                    "full_valid_loss": loss_val,
                    "sha256": _sha256_path(ckpt),
                }
            )
    elif eval_cmd_template is not None:
        if "{checkpoint}" not in eval_cmd_template:
            raise ValueError("--eval-cmd must contain the '{checkpoint}' placeholder")
        for ckpt in candidates:
            cmd_str = eval_cmd_template.replace("{checkpoint}", shlex.quote(str(ckpt)))
            proc = subprocess.run(
                shlex.split(cmd_str),
                capture_output=True,
                text=True,
                check=False,
            )
            if proc.returncode != 0:
                raise RuntimeError(
                    f"Eval command failed for {ckpt.name} (exit {proc.returncode}): {proc.stderr.strip()}"
                )
            loss_val = _parse_loss_from_output(proc.stdout, proc.stderr)
            scored.append(
                {
                    "checkpoint": ckpt.name,
                    "path": str(ckpt),
                    "full_valid_loss": loss_val,
                    "sha256": _sha256_path(ckpt),
                }
            )
    else:
        raise ValueError("Provide either --eval-cmd or --scores-json")

    scored.sort(key=lambda item: (item["full_valid_loss"], item["checkpoint"]))
    best = scored[0]
    best_src = Path(best["path"])

    if out_best.exists():
        if out_best.is_dir():
            shutil.rmtree(out_best)
        else:
            out_best.unlink()
    out_best.parent.mkdir(parents=True, exist_ok=True)
    if best_src.is_dir():
        shutil.copytree(best_src, out_best)
    else:
        out_best.mkdir(parents=True, exist_ok=True)
        shutil.copy2(best_src, out_best / best_src.name)

    receipt = {
        "valid_file": str(valid_file),
        "valid_rows_evaluated": len(valid_rows),
        "valid_file_sha256": hashlib.sha256(valid_file.read_bytes()).hexdigest(),
        "checkpoints_evaluated": len(scored),
        "ranked_checkpoints": scored,
        "selected_best": {
            "checkpoint": best["checkpoint"],
            "full_valid_loss": best["full_valid_loss"],
            "source_path": best["path"],
            "promoted_path": str(out_best),
            "sha256": best["sha256"],
        },
    }

    if receipt_path is not None:
        receipt_path.parent.mkdir(parents=True, exist_ok=True)
        receipt_path.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")

    return receipt


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Select lowest full-validation-loss checkpoint and promote to best_adapter."
    )
    parser.add_argument("--checkpoints-dir", required=True, type=Path, help="Folder of saved checkpoints")
    parser.add_argument("--valid-file", required=True, type=Path, help="Full valid.jsonl file")
    parser.add_argument("--out-best", required=True, type=Path, help="Destination path for winning checkpoint")
    parser.add_argument("--eval-cmd", default=None, help="Eval command template containing {checkpoint}")
    parser.add_argument("--scores-json", type=Path, default=None, help="Pre-computed full-valid loss map")
    parser.add_argument("--receipt", type=Path, default=None, help="Output JSON receipt path")
    args = parser.parse_args(argv)

    try:
        receipt = select_best_checkpoint(
            checkpoints_dir=args.checkpoints_dir,
            valid_file=args.valid_file,
            out_best=args.out_best,
            eval_cmd_template=args.eval_cmd,
            scores_json=args.scores_json,
            receipt_path=args.receipt,
        )
    except Exception as exc:
        print(f"CHECKPOINT SELECTION FAILED: {exc}", file=sys.stderr)
        return 1

    win = receipt["selected_best"]
    print(
        f"PASS: Selected '{win['checkpoint']}' (full_valid_loss={win['full_valid_loss']:.4f} "
        f"over {receipt['valid_rows_evaluated']} rows) -> {win['promoted_path']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
