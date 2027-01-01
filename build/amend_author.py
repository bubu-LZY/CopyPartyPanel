#!/usr/bin/env python3
"""Rewrite the tip commit of main with the bubu-LZY noreply identity and move tag v2.0.0 to it."""
import json, subprocess, sys

REPO = "bubu-LZY/CopyPartyPanel"


def gh(*args):
    p = subprocess.run(["gh", "api", *args], capture_output=True, text=True, encoding="utf-8")
    if p.returncode != 0:
        raise SystemExit(p.stderr.strip())
    return p.stdout.strip()


def main():
    msg = sys.argv[1]
    tree = gh(f"repos/{REPO}/commits/main", "--jq", ".commit.tree.sha")
    parent = gh(f"repos/{REPO}/commits/main", "--jq", ".parents[0].sha")
    payload = {
        "message": msg,
        "tree": tree,
        "parents": [parent],
        "author": {"name": "bubu-LZY", "email": "bubu-LZY@users.noreply.github.com"},
        "committer": {"name": "bubu-LZY", "email": "bubu-LZY@users.noreply.github.com"},
    }
    import tempfile, os
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as f:
        json.dump(payload, f)
        path = f.name
    sha = gh("-X", "POST", f"repos/{REPO}/git/commits", "--input", path, "--jq", ".sha")
    gh("-X", "PATCH", f"repos/{REPO}/git/refs/heads/main", "-f", f"sha={sha}", "-F", "force=true")
    gh("-X", "PATCH", f"repos/{REPO}/git/refs/tags/v2.0.0", "-f", f"sha={sha}", "-F", "force=true")
    print("main ->", sha, "author ->", gh(f"repos/{REPO}/commits/main", "--jq", '.commit.author.name + " <" + .commit.author.email + ">"'))


if __name__ == "__main__":
    main()
