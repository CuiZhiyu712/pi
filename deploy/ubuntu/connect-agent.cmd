@echo off
setlocal
title Personal Agent - SSH
echo Keep this window open. After connecting, visit http://127.0.0.1:4317/
echo Press Ctrl+C to disconnect.
ssh.exe -N -i "%USERPROFILE%\.ssh\agent_server" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:4317:127.0.0.1:4317 ubuntu@49.234.14.236
if errorlevel 1 pause
