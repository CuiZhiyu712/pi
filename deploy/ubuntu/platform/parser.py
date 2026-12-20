"""Extract bounded text without access to the web process credentials."""
import io
import subprocess
import sys
import zipfile
from defusedxml import ElementTree

kind = sys.stdin.buffer.readline(10).strip()
data = sys.stdin.buffer.read(4194305)
if len(data) > 4194304:
    sys.exit(1)
if kind == b"pdf":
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
