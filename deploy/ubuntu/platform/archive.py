"""Mirror only selected workbench records into PostgreSQL from the daily profile snapshot."""
import json
from pathlib import Path
import re
import sys
import tarfile

import psycopg2

allowed = re.compile(r"profile/(projects/[0-9a-f]{64}\.json|history/[0-9a-f]{64}/[0-9]{13}-[0-9a-f-]{36}\.json|sessions/[^/]+/[^/]+\.jsonl)")
db = psycopg2.connect(host="127.0.0.1", dbname="personal_agent", user="personal_agent",
                      password=Path("/etc/personal-agent/postgres.password").read_text().strip())
with db, db.cursor() as cur, tarfile.open(sys.argv[1], "r|gz") as archive:
    cur.execute("""CREATE TABLE IF NOT EXISTS workbench_archive (
        path text PRIMARY KEY, content jsonb NOT NULL, synced timestamptz DEFAULT now())""")
    seen = []
    for member in archive:
        if not member.isfile() or not allowed.fullmatch(member.name):
            continue
        seen.append(member.name)
        if member.size > 16*1024*1024:
            continue
        try:
            raw = archive.extractfile(member).read().decode()
            content = [json.loads(line) for line in raw.splitlines() if line.strip()] if member.name.endswith(".jsonl") else json.loads(raw)
        except (ValueError, RecursionError):
            continue
        cur.execute("""INSERT INTO workbench_archive(path,content) VALUES (%s,%s)
            ON CONFLICT(path) DO UPDATE SET content=excluded.content,synced=now()
            WHERE workbench_archive.content IS DISTINCT FROM excluded.content""",
                    (member.name, json.dumps(content)))
    cur.execute("DELETE FROM workbench_archive WHERE NOT(path=ANY(%s::text[]))", (seen,))
    print("Profile records scanned:",len(seen))
db.close()
