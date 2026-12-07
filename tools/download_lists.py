#!/usr/bin/env python3
"""Convenience script to download the latest EasyList and EasyPrivacy,
and compile them into Shield Block's declarativeNetRequest rules.

Usage:
    python tools/download_lists.py
"""

import os
import subprocess
import sys
import urllib.request

TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
EXTENSION_DIR = os.path.dirname(TOOLS_DIR)

EASYLIST_URL = "https://easylist.to/easylist/easylist.txt"
EASYPRIVACY_URL = "https://easylist.to/easylist/easyprivacy.txt"


def download_file(url, target_path):
    print(f"Downloading {url} ...")
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ShieldBlock/1.1"},
    )
    with urllib.request.urlopen(req) as resp, open(target_path, "wb") as out:
        out.write(resp.read())
    print(f"Saved {target_path} ({os.path.getsize(target_path):,} bytes)")


def main():
    easylist_path = os.path.join(EXTENSION_DIR, "easylist.txt")
    easyprivacy_path = os.path.join(EXTENSION_DIR, "easyprivacy.txt")

    try:
        download_file(EASYLIST_URL, easylist_path)
        download_file(EASYPRIVACY_URL, easyprivacy_path)
    except Exception as e:
        print(f"Error downloading list: {e}")
        return 1

    converter_script = os.path.join(TOOLS_DIR, "convert_easylist.py")
    print("\nRunning rule converter...")
    subprocess.run(
        [sys.executable, converter_script, easylist_path, easyprivacy_path],
        check=True,
    )
    print("\nRule compilation complete! Reload Shield Block at chrome://extensions.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
