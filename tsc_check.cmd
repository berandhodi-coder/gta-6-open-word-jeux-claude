@echo off
cd /d "%~dp1"
npx tsc --noEmit
echo EXIT_CODE=%errorlevel%