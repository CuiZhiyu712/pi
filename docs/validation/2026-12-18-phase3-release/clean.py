"""Build an isolated copy of the current checkout using cached dependencies and the hydrated Pi catalog."""
from pathlib import Path
import shutil
import subprocess
import tempfile

root = Path.cwd()
npm = shutil.which("npm")
if not npm or not (root / "packages/personal-web/package.json").is_file():
    raise SystemExit("Run from the repository root with npm on PATH")

with tempfile.TemporaryDirectory(prefix="agent-release-") as folder:
    target = Path(folder)
    print(target, flush=True)
    files = set(subprocess.check_output(["git", "ls-files", "-z"]).decode().split("\0"))
    for relative in ["packages/personal-web", "packages/personal-agent"]:
        for name in ["package.json", "tsconfig.build.json", "build.mjs"]:
            files.add(relative + "/" + name)
        for directory in ["src", "public", "test"]:
            files.update(str(p.relative_to(root)) for p in (root / relative / directory).rglob("*"))
    for p in (root / "packages/ai/src/providers/data").rglob("*"):
        files.add(str(p.relative_to(root)))
    files.add("upstream.lock.json")
    for file in sorted(files):
        source = root / file
        if source.is_file() and not source.is_symlink():
            dest = target / file
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)
    subprocess.run([npm, "ci", "--ignore-scripts", "--offline", "--no-fund", "--no-audit"], cwd=target, check=True)
    subprocess.run([npm, "run", "build:offline"], cwd=target, check=True)
    subprocess.run([npm, "run", "build", "--workspace", "personal-web"], cwd=target, check=True)
    subprocess.run(["node", "--test", "test/doctor.test.ts", "test/profile-backup.test.ts",
                    "test/profile-transfer.test.ts"], cwd=target / "packages/personal-web", check=True)
    for suite in ["phase3-history", "phase3-resources"]:
        path = root / "docs/validation" / ("2026-12-18-" + suite) / "browser.py"
        subprocess.run(["python", str(path)], cwd=target, check=True)
    print("PASS")
