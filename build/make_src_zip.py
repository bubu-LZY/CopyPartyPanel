import os, sys, zipfile
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out = os.path.join(root, "dist", "CopyPartyPanel-2.0.0-src.zip")
top = "CopyPartyPanel-2.0.0-src"
include = ["src", "test", "build/package.js", "build/make_src_zip.py", "installer"]
files = [".gitignore", "LICENSE", "README.md", "package.json", "package-lock.json"]
for d in include:
    p = os.path.join(root, d)
    if os.path.isfile(p):
        files.append(d)
    else:
        for dp, dn, fn in os.walk(p):
            dn[:] = [x for x in dn if x not in ("node_modules", "__pycache__", "vendor")]
            for f in fn:
                if f.endswith((".log", ".pyc")):
                    continue
                files.append(os.path.relpath(os.path.join(dp, f), root).replace("\\", "/"))
os.makedirs(os.path.dirname(out), exist_ok=True)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for rel in sorted(set(files)):
        z.write(os.path.join(root, rel), top + "/" + rel)
    print(len(set(files)), "files ->", out, round(os.path.getsize(out)/1024, 1), "KB")
