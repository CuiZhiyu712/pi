"""Local MCP stdio server exposing only the Shanghai clock."""
import json
import sys
from datetime import datetime
from zoneinfo import ZoneInfo

VERSION="2025-06-18"
TOOL=dict(name="clock",description="读取北京时间",inputSchema={"type":"object","properties":{},"additionalProperties":False})


def serve():
    ready=False
    for line in sys.stdin:
        req=json.loads(line)
        method=req.get("method")
        if method=="initialize":
            result=dict(protocolVersion=VERSION,capabilities={"tools":{}},serverInfo=dict(name="local-clock",version="1"))
        elif method=="notifications/initialized":
            ready=True
            continue
        elif ready and method=="tools/list":
            result=dict(tools=[TOOL])
        elif ready and method=="tools/call" and req["params"]==dict(name="clock",arguments={}):
            result=dict(content=[dict(type="text",text=datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"))])
        else:
            print(json.dumps(dict(jsonrpc="2.0",id=req.get("id"),error=dict(code=-32601,message="Unsupported request"))),flush=True)
            continue
        print(json.dumps(dict(jsonrpc="2.0",id=req["id"],result=result)),flush=True)


if __name__=="__main__":
    serve()
