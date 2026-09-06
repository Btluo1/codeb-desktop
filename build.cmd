@echo off
cd /d "%~dp0"
node "node_modules\electron-builder\cli.js" --win > "build.log" 2>&1
echo BUILD_DONE exitcode=%errorlevel% >> "build.log"
