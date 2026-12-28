# Moving From Laptop Testing to Team Production

A small local model on your laptop or desktop is the right place to start: it costs nothing in cloud GPU spend, lets you iterate rapidly on data quality, and proves on unseen files whether a fine-tuned model + checking harness genuinely beats a generic chatbot.

Before putting live client files or a multi-person team onto that model, understand the five gaps that cause a laptop setup to fail a real client security audit (vendor questionnaire, Data Processing Agreement, ISO 27001, or SOC 2 review).

---

## The 5-Point Client Audit Checklist

| Audit Check | Laptop / Desktop Local AI | Team-Ready Isolated Private Server |
| :--- | :--- | :--- |
| **1. Network egress boundary** | Sits on normal Wi-Fi; apps phone home for updates, analytics, crash reports, hub lookups, or optional web plugins. | Dedicated private VPC (or physically air-gapped on-prem box when regulated) with firewall rules blocking all outbound calls to external model providers. |
| **2. Model provenance** | Unverified community weights downloaded ad hoc; no checksum record, license check, or sign-off trail. | Pinned model weights + adapter checksums (SHA-256), verified commercial license, and documented internal approval before serving. |
| **3. Identity, roles & offboarding** | Built for a single local user; no company SSO, no role separation, and no central way to revoke a leaver at 5pm Friday. | Company SSO (Microsoft 365 / Google Workspace / Okta), role-based access control, and one-click central offboarding. |
| **4. Central audit trail** | Chat history disappears or sits unsearchable on individual hard drives; cannot answer a 6-month-old DPA inquiry. | Append-only central audit log inside your own boundary recording who ran which workflow, when, and against which pinned model version. |
| **5. Concurrent team capacity** | One machine stalls when 5 people upload long documents at once (or goes offline when a lid closes), driving staff back to personal ChatGPT accounts. | Dedicated 24/7 server capacity sized for concurrent team queues so staff never fall back to shadow AI. |

---

## Choosing Your Production Hosting Option

1. **Public AI seats / external APIs:** Good for non-sensitive everyday work. Risky for NDA-covered client files, and heavy repetitive document workloads can run thousands per month with zero model ownership.
2. **Physical office GPU server:** The right choice if your regulator explicitly requires a physically air-gapped room with zero external network links. Otherwise carries upfront hardware outlay, cooling, UPS power, driver maintenance, and single-person IT risk.
3. **Isolated private cloud server (Dedicated VPC in your region):** Strong fit for most 15-100 person firms. Zero office hardware to babysit, strict regional data boundary with egress lockdown, SSO + audit logs, and you keep full ownership of your custom weights, holdout test suite, and checking harness.

---

## Clean Handoff Artifacts to Carry Into Production

When your local prototype clears the ship gate (`eval_ship_gate.py`), package these five artifacts for deployment:
1. Pinned base model identifier + SHA-256 weight checksum and license verification
2. Winning `best_adapter/` directory + `checkpoint_selection_receipt.json`
3. Deterministic checking harness code + versioned `rules.json`
4. Quarantined unseen `test.jsonl` holdout + `eval_report/ship_gate_summary.json`
5. Re-runnable evaluation script so every future model upgrade must pass the same bar before rollout

If you want to see our published unseen-data benchmarks or explore hosting a proven model on a locked-down private cloud server, see [hivra.cloud/enterprise](https://hivra.cloud/enterprise).
