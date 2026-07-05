param(
  [string]$ResourceGroup = 'rg-csi-extractor-ca',
  [string]$StorageAccount = 'csiwebca18145',
  [string]$LockName = 'static-website-network-guard',
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'Azure CLI is required.'
}

$account = az storage account show `
  --resource-group $ResourceGroup `
  --name $StorageAccount `
  -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $account) {
  throw "Unable to read storage account $StorageAccount in $ResourceGroup."
}

if ($Remove) {
  $existingLock = az lock list `
    --resource-group $ResourceGroup `
    --resource-name $StorageAccount `
    --resource-type Microsoft.Storage/storageAccounts `
    --query "[?name=='$LockName'] | [0]" `
    -o json | ConvertFrom-Json
  if ($existingLock) {
    az lock delete --ids $existingLock.id --output none
    if ($LASTEXITCODE -ne 0) { throw "Unable to remove lock $LockName." }
    Write-Host "Removed storage account protection lock $LockName."
  } else {
    Write-Host "Protection lock $LockName was not present."
  }
  return
}

if ($account.publicNetworkAccess -ne 'Enabled' -or $account.networkRuleSet.defaultAction -ne 'Allow') {
  throw "Storage account is not in the required public static website state. Run .\repair-static-ca.ps1 before applying the protection lock."
}

$staticWebsite = az storage blob service-properties show `
  --account-name $StorageAccount `
  --auth-mode login `
  --query staticWebsite `
  -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $staticWebsite.enabled -or $staticWebsite.indexDocument -ne 'index.html' -or $staticWebsite.errorDocument_404Path -ne 'index.html') {
  throw "Static website hosting is not configured with index.html fallback. Run .\repair-static-ca.ps1 before applying the protection lock."
}

$existingLock = az lock list `
  --resource-group $ResourceGroup `
  --resource-name $StorageAccount `
  --resource-type Microsoft.Storage/storageAccounts `
  --query "[?name=='$LockName'] | [0]" `
  -o json | ConvertFrom-Json

if ($existingLock) {
  if ($existingLock.level -ne 'ReadOnly') {
    throw "Lock $LockName already exists with level $($existingLock.level). Remove it or choose a different lock name."
  }
  Write-Host "Storage account protection lock $LockName is already active."
} else {
  az lock create `
    --name $LockName `
    --lock-type ReadOnly `
    --resource-group $ResourceGroup `
    --resource-name $StorageAccount `
    --resource-type Microsoft.Storage/storageAccounts `
    --notes 'Protects the CSI static website storage account from accidental network/public access changes that cause WebContentNotFound.' `
    --output none
  if ($LASTEXITCODE -ne 0) { throw "Unable to create lock $LockName." }
  Write-Host "Applied ReadOnly protection lock $LockName to $StorageAccount."
}

$webEndpoint = $account.primaryEndpoints.web
if (-not $webEndpoint) {
  throw "Storage account $StorageAccount does not expose a static website endpoint."
}

$uri = '{0}/portal?v=protection-{1}' -f $webEndpoint.TrimEnd('/'), [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$response = Invoke-WebRequest -Uri $uri -UseBasicParsing -MaximumRedirection 5
if ($response.StatusCode -ne 200 -or $response.Content -match 'WebContentNotFound|The requested content does not exist') {
  throw "Protection lock was applied, but /portal is not healthy at $uri."
}

Write-Host "Static website protection verified at $uri"