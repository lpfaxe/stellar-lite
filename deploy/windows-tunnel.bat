@echo off
rem 家里的反向隧道：把本机 SnowLuma 3002/3003 穿到云上 127.0.0.1
rem 先在家机生成密钥：ssh-keygen -t ed25519 -f %USERPROFILE%\.ssh\stellar_ecs
rem 把 stellar_ecs.pub 贴到服务器 ~/.ssh/authorized_keys
setlocal
set SSH_USER=root
set SSH_HOST=<YOUR_SERVER_IP>
set SSH_PORT=22
set SSH_KEY=%USERPROFILE%\.ssh\stellar_ecs

:loop
ssh -N -T -p %SSH_PORT% -i "%SSH_KEY%" -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new -R 3002:127.0.0.1:3002 -R 3003:127.0.0.1:3003 %SSH_USER%@%SSH_HOST%
echo [tunnel] 连接断开，10 秒后重试
timeout /t 10 /nobreak >nul
goto loop
