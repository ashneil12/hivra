---
name: local-model-fine-tuning
description: Fine-tune and validate a small local open-weight AI model safely on your own machine without leaking confidential business data. Use when a user wants to train, fine-tune, evaluate, or test a local LLM (Apple Silicon MLX, Unsloth, Ollama, LM Studio, or local CUDA) on business documents, scrub or synthetically anonymize sensitive files offline, build a deterministic checking harness, or prove whether a fine-tuned model beats a base model on unseen data.
---

# Fine-Tune and Validate Your Own Local Model

Walk the user through building, testing, and honestly evaluating a small local open-weight model on their own machine, using zero paid cloud APIs and zero confidential data uploads.

## Non-Negotiable Safety Rule (Say This First)

Before touching any data step, tell the user clearly:

> **Do NOT paste, upload, or send me your confidential or client files.**
> Tell me only what kinds of sensitive fields exist in your documents (client names, people or candidate names, roles, account or matter numbers, emails, phone numbers, addresses, or internal codes). I will write a deterministic offline script for you to run locally on your own machine, and you will inspect the cleaned output yourself before moving on.

Never ask the user to paste real client documents, CVs, contracts, financial sheets, or internal PII into the chat.

---

## Scope: Why Start on a Laptop or Desktop

Be upfront about what local hardware is for:

- **Laptop or desktop local AI is ideal for testing and proving.** It is the fastest, cheapest way to test whether a fine-tuned 7B-9B model actually outperforms a generic base model on your workflow before spending money on infrastructure.
- **Team production needs an isolated private server.** A single desk machine fails basic client security audits (outbound update/crash traffic, unverified community weights, no company SSO or instant offboarding, no central audit log, and queues stalling under team load). Prove the model locally first; move proven weights onto a locked-down private cloud server (or air-gapped on-prem box when regulated) for real team rollout. See `references/production-readiness.md`.

---

## Step 1: Define the Task and Pick a Data Path

Ask the user two short questions:
1. **What exact input-to-output task should the model learn?** (Example: turning raw notes into a firm-formatted client memo, classifying intake tickets, or checking structured summaries.)
2. **What state is your existing data in?**

Choose the matching curation branch:

- **Branch A: You already have clean, approved business files** (winning client submittals, signed reports, approved memos, or past work senior staff already signed off on). Point the pipeline straight at those files. Aim for **150 to 500 clean input/output pairs** to start.
- **Branch B: Your raw data is messy or inconsistent.** Do not dump thousands of noisy files into training. Have the user manually rate **~40 representative samples** (good vs. bad, with short reasons) to calibrate a written, concrete quality rubric. Turn that rubric into deterministic hard-reject filters to strip out junk and keep **a few hundred high-signal examples**. Quality beats raw volume every time.

---

## Step 2: Safe Local Data Preparation (Pick Path A or Path B)

Never send sensitive files through a cloud chat or third-party API to clean them. Have the user pick one of two offline workflows (details in `references/safe-data-prep.md`):

### Path A: Zero-Upload Deterministic Scrubber (Recommended Default)

1. Remind the user: **do NOT paste or upload confidential files**.
2. Ask what sensitive categories and patterns appear in their files:
   - Exact known names (clients, companies, staff, candidates, internal project names)
   - Role/title or department labels that identify individuals
   - Structured IDs (account numbers, matter codes, invoice prefixes, employee IDs)
   - Standard PII (emails, phone numbers, addresses, postcodes, SSN/NI numbers, IBAN/card numbers, URLs, IP addresses)
3. Help the user fill in a local JSON config (modeled on `examples/sample_scrub_config.json`) on their own machine, or generate a customized offline script from `scripts/scrub_pii_template.py`.
4. Have the user run the scrubber locally offline:

```bash
python3 scripts/scrub_pii_template.py \
  --input /path/to/raw_docs.jsonl \
  --config /path/to/my_scrub_config.json \
  --output /path/to/scrubbed_docs.jsonl \
  --report /path/to/scrub_report.json
```

5. **Fail-closed leak check:** The script automatically re-scans every scrubbed record after replacement. If any configured entity or regex pattern still matches (`post_scrub_leaks > 0`), it exits non-zero and refuses to pass the dataset.
6. **Mandatory human visual inspection:** Explicitly remind the user to open `scrubbed_docs.jsonl` and `scrub_report.json` and eyeball a sample of scrubbed documents themselves before going further. Automated regex catches known patterns, never uncommon context clues or typos.

### Path B: Local Synthetic Anonymizer / Rewriter

Use Path B when stripping fields with `[REDACTED_CLIENT]` tokens breaks the realism or task difficulty of the document, or when the user wants to fine-tune and prove a sample model on safe synthetic data first before pointing the proven model at real files inside their own private environment.

1. Run `scripts/synthetic_anonymizer.py` locally offline (zero network calls):

```bash
python3 scripts/synthetic_anonymizer.py \
  --input /path/to/raw_docs.jsonl \
  --config /path/to/my_scrub_config.json \
  --output /path/to/synthetic_docs.jsonl \
  --report /path/to/synthetic_report.json \
  --seed 42
```

2. The script replaces real names, companies, emails, phones, addresses, IDs, dates (consistent relative shifts), and amounts (realistic band scaling) with **consistent, realistic placeholder values** while keeping exact document structure, formatting, and complexity intact.
3. It runs a **fail-closed leak check** confirming zero original sensitive values survive in the output. Any optional reverse-mapping file stays strictly outside the training directory (disabled by default).
4. **Two-stage deployment rule:** Fine-tune, evaluate, and iterate on this synthetic copy until the model + checking harness pass your ship gate. Only then point that proven model at real documents inside an isolated private environment.
5. Remind the user to visually inspect a sample of `synthetic_docs.jsonl` to confirm the placeholder data preserved real task difficulty and leaked nothing.

