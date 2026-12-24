@echo off
REM One click: PrizePicks board (all leagues) -> odds -> team + player stats.
cd /d "%~dp0"
call npm run refresh:all -- %*
pause
