# Local Fine-Tuning, Calibration, and Honest Evaluation Playbook

Battle-tested engineering rules distilled from iterative open-weight fine-tuning runs.

---

## 1. Curating Your Dataset Without Wasting Weeks

### If you have clean, approved firm files
Most established teams (recruiting, accounting, legal, consulting, operations) already hold hundreds of approved outputs on disk: signed client submittals, final reports, standard memos, QA-checked replies. Start there. Pair each finished deliverable with the raw input/brief that produced it.

### If your raw data is messy
Do not fine-tune on raw scraped or uncurated folders. Run a **40-sample calibration pass** first:
1. Pull 40 representative examples spanning all common document types.
2. Have a domain expert rate each one (Pass / Fail, or 1-5 across 3-5 concrete dimensions) and write down the exact reasons bad ones failed.
3. Convert those failure modes into **deterministic hard-reject filters** (word-count floors/ceilings, missing required sections, boilerplate debris, banned phrases, broken formatting).
4. Run those filters over the rest of your archive to distill a clean training set of **150 to 500 strong examples**.

A clean 250-example dataset routinely beats a noisy 5,000-example dump.

---

## 2. Leakage-Free Disjoint Splits

Random row-level splitting leaks information when multiple documents come from the same client, project, domain, or author. The model memorizes house phrasing or client specifics and fakes a high validation score.

Always split strictly by **group** (`client_id`, `domain`, `author`, or `account_id`) using `scripts/split_and_verify.py`:
- `train.jsonl`: 70% of groups
- `valid.jsonl`: 15% of groups (used only for checkpoint selection and hyperparameter tuning)
- `test.jsonl`: 15% of groups, ideally **50 to 100 unseen files** (quarantined before training starts; touched only for final evaluation)

Additional data hygiene checks built into `split_and_verify.py`:
- Strips `\u2028` and `\u2029` Unicode line separators that silently break JSONL readers and tokenizers.
- Verifies zero overlap between `train`, `valid`, and `test` group IDs.
- Emits a SHA-256 conservation receipt verifying `len(train) + len(valid) + len(test) == len(valid_input_rows)`.

---

## 3. Local Hardware Recipes (Start Small and Fast at $0 Spend)

Always prove the workflow on a 7B-9B base model locally before paying for cloud GPUs.

### Option A: Apple Silicon (M1/M2/M3/M4, 16 GB to 64 GB Unified Memory) with `mlx-lm`

Recommended starting models: `mlx-community/Qwen3-8B-4bit`, `mlx-community/Qwen2.5-7B-Instruct-4bit`, or `mlx-community/Meta-Llama-3.1-8B-Instruct-4bit`.

Starter `lora_config.yaml`:

```yaml
model: "mlx-community/Qwen3-8B-4bit"
train: true
data: "./dataset_v1"
fine_tune_type: "lora"
num_layers: 16
batch_size: 1
grad_accumulation_steps: 4
iters: 400
learning_rate: 1e-5
mask_prompt: true
max_seq_length: 2048
steps_per_report: 20
steps_per_eval: 50
save_every: 50
adapter_path: "./adapters"
lora_parameters:
  rank: 16
  scale: 32.0
  dropout: 0.05
```

Practical tips from real Apple Silicon runs:
- Keep `mask_prompt: true` so gradients focus strictly on target outputs.
- Aim for `2.0 to 3.0` epochs on 200-500 examples (watch full-valid loss for overfitting after epoch 2).
- Never store model caches in macOS temporary directories (`$TMPDIR`); set `HF_HOME=~/.cache/huggingface`.
- On 24 GB Macs running 9B models with long contexts, enable gradient checkpointing (`grad_checkpoint: true`) to keep peak memory under 10-12 GB.

### Option B: Local NVIDIA GPU (12 GB to 24 GB VRAM) with Unsloth / TRL

Use 4-bit QLoRA (`rank=16`, `lora_alpha=32`, `learning_rate=1e-4` to `2e-4` with cosine schedule, `assistant_only_loss=True`, saving checkpoints every 0.5 epoch) and evaluate every saved checkpoint on the full `valid.jsonl` split.

---

## 4. Full-Validation Checkpoint Selection

Default training logs often compute validation loss on a tiny random sample (e.g., 10-25 batches). On small datasets, sampled mini-batch validation loss is noisy and frequently selects a weak or overfit checkpoint.

Always evaluate every saved checkpoint across **100% of `valid.jsonl`** using `scripts/select_best_checkpoint.py`, promote the single lowest full-valid-loss checkpoint to `best_adapter/`, and record the selection receipt.

---

## 5. Deterministic Checking Harness (Code Beats Hope)

Fine-tuning teaches style, structure, and domain reasoning, but language models still slip on exact dates, numbers, required sections, or house rules.

Wrap the model in plain, deterministic Python code (`scripts/checking_harness_template.py`) that checks:
1. **Schema / required sections:** Every required heading or JSON field is present and non-empty.
2. **Source-document grounding:** Every date, currency amount, percentage, or reference ID in the output traces back to the input document (catches hallucinated figures immediately).
3. **Length bounds:** Output stays within realistic min/max word counts.
4. **House rules & banned phrases:** Blocks forbidden legal/compliance phrasing, filler clichés, or banned punctuation.

If a draft fails any deterministic check, run **at most 1 bounded surgical repair pass** passing only the exact failing check messages back to the model, then re-run the harness. Do not wrap strong models in heavy multi-step rigid stencils when light guidance + deterministic gating achieves higher quality and lower latency.

---

## 6. Quarantined Evaluation and the Honest Ship Gate

Run `scripts/eval_ship_gate.py` on the untouched `test.jsonl` holdout comparing:
- **Baseline arm:** Base model (1-shot), or Base model + checking harness
- **Candidate arm:** Fine-tuned `best_adapter` + checking harness

Non-negotiable scoring rules:
1. **Never drop unparseable, timed-out, or empty outputs.** Score every broken output as `FAIL`.
2. **Automate deterministic gates before human grading.** If the candidate fails internal deterministic gates, stop immediately (`NO-SHIP`), diagnose the weak slice, and iterate. Do not waste reviewer time grading broken runs.
3. **Blind A/B grading for qualitative quality.** Once deterministic pass rates are green, grade `blind_review_packet.json` without looking at `blind_key_sealed.json`. Randomizing A/B order per item removes position bias.
4. **Trust the numbers over sunk cost.** Sometimes a fine-tune on a small 8B model loses to a simpler baseline or a better prompt + checking harness on unseen files. When that happens, delete or park the fine-tuned weights and ship what actually won.

---

## 7. Own Your Holdout Set and Checking Harness

Model weights age fast; new open-weight releases drop every few months. The most durable asset you build is **not** today's LoRA adapter. It is:
- Your curated, clean training pipeline
- Your quarantined 50-100 file unseen `test.jsonl`
- Your deterministic checking harness

When a better base model drops, point your pipeline and holdout suite at it, run the exact same ship gate in a weekend, and promote the new model only if the numbers prove it wins.
