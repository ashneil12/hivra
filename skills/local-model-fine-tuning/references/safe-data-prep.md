# Safe Local Data Preparation (Path A & Path B)

Never upload confidential business documents, client contracts, candidate CVs, payroll sheets, or financial records into a cloud AI chat just to clean them for training.

Both workflows below run **100% locally offline** with Python 3 standard library only, make zero network requests, and enforce a **fail-closed leak check** after transformation.

---

## Path A: Zero-Upload Deterministic Scrubber

Best when placeholders like `[CLIENT_NAME]` or `[ACCOUNT_ID]` do not break the writing or reasoning task your model needs to learn.

### Agent Conversation Protocol

When helping a user prepare sensitive files:
1. State explicitly: **"Do NOT paste, upload, or send me your confidential files."**
2. Ask the user to list only the *categories and patterns* of sensitive information in their folder:
   - Exact known names (clients, firms, partners, staff, candidates, codenames)
   - Sensitive job roles or unique department titles that narrow down a person
   - Domain ID formats (matter numbers like `MAT-2026-0412`, client codes, invoice prefixes, account/policy numbers)
   - Standard PII types present (emails, phone numbers, street addresses, postcodes, SSN/NI numbers, IBAN/card numbers, URLs, IP addresses)
3. Help the user create a local JSON config file (never committed to git, kept outside public folders) matching `examples/sample_scrub_config.json`.
4. Have the user run `scripts/scrub_pii_template.py` locally offline:

```bash
python3 scripts/scrub_pii_template.py \
  --input ./private_raw.jsonl \
  --config ./my_scrub_config.json \
  --output ./scrubbed_clean.jsonl \
  --report ./scrub_audit_report.json
```

### How the Fail-Closed Leak Check Works

After replacing every exact entity, custom regex, and built-in PII pattern, `scrub_pii_template.py` re-runs a full verification scan across every field of every record:
- If `post_scrub_leaks == 0`, it writes the output file and emits a SHA-256 audit receipt (`scrub_audit_report.json`).
- If `post_scrub_leaks > 0` (for example, a partial match, overlapping pattern, or missed variant), it **exits non-zero** and refuses to write the clean output unless `--quarantine-leaks` is explicitly passed to route offending rows into a separate quarantine file for inspection.

### Mandatory Human Visual Inspection Checklist

Automated regex scrubbing is a safety floor, never a guarantee. Before using scrubbed files for training or evaluation, visually inspect at least 15-20 random rows in `scrubbed_clean.jsonl` and check:
- [ ] No misspelled or nickname versions of client or person names survived
- [ ] No unique deal descriptions, office addresses, or uncommon job combinations identify a client indirectly
- [ ] No sensitive numbers inside tables, headers, or footers escaped regex formatting
- [ ] No real URLs, email domains, or file paths remain in metadata fields

---

## Path B: Local Synthetic Anonymizer / Rewriter

Best when `[REDACTED]` tokens make the text look artificial or change the structure/difficulty of the real task (for example, verifying dates, salary bands, contract clauses, or multi-party summaries where the model must track real-looking names, figures, and timelines).

### Why Path B Works

Instead of blanking out sensitive fields, Path B replaces every identifiable entity with **realistic, internally consistent placeholder data**:
- Real people -> realistic synthetic names (`"Jordan Mercer"`, `"Priya Nair"`)
- Real companies -> realistic synthetic firms (`"Northbridge Precision Ltd"`, `"Alder & Shaw Advisory"`)
- Real emails and domains -> synthetic `.example` addresses matched to the synthetic company
- Real phone numbers -> valid-looking reserved drama/example numbers (`+44 1632 960xxx` / `+1-555-01xx`)
- Real IDs and account numbers -> format-preserving synthetic IDs (`ACC-841920`, `MAT-9041`)
- Real dates -> shifted by a consistent per-document day offset so timelines and date arithmetic stay logically valid
- Real monetary figures -> scaled by a consistent per-document factor so ratios, totals, and fee math stay realistic

Because every occurrence of `"Acme Holdings"` inside a document maps to the exact same synthetic company, the document preserves its real-world reading flow, cross-references, and difficulty.

### Running Path B Locally

```bash
python3 scripts/synthetic_anonymizer.py \
  --input ./private_raw.jsonl \
  --config ./my_scrub_config.json \
  --output ./synthetic_training.jsonl \
  --report ./synthetic_audit_report.json \
  --seed 42
```

Safety defaults built into `synthetic_anonymizer.py`:
- **Zero network calls, zero external packages.** Runs purely in local Python 3 stdlib.
- **Fail-closed leak check:** Confirms zero original configured names, emails, phones, IDs, or sensitive regex matches remain anywhere in the rewritten output.
- **No reverse map saved by default:** Pass `--save-map /secure/local/only/map.json` only if you specifically need to trace rows locally, and never place a mapping file inside a training or shared folder.

### Optional Local-LLM Style Rewrite (Zero Cloud)

If your documents contain free-form narrative facts that deterministic replacement cannot paraphrase (like unique case descriptions), run a **second offline pass** using a local model on your machine (Ollama or `mlx_lm`) *after* `synthetic_anonymizer.py` has already removed all real identifiers:
1. Run `synthetic_anonymizer.py` first so no real PII enters even the local rewriter.
2. Prompt a local offline model (network disconnected or firewall-blocked) to lightly paraphrase unique scenario details while keeping structure, length, and formatting rules identical.
3. Re-run `scrub_pii_template.py --verify-only` against your original entity list as a final fail-closed guard.

### Two-Stage Prove-Then-Deploy Workflow

1. **Prove on synthetic data:** Train your local model and deterministic checking harness on the anonymized synthetic dataset (`Path B`) and verify it passes the ship gate on quarantined synthetic holdout files.
2. **Deploy to real data privately:** Once the training recipe, hyperparameters, and checking harness are proven, run training and inference against your real business files strictly inside an isolated private server environment (see `references/production-readiness.md`).
