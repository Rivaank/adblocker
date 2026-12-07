#!/usr/bin/env python3
"""Convert EasyList-style filter lists into Shield Block's rule files.

Usage:
    python3 tools/convert_easylist.py [easylist.txt easyprivacy.txt ...]
        [--out DIR] [--max-rules N]

tools/extra-rules.txt is always read first, so Shield Block's own blocklist is kept even
when the public lists go over the rule budget. Output goes into DIR (default: the
extension folder above tools/):

    rules/easylist.json      declarativeNetRequest static ruleset (blocking and exceptions)
    cosmetic-generic.css     element-hiding rules that apply on every site
    cosmetic/site.json       {"domain": ["selector", ...]} for site-specific hiding

Syntax Chrome cannot express is skipped: regex filters, redirect/csp/removeparam options,
and extended selectors such as :has() or :-abp-*. The report lists what was skipped and why.

Chrome allows 30,000 enabled static rules per extension, so the budget defaults to 29,700.
"""

import argparse
import json
import os
import re
import sys
import tempfile
from collections import Counter, OrderedDict
from dataclasses import dataclass, field

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
EXTENSION_DIR = os.path.dirname(TOOLS_DIR)
EXTRA_RULES_PATH = os.path.join(TOOLS_DIR, "extra-rules.txt")

RULESET_RELPATH = os.path.join("rules", "easylist.json")
GENERIC_CSS_RELPATH = "cosmetic-generic.css"
SITE_MAP_RELPATH = os.path.join("cosmetic", "site.json")

DEFAULT_MAX_RULES = 29700
EXCEPTION_PRIORITY = 2
BLOCK_PRIORITY = 1
MAX_URL_FILTER_LENGTH = 500
MAX_SELECTOR_LENGTH = 300
MIN_URL_FILTER_CORE_LENGTH = 3

# Resource types a rule applies to when its filter names none. Matches ABP: not main_frame.
ALL_RESOURCE_TYPES = frozenset({
    "script", "image", "stylesheet", "font", "object", "xmlhttprequest",
    "ping", "media", "websocket", "other", "sub_frame",
})

# Filter option name -> declarativeNetRequest resource type.
TYPE_OPTIONS = {
    "script": "script",
    "image": "image",
    "stylesheet": "stylesheet",
    "css": "stylesheet",
    "font": "font",
    "object": "object",
    "object-subrequest": "object",
    "xmlhttprequest": "xmlhttprequest",
    "xhr": "xmlhttprequest",
    "ping": "ping",
    "beacon": "ping",
    "media": "media",
    "websocket": "websocket",
    "subdocument": "sub_frame",
    "popup": "main_frame",
    "document": "main_frame",
    "other": "other",
}

PAGE_OPTIONS = frozenset({"document", "all"})  # exceptions with these allow whole pages
IGNORED_OPTIONS = frozenset({"important", "match-case", "~match-case", "collapse", "~collapse"})
PSEUDO_CLASSES_SUPPORTED = frozenset({
    "not", "is", "nth-child", "nth-of-type", "first-child", "last-child",
    "first-of-type", "last-of-type", "empty",
})

OPTION_TEXT_RE = re.compile(r"^[\w~,=|.\-]+$")
COSMETIC_RE = re.compile(r"^([^#]*)#(@?)([$?%]?)#(.+)$")
PSEUDO_CLASS_RE = re.compile(r":([a-zA-Z-]+)")
# 253 is the longest hostname and 63 the longest label; the TLD must be letters.
DOMAIN_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,63}$")
HOST_ANCHOR_RE = re.compile(r"^\|\|([a-zA-Z0-9.-]+)\^?$")
SAFE_URL_FILTER_RE = re.compile(r"^[\x21-\x7e]+$")  # printable ASCII, no spaces


