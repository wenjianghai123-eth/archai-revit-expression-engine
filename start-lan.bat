@echo off
chcp 65001 >nul
title 烛照AI（ArchAI）内网服务

cd /d "%~dp0"

echo ============================================================
echo   烛照AI（ArchAI Expression Engine）内网工作台启动中...
echo ============================================================
echo.

if not exist "dist\index.html" (
  echo [提示] 检测到尚未构建前端资源，正在执行 npm run build ...
  call npm run build
  if errorlevel 1 (
    echo [错误] 前端构建失败，请检查上方报错信息。
    pause
    exit /b 1
  )
)

echo [信息] 本机局域网访问地址（同局域网同事在浏览器直接打开）：
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /i "IPv4"') do (
  for /f "tokens=* delims= " %%b in ("%%a") do (
    echo   - 工作台入口： http://%%b:8787/app
    echo   - 管理员后台： http://%%b:8787/admin
  )
)
echo   - 本机直接访问： http://127.0.0.1:8787/app
echo.
echo [提示] 保持本窗口不要关闭即可持续提供内网服务；按 Ctrl+C 可停止。
echo ============================================================
echo.

call npm run start
pause
