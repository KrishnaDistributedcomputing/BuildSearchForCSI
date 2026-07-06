param(
  [string]$StorageAccount = 'csiwebca18145',
  [string]$Source = 'deploy',
  [string]$ProxyOrigin = 'https://csi-proxy-ca-18145.azurewebsites.net',
  [string]$StaticWebsiteOrigin = '',
  [switch]$SkipHealthCheck
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'Azure CLI is required.'
}

if (-not (Test-Path $Source)) {
  throw "Static source folder not found: $Source"
}

$account = az storage account show -n $StorageAccount -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $account) {
  throw "Unable to read storage account settings for $StorageAccount."
}

function Enable-StaticWebsitePublicAccess {
  param(
    [Parameter(Mandatory = $true)]
    [string]$StorageAccountName
  )

  $currentAccount = az storage account show -n $StorageAccountName -o json | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $currentAccount) {
    throw "Unable to read storage account settings for $StorageAccountName."
  }

  if ($currentAccount.publicNetworkAccess -ne 'Enabled' -or $currentAccount.networkRuleSet.defaultAction -ne 'Allow') {
    Write-Host "Enabling public network access for static website endpoint on $StorageAccountName..."
    az storage account update `
      --resource-group $currentAccount.resourceGroup `
      --name $StorageAccountName `
      --public-network-access Enabled `
      --default-action Allow `
      --output none
    if ($LASTEXITCODE -ne 0) {
      throw "Unable to enable public network access for $StorageAccountName."
    }

    $currentAccount = az storage account show -n $StorageAccountName -o json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $currentAccount.publicNetworkAccess -ne 'Enabled' -or $currentAccount.networkRuleSet.defaultAction -ne 'Allow') {
      throw "Public access did not remain enabled for $StorageAccountName."
    }
  }

  return $currentAccount
}

$account = Enable-StaticWebsitePublicAccess -StorageAccountName $StorageAccount

function New-StagedStaticSource {
  param(
    [Parameter(Mandatory = $true)]
    [string]$SourcePath,

    [Parameter(Mandatory = $true)]
    [string]$WebEndpoint,

    [Parameter(Mandatory = $true)]
    [string]$ProxyEndpoint,

    [string]$StaticEndpoint = ''
  )

  $stagedPath = Join-Path ([System.IO.Path]::GetTempPath()) "csi-static-deploy-$([guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Force -Path $stagedPath | Out-Null
  Copy-Item -Path (Join-Path $SourcePath '*') -Destination $stagedPath -Recurse -Force

  $targetStaticEndpoint = if ($StaticEndpoint) { $StaticEndpoint.TrimEnd('/') } else { $WebEndpoint.TrimEnd('/') }
  $targetProxyEndpoint = $ProxyEndpoint.TrimEnd('/')
  $canonicalStaticEndpoint = 'https://csiwebca18145.z9.web.core.windows.net'
  $canonicalProxyEndpoint = 'https://csi-proxy-ca-18145.azurewebsites.net'

  Get-ChildItem -Path $stagedPath -Recurse -File | Where-Object { $_.Extension -in @('.html', '.js', '.json') } | ForEach-Object {
    $content = Get-Content -Path $_.FullName -Raw
    $content = $content.Replace($canonicalProxyEndpoint, $targetProxyEndpoint).Replace($canonicalStaticEndpoint, $targetStaticEndpoint)
    Set-Content -Path $_.FullName -Value $content -Encoding UTF8
  }

  return $stagedPath
}

$staticWebsite = az storage blob service-properties show `
  --account-name $StorageAccount `
  --auth-mode login `
  --query staticWebsite `
  -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $staticWebsite) {
  throw "Unable to read static website settings for $StorageAccount."
}

if (-not $staticWebsite.enabled -or $staticWebsite.indexDocument -ne 'index.html' -or $staticWebsite.errorDocument_404Path -ne 'index.html') {
  Write-Host "Enabling static website hosting with index.html fallback on $StorageAccount..."
  az storage blob service-properties update `
    --account-name $StorageAccount `
    --auth-mode login `
    --static-website `
    --index-document index.html `
    --404-document index.html `
    --output none
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to configure static website hosting for $StorageAccount."
  }
}

$account = Enable-StaticWebsitePublicAccess -StorageAccountName $StorageAccount
$uploadSource = New-StagedStaticSource -SourcePath $Source -WebEndpoint $account.primaryEndpoints.web -ProxyEndpoint $ProxyOrigin -StaticEndpoint $StaticWebsiteOrigin

function Invoke-AzWithRetry {
  param(
    [Parameter(Mandatory = $true)]
    [scriptblock]$Command,
    [int]$Attempts = 4
  )

  $lastExitCode = 0
  for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    & $Command
    $lastExitCode = $LASTEXITCODE
    if ($lastExitCode -eq 0) { return }
    if ($attempt -eq $Attempts) { break }
  }

  throw "Azure CLI command failed after $Attempts attempts with exit code $lastExitCode."
}

$routeAliases = [ordered]@{
  'admin' = 'admin.html'
  'agentic' = 'agentic-workload-api.html'
  'bulk' = 'bulk-research.html'
  'changes' = 'github-changes.html'
  'costs' = 'cost-analysis.html'
  'dashboard' = 'grafana-dashboard.html'
  'entity' = 'entity.html'
  'feedback' = 'feedback.html'
  'flow' = 'solution.html'
  'help' = 'help.html'
  'lessons' = 'lessons.html'
  'markets' = 'vertical_market.html'
  'people' = 'leadership.html'
  'portal' = 'index.html'
  'research' = 'index.html'
  'scan' = 'acquisitions.html'
  'usage' = 'token-usage.html'
  'workflow' = 'extraction-workflow.html'
}

Invoke-AzWithRetry {
  az storage blob upload-batch `
    --account-name $StorageAccount `
    --auth-mode login `
    --destination '$web' `
    --source $uploadSource `
    --overwrite true
}

