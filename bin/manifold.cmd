@echo off
rem Manifold launcher (Windows). NOT TESTED ON WINDOWS: written and reviewed on Linux.
rem
rem   bin\manifold.cmd                     start the server in this window (Ctrl+C stops it cleanly)
rem   bin\manifold.cmd --check             check the configuration, the data directory and the port; start nothing
rem   bin\manifold.cmd --version           print the version
rem   bin\manifold.cmd --print-token-help  explain how to create and set the access token
rem
rem Settings come from the environment, then from an env file: MANIFOLD_ENV_FILE if set, otherwise
rem manifold.env next to this folder (see manifold.env.example). A variable already set wins.
rem Lines are KEY=VALUE; lines starting with # are comments; nothing is executed.
rem Node.js: MANIFOLD_NODE if set, otherwise node.exe on the PATH.
rem The data directory defaults to <this folder>\data when MANIFOLD_DATA_DIR is not set.
rem Exit codes: those of the server (docs/wiki/Operations.md), plus 8 when Node.js is missing or too old.

setlocal EnableExtensions DisableDelayedExpansion
set "APP_DIR=%~dp0.."
for %%I in ("%APP_DIR%") do set "APP_DIR=%%~fI"

if defined MANIFOLD_ENV_FILE (set "ENV_FILE=%MANIFOLD_ENV_FILE%") else (set "ENV_FILE=%APP_DIR%\manifold.env")
if defined MANIFOLD_ENV_FILE if not exist "%ENV_FILE%" (
  echo manifold: MANIFOLD_ENV_FILE=%ENV_FILE% cannot be read 1>&2
  exit /b 1
)
if exist "%ENV_FILE%" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%ENV_FILE%") do (
    if not "%%B"=="" if not defined %%A set "%%A=%%~B"
  )
)
if not defined MANIFOLD_DATA_DIR set "MANIFOLD_DATA_DIR=%APP_DIR%\data"

if defined MANIFOLD_NODE (set "NODE=%MANIFOLD_NODE%") else (set "NODE=node.exe")
where "%NODE%" >nul 2>nul
if errorlevel 1 if not exist "%NODE%" (
  echo manifold: Node.js was not found. Install Node.js 20.19 or newer ^(https://nodejs.org, the LTS version^), 1>&2
  echo           then open a new window, or set MANIFOLD_NODE to the full path of node.exe. 1>&2
  exit /b 8
)
"%NODE%" -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>20||(a===20&&b>=19)?0:1)" 2>nul
if errorlevel 1 (
  echo manifold: this Node.js is too old. Manifold needs Node.js 20.19 or newer ^(https://nodejs.org, the LTS version^). 1>&2
  exit /b 8
)

if /i "%~1"=="--version" goto :version
if /i "%~1"=="-v" goto :version
if /i "%~1"=="--check" goto :check
if /i "%~1"=="--print-token-help" goto :tokenhelp

cd /d "%APP_DIR%\server"
"%NODE%" "%APP_DIR%\server\index.js" %*
exit /b %errorlevel%

:version
if exist "%APP_DIR%\VERSION" (
  set /p V=<"%APP_DIR%\VERSION"
) else (
  for /f "usebackq delims=" %%V in (`"%NODE%" -p "require(process.argv[1]).version" "%APP_DIR%\server\package.json"`) do set "V=%%V"
)
echo manifold %V%
exit /b 0

:check
"%NODE%" "%APP_DIR%\server\tools\check.js"
exit /b %errorlevel%

:tokenhelp
echo Manifold access token
echo.
echo Without a token Manifold answers only on this computer (http://localhost:5000). To use it from
echo other computers, give it a token: a long random secret that the browser asks for once.
echo.
echo 1. Create a token:
echo      node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
echo 2. Put it in the settings file as   MANIFOLD_AUTH_TOKEN=^<the token^>
echo      Windows service:  C:\ProgramData\Manifold\manifold.env
echo                        (then: Stop-ScheduledTask Manifold; Start-ScheduledTask Manifold)
echo      This folder:      %APP_DIR%\manifold.env
echo 3. Restart Manifold. It then listens on every network interface and the web page asks for the token.
echo.
echo Keep the token secret: anyone who has it can change the configuration.
exit /b 0