class SkipRule(Exception):
    """Raised for filter syntax this converter does not support."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


@dataclass
class FilterOptions:
    include_types: set = field(default_factory=set)
    exclude_types: set = field(default_factory=set)
    domain_type: str = None
    initiator_include: list = field(default_factory=list)
    initiator_exclude: list = field(default_factory=list)
    page_exception: bool = False
    unsupported: list = field(default_factory=list)


def split_options(text):
    """Split 'pattern$options' at the last '$' when the tail looks like options."""
    if "$" in text:
        head, _, tail = text.rpartition("$")
        if tail and OPTION_TEXT_RE.match(tail):
            return head, tail
    return text, ""


def parse_options(text, is_exception):
    options = FilterOptions()
    for raw in text.split(","):
        option = raw.strip().lower()
        if option and option not in IGNORED_OPTIONS:
            _apply_option(option, options, is_exception)
    return options


def _apply_option(option, options, is_exception):
    if option.startswith("domain="):
        _apply_domain_option(option[len("domain="):], options)
        return
    negated = option.startswith("~")
    name = option[1:] if negated else option
    if name in ("third-party", "3p"):
        options.domain_type = "firstParty" if negated else "thirdParty"
    elif name in ("first-party", "1p"):
        options.domain_type = "thirdParty" if negated else "firstParty"
    elif name in PAGE_OPTIONS and is_exception and not negated:
        options.page_exception = True
    elif name in TYPE_OPTIONS:
        (options.exclude_types if negated else options.include_types).add(TYPE_OPTIONS[name])
    else:
        options.unsupported.append(name)


def _apply_domain_option(value, options):
    for entry in value.split("|"):
        negated = entry.startswith("~")
        domain = entry[1:] if negated else entry
        if not DOMAIN_RE.match(domain):
            options.unsupported.append("domain")
            return
        target = options.initiator_exclude if negated else options.initiator_include
        target.append(domain)


def pattern_condition(pattern):
    anchor = HOST_ANCHOR_RE.match(pattern)
    if anchor and DOMAIN_RE.match(anchor.group(1).lower()):
        return {"requestDomains": [anchor.group(1).lower()]}
    validate_url_filter(pattern)
    return {"urlFilter": pattern}


def validate_url_filter(pattern):
    if not SAFE_URL_FILTER_RE.match(pattern) or '"' in pattern or "\\" in pattern:
        raise SkipRule("unsupported characters")
    if len(pattern) > MAX_URL_FILTER_LENGTH:
        raise SkipRule("pattern too long")
    core = _strip_anchor(pattern)
    if "||" in core or "|" in core[:-1]:
        raise SkipRule("misplaced anchor")
    if len(core.strip("*^|")) < MIN_URL_FILTER_CORE_LENGTH:
        raise SkipRule("pattern too short")


def _strip_anchor(pattern):
    if pattern.startswith("||"):
        return pattern[2:]
    if pattern.startswith("|"):
        return pattern[1:]
    return pattern


def resource_types_for(options):
    allowed = set(options.include_types) if options.include_types else set(ALL_RESOURCE_TYPES)
    types = allowed - options.exclude_types
    if not types:
        raise SkipRule("no resource types left")
    return sorted(types)


def is_regex_filter(pattern):
    return len(pattern) > 2 and pattern.startswith("/") and pattern.endswith("/")


def build_network_rule(line):
    """Return a declarativeNetRequest rule without an id, or raise SkipRule."""
    is_exception = line.startswith("@@")
    text, option_text = split_options(line[2:] if is_exception else line)
    pattern = text.strip()
    if is_regex_filter(pattern):
        raise SkipRule("regex filter")

    options = parse_options(option_text, is_exception)
    if options.unsupported:
        raise SkipRule("unsupported option")

    condition = pattern_condition(pattern)
    if is_exception and options.page_exception:
        condition["resourceTypes"] = ["main_frame", "sub_frame"]
        action_type = "allowAllRequests"
    else:
        condition["resourceTypes"] = resource_types_for(options)
        action_type = "allow" if is_exception else "block"

    if options.domain_type:
        condition["domainType"] = options.domain_type
    if options.initiator_include:
        condition["initiatorDomains"] = sorted(set(options.initiator_include))
    if options.initiator_exclude:
        condition["excludedInitiatorDomains"] = sorted(set(options.initiator_exclude))

    return {
        "priority": EXCEPTION_PRIORITY if is_exception else BLOCK_PRIORITY,
        "action": {"type": action_type},
        "condition": condition,
    }


def parse_cosmetic_rule(line):
    """Return (domains, selector). Generic rules have no domains. Raises SkipRule."""
    domains_text, is_exception, extended, selector = COSMETIC_RE.match(line).groups()
    if is_exception or extended:
        raise SkipRule("cosmetic exception or extended syntax")

    selector = selector.strip()
    if not selector or len(selector) > MAX_SELECTOR_LENGTH or "{" in selector or "}" in selector:
        raise SkipRule("selector invalid")
    if any(name not in PSEUDO_CLASSES_SUPPORTED for name in PSEUDO_CLASS_RE.findall(selector)):
        raise SkipRule("extended pseudo-class")

    domains = [d.strip().lower() for d in domains_text.split(",") if d.strip()]
    if any(domain.startswith("~") for domain in domains):
        raise SkipRule("negated domain")
    if any(not DOMAIN_RE.match(domain) for domain in domains):
        raise SkipRule("invalid domain")
    return domains, selector


class RuleCollector:
    """Accumulates converted rules and cosmetic selectors from filter lines."""

    def __init__(self):
        self.blocks = []
        self.allows = []
        self.generic_selectors = OrderedDict()
        self.site_selectors = {}
        self.stats = Counter()
        self._seen_rules = set()

    def read_file(self, path):
        with open(path, encoding="utf-8", errors="replace") as handle:
            for raw in handle:
                self.add_line(raw.strip())

    def add_line(self, line):
        if not line or line[0] in "![":
            self.stats["comment or header"] += 1
            return
        try:
            if COSMETIC_RE.match(line):
                self._add_cosmetic(line)
            else:
                self._add_network(line)
        except SkipRule as skip:
            self.stats[f"skipped: {skip.reason}"] += 1

    def _add_network(self, line):
        rule = build_network_rule(line)
        key = json.dumps(rule, sort_keys=True)
        if key in self._seen_rules:
            self.stats["duplicate network rule"] += 1
            return
        self._seen_rules.add(key)
        target = self.blocks if rule["action"]["type"] == "block" else self.allows
        target.append(rule)
        self.stats["network kept"] += 1

    def _add_cosmetic(self, line):
        domains, selector = parse_cosmetic_rule(line)
        if domains:
            for domain in domains:
                self.site_selectors.setdefault(domain, OrderedDict())[selector] = True
        else:
            self.generic_selectors[selector] = True
        self.stats["cosmetic kept"] += 1

    def budgeted_rules(self, budget):
        """Exceptions come first, then blocks, cut to the budget. Returns numbered rules."""
        allows = self.allows[:budget]
        room = budget - len(allows)
        blocks = self.blocks[:room]
        if len(allows) < len(self.allows):
            self.stats["exceptions dropped over budget"] = len(self.allows) - len(allows)
        if len(blocks) < len(self.blocks):
            self.stats["block rules dropped over budget"] = len(self.blocks) - len(blocks)
        return [{"id": i, **rule} for i, rule in enumerate(allows + blocks, start=1)]


def write_text_atomic(path, text):
    """Write through a temp file so an interrupted run never leaves a truncated file."""
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(dir=directory, prefix=".write-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(temp_path, 0o644)
        os.replace(temp_path, path)
    except BaseException:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise


def write_outputs(out_dir, collector, rules):
    write_text_atomic(
        os.path.join(out_dir, RULESET_RELPATH),
        json.dumps(rules, separators=(",", ":")),
    )
    generic_css = "".join(
        f"html:not([data-sb-off]) {selector}{{display:none!important}}\n"
        for selector in collector.generic_selectors
    )
    write_text_atomic(os.path.join(out_dir, GENERIC_CSS_RELPATH), generic_css)
    site_map = {domain: list(selectors) for domain, selectors in collector.site_selectors.items()}
    write_text_atomic(
        os.path.join(out_dir, SITE_MAP_RELPATH),
        json.dumps(site_map, separators=(",", ":")),
    )


def positive_int(text):
    value = int(text)
    if value <= 0:
        raise argparse.ArgumentTypeError("must be a positive whole number")
    return value


def parse_args():
    parser = argparse.ArgumentParser(description="Convert EasyList filter lists for Shield Block.")
    parser.add_argument("lists", nargs="*", help="filter list files, e.g. easylist.txt easyprivacy.txt")
    parser.add_argument("--out", default=EXTENSION_DIR, help="extension folder to write into")
    parser.add_argument("--max-rules", type=positive_int, default=DEFAULT_MAX_RULES)
    return parser.parse_args()


def main():
    args = parse_args()
    for path in args.lists:
        if not os.path.isfile(path):
            sys.exit(f"error: filter list not found: {path}")

    collector = RuleCollector()
    for path in [EXTRA_RULES_PATH, *args.lists]:
        collector.read_file(path)

    rules = collector.budgeted_rules(args.max_rules)
    write_outputs(args.out, collector, rules)

    site_selector_count = sum(len(s) for s in collector.site_selectors.values())
    print(f"Wrote {len(rules)} network rules, {len(collector.generic_selectors)} generic and "
          f"{site_selector_count} site-specific selectors ({len(collector.site_selectors)} "
          f"domains) to {args.out}")
    for key in sorted(collector.stats):
        print(f"  {key}: {collector.stats[key]}")


if __name__ == "__main__":
    main()