foreach ($alias in $routeAliases.Keys) {
  $file = Join-Path $uploadSource $routeAliases[$alias]
  if (-not (Test-Path $file)) {
    throw "Route alias target not found: $file"
  }

  Invoke-AzWithRetry {
    az storage blob upload `
      --account-name $StorageAccount `
      --auth-mode login `
      --container-name '$web' `
      --name $alias `
      --file $file `
      --content-type 'text/html; charset=utf-8' `
      --overwrite true
  }

  $redirectDir = Join-Path ([System.IO.Path]::GetTempPath()) 'csi-static-route-aliases'
  $aliasDir = Join-Path $redirectDir $alias
  $redirectFile = Join-Path $aliasDir 'index.html'
  New-Item -ItemType Directory -Force -Path $aliasDir | Out-Null
  @"
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Redirecting</title>
  <meta http-equiv="refresh" content="0; url=/$alias" />
  <script>location.replace('/$alias' + location.search + location.hash);</script>
</head>
<body><a href="/$alias">Continue</a></body>
</html>
"@ | Set-Content -Path $redirectFile -Encoding UTF8

  Invoke-AzWithRetry {
    az storage blob upload `
      --account-name $StorageAccount `
      --auth-mode login `
      --container-name '$web' `
      --name "$alias/index.html" `
      --file $redirectFile `
      --content-type 'text/html; charset=utf-8' `
      --overwrite true
  }
}

function Test-StaticWebsiteHealth {
  param(
    [Parameter(Mandatory = $true)]
    [string]$StorageAccountName
  )

  $liveAccount = az storage account show -n $StorageAccountName -o json | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $liveAccount) {
    throw "Unable to read storage account settings for post-deploy verification."
  }

  if ($liveAccount.publicNetworkAccess -ne 'Enabled' -or $liveAccount.networkRuleSet.defaultAction -ne 'Allow') {
    throw "Static website is not publicly reachable: publicNetworkAccess=$($liveAccount.publicNetworkAccess), defaultAction=$($liveAccount.networkRuleSet.defaultAction)."
  }

  $webEndpoint = $liveAccount.primaryEndpoints.web
  if (-not $webEndpoint) {
    throw "Storage account $StorageAccountName does not expose a static website endpoint."
  }

  $paths = @('/', '/index.html')
  foreach ($alias in $routeAliases.Keys) {
    $paths += "/$alias"
    $paths += "/$alias/"
  }
  foreach ($file in ($routeAliases.Values | Select-Object -Unique)) {
    $paths += "/$file"
  }

  $cacheBust = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $failures = @()

  foreach ($path in $paths) {
    $uri = '{0}{1}?v=deploy-health-{2}' -f $webEndpoint.TrimEnd('/'), $path, $cacheBust
    try {
      $response = Invoke-WebRequest -Uri $uri -UseBasicParsing -MaximumRedirection 5 -ErrorAction Stop
      $hasAzure404 = $response.Content -match 'WebContentNotFound|The requested content does not exist'
      if ($response.StatusCode -ne 200 -or $hasAzure404) {
        $failures += "$path returned HTTP $($response.StatusCode), Azure404=$hasAzure404"
      }
    } catch {
      $status = 'ERR'
      if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
      $failures += "$path returned ${status}: $($_.Exception.Message)"
    }
  }

  if ($failures.Count -gt 0) {
    throw "Post-deploy static website health check failed:`n$($failures -join "`n")"
  }

  Write-Host "Verified static website health for $($paths.Count) public routes at $webEndpoint"
}

Write-Host "Published $Source to https://$StorageAccount.z9.web.core.windows.net/ with clean-route aliases."
if (-not $SkipHealthCheck) {
  $account = Enable-StaticWebsitePublicAccess -StorageAccountName $StorageAccount
  Test-StaticWebsiteHealth -StorageAccountName $StorageAccount
}