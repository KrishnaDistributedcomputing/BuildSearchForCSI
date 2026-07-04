param(
  [string]$ResourceGroup = 'rg-csi-extractor-ca',
  [string]$Project = 'BuildSearchForCSI',
  [string]$Application = 'CSI Entity Researcher',
  [string]$Environment = 'prod',
  [string]$Workload = 'entity-intelligence',
  [string]$CostCenter = 'csi-research',
  [string]$ManagedBy = 'github-copilot',
  [string]$Repository = 'BuildSearchForCSI'
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
  throw 'Azure CLI is required.'
}

$today = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
$tagPairs = @(
  "Project=$Project",
  "Application=$Application",
  "Environment=$Environment",
  "Workload=$Workload",
  "CostCenter=$CostCenter",
  "ManagedBy=$ManagedBy",
  "Repository=$Repository",
  'Verification=service-inventory',
  "LastVerified=$today"
)

$tagMap = [ordered]@{
  Project = $Project
  Application = $Application
  Environment = $Environment
  Workload = $Workload
  CostCenter = $CostCenter
  ManagedBy = $ManagedBy
  Repository = $Repository
  Verification = 'service-inventory'
  LastVerified = $today
}

function ConvertTo-TagPairs {
  param(
    [Parameter(Mandatory = $true)]
    [hashtable]$Tags
  )

  $pairs = @()
  foreach ($key in $Tags.Keys) {
    $pairs += "$key=$($Tags[$key])"
  }

  return $pairs
}

Write-Host "Tagging resource group $ResourceGroup..."
az group update --name $ResourceGroup --set tags.Project="$Project" tags.Application="$Application" tags.Environment="$Environment" tags.Workload="$Workload" tags.CostCenter="$CostCenter" tags.ManagedBy="$ManagedBy" tags.Repository="$Repository" tags.Verification="service-inventory" tags.LastVerified="$today" --output none
if ($LASTEXITCODE -ne 0) {
  throw "Unable to tag resource group $ResourceGroup."
}

$resources = az resource list --resource-group $ResourceGroup -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or -not $resources) {
  throw "Unable to list resources in $ResourceGroup."
}

foreach ($resource in $resources) {
  Write-Host "Tagging $($resource.name) [$($resource.type)]..."
  $existingTags = @{}
  if ($resource.tags) {
    foreach ($tag in $resource.tags.PSObject.Properties) {
      $existingTags[$tag.Name] = [string]$tag.Value
    }
  }

  foreach ($key in $tagMap.Keys) {
    $existingTags[$key] = $tagMap[$key]
  }

  az resource tag --ids $resource.id --tags (ConvertTo-TagPairs -Tags $existingTags) --output none
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to tag resource $($resource.name)."
  }
}

Write-Host "Tagged $($resources.Count) resources in $ResourceGroup."
az resource list --resource-group $ResourceGroup --query "[].{name:name,type:type,Project:tags.Project,Environment:tags.Environment,CostCenter:tags.CostCenter,LastVerified:tags.LastVerified}" -o table
