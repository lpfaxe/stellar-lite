@echo off
rem Configure the following variables in your own local shell first.
rem SSH_HOST and SSH_USER must identify a server/account you control.
rem Remote forwards remain loopback-only; configure server-side access separately.
setlocal
if not defined SSH_HOST goto usage
if not defined SSH_USER goto usage
if not defined SSH_KEY goto usage
if not defined SSH_PORT set "SSH_PORT=22"
if not defined STELLAR_TUNNEL_LOCAL_PORT_1 set "STELLAR_TUNNEL_LOCAL_PORT_1=3002"
if not defined STELLAR_TUNNEL_LOCAL_PORT_2 set "STELLAR_TUNNEL_LOCAL_PORT_2=3003"
if not defined STELLAR_TUNNEL_REMOTE_PORT_1 set "STELLAR_TUNNEL_REMOTE_PORT_1=3002"
if not defined STELLAR_TUNNEL_REMOTE_PORT_2 set "STELLAR_TUNNEL_REMOTE_PORT_2=3003"
if not exist "%SSH_KEY%" goto usage
:loop
ssh -N -T -p "%SSH_PORT%" -i "%SSH_KEY%" -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes -R "127.0.0.1:%STELLAR_TUNNEL_REMOTE_PORT_1%:127.0.0.1:%STELLAR_TUNNEL_LOCAL_PORT_1%" -R "127.0.0.1:%STELLAR_TUNNEL_REMOTE_PORT_2%:127.0.0.1:%STELLAR_TUNNEL_LOCAL_PORT_2%" "%SSH_USER%@%SSH_HOST%"
echo [tunnel] disconnected; retrying in 10 seconds
timeout /t 10 /nobreak >nul
goto loop
:usage
echo Set SSH_HOST, SSH_USER and SSH_KEY to your own server, user and private key path.
echo Verify the host key independently and add it to known_hosts before running.
exit /b 2