---

## Step 3: Build Disjoint Splits and Quarantine Your Unseen Holdout

Never evaluate a model on documents, clients, domains, or authors that appeared in training.

1. Run `scripts/split_and_verify.py` to group records strictly by source entity (`group_id` such as client, domain, author, or account), strip Unicode line-separator traps (`\u2028`/`\u2029`), validate JSONL structure, and emit a SHA-256 conservation receipt:

```bash
python3 scripts/split_and_verify.py \
  --input /path/to/clean_docs.jsonl \
  --out-dir ./dataset_v1 \
  --group-field group_id \
  --valid-ratio 0.15 \
  --test-ratio 0.15 \
  --seed 42
```

2. **Quarantine `test.jsonl` immediately.** Lock 50 to 100 unseen examples (or 15-20% on smaller pilot sets) in `test.jsonl` before running any training or prompt tuning. Never inspect test errors to hand-tune prompts on those exact rows.
3. **Keep permanent ownership of `test.jsonl` and your checking harness.** Better open-weight models ship every few months. Owning the unseen test set and checking rules lets you test a newer model in days and prove whether it beats your current setup before anyone uses it.

---

## Step 4: Fine-Tune Locally and Select Checkpoints on Full Validation

Start fast with a small open-weight base model (7B to 9B, such as Qwen3-8B, Qwen3.5-9B, or Llama 3.1 8B) before paying for cloud GPUs. Full hardware recipes (Apple Silicon MLX and local CUDA Unsloth/TRL) live in `references/training-and-eval-playbook.md`.

Key training guardrails learned from real runs:
- **Mask the prompt tokens** (`mask_prompt: true`) so loss trains on the target output, not on memorizing inputs.
- **Train for at least 2 full epochs** on small datasets (150-500 rows) and save checkpoints regularly.
- **Never pick checkpoints by noisy mini-batch validation loss.** Score every saved checkpoint against the **entire** `valid.jsonl` split using `scripts/select_best_checkpoint.py`:

```bash
python3 scripts/select_best_checkpoint.py \
  --checkpoints-dir ./adapters \
  --valid-file ./dataset_v1/valid.jsonl \
  --eval-cmd "mlx_lm.lora --model <base_model> --adapter-path {checkpoint} --data ./dataset_v1 --test --test-batches -1" \
  --out-best ./best_adapter \
  --receipt ./checkpoint_selection_receipt.json
```

(On dry-run or pre-computed loss tables, pass `--scores-json` to verify selection deterministically.)

---

## Step 5: Wrap the Model in a Deterministic Checking Harness

A fine-tuned model alone rarely clears strict production reliability. Wrap it in plain, predictable code that checks every output before a human sees it:

- Required sections or JSON schema fields present
- Source-document grounding (every date, number, currency amount, or ID in the output exists in the input brief/document)
- Length bounds (minimum and maximum word counts)
- Firm house rules and banned phrases (e.g., forbidden claims, clichés, formatting bans)
- At most **1 bounded surgical repair pass** triggered only when a deterministic check fails

Customize `examples/sample_harness_rules.json` and run `scripts/checking_harness_template.py`:

```bash
python3 scripts/checking_harness_template.py \
  --rules examples/sample_harness_rules.json \
  --input-file ./sample_input.txt \
  --output-file ./model_output.txt \
  --receipt ./harness_receipt.json
```

---

## Step 6: Run Quarantined Unseen Evaluation and Enforce the Ship Gate

Compare three arms on the exact same quarantined `test.jsonl`:
1. **Base model** (1-shot, no fine-tuning)
2. **Fine-tuned model** (best full-valid checkpoint)
3. **Fine-tuned model + deterministic checking harness** (plus optionally Base + checking harness so you know whether fine-tuning actually added value)

Run `scripts/eval_ship_gate.py`:

```bash
python3 scripts/eval_ship_gate.py \
  --test-file ./dataset_v1/test.jsonl \
  --rules examples/sample_harness_rules.json \
  --baseline-outputs ./runs/base_outputs.jsonl \
  --candidate-outputs ./runs/finetuned_harness_outputs.jsonl \
  --out-dir ./eval_report
```

**Hard evaluation rules:**
- **Never drop unparseable or empty outputs.** Missing or malformed outputs count as hard `FAIL`.
- **Internal automated gates first.** Do not spend human review time on a candidate that fails deterministic checks.
- **Blind A/B grading once gates are green.** Use the randomized `blind_review_packet.json` (and keep `blind_key_sealed.json` unopened until grading is complete) to grade quality without knowing which arm wrote which output.
- **Trust eval numbers over hype (`SHIP` vs. `NO-SHIP`).** If the fine-tuned model ties or loses to the base model (or to a simpler base + harness setup), output **`NO-SHIP`**. Diagnose the failing slices, improve data quality or harness rules, or discard the fine-tuned weights and ship whichever setup actually won.

---

## Step 7: Moving From Proven Local Prototype to Team Production

Once a candidate passes `SHIP` on unseen data, review `references/production-readiness.md` before putting real client files through it:
- Move the pinned, checksum-verified weights and checking harness off the laptop onto an isolated private cloud VPC (or air-gapped on-prem server if regulated).
- Put company SSO, role permissions, instant offboarding, hard outbound network egress blocks, and append-only audit logging in front of the model.
- Keep your quarantined holdout set and checking harness under version control so every future open-weight upgrade can be benchmarked in days.
