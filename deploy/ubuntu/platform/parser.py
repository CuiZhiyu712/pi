"""Extract bounded text without access to the web process credentials."""
import io
import csv
import json
import math
import subprocess
import sys
import zipfile
from defusedxml import ElementTree

kind = sys.stdin.buffer.readline(10).strip()
data = sys.stdin.buffer.read(4194305)
if len(data) > 4194304:
    sys.exit(1)
def unique(pairs):
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError("字段名不能重复")
    return record


def read_table():
    if kind == b"xlsx":
        from openpyxl import load_workbook
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(x.file_size for x in archive.infolist()) > 24*1024*1024:
                raise ValueError("工作簿解压后超过 24 MB")
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
        sheet = book.worksheets[0]
        sheet.reset_dimensions()
        for row in sheet.iter_rows():
            if any(cell.data_type == "f" for cell in row):
                raise ValueError("请将公式转换成值后上传")
            yield [cell.value for cell in row]
        book.close()
    elif kind == b"csv":
        yield from csv.reader(io.StringIO(data.decode("utf-8-sig"), newline=""), strict=True)
    else:
        rows = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique)
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            raise ValueError("JSON 应为非空对象数组")
        header = list(rows[0])
        yield header
        for row in rows:
            if not isinstance(row, dict) or row.keys() != rows[0].keys():
                raise ValueError("JSON 各行字段必须一致")
            yield [row[key] for key in header]


def table():
    source = read_table()
    header = [str(key).strip() if key is not None else "" for key in next(source, [])]
    if not 1 <= len(header) <= 40 or len(set(header)) != len(header) or not all(0 < len(k) <= 60 for k in header):
        raise ValueError("需要 1 至 40 个不为空且不重复的列名，每个最多 60 字")
    result = []
    for number, row in enumerate(source, 2):
        if not row or all(cell is None or cell == "" for cell in row):
            continue
        # Sparse worksheets omit trailing empty cells in read-only mode.
        if kind == b"xlsx" and len(row) < len(header):
            row.extend([None] * (len(header) - len(row)))
        if len(row) != len(header):
            raise ValueError(f"第 {number} 行与表头列数不同")
        if any(isinstance(cell, (list,dict)) or (isinstance(cell,float) and not math.isfinite(cell))
               or len(str(cell)) > 4000 for cell in row):
            raise ValueError(f"第 {number} 行含嵌套对象、非有限数字或超过 4000 字的单元格")
        result.append(row)
        if len(result) > 2000:
            raise ValueError("最多导入 2000 行")
    if not result:
        raise ValueError("表格没有有效数据行")
    return dict(fields=header, records=result)


if kind in (b"csv", b"json", b"xlsx"):
    try:
        payload = json.dumps(table(), default=str, ensure_ascii=False).encode()
        if len(payload) > 4194304 or b"\\u0000" in payload:
            raise ValueError("解析结果超过 4 MB 或含空字符")
    except (UnicodeError, csv.Error, json.JSONDecodeError):
        payload = json.dumps({"error":"请检查 UTF-8 编码与文件格式"}).encode()
    except ValueError as exc:
        payload = json.dumps({"error":str(exc)[:160]}).encode()
    sys.stdout.buffer.write(payload)
    sys.exit(0)
elif kind == b"pdf":
    result = subprocess.run(["pdftotext", "-f", "1", "-l", "60", "-", "-"],
                            input=data, capture_output=True, timeout=8, check=True)
    text = result.stdout.decode()
elif kind == b"docx":
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        with archive.open("word/document.xml") as source:
            xml = source.read(8192001)
        if len(xml) > 8192000:
            sys.exit(1)
        root = ElementTree.fromstring(xml)
        text = "\n".join("".join(node.text or "" for node in para.iterfind(".//{*}t"))
                         for para in root.iterfind(".//{*}p"))
else:
    sys.exit(1)
sys.stdout.buffer.write(text[:60000].replace("\0", "").encode())
