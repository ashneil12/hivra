#!/usr/bin/env python3
"""Automated unit, integration, and zero-leak hygiene tests for local-model-fine-tuning skill.

Runs 100% locally with Python 3 standard library only ($0.00 spend, zero network calls).
"""

from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = SKILL_ROOT / "scripts"
EXAMPLES_DIR = SKILL_ROOT / "examples"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import checking_harness_template  # noqa: E402
import eval_ship_gate  # noqa: E402
import scrub_pii_template  # noqa: E402
import select_best_checkpoint  # noqa: E402
import split_and_verify  # noqa: E402
import synthetic_anonymizer  # noqa: E402


class TestPathADeterministicScrubber(unittest.TestCase):
    def test_scrubs_sample_docs_with_zero_leaks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            out_path = tmp_dir / "scrubbed.jsonl"
            report_path = tmp_dir / "scrub_report.json"

            rc = scrub_pii_template.main(
                [
                    "--input",
                    str(EXAMPLES_DIR / "sample_raw_docs.jsonl"),
                    "--config",
                    str(EXAMPLES_DIR / "sample_scrub_config.json"),
                    "--output",
                    str(out_path),
                    "--report",
                    str(report_path),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertTrue(out_path.exists())
            report = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertTrue(report["fail_closed_passed"])
            self.assertEqual(report["post_scrub_leaks"], 0)
            self.assertEqual(report["records_clean"], 6)
            self.assertIn("human_inspection_required", report)

            scrubbed_text = out_path.read_text(encoding="utf-8")
            for forbidden in (
                "Brightstar Logistics Ltd",
                "Sarah Jenkins",
                "ACC-44102",
                "MAT-2026-104",
                "sarah.jenkins@brightstar-demo.test",
                "+44 20 7946 0192",
                "Project Falcon",
                "M1 4BT",
                "https://client.silverline-demo.test/review",
            ):
                self.assertNotIn(forbidden, scrubbed_text)

            # Verify-only mode must also pass on scrubbed output
            rc_verify = scrub_pii_template.main(
                [
                    "--input",
                    str(out_path),
                    "--config",
                    str(EXAMPLES_DIR / "sample_scrub_config.json"),
                    "--verify-only",
                ]
            )
            self.assertEqual(rc_verify, 0)

    def test_url_email_precedence_and_multiline_underscore_entities(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            raw = tmp_dir / "edge.txt"
            cfg = tmp_dir / "cfg.json"
            out = tmp_dir / "clean.txt"

            raw.write_text(
                "Email: sarah@brightstar-demo.test\n"
                "Portal: https://sarah@brightstar-demo.test/files/report_Brightstar_2026.pdf\n"
                "Phone: +44 (0) 20 7946 0192\n"
                "Wrapped name: Sarah\nJenkins\n",
                encoding="utf-8",
            )
            cfg.write_text(
                json.dumps(
                    {
                        "companies": ["Brightstar"],
                        "people": ["Sarah Jenkins"],
                    }
                ),
                encoding="utf-8",
            )
            rc = scrub_pii_template.main(
                ["--input", str(raw), "--config", str(cfg), "--output", str(out)]
            )
            self.assertEqual(rc, 0)
            cleaned = out.read_text(encoding="utf-8")
            for leaked in ("sarah@", "brightstar", "7946", "Sarah", "Jenkins"):
                self.assertNotIn(leaked.lower(), cleaned.lower())
            self.assertIn("[REDACTED_EMAIL]", cleaned)
            self.assertIn("[REDACTED_URL]", cleaned)
            self.assertIn("[REDACTED_PHONE]", cleaned)

    def test_spaced_iban_amex_e164_url_period_and_raw_unicode_jsonl(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            raw_jsonl = tmp_dir / "nits.jsonl"
            cfg = tmp_dir / "cfg.json"
            out_a = tmp_dir / "scrubbed.jsonl"
            out_b = tmp_dir / "synthetic.jsonl"

            # Raw unescaped \u2028 inside JSONL string (ensure_ascii=False)
            row = {
                "id": "nit_1",
                "group_id": "g_nit",
                "input": (
                    "IBAN: GB29 NWBK 6016 1331 9268 19. "
                    "Amex: 3782 822463 10005. "
                    "Mobile: +447911123456. "
                    "Link: https://portal.demo.test/review.\u2028Second line."
                ),
                "output": "Acknowledged.",
            }
            raw_jsonl.write_text(json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8")
            cfg.write_text(json.dumps({}), encoding="utf-8")

            rc_a = scrub_pii_template.main(
                ["--input", str(raw_jsonl), "--config", str(cfg), "--output", str(out_a)]
            )
            self.assertEqual(rc_a, 0)
            scrubbed_row = json.loads(out_a.read_text(encoding="utf-8").strip())
            inp_a = scrubbed_row["input"]
            self.assertIn("[REDACTED_IBAN].", inp_a)
            self.assertIn("[REDACTED_CARD].", inp_a)
            self.assertIn("[REDACTED_PHONE].", inp_a)
            self.assertIn("[REDACTED_URL].", inp_a)
            self.assertNotIn("\u2028", inp_a)
            self.assertNotIn("6016", inp_a)
            self.assertNotIn("822463", inp_a)
            self.assertNotIn("447911123456", inp_a)

            rc_b = synthetic_anonymizer.main(
                ["--input", str(raw_jsonl), "--config", str(cfg), "--output", str(out_b), "--seed", "11"]
            )
            self.assertEqual(rc_b, 0)
            syn_row = json.loads(out_b.read_text(encoding="utf-8").strip())
            inp_b = syn_row["input"]
            self.assertIn("XX00EXMP", inp_b)
            self.assertIn("0000-0000-", inp_b)
            self.assertIn("+44 1632 960", inp_b)
            self.assertRegex(inp_b, r"https://portal-\d{3}\.example/docs\.")
            self.assertNotIn("\u2028", inp_b)
            self.assertNotIn("GB29", inp_b)
            self.assertNotIn("3782", inp_b)
            self.assertNotIn("447911123456", inp_b)

    def test_fail_closed_blocks_post_scrub_leak_and_clears_stale_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            raw = tmp_dir / "raw.jsonl"
            cfg = tmp_dir / "cfg.json"
            out = tmp_dir / "clean.jsonl"
            quarantine = tmp_dir / "quarantine.jsonl"

            # Pre-seed stale output from a prior run to ensure fail-closed removes it
            out.write_text('{"stale": true}\n', encoding="utf-8")

            raw.write_text(
                json.dumps({"id": "1", "input": "Secret code OMEGA-99 stays here", "output": "ok"}) + "\n",
                encoding="utf-8",
            )
            cfg.write_text(
                json.dumps(
                    {
                        "companies": [],
                        "builtin_patterns": [],
                        "forbidden_after_scrub": [r"OMEGA-\d+"],
                    }
                ),
                encoding="utf-8",
            )

            # Without --quarantine-leaks, must exit 2 and remove stale output
            rc = scrub_pii_template.main(
                ["--input", str(raw), "--config", str(cfg), "--output", str(out)]
            )
            self.assertEqual(rc, 2)
            self.assertFalse(out.exists())

            # With --quarantine-leaks, still exits 2 and isolates offending row
            rc_q = scrub_pii_template.main(
                [
                    "--input",
                    str(raw),
                    "--config",
                    str(cfg),
                    "--output",
                    str(out),
                    "--quarantine-leaks",
                    str(quarantine),
                ]
            )
            self.assertEqual(rc_q, 2)
            self.assertTrue(quarantine.exists())
            self.assertIn("OMEGA-99", quarantine.read_text(encoding="utf-8"))


class TestPathBSyntheticAnonymizer(unittest.TestCase):
    def test_rewrites_realistically_preserves_grounding_and_leaks_zero(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            out_path = tmp_dir / "synthetic.jsonl"
            report_path = tmp_dir / "synthetic_report.json"

            rc = synthetic_anonymizer.main(
                [
                    "--input",
                    str(EXAMPLES_DIR / "sample_raw_docs.jsonl"),
                    "--config",
                    str(EXAMPLES_DIR / "sample_scrub_config.json"),
                    "--output",
                    str(out_path),
                    "--report",
                    str(report_path),
                    "--seed",
                    "42",
                ]
            )
            self.assertEqual(rc, 0)
            report = json.loads(report_path.read_text(encoding="utf-8"))
            self.assertTrue(report["fail_closed_passed"])
            self.assertEqual(report["post_rewrite_leaks"], 0)
            self.assertIsNone(report["reverse_map_saved"])
            self.assertGreater(report["unique_entities_mapped"], 10)

            raw_text = out_path.read_text(encoding="utf-8")
            for orig in (
                "Brightstar Logistics Ltd",
                "Oakridge Financial Partners",
                "Sarah Jenkins",
                "David Al-Mansoor",
                "ACC-44102",
                "MAT-2026-104",
                "sarah.jenkins@brightstar-demo.test",
                "Cromwell Legal LLP",
                "Project Falcon",
            ):
                self.assertNotIn(orig, raw_text)

            # Structure, consistency, AND source-document grounding stay intact!
            rules = json.loads((EXAMPLES_DIR / "sample_harness_rules.json").read_text(encoding="utf-8"))
            rows = [json.loads(line) for line in raw_text.splitlines() if line.strip()]
            self.assertEqual(len(rows), 6)
            for row in rows:
                audit = checking_harness_template.audit_output(row["input"], row["output"], rules)
                self.assertTrue(
                    audit["passed"],
                    f"Synthetic rewrite broke grounding/structure on {row['id']}: {audit['failures']}",
                )
            self.assertIn("2026-", rows[0]["input"])
            self.assertNotIn("[REDACTED_", raw_text)
            m1 = re.search(r"Renewal prepared for (.+?) \(", rows[0]["output"])
            m2 = re.search(r"credit of £[\d,]+ for (.+?) \(", rows[1]["output"])
            self.assertIsNotNone(m1)
            self.assertIsNotNone(m2)
            self.assertEqual(m1.group(1), m2.group(1))

    def test_synthetic_handles_gov_financial_pii_zz_postcode_and_urls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            raw_txt = tmp_dir / "memo.txt"
            cfg = tmp_dir / "cfg.json"
            out_txt = tmp_dir / "memo_syn.txt"
            map_path = tmp_dir / "local_only_map.json"

            # Uses RFC 5737 TEST-NET-2 IP (198.51.100.19) and real-format ZZ postcode (SW1A 1ZZ)
            raw_txt.write_text(
                "Employee NI: AB 12 34 56 C, SSN: 123-45-6789, IBAN: GB29NWBK60161331926819, "
                "Host: 198.51.100.19, Postcode: SW1A 1ZZ, Email: sarah@brightstar-demo.test, "
                "Rate: £48.5, Code: PROJ-ALPHA.\n",
                encoding="utf-8",
            )
            cfg.write_text(
                json.dumps(
                    {
                        "companies": ["Brightstar"],
                        "custom_regex": [{"name": "proj_code", "pattern": r"\bPROJ-[A-Z]+\b"}],
                    }
                ),
                encoding="utf-8",
            )

            rc = synthetic_anonymizer.main(
                [
                    "--input",
                    str(raw_txt),
                    "--config",
                    str(cfg),
                    "--output",
                    str(out_txt),
                    "--save-map",
                    str(map_path),
                    "--seed",
                    "9",
                ]
            )
            self.assertEqual(rc, 0)
            rewritten = out_txt.read_text(encoding="utf-8")
            for leaked in (
                "AB 12 34 56 C",
                "123-45-6789",
                "GB29NWBK60161331926819",
                "198.51.100.19",
                "SW1A 1ZZ",
                "sarah@brightstar-demo.test",
                "PROJ-ALPHA",
            ):
                self.assertNotIn(leaked, rewritten)
            self.assertIn("QQ ", rewritten)
            self.assertIn("900-", rewritten)
            self.assertIn("XX00EXMP", rewritten)
            self.assertIn("192.0.2.", rewritten)
            self.assertNotIn("£48.5", rewritten)
            self.assertTrue(map_path.exists())

    def test_synthetic_fail_closed_removes_stale_output_on_forbidden_pattern(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            raw = tmp_dir / "raw.txt"
            cfg = tmp_dir / "cfg.json"
            out = tmp_dir / "syn.txt"
            out.write_text("stale output\n", encoding="utf-8")

            raw.write_text("Internal tag SECRET-777 remains.\n", encoding="utf-8")
            cfg.write_text(json.dumps({"forbidden_after_scrub": [r"SECRET-\d+"]}), encoding="utf-8")

            rc = synthetic_anonymizer.main(
                ["--input", str(raw), "--config", str(cfg), "--output", str(out)]
            )
            self.assertEqual(rc, 2)
            self.assertFalse(out.exists())


class TestDisjointSplitter(unittest.TestCase):
    def test_zero_group_overlap_conservation_and_unicode_safety(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            dirty_in = tmp_dir / "dirty.jsonl"
            raw_lines = (EXAMPLES_DIR / "sample_raw_docs.jsonl").read_text(encoding="utf-8").split("\n")
            raw_lines = [ln for ln in raw_lines if ln.strip()]
            first = json.loads(raw_lines[0])
            first["input"] = first["input"] + "\u2028Extra line"
            raw_lines[0] = json.dumps(first, ensure_ascii=False)
            dirty_in.write_text("\n".join(raw_lines) + "\n", encoding="utf-8")

            split_dir = tmp_dir / "splits"
            rc = split_and_verify.main(
                [
                    "--input",
                    str(dirty_in),
                    "--out-dir",
                    str(split_dir),
                    "--group-field",
                    "group_id",
                    "--valid-ratio",
                    "0.2",
                    "--test-ratio",
                    "0.2",
                    "--seed",
                    "7",
                ]
            )
            self.assertEqual(rc, 0)
            receipt = json.loads((split_dir / "split_receipt.json").read_text(encoding="utf-8"))
            self.assertTrue(receipt["conservation_ok"])
            self.assertTrue(receipt["zero_group_overlap_verified"])
            self.assertEqual(receipt["total_output_rows"], 6)

            split_groups: dict[str, set[str]] = {}
            for name in ("train", "valid", "test"):
                text = (split_dir / f"{name}.jsonl").read_text(encoding="utf-8")
                self.assertNotIn("\u2028", text)
                rows = [json.loads(ln) for ln in text.splitlines() if ln.strip()]
                for r in rows:
                    self.assertIn("messages", r)
                split_groups[name] = {r["group_id"] for r in rows}

            self.assertTrue(split_groups["train"].isdisjoint(split_groups["valid"]))
            self.assertTrue(split_groups["train"].isdisjoint(split_groups["test"]))
            self.assertTrue(split_groups["valid"].isdisjoint(split_groups["test"]))

    def test_splitter_refuses_too_few_groups_or_missing_group_field(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            bad_in = tmp_dir / "too_few.jsonl"
            bad_in.write_text(
                json.dumps({"id": "1", "group_id": "g1", "input": "a", "output": "b"}) + "\n"
                + json.dumps({"id": "2", "group_id": "g2", "input": "c", "output": "d"}) + "\n",
                encoding="utf-8",
            )
            rc = split_and_verify.main(["--input", str(bad_in), "--out-dir", str(tmp_dir / "out")])
            self.assertEqual(rc, 1)


class TestFullValidCheckpointSelector(unittest.TestCase):
    def test_selects_lowest_loss_via_scores_and_live_cmd(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            ckpts = tmp_dir / "adapters"
            for name, content in (("iter_100", "w100"), ("iter_200", "w200"), ("iter_300", "w300")):
                d = ckpts / name
                d.mkdir(parents=True)
                (d / "adapters.safetensors").write_text(content, encoding="utf-8")

            valid_file = tmp_dir / "valid.jsonl"
            valid_file.write_text('{"messages": []}\n{"messages": []}\n', encoding="utf-8")

            # 1. Scores JSON mode
            scores_file = tmp_dir / "scores.json"
            scores_file.write_text(
                json.dumps({"iter_100": 1.42, "iter_200": 1.18, "iter_300": 1.29}),
                encoding="utf-8",
            )
            best_dir = ckpts / "custom_best_out"
            receipt_file = tmp_dir / "receipt.json"

            rc = select_best_checkpoint.main(
                [
                    "--checkpoints-dir",
                    str(ckpts),
                    "--valid-file",
                    str(valid_file),
                    "--scores-json",
                    str(scores_file),
                    "--out-best",
                    str(best_dir),
                    "--receipt",
                    str(receipt_file),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual((best_dir / "adapters.safetensors").read_text(encoding="utf-8"), "w200")
            receipt = json.loads(receipt_file.read_text(encoding="utf-8"))
            self.assertEqual(receipt["selected_best"]["checkpoint"], "iter_200")

            # 2. Live eval-cmd mode with scientific notation loss & out_best inside checkpoints_dir
            mock_eval = tmp_dir / "mock_eval.py"
            mock_eval.write_text(
                "import sys, pathlib\n"
                "name = pathlib.Path(sys.argv[1]).name\n"
                "losses = {'iter_100': '1.50', 'iter_200': '1.35', 'iter_300': '1.11e-01'}\n"
                "print(f'Test loss {losses[name]}')\n",
                encoding="utf-8",
            )
            rc2 = select_best_checkpoint.main(
                [
                    "--checkpoints-dir",
                    str(ckpts),
                    "--valid-file",
                    str(valid_file),
                    "--eval-cmd",
                    f"{sys.executable} {mock_eval} {{checkpoint}}",
                    "--out-best",
                    str(best_dir),
                ]
            )
            self.assertEqual(rc2, 0)
            self.assertEqual((best_dir / "adapters.safetensors").read_text(encoding="utf-8"), "w300")


class TestCheckingHarnessAndShipGate(unittest.TestCase):
    def test_harness_catches_grounding_and_style_failures(self) -> None:
        rules = json.loads((EXAMPLES_DIR / "sample_harness_rules.json").read_text(encoding="utf-8"))
        src = "Client brief: ACC-44102, MAT-2026-104, renewal 2026-09-15, fee £48,000."
        bad_output = (
            "## Summary\n"
            "This game-changer renewal for ACC-99999 — signed 2026-12-31 for £99,000.\n"
            "## Key Checks\n- Looks seamless."
        )
        res = checking_harness_template.audit_output(src, bad_output, rules)
        self.assertFalse(res["passed"])
        gates = {f["gate"] for f in res["failures"]}
        self.assertIn("REQUIRED_SECTION", gates)
        self.assertIn("BANNED_CHAR", gates)
        self.assertIn("BANNED_PHRASE", gates)
        self.assertIn("UNGROUNDED_DATES", gates)
        self.assertIn("UNGROUNDED_CURRENCY", gates)
        self.assertIn("UNGROUNDED_IDS", gates)
        self.assertIsNotNone(res["repair_prompt"])

    def test_harness_currency_magnitude_decimal_and_sign_grounding(self) -> None:
        rules = {"check_source_grounding": True}
        # £480 vs £48000 MUST fail (regression for ungrounded prefix match bug)
        res_480 = checking_harness_template.audit_output("Fee £480.", "Fee £48000.", rules)
        self.assertFalse(res_480["passed"])
        self.assertEqual(res_480["failures"][0]["gate"], "UNGROUNDED_CURRENCY")

        # Sign flip on currency (-£48,000 and £-48,000 vs £48,000) MUST fail
        res_neg = checking_harness_template.audit_output("Fee £48,000.", "Fee -£48,000.", rules)
        self.assertFalse(res_neg["passed"])
        res_neg2 = checking_harness_template.audit_output("Fee £48,000.", "Fee £-48,000.", rules)
        self.assertFalse(res_neg2["passed"])

        # Sign flip on percentage (-15% vs 15%) MUST fail
        res_pct = checking_harness_template.audit_output("Growth 15%.", "Growth -15%.", rules)
        self.assertFalse(res_pct["passed"])
        self.assertEqual(res_pct["failures"][0]["gate"], "UNGROUNDED_PERCENTAGES")

        # Magnitude suffix (£48 vs £48k) and decimal (£48 vs £48.5) MUST fail
        self.assertFalse(checking_harness_template.audit_output("Fee £48.", "Fee £48k.", rules)["passed"])
        self.assertFalse(checking_harness_template.audit_output("Fee £48.", "Fee £48.5.", rules)["passed"])

        # Comma equivalence (£48,000 vs £48000) and matching negative sign PASS
        self.assertTrue(checking_harness_template.audit_output("Fee £48,000.", "Fee £48000.", rules)["passed"])
        self.assertTrue(checking_harness_template.audit_output("Loss -£500 (-12%).", "Loss -£500 (-12%).", rules)["passed"])

    def test_harness_json_schema_mode_and_empty_output(self) -> None:
        rules = {
            "json_required": True,
            "required_json_keys": ["summary", "decision"],
            "check_source_grounding": True,
        }
        empty_res = checking_harness_template.audit_output("Fee £500", "   ", rules)
        self.assertFalse(empty_res["passed"])
        self.assertEqual(empty_res["failures"][0]["gate"], "NON_EMPTY")

        bad_json = checking_harness_template.audit_output("Fee £500", "not json", rules)
        self.assertFalse(bad_json["passed"])
        self.assertEqual(bad_json["failures"][0]["gate"], "VALID_JSON")

        good_json = checking_harness_template.audit_output(
            "Fee £500 on 2026-10-01",
            json.dumps({"summary": "Fee £500 due 2026-10-01", "decision": "approve"}),
            rules,
        )
        self.assertTrue(good_json["passed"])

    def test_ship_gate_ship_no_ship_baseline_corruption_ties_and_stale_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            test_file = EXAMPLES_DIR / "sample_raw_docs.jsonl"
            rules_file = EXAMPLES_DIR / "sample_harness_rules.json"
            rows = [json.loads(ln) for ln in test_file.read_text(encoding="utf-8").splitlines() if ln.strip()]

            base_file = tmp_dir / "base.jsonl"
            cand_file = tmp_dir / "cand.jsonl"
            base_lines = []
            cand_lines = []
            for idx, r in enumerate(rows):
                cand_lines.append(json.dumps({"id": r["id"], "output": r["output"]}))
                if idx < 2:
                    base_lines.append(json.dumps({"id": r["id"], "output": r["output"]}))
                else:
                    base_lines.append(json.dumps({"id": r["id"], "output": "Short broken draft £999,999"}))
            base_file.write_text("\n".join(base_lines) + "\n", encoding="utf-8")
            cand_file.write_text("\n".join(cand_lines) + "\n", encoding="utf-8")

            ship_dir = tmp_dir / "eval_ship"
            rc_ship = eval_ship_gate.main(
                [
                    "--test-file", str(test_file),
                    "--rules", str(rules_file),
                    "--baseline-outputs", str(base_file),
                    "--candidate-outputs", str(cand_file),
                    "--out-dir", str(ship_dir),
                ]
            )
            self.assertEqual(rc_ship, 0)
            summary = json.loads((ship_dir / "ship_gate_summary.json").read_text(encoding="utf-8"))
            self.assertEqual(summary["verdict"], "SHIP_ELIGIBLE_FOR_BLIND_REVIEW")
            self.assertEqual(summary["candidate"]["passes"], 6)
            self.assertEqual(summary["baseline"]["passes"], 2)
            self.assertTrue((ship_dir / "blind_review_packet.json").exists())
            self.assertTrue((ship_dir / "blind_key_sealed.json").exists())

            # 1. Re-running a NO-SHIP tie into the SAME out_dir MUST delete stale blind packets
            # AND fail even if --min-improvement 0 is passed
            rc_tie = eval_ship_gate.main(
                [
                    "--test-file", str(test_file),
                    "--rules", str(rules_file),
                    "--baseline-outputs", str(cand_file),
                    "--candidate-outputs", str(cand_file),
                    "--min-improvement", "0",
                    "--out-dir", str(ship_dir),
                ]
            )
            self.assertEqual(rc_tie, 2)
            self.assertFalse((ship_dir / "blind_review_packet.json").exists())
            self.assertFalse((ship_dir / "blind_key_sealed.json").exists())

            # 2. Corrupted baseline MUST return NO-SHIP (cannot fake a win against broken baseline)
            corrupt_base = tmp_dir / "corrupt_base.jsonl"
            corrupt_base.write_text("{bad json\n" * 6, encoding="utf-8")
            rc_corrupt_base = eval_ship_gate.main(
                [
                    "--test-file", str(test_file),
                    "--rules", str(rules_file),
                    "--baseline-outputs", str(corrupt_base),
                    "--candidate-outputs", str(cand_file),
                    "--out-dir", str(tmp_dir / "eval_corrupt_base"),
                ]
            )
            self.assertEqual(rc_corrupt_base, 2)
            cb_summary = json.loads(
                (tmp_dir / "eval_corrupt_base" / "ship_gate_summary.json").read_text(encoding="utf-8")
            )
            self.assertEqual(cb_summary["verdict"], "NO-SHIP")
            self.assertEqual(cb_summary["baseline"]["parse_errors"], 6)

            # 3. Missing baseline IDs MUST return NO-SHIP
            short_base = tmp_dir / "short_base.jsonl"
            short_base.write_text("\n".join(base_lines[:2]) + "\n", encoding="utf-8")
            rc_missing = eval_ship_gate.main(
                [
                    "--test-file", str(test_file),
                    "--rules", str(rules_file),
                    "--baseline-outputs", str(short_base),
                    "--candidate-outputs", str(cand_file),
                    "--out-dir", str(tmp_dir / "eval_missing"),
                ]
            )
            self.assertEqual(rc_missing, 2)

            # 4. Duplicate row IDs MUST return NO-SHIP
            dup_base = tmp_dir / "dup_base.jsonl"
            dup_base.write_text("\n".join(base_lines + [base_lines[0]]) + "\n", encoding="utf-8")
            rc_dup = eval_ship_gate.main(
                [
                    "--test-file", str(test_file),
                    "--rules", str(rules_file),
                    "--baseline-outputs", str(dup_base),
                    "--candidate-outputs", str(cand_file),
                    "--out-dir", str(tmp_dir / "eval_dup"),
                ]
            )
            self.assertEqual(rc_dup, 2)


class TestPackageHygieneAndZeroLeaks(unittest.TestCase):
    """Generic public-package hygiene checks (no personal paths, secret tokens, or network imports)."""

    # Built dynamically so generic path checks do not embed personal home directories in tests.
    FORBIDDEN_PATTERNS = [
        r"(?:" + "/Us" + r"ers|" + "/ho" + r"me)/(?!example\b)[A-Za-z0-9._-]+",
        "/priv" + r"ate/tmp(?:/|\b)",
        r"sk-[A-Za-z0-9]{16,}",
        r"ghp_[A-Za-z0-9]{16,}",
        r"gho_[A-Za-z0-9]{16,}",
        r"xox[baprs]-[A-Za-z0-9-]{10,}",
        r"AKIA[0-9A-Z]{16}",
        r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----",
    ]

    NETWORK_IMPORTS = re.compile(
        r"^\s*(?:import|from)\s+(?:urllib|http|requests|httpx|socket|aiohttp)\b",
        re.MULTILINE,
    )

    def test_zero_secrets_or_personal_paths(self) -> None:
        for path in sorted(SKILL_ROOT.rglob("*")):
            if not path.is_file() or "__pycache__" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            for pat in self.FORBIDDEN_PATTERNS:
                match = re.search(pat, text)
                self.assertIsNone(
                    match,
                    f"Forbidden pattern {pat!r} found in {path.relative_to(SKILL_ROOT)}",
                )

    def test_scripts_are_strictly_offline_stdlib_only(self) -> None:
        for script in sorted(SCRIPTS_DIR.glob("*.py")):
            text = script.read_text(encoding="utf-8")
            self.assertIsNone(
                self.NETWORK_IMPORTS.search(text),
                f"Network import found in offline script {script.name}",
            )

    def test_markdown_docs_have_valid_frontmatter_and_zero_em_dashes(self) -> None:
        skill_md = (SKILL_ROOT / "SKILL.md").read_text(encoding="utf-8")
        self.assertTrue(skill_md.startswith("---\nname: local-model-fine-tuning\ndescription:"))

        md_files = [SKILL_ROOT / "SKILL.md", SKILL_ROOT / "README.md"] + sorted(
            (SKILL_ROOT / "references").glob("*.md")
        )
        for md in md_files:
            text = md.read_text(encoding="utf-8")
            self.assertNotIn("—", text, f"Em-dash found in {md.relative_to(SKILL_ROOT)}")
            self.assertNotIn("–", text, f"En-dash found in {md.relative_to(SKILL_ROOT)}")


if __name__ == "__main__":
    raise SystemExit(unittest.main())
