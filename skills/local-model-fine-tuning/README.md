# Local Model Fine-Tuning and Validation Skill

A free, open-source AI agent skill (compatible with Claude Code, Claude Desktop, Codex, Cursor, Antigravity, and any Agent Skills runner) that walks you step by step through fine-tuning and validating a small local open-weight AI model on your own machine without uploading confidential files.

Built from real-world fine-tuning and evaluation experiments at [Hivra](https://hivra.cloud/enterprise).

## What This Skill Covers

1. **Data curation without guesswork** - Use clean, already-approved business documents directly when you have them, or rate ~40 messy samples first to lock a quality bar and filter down to a clean few-hundred-example training set.
2. **Two offline sensitive-data workflows** - Zero cloud uploads:
   - **Path A (Zero-Upload Deterministic Scrubber):** Instructs your AI agent never to accept pasted confidential files, generates a custom local regex/entity scrubber, runs a fail-closed leak check, and reminds you to visually inspect the scrubbed output.
   - **Path B (Local Synthetic Anonymizer / Rewriter):** Replaces real names, companies, emails, phones, addresses, IDs, dates, and monetary values with consistent, realistic placeholder data while keeping structure and task difficulty intact so you can prove a sample model safely before pointing it at real files inside your own private environment.
3. **Leakage-free disjoint splits** - Splits `train` / `valid` / `test` strictly by client, domain, or author with SHA-256 conservation receipts and a quarantined unseen holdout set.
4. **Local fine-tuning + full-validation checkpoint selection** - Scores checkpoints across the entire validation split instead of noisy mini-batch loss.
5. **Deterministic checking harness** - Plain Python verification code around your model (required sections, source-document grounding for numbers/dates/IDs, length bounds, and firm house rules) with bounded repair.
6. **Honest ship gate** - Compares Base vs. Fine-Tuned vs. Fine-Tuned + Harness on quarantined unseen files, never drops unparseable outputs, generates randomized blind A/B grading packets, and says `NO-SHIP` when a fine-tune fails to beat a simpler baseline.

## Install

### Claude Code / Codex / Cursor / Antigravity

Copy the `local-model-fine-tuning/` folder into your skills directory:

```bash
# Claude Code (project or personal)
cp -r local-model-fine-tuning ~/.claude/skills/local-model-fine-tuning

# Codex
cp -r local-model-fine-tuning ~/.codex/skills/local-model-fine-tuning
```

### Claude Desktop / Claude.ai

Download the GitHub Release `.zip` (for example, `local-model-fine-tuning-v1.0.zip`) and upload it as-is under **Settings > Capabilities > Skills** (no re-zipping required). If you cloned from source instead, zip the `local-model-fine-tuning/` folder, or paste `SKILL.md` into a Claude Project alongside the `references/` files.

## Quick Local Test (30 Seconds, Zero Dependencies, $0 Spend)

Every bundled helper script uses Python 3 standard library only (no `pip install`, no API keys, no network calls).

Run the full automated test suite (including a leak/secrets hygiene audit) on the included 100% synthetic example data:

```bash
cd local-model-fine-tuning
python3 -m unittest discover -s tests -v
```

Try Path A (deterministic scrubber) and Path B (synthetic rewriter) on the synthetic sample dataset:

```bash
# Path A: Deterministic offline PII scrub with fail-closed leak check
python3 scripts/scrub_pii_template.py \
  --input examples/sample_raw_docs.jsonl \
  --config examples/sample_scrub_config.json \
  --output /tmp/demo_scrubbed.jsonl \
  --report /tmp/demo_scrub_report.json

# Path B: Local synthetic anonymizer preserving structure and difficulty
python3 scripts/synthetic_anonymizer.py \
  --input examples/sample_raw_docs.jsonl \
  --config examples/sample_scrub_config.json \
  --output /tmp/demo_synthetic.jsonl \
  --report /tmp/demo_synthetic_report.json \
  --seed 42
```

## Laptop Testing vs. Team Production

Running a 7B-9B local model on a laptop or desktop is the best way to experiment, test data quality, and prove that a fine-tuned model + checking harness genuinely beats a generic model on your workflow.

When you move from a proven prototype to a real team handling client files, a laptop install will not pass a client security audit. Team production needs an isolated private server (dedicated VPC or regulated air-gapped on-prem) with hard egress lockdown, verified pinned weights, company SSO and instant offboarding, append-only audit logs, and dedicated capacity. See `references/production-readiness.md` for the full 5-point checklist.

## Package Layout

```text
local-model-fine-tuning/
├── SKILL.md                             # Main agent skill instructions
├── README.md                            # Quick-start and installation guide
├── LICENSE                              # Apache-2.0
├── references/
│   ├── safe-data-prep.md                # Path A scrubber & Path B synthetic anonymizer guide
│   ├── training-and-eval-playbook.md    # Calibration, splits, local MLX/CUDA recipes, ship gate
│   └── production-readiness.md          # Laptop testing vs. isolated private server audit checklist
├── scripts/
│   ├── scrub_pii_template.py            # Path A offline fail-closed deterministic scrubber
│   ├── synthetic_anonymizer.py          # Path B offline realistic placeholder rewriter
│   ├── split_and_verify.py              # Entity-disjoint splitter + SHA-256 conservation receipt
│   ├── select_best_checkpoint.py        # Full-validation checkpoint selector
│   ├── checking_harness_template.py     # Deterministic grounding, schema & house-rules checker
│   └── eval_ship_gate.py                # Unseen holdout evaluator, blind A/B packer & ship gate
├── examples/
│   ├── sample_scrub_config.json         # Example sensitive-field config (synthetic)
│   ├── sample_raw_docs.jsonl            # 100% synthetic business document pairs for testing
│   └── sample_harness_rules.json        # Example deterministic checking harness rules
└── tests/
    └── test_skill_scripts.py            # Automated unit, end-to-end & package hygiene tests
```

## License

Apache-2.0. Free to use, fork, and adapt.
