# CSI Entity Researcher

CSI Entity Researcher is a static web portal plus Node.js proxy for researching Constellation Software Inc. operating groups, vertical markets, acquired entities, investor-document evidence, source-backed entity dossiers, and CRM-ready handoff workflows.

## Live Azure Services

| Layer | Azure service | Resource | Purpose |
| --- | --- | --- | --- |
| Static website | Azure Storage static website | `csiwebca18145` | Hosts the browser UI from `deploy/` at `https://csiwebca18145.z9.web.core.windows.net/`. |
| API proxy | Azure App Service | `csi-proxy-ca-18145` | Serves entity research APIs, reference lookups, cache access, investor search, data quality feedback, and agentic workload metadata. |
| Compute plan | App Service Plan | `asp-csi-ca-18145` | Linux Free F1 plan for the proxy app. |
| Search | Azure AI Search | `srch-csi-ca-18145` | Indexes and searches investor/grounding documents for evidence snippets. |
| Eventing | Event Grid system topic | `csiwebca18145-1d2e98e9-fe2a-4933-a6dd-59ea5640e235` | Storage-related system topic created by Azure for event integration. |

All resources are in `rg-csi-extractor-ca` in `canadacentral`.

## Repository Layout

| Path | Description |
| --- | --- |
| `deploy/` | Static HTML, CSS, and browser route shim uploaded to the Storage static website `$web` container. |
| `proxy-app/` | Node.js API proxy and data import/ingestion scripts. |
| `proxy-app/data/` | Seed/reference datasets for CSI entities, Harris entities, acquisition scans, and AIF grounding data. |
| `backend/` | Azure Functions extraction entrypoint retained for function-hosted extraction experiments. |
| `docker/` | Local container helpers for proxy/Ollama experiments. |
| `deploy-static-ca.ps1` | Publishes `deploy/` to Azure Storage static website and verifies public routes. |
| `repair-static-ca.ps1` | Repairs static website drift, missing blobs, and Azure `WebContentNotFound` conditions. |
| `protect-static-site-ca.ps1` | Applies or removes the storage account ReadOnly guard lock that prevents accidental static website network drift. |
| `tag-azure-services-ca.ps1` | Merges verification/cost-management tags onto every Azure resource in the deployment resource group. |
| `docs/` | Architecture, service tagging, cost analysis, and implementation specification. |

## Main User-Facing Routes

| Route | Static file | Description |
| --- | --- | --- |
| `/portal` | `deploy/index.html` | Entity dossier research portal. |
| `/bulk` | `deploy/bulk-research.html` | Bulk CSV upload/research queue with CRM-ready export. |
| `/scan` | `deploy/acquisitions.html` | Acquisition and vertical scan view. |
| `/markets` | `deploy/vertical_market.html` | CSI company, vertical market browser, and market map. |
| `/dashboard` | `deploy/grafana-dashboard.html` | Portfolio intelligence dashboard. |
| `/costs` | `deploy/cost-analysis.html` | Azure service cost analysis dashboard. |
| `/agentic` | `deploy/agentic-workload-api.html` | Agentic workload API contract and examples. |
| `/admin` | `deploy/admin.html` | Admin and operations entrypoint. |

## API Surface

The proxy exposes these primary APIs:

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Proxy liveness and mode check. |
| `GET` | `/api/usage` | In-memory request/token/cost usage snapshot. |
| `POST` | `/api/extract` | Launch grounded entity research and return a dossier. |
| `GET` | `/api/agentic-workload-model` | Discover the agentic workflow contract, schemas, endpoints, and sample payloads. |
| `GET` | `/api/entity-suggestions` | Resolve possible entity names. |
| `GET` | `/api/dossier-cache` | Read cached dossier metadata or full cached dossiers. |
| `GET` | `/api/reference` | Query deterministic reference data. |
| `GET` | `/api/investor-search` | Search indexed investor evidence. |
| `GET` | `/api/vertical-markets` | Return operating groups, markets, entities, jurisdictions, and market slices. |
| `GET` | `/api/csi-acquisition-intelligence` | Return acquisition/news scan signals. |
| `POST` | `/api/data-quality-feedback` | Submit source-backed corrections and data-quality feedback. |

## Local Development

```powershell
cd proxy-app
npm install
npm start
```

The static pages can be opened directly from `deploy/`, but API-backed pages expect the proxy origin. On the Azure static website host, `deploy/assets/static-routes.js` points browser API calls to `https://csi-proxy-ca-18145.azurewebsites.net` where pages use that convention.

## Deployment

Publish and verify the static website:

```powershell
.\deploy-static-ca.ps1
```

Repair a `WebContentNotFound` static website failure:

```powershell
.\repair-static-ca.ps1
```

Protect the static website storage account from accidental network-setting changes after it is healthy:

```powershell
.\protect-static-site-ca.ps1
```

To intentionally change storage account control-plane settings later, remove the guard first and re-apply it after verification:

```powershell
.\protect-static-site-ca.ps1 -Remove
```

Tag all Azure services for verification and cost management:

```powershell
.\tag-azure-services-ca.ps1
```

## Documentation

- [docs/SPEC.md](docs/SPEC.md) defines the detailed implementation specification.
- [docs/AZURE_COST_ANALYSIS.md](docs/AZURE_COST_ANALYSIS.md) documents service-level cost drivers and dashboard methodology.
- [docs/AZURE_SERVICE_TAGGING.md](docs/AZURE_SERVICE_TAGGING.md) documents the tag taxonomy and verification commands.

## Security Notes

Do not commit local secrets. `config.js` is ignored because browser-visible keys are not secret. Any real API key currently present in a browser file should be rotated and moved behind the proxy.
