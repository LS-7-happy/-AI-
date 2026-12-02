$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $projectDirectory
$nodeExecutable = (Get-Command node).Source
if (!(Test-Path 'dist/api.js')) { throw 'Run npm run build first' }
New-Item -ItemType Directory -Force 'data/local-logs' | Out-Null
New-Item -ItemType Directory -Force 'data/projects' | Out-Null
& $nodeExecutable 'dist/migrate.js'
if ($LASTEXITCODE -ne 0) { throw 'Database migration failed' }
if (!(Test-Path 'data/local-login.txt')) {
  $account = 'local-admin'
  $password = [Convert]::ToBase64String((1..24 | ForEach-Object { Get-Random -Maximum 256 } | ForEach-Object { [byte]$_ })).Replace('+','-').Replace('/','_').TrimEnd('=')
  $env:ADMIN_ACCOUNT = $account
  $env:ADMIN_INITIAL_PASSWORD = $password
  & $nodeExecutable 'dist/admin.js'
  if ($LASTEXITCODE -ne 0) { throw 'Admin initialization failed' }
  Remove-Item Env:ADMIN_ACCOUNT,Env:ADMIN_INITIAL_PASSWORD
  Set-Content -LiteralPath 'data/local-login.txt' -Value "URL: http://localhost:5173`nAccount: $account`nInitial password: $password`nChange it on first login, then delete this file.`n" -Encoding UTF8
}
function Start-LocalService($serviceName, $port, $serviceArguments) {
  if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { return }
  $logBase = "$projectDirectory/data/local-logs/$serviceName"
  $process = Start-Process -FilePath $nodeExecutable -ArgumentList $serviceArguments -WorkingDirectory $projectDirectory -WindowStyle Hidden -RedirectStandardOutput "$logBase.out.log" -RedirectStandardError "$logBase.err.log" -PassThru
  $process.Id | Set-Content "$logBase.pid"
}
Start-LocalService 'api' 3000 @('dist/api.js')
if (!(Test-Path 'data/local-logs/worker.pid') -or !(Get-Process -Id (Get-Content 'data/local-logs/worker.pid') -ErrorAction SilentlyContinue)) { Start-LocalService 'worker' 3001 @('dist/worker.js') }
Start-LocalService 'web' 5173 @('node_modules/vite/bin/vite.js','--config','apps/web/vite.config.ts','--configLoader','runner','--strictPort')
Write-Host 'Local services started at http://localhost:5173'
