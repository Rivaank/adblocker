"""Unit tests for tools/convert_easylist.py.

Run from the project folder:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""

import os
import sys
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(TESTS_DIR), "tools"))

from convert_easylist import (  # noqa: E402
    RuleCollector,
    SkipRule,
    build_network_rule,
    parse_cosmetic_rule,
)


class NetworkRuleTests(unittest.TestCase):
    def test_domain_anchor_becomes_request_domains(self):
        rule = build_network_rule("||ads.example.net^")
        self.assertEqual(rule["condition"]["requestDomains"], ["ads.example.net"])
        self.assertEqual(rule["action"], {"type": "block"})

    def test_default_types_exclude_main_frame(self):
        rule = build_network_rule("||ads.example.net^")
        self.assertNotIn("main_frame", rule["condition"]["resourceTypes"])

    def test_third_party_option_sets_domain_type(self):
        rule = build_network_rule("||ads.example.net^$third-party")
        self.assertEqual(rule["condition"]["domainType"], "thirdParty")

    def test_popup_option_limits_rule_to_main_frame(self):
        rule = build_network_rule("||popunder.example^$popup")
        self.assertEqual(rule["condition"]["resourceTypes"], ["main_frame"])

    def test_exception_uses_allow_action_with_higher_priority(self):
        exception = build_network_rule("@@||example.net/ok.js$script")
        block = build_network_rule("||example.net/ok.js")
        self.assertEqual(exception["action"]["type"], "allow")
        self.assertGreater(exception["priority"], block["priority"])

    def test_domain_option_records_initiator_domains(self):
        rule = build_network_rule("||cdn.example.net^$domain=site.example|~other.example")
        self.assertEqual(rule["condition"]["initiatorDomains"], ["site.example"])
        self.assertEqual(rule["condition"]["excludedInitiatorDomains"], ["other.example"])

    def test_regex_filter_is_skipped(self):
        with self.assertRaises(SkipRule):
            build_network_rule("/^https?:\\/\\/ad[0-9]+/")

    def test_unsupported_option_is_skipped(self):
        with self.assertRaises(SkipRule):
            build_network_rule("||example.net^$redirect=noop.js")

    def test_misplaced_anchor_is_skipped(self):
        with self.assertRaises(SkipRule):
            build_network_rule("/x||bad$script")

    def test_very_short_pattern_is_skipped(self):
        with self.assertRaises(SkipRule):
            build_network_rule("|a|")


class CosmeticRuleTests(unittest.TestCase):
    def test_domain_selector_lists_its_domains(self):
        domains, selector = parse_cosmetic_rule("example.org,example.net##.promo-box")
        self.assertEqual(domains, ["example.org", "example.net"])
        self.assertEqual(selector, ".promo-box")

    def test_generic_selector_has_no_domains(self):
        domains, selector = parse_cosmetic_rule("##.overlay-ad")
        self.assertEqual(domains, [])
        self.assertEqual(selector, ".overlay-ad")

    def test_negated_domain_selector_is_skipped(self):
        with self.assertRaises(SkipRule):
            parse_cosmetic_rule("~example.org##.x")

    def test_extended_selector_is_skipped(self):
        with self.assertRaises(SkipRule):
            parse_cosmetic_rule("example.org##div:has(> a)")

    def test_exception_selector_is_skipped(self):
        with self.assertRaises(SkipRule):
            parse_cosmetic_rule("example.org#@#.x")


class CollectorTests(unittest.TestCase):
    def test_duplicate_network_rule_is_kept_once(self):
        collector = RuleCollector()
        collector.add_line("||dup.example^")
        collector.add_line("||dup.example^")
        self.assertEqual(len(collector.blocks), 1)

    def test_skipped_line_is_counted_by_reason(self):
        collector = RuleCollector()
        collector.add_line("/x||bad$script")
        self.assertEqual(collector.stats["skipped: misplaced anchor"], 1)

    def test_duplicate_generic_selector_is_kept_once(self):
        collector = RuleCollector()
        collector.add_line("##.ad-x")
        collector.add_line("##.ad-x")
        self.assertEqual(len(collector.generic_selectors), 1)

    def test_budget_keeps_exceptions_before_blocks(self):
        collector = RuleCollector()
        for index in range(3):
            collector.add_line(f"||block{index}.example^")
        collector.add_line("@@||keep.example/x.js$script")
        rules = collector.budgeted_rules(2)
        self.assertEqual([rule["action"]["type"] for rule in rules], ["allow", "block"])

    def test_budget_reports_dropped_blocks(self):
        collector = RuleCollector()
        for index in range(3):
            collector.add_line(f"||block{index}.example^")
        collector.budgeted_rules(1)
        self.assertEqual(collector.stats["block rules dropped over budget"], 2)


if __name__ == "__main__":
    unittest.main()
