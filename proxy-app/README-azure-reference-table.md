# CSI Vertical Reference Table

## Database choice

Use **Azure Table Storage** for the CSI vertical markets reference data.

This dataset is lookup/reference data rather than transactional relational data:

- vertical lookup by vertical id/name
- entity lookup by company name
- operating-group lookup by group
- simple filters by country, group, and vertical

Azure Table Storage is cheaper and simpler than Azure SQL or Cosmos DB for this access pattern, works well from App Service, and supports managed identity through `DefaultAzureCredential`.

## Azure resources

Create a storage account and table:

```powershell
$resourceGroup = "rg-csi-reference"
$location = "eastus"
$storageAccount = "csiref$((Get-Random -Maximum 99999).ToString('00000'))"
$tableName = "CsiVerticalReference"

az group create --name $resourceGroup --location $location
az storage account create --resource-group $resourceGroup --name $storageAccount --location $location --sku Standard_LRS --kind StorageV2
az storage table create --account-name $storageAccount --name $tableName --auth-mode login
```

If using App Service managed identity, grant table data access:

```powershell
$principalId = az webapp identity show --resource-group <app-resource-group> --name <app-service-name> --query principalId -o tsv
$storageId = az storage account show --resource-group $resourceGroup --name $storageAccount --query id -o tsv
az role assignment create --assignee $principalId --role "Storage Table Data Contributor" --scope $storageId
```

## Import the portal data

Install dependencies in `proxy-app`, then run the importer:

```powershell
Set-Location .\proxy-app
npm install

$env:AZURE_STORAGE_ACCOUNT = $storageAccount
$env:CSI_REFERENCE_TABLE = $tableName
npm run import:vertical-reference
```

For local development without managed identity, use a connection string instead:

```powershell
$env:AZURE_STORAGE_CONNECTION_STRING = "<storage-account-connection-string>"
$env:CSI_REFERENCE_TABLE = "CsiVerticalReference"
npm run import:vertical-reference
```

## Table design

The importer writes three lookup shapes into one table:

| PartitionKey | RowKey | Purpose |
| --- | --- | --- |
| `VERTICAL` | `<vertical-id>` | one row per vertical market |
| `ENTITY\|<entity-key>` | `<vertical-id>` | all verticals mapped to a company/entity |
| `GROUP\|<group-key>` | `<entity-key>\|<vertical-id>` | all companies mapped to an operating group |

Important fields include:

- `recordType`
- `verticalId`
- `verticalName`
- `entityName`
- `operatingGroup`
- `country`
- `officialUrl`
- `companyCount`
- `marketSize`
- `marketGrowth`
- `softwareCategories`
- `entityDescription`

## Example lookups

All verticals:

```text
PartitionKey eq 'VERTICAL'
```

All rows for an entity such as MUSAC Limited:

```text
PartitionKey eq 'ENTITY|musac-limited'
```

All rows for an operating group such as Volaris:

```text
PartitionKey eq 'GROUP|volaris'
```

## Proxy API access

When `AZURE_STORAGE_ACCOUNT` or `AZURE_STORAGE_CONNECTION_STRING` is configured for the proxy, the app exposes these read endpoints:

```text
GET /api/reference
GET /api/reference?type=vertical&q=hospitality
GET /api/reference?type=entity&q=musac-limited
GET /api/reference?type=group&q=volaris&limit=50
```

If Azure Table Storage is not configured, `/api/reference` returns:

```json
{ "configured": false, "items": [] }
```
