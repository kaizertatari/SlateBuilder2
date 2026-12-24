@echo off
REM One click: PrizePicks board for every league (NBA, NFL, EPL) only.
cd /d "%~dp0"
call npm run refresh:all -- --board-only %*
pause
