#!/usr/bin/env python3
"""Push the current working tree to GitHub via the Git Data API (works when git over 443 is blocked)."""
import base64, json, os, subprocess, sys

REPO = "bubu-LZY/CopyPartyPanel"
BRANCH = "main"
ROOT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else ".")
MESSAGE = sys.argv[2] if len(sys.argv) > 2 else "v2.0.0: Electron 重写"
EXCLUDE_DIRS = {".git", "node_modules", "vendor/rclone", "vendor/winfsp", "build/app", "dist"}
KEEP_DIRS = {"docs"}


def gh(method, path, payload=None):
    cmd = ["gh", "api", "-X", method, path]
    data = None
    if payload is not None:
        data = json.dumps(payload)
        cmd += ["--input", "-"]
    p = subprocess.run(cmd, input=data, capture_output=True, text=True, encoding="utf-8")
    if p.returncode != 0:
        raise RuntimeError(f"{method} {path} failed: {p.stderr.strip()}")
    return json.loads(p.stdout) if p.stdout.strip() else {}


def walk_files():
    out = []
    for dp, dn, fn in os.walk(ROOT):
        rel = os.path.relpath(dp, ROOT).replace("\\", "/")
        if rel == ".":
            rel = ""
        dn[:] = [d for d in dn if d not in ("node_modules", "__pycache__") and f"{rel}/{d}".lstrip("/") not in EXCLUDE_DIRS]
        if any(rel == k or rel.startswith(k + "/") for k in KEEP_DIRS):
            dn[:] = []
            continue
        for f in fn:
            path = (rel + "/" + f).lstrip("/")
            if path.startswith(("vendor/rclone/", "vendor/winfsp/", "build/app/", "dist/")):
                continue
            if f.endswith((".log", ".exe", ".msi", ".zip")):
                continue
            out.append(path)
    return sorted(out)


def main():
    ref = gh("GET", f"repos/{REPO}/git/ref/heads/{BRANCH}")
    base_sha = ref["object"]["sha"]
    base_commit = gh("GET", f"repos/{REPO}/git/commits/{base_sha}")
    base_tree = base_commit["tree"]["sha"]
    print("base", base_sha[:8])

    existing = set()
    tree = gh("GET", f"repos/{REPO}/git/trees/{base_tree}?recursive=1")
    for e in tree.get("tree", []):
        existing.add(e["path"])

    files = walk_files()
    print("files to upload:", len(files))
    entries = []
    for i, path in enumerate(files):
        full = os.path.join(ROOT, path)
        with open(full, "rb") as fh:
            content = base64.b64encode(fh.read()).decode()
        blob = gh("POST", f"repos/{REPO}/git/blobs", {"content": content, "encoding": "base64"})
        entries.append({"path": path, "mode": "100755" if path.endswith(".exe") else "100644", "type": "blob", "sha": blob["sha"]})
        if (i + 1) % 10 == 0:
            print(" uploaded", i + 1)

    # delete everything that existed before and is not in the new tree (except docs/)
    keep = set(files)
    deleted = [p for p in existing if p not in keep and not p.startswith("docs/") and p != "docs"]
    print("files to delete:", len(deleted))
    for path in deleted:
        entries.append({"path": path, "mode": "100644", "type": "blob", "sha": None})

    new_tree = gh("POST", f"repos/{REPO}/git/trees", {"base_tree": base_tree, "tree": entries})
    author = {"name": "bubu-LZY", "email": "bubu-LZY@users.noreply.github.com"}
    commit = gh("POST", f"repos/{REPO}/git/commits", {"message": MESSAGE, "tree": new_tree["sha"], "parents": [base_sha], "author": author, "committer": author})
    gh("PATCH", f"repos/{REPO}/git/refs/heads/{BRANCH}", {"sha": commit["sha"]})
    print("pushed commit", commit["sha"])


if __name__ == "__main__":
    main()
