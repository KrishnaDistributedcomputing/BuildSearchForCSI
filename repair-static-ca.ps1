param(
  [string]$StorageAccount = 'csiwebca18145',
  [string]$Source = 'deploy',
  [string]$ProxyOrigin = 'https://csi-proxy-ca-18145.azurewebsites.net',
  [string]$StaticWebsiteOrigin = '',
  [switch]$SkipDeploy
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'Azure CLI is required.'
}

if (-not (Test-Path $Source)) {
  throw "Static source folder not found: $Source"
}

function Get-StorageAccountState {
  param(
    [Parameter(Mandatory = $true)]
    [string]$StorageAccountName
  )

  $state = az storage account show -n $StorageAccountName -o json | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $state) {
    throw "Unable to read storage account settings for $StorageAccountName."
  }

  return $state
}

function Enable-StaticWebsitePublicAccess {
  param(
    [Parameter(Mandatory = $true)]
    [string]$StorageAccountName
  )

  $state = Get-StorageAccountState -StorageAccountName $StorageAccountName
  if ($state.publicNetworkAccess -eq 'Enabled' -and $state.networkRuleSet.defaultAction -eq 'Allow') {
    return $state
  }

  Write-Host "Repairing public network access for static website endpoint on $StorageAccountName..."
  az storage account update `
    --resource-group $state.resourceGroup `
    --name $StorageAccountName `
    --public-network-access Enabled `
    --default-action Allow `
    --output none
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to enable public network access for $StorageAccountName."
  }

  $state = Get-StorageAccountState -StorageAccountName $StorageAccountName
  if ($state.publicNetworkAccess -ne 'Enabled' -or $state.networkRuleSet.defaultAction -ne 'Allow') {
    throw "Public access did not remain enabled for $StorageAccountName."
  }

  return $state
}

function Enable-StaticWebsiteHosting {
  param(
    [Parameter(Mandatory = $true)]
    [string]$StorageAccountName
  )

  $staticWebsite = az storage blob service-properties show `
    --account-name $StorageAccountName `
    --auth-mode login `
    --query staticWebsite `
    -o json | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $staticWebsite) {
    throw "Unable to read static website settings for $StorageAccountName."
  }

  if ($staticWebsite.enabled -and $staticWebsite.indexDocument -eq 'index.html' -and $staticWebsite.errorDocument_404Path -eq 'index.html') {
    return
  }

  Write-Host "Repairing static website hosting settings on $StorageAccountName..."
  az storage blob service-properties update `
    --account-name $StorageAccountName `
    --auth-mode login `
    --static-website `
    --index-document index.html `
    --404-document index.html `
    --output none
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to configure static website hosting for $StorageAccountName."
  }
}

function Test-RequiredBlob {
  param(
    [Parameter(Mandatory = $true)]
    [string]$StorageAccountName,

    [Parameter(Mandatory = $true)]
    [string]$Name
  )

  $blob = az storage blob exists `
    --account-name $StorageAccountName `
    --auth-mode login `
    --container-name '$web' `
    --name $Name `
    -o json | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or -not $blob -or -not $blob.exists) {
    return $false
  }

  return $true
}

function Test-LiveRoute {
  param(
    [Parameter(Mandatory = $true)]
    [string]$WebEndpoint,

    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $cacheBust = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $uri = '{0}{1}?v=repair-health-{2}' -f $WebEndpoint.TrimEnd('/'), $Path, $cacheBust
  try {
    $response = Invoke-WebRequest -Uri $uri -UseBasicParsing -MaximumRedirection 5 -ErrorAction Stop
    return $response.StatusCode -eq 200 -and $response.Content -notmatch 'WebContentNotFound|The requested content does not exist'
  } catch {
    return $false
  }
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

Enable-StaticWebsitePublicAccess -StorageAccountName $StorageAccount | Out-Null
Enable-StaticWebsiteHosting -StorageAccountName $StorageAccount

$requiredBlobs = @(
  'index.html',
  'assets/static-routes.js'
)
foreach ($alias in $routeAliases.Keys) {
  $requiredBlobs += $alias
  $requiredBlobs += "$alias/index.html"
}

$missingBlobs = @($requiredBlobs | Where-Object { -not (Test-RequiredBlob -StorageAccountName $StorageAccount -Name $_) })
if ($missingBlobs.Count -gt 0) {
  if ($SkipDeploy) {
    throw "Missing required static website blobs: $($missingBlobs -join ', ')"
  }

  Write-Host "Required blobs are missing; redeploying static site..."
  & (Join-Path $PSScriptRoot 'deploy-static-ca.ps1') -StorageAccount $StorageAccount -Source $Source -ProxyOrigin $ProxyOrigin -StaticWebsiteOrigin $StaticWebsiteOrigin
  if ($LASTEXITCODE -ne 0) {
    throw 'Static site redeploy failed.'
  }
}

$state = Enable-StaticWebsitePublicAccess -StorageAccountName $StorageAccount
$webEndpoint = $state.primaryEndpoints.web
if (-not $webEndpoint) {
  throw "Storage account $StorageAccount does not expose a static website endpoint."
}

$paths = @('/')
foreach ($alias in $routeAliases.Keys) {
  $paths += "/$alias"
  $paths += "/$alias/"
}
$failedRoutes = @($paths | Where-Object { -not (Test-LiveRoute -WebEndpoint $webEndpoint -Path $_) })
if ($failedRoutes.Count -gt 0) {
  if ($SkipDeploy) {
    throw "Static website route health check failed: $($failedRoutes -join ', ')"
  }

  Write-Host "Static routes failed health checks; redeploying static site..."
  & (Join-Path $PSScriptRoot 'deploy-static-ca.ps1') -StorageAccount $StorageAccount -Source $Source -ProxyOrigin $ProxyOrigin -StaticWebsiteOrigin $StaticWebsiteOrigin
  if ($LASTEXITCODE -ne 0) {
    throw 'Static site redeploy failed.'
  }

  $state = Enable-StaticWebsitePublicAccess -StorageAccountName $StorageAccount
  $webEndpoint = $state.primaryEndpoints.web
  $failedRoutes = @($paths | Where-Object { -not (Test-LiveRoute -WebEndpoint $webEndpoint -Path $_) })
  if ($failedRoutes.Count -gt 0) {
    throw "Static website route health check still failed after redeploy: $($failedRoutes -join ', ')"
  }
}

Write-Host "Static website repaired and verified at $webEndpoint"
