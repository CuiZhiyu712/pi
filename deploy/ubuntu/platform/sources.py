"""Import named, operator-configured read-only database views. No client SQL or connection strings."""
import json
import os
import re
from contextlib import closing
from pathlib import Path
import psycopg2
import pymysql
from flask import abort, g


def sources(sid):
    path = Path(os.environ["CREDENTIALS_DIRECTORY"]) / "sources"
    if not path.is_file():
        return {}
    entries = json.loads(path.read_text())
    return {name: conf for name, conf in entries.items()
            if conf["owner"] == g.user and conf["space"] == sid}


def read_view(sid, name):
    config = sources(sid).get(name)
    if not config:
        abort(404)
    view = config["view"]
    if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*(\.[A-Za-z_][A-Za-z_0-9]*)?", view):
        abort(400, "请检查管理员预设的视图名称。")
    params = config["connection"]
    try:
        if config["driver"] == "postgresql":
            connection = psycopg2.connect(**params, connect_timeout=4,
                                          options="-c default_transaction_read_only=on -c statement_timeout=5000")
        elif config["driver"] == "mysql":
            connection = pymysql.connect(**params, connect_timeout=4, read_timeout=6,
                                         local_infile=False, cursorclass=pymysql.cursors.SSCursor)
        else:
            abort(400, "不支持的数据源。")
        with closing(connection), connection.cursor() as cur:
            if config["driver"] == "mysql":
                cur.execute("START TRANSACTION READ ONLY")
            cur.execute("SELECT * FROM " + view + " LIMIT 2001")
            fields = [col[0] for col in cur.description]
            if len(fields) > 40 or any(len(field)>60 for field in fields):
                abort(400, "视图最多 40 列，列名最多 60 字。")
            rows = []
            size = 0
            for row in cur:
                if any(isinstance(v,(bytes,bytearray,memoryview,list,dict)) or len(str(v))>4000 for v in row):
                    abort(400, "视图包含二进制、嵌套结构或过长字段。")
                entry = json.dumps(row, default=str, ensure_ascii=False, allow_nan=False)
                size += len(entry.encode())
                if size > 4194304 or len(rows) >= 2000:
                    abort(400, "视图超过 4 MB 或 2000 行，请缩小范围。")
                rows.append(json.loads(entry))
            if not rows:
                abort(400, "视图没有数据。")
            return fields, rows
    except (psycopg2.Error, pymysql.MySQLError, ValueError, TypeError):
        abort(400, "读取失败，请检查数据源、只读权限和字段格式。")
