// Proxy that uses Azure AI Foundry Agent Service with Grounding-with-Bing-Search
// to perform real web research. No secrets reach the browser; auth uses the
// App Service managed identity (DefaultAzureCredential).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DefaultAzureCredential } = require('@azure/identity');
const { AIProjectClient } = require('@azure/ai-projects');
const { ToolUtility } = require('@azure/ai-agents');
const { TableClient, AzureNamedKeyCredential, odata } = require('@azure/data-tables');
const { SearchClient, AzureKeyCredential } = require('@azure/search-documents');
const { BlobServiceClient } = require('@azure/storage-blob');

const PROJECT_ENDPOINT = process.env.PROJECT_ENDPOINT;
const MODEL_DEPLOYMENT = process.env.MODEL_DEPLOYMENT || 'gpt-4.1';
const BING_CONNECTION_ID = process.env.BING_CONNECTION_ID;

// Optional local-model enhancement layer (Ollama / Phi running in Docker).
const OLLAMA_URL = process.env.OLLAMA_URL;                         // e.g. http://localhost:11434
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'phi4-mini:latest';
// Static dir lets the proxy also serve the frontend for fully-local runs.
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || path.join(__dirname, '..', 'deploy'));
const MUTABLE_DATA_DIR = path.resolve(process.env.CSI_MUTABLE_DATA_DIR || (process.env.HOME ? path.join(process.env.HOME, 'data', 'csi-entity-researcher') : path.join(__dirname, 'data')));
const DATASET_PATH = process.env.CSI_DATASET_PATH || path.join(__dirname, 'data', 'csi_entity_registry.json');
const SEED_DATASET_PATH = path.join(__dirname, 'data', 'csi_entity_registry_seed.json');
const AIF_GROUNDING_PATH = process.env.CSI_AIF_GROUNDING_PATH || path.join(__dirname, 'data', 'csi_aif_2026_grounding.json');
const DELETED_DATASET_PATH = process.env.CSI_ENTITY_REGISTRY_DELETED_PATH || path.join(MUTABLE_DATA_DIR, 'csi_entity_registry_deleted.json');
const FEEDBACK_DATASET_PATH = process.env.CSI_DATA_QUALITY_FEEDBACK_PATH || path.join(MUTABLE_DATA_DIR, 'csi_data_quality_feedback.json');
const LESSONS_DATASET_PATH = process.env.CSI_DATA_QUALITY_LESSONS_PATH || path.join(MUTABLE_DATA_DIR, 'csi_data_quality_lessons.json');
const CSI_REFERENCE_TABLE = process.env.CSI_REFERENCE_TABLE || 'CsiVerticalReference';
const CSI_DOSSIER_CACHE_TABLE = process.env.CSI_DOSSIER_CACHE_TABLE || 'CsiEntityDossierCache';
const CSI_DOSSIER_CACHE_CONTAINER = process.env.CSI_DOSSIER_CACHE_CONTAINER || 'csi-entity-dossiers';
const CSI_DOSSIER_CACHE_TTL_HOURS = Number(process.env.CSI_DOSSIER_CACHE_TTL_HOURS || 168) || 168;
const AZURE_STORAGE_ACCOUNT = process.env.AZURE_STORAGE_ACCOUNT;
const AZURE_STORAGE_KEY = process.env.AZURE_STORAGE_KEY;
const AZURE_STORAGE_CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const AZURE_SEARCH_ENDPOINT = process.env.AZURE_SEARCH_ENDPOINT;
const AZURE_SEARCH_QUERY_KEY = process.env.AZURE_SEARCH_QUERY_KEY || process.env.AZURE_SEARCH_ADMIN_KEY;
const CSI_INVESTOR_SEARCH_INDEX = process.env.CSI_INVESTOR_SEARCH_INDEX || 'csi-investor-documents';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.json': 'application/json' };
const STATIC_ROUTE_MAP = {
  '/admin': '/admin.html',
  '/agentic': '/agentic-workload-api.html',
  '/bulk': '/bulk-research.html',
  '/changes': '/github-changes.html',
  '/costs': '/cost-analysis.html',
  '/dashboard': '/grafana-dashboard.html',
  '/entity': '/entity.html',
  '/feedback': '/feedback.html',
  '/flow': '/solution.html',
  '/help': '/help.html',
  '/lessons': '/lessons.html',
  '/markets': '/vertical_market.html',
  '/people': '/leadership.html',
  '/portal': '/index.html',
  '/research': '/index.html',
  '/scan': '/acquisitions.html',
  '/usage': '/token-usage.html',
  '/workflow': '/extraction-workflow.html'
};
const ENABLE_DEBUG_ENDPOINTS = /^(1|true|yes)$/i.test(process.env.ENABLE_DEBUG_ENDPOINTS || '');
const ENABLE_ENTITY_REGISTRY_DELETE = !/^(0|false|no)$/i.test(process.env.ENABLE_ENTITY_REGISTRY_DELETE || '1');
const ADMIN_PORTAL_TOKEN = process.env.ADMIN_PORTAL_TOKEN || '';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || [
  'https://csiwebca18145.z9.web.core.windows.net',
  'http://localhost:8080',
  'http://localhost:8099',
  'http://127.0.0.1:8080',
  'http://127.0.0.1:8099'
].join(',')).split(',').map(x => x.trim()).filter(Boolean));

const credential = new DefaultAzureCredential();
const project = new AIProjectClient(PROJECT_ENDPOINT, credential);

// ---- Token usage tracking ------------------------------------------------
// Cumulative, in-memory (resets on app restart). Tracks the Azure AI Foundry
// agent (gpt-4.1) and each hosted Phi panel model separately. Rough $ pricing
// per 1K tokens lets the UI show an indicative cost; Phi is self-hosted (≈ $0).
const PRICING = {
  'gpt-4.1': { in: 0.002, out: 0.008 } // USD per 1K tokens (indicative)
};
const usageStats = {
  startedAt: new Date().toISOString(),
  requests: 0,
  foundry: { model: MODEL_DEPLOYMENT, runs: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  phi: {} // model -> { calls, promptTokens, evalTokens, totalTokens }
};
function recordFoundryUsage(u) {
  if (!u) return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const p = Number(u.promptTokens ?? u.prompt_tokens ?? 0) || 0;
  const c = Number(u.completionTokens ?? u.completion_tokens ?? 0) || 0;
  const t = Number(u.totalTokens ?? u.total_tokens ?? (p + c)) || 0;
  usageStats.foundry.runs += 1;
  usageStats.foundry.promptTokens += p;
  usageStats.foundry.completionTokens += c;
  usageStats.foundry.totalTokens += t;
  return { promptTokens: p, completionTokens: c, totalTokens: t };
}
function recordPhiUsage(model, promptEval, evalCount) {
  const p = Number(promptEval) || 0;
  const e = Number(evalCount) || 0;
  const m = usageStats.phi[model] || (usageStats.phi[model] = { calls: 0, promptTokens: 0, evalTokens: 0, totalTokens: 0 });
  m.calls += 1;
  m.promptTokens += p;
  m.evalTokens += e;
  m.totalTokens += p + e;
  return { model, promptTokens: p, evalTokens: e, totalTokens: p + e };
}
function usageSnapshot() {
  const f = usageStats.foundry;
  const price = PRICING[f.model] || PRICING['gpt-4.1'];
  const foundryCost = (f.promptTokens / 1000) * price.in + (f.completionTokens / 1000) * price.out;
  const phi = Object.entries(usageStats.phi).map(([model, v]) => ({ model, ...v }));
  const phiTotal = phi.reduce((s, m) => s + m.totalTokens, 0);
  return {
    startedAt: usageStats.startedAt,
    requests: usageStats.requests,
    foundry: { ...f, estimatedCostUsd: Number(foundryCost.toFixed(4)) },
    phi,
    totals: {
      foundryTokens: f.totalTokens,
      phiTokens: phiTotal,
      allTokens: f.totalTokens + phiTotal,
      estimatedCostUsd: Number(foundryCost.toFixed(4))
    }
  };
}

// ---- CSI entity dataset --------------------------------------------------
// Prefer a generated registry from csi_entity_deep_research.py when present;
// otherwise fall back to a small seed registry of known CSI operating groups.
let datasetCache = null;

function norm(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\b(incorporated|inc|limited|ltd|llc|plc|corp|corporation|company|co|software|systems)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function keySlug(value) {
  return String(value || 'unknown')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 220) || 'unknown';
}

function entityDeleteKey(name, operatingGroup) {
  return `${keySlug(operatingGroup || '*')}|${keySlug(name)}`;
}

function readDeletedEntityRegistry() {
  const raw = readJsonIfExists(DELETED_DATASET_PATH) || { deleted: [] };
  const deleted = Array.isArray(raw.deleted) ? raw.deleted : [];
  return {
    ...raw,
    deleted,
    keys: new Set(deleted.map(item => item && item.key).filter(Boolean))
  };
}

function readDataQualityLessons() {
  const raw = readJsonIfExists(LESSONS_DATASET_PATH) || { lessons: [] };
  const lessons = Array.isArray(raw.lessons) ? raw.lessons : [];
  return { ...raw, lessons };
}

function writeDataQualityLessons(lessons) {
  const next = {
    generatedAt: new Date().toISOString(),
    source: 'Entity Intelligence data-quality lessons captured from purge and correction workflows.',
    lessons
  };
  fs.mkdirSync(path.dirname(LESSONS_DATASET_PATH), { recursive: true });
  fs.writeFileSync(LESSONS_DATASET_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function queryDataQualityLessons(req) {
  const url = new URL(req.url, 'http://localhost');
  const limit = Math.min(Math.max(Number(url.searchParams.get('top') || 50), 1), 200);
  const lessons = readDataQualityLessons().lessons;
  return { count: lessons.length, items: lessons.slice(-limit).reverse() };
}

function domainFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url);
    return (u.hostname || '').toLowerCase().replace(/^www\./, '');
  } catch (_) { return ''; }
}

function domainMatches(domain, officialDomain) {
  if (!domain || !officialDomain) return false;
  return domain === officialDomain || domain.endsWith('.' + officialDomain);
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.error('Dataset read failed:', filePath, e.message);
    return null;
  }
}

function findLatestGeneratedRegistry() {
  const root = path.resolve(__dirname, '..', 'csi_research_output');
  try {
    if (!fs.existsSync(root)) return '';
    const candidates = fs.readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => path.join(root, d.name, 'csi_entity_registry.json'))
      .filter(p => fs.existsSync(p))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return candidates[0] || '';
  } catch (_) { return ''; }
}

function normalizeDatasetEntity(e, defaultGroup) {
  const name = e.canonical_name || e.canonicalName || e.name || '';
  if (!name) return null;
  const entityType = e.entity_type || e.entityType || (Array.isArray(e.primaryVerticalMarkets) ? 'operating_group' : '');
  const operatingGroup = e.operating_group || e.operatingGroup || defaultGroup || (entityType === 'operating_group' ? name : '');
  const website = e.official_website || e.officialWebsite || '';
  const evidence = Array.isArray(e.evidence) ? e.evidence : [];
  const sourceDocument = e.source_document || e.sourceDocument || e.documentSource || '';
  const sourceSection = e.source_section || e.sourceSection || '';
  return {
    canonicalName: name,
    aliases: e.aliases || [],
    legalName: e.legal_name || e.legalName || '',
    operatingGroup,
    directParent: e.direct_parent || e.directParent || e.parent || e.direct_parent_name || e.directParentName || '',
    entityType,
    relationshipToCsi: e.relationship_to_csi || e.relationshipToCsi || (entityType === 'operating_group' ? 'operating_group_of' : ''),
    officialWebsite: website,
    officialDomain: e.official_domain || e.officialDomain || domainFromUrl(website),
    confidence: e.confidence || '',
    industry: e.industry || '',
    jurisdiction: e.jurisdiction || '',
    aifOperatingGroupLabel: e.aif_operating_group_label || e.aifOperatingGroupLabel || '',
    sourcePdfPage: e.source_pdf_page || e.sourcePdfPage || '',
    printedPage: e.printed_page || e.printedPage || '',
    primaryVerticalMarkets: e.primaryVerticalMarkets || e.primary_vertical_markets || [],
    relationshipSummary: e.relationship_summary || e.relationshipSummary || '',
    sourceDocument,
    sourceSection,
    evidenceUrl: (evidence.find(x => x && x.url) || {}).url || e.sourceUrl || e.source_url || '',
    evidenceLabel: sourceDocument && sourceSection ? `${sourceDocument} - ${sourceSection}` : sourceDocument || sourceSection || ''
  };
}

function normalizeBusinessUnitShape(dossier) {
  if (!dossier || typeof dossier !== 'object') return dossier || {};
  const raw = dossier.businessUnit || dossier.business_unit || dossier.businessunit || {};
  if (raw && typeof raw === 'object') {
    dossier.businessUnit = {
      name: raw.name || raw.operatingGroup || raw.operating_group || raw.businessUnit || raw.business_unit || '',
      parent: raw.parent || raw.parentOrganization || raw.parent_organization || raw.ownershipChain || raw.ownership_chain || '',
      confidence: raw.confidence || raw.evidenceConfidence || raw.evidence_confidence || '',
      rationale: raw.rationale || raw.relationshipSummary || raw.relationship_summary || raw.reason || '',
      sourceUrl: raw.sourceUrl || raw.source_url || raw.url || raw.evidenceUrl || raw.evidence_url || ''
    };
  }
  if (dossier.official_website && !dossier.officialSite) dossier.officialSite = dossier.official_website;
  if (dossier.official_site && !dossier.officialSite) dossier.officialSite = dossier.official_site;
  return dossier;
}

function cleanDossierDisplayText(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/Validate product catalog manually:\s*omitted unsupported product candidates because no reachable official product URL was returned/gi, 'Product catalog validation: excluded unsupported candidates because no reachable official product URL was returned')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^Next question\s*/i, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/(:)(\S)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

function isProductCatalogValidationNote(value) {
  const text = cleanDossierDisplayText(value);
  return /^Product catalog validation:/i.test(text)
    || /^Validate product catalog manually/i.test(text);
}

function normalizeProductValidationNotes(dossier) {
  if (!dossier || typeof dossier !== 'object') return dossier;
  const questions = Array.isArray(dossier.questions) ? dossier.questions : [];
  const productNotes = questions.filter(isProductCatalogValidationNote);
  if (productNotes.length && !dossier.productsEvidenceNote) {
    dossier.productsEvidenceNote = productNotes[0].replace(/^Product catalog validation:\s*/i, 'Product catalog validation note: ');
  }
  if (questions.length) dossier.questions = questions.filter(q => !isProductCatalogValidationNote(q));
  return dossier;
}

function sanitizeDossierText(value, key) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(item => sanitizeDossierText(item, key));
  if (typeof value === 'object') {
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) out[childKey] = sanitizeDossierText(childValue, childKey);
    return out;
  }
  if (typeof value !== 'string') return value;
  if (/url$|uri$|logo|domain/i.test(key || '')) return value.trim();
  return cleanDossierDisplayText(value);
}

function normalizeDossierForDisplay(dossier) {
  return normalizeProductValidationNotes(normalizeBusinessUnitShape(sanitizeDossierText(dossier || {}, '')));
}

function loadCsiDataset() {
  const generated = readJsonIfExists(DATASET_PATH) || readJsonIfExists(findLatestGeneratedRegistry());
  const seed = readJsonIfExists(SEED_DATASET_PATH) || { operatingGroups: [], entities: [] };
  const aifGrounding = readJsonIfExists(AIF_GROUNDING_PATH) || { operatingGroups: [], entities: [] };
  const sourcePath = generated ? (fs.existsSync(DATASET_PATH) ? DATASET_PATH : findLatestGeneratedRegistry()) : SEED_DATASET_PATH;
  const entities = [];
  const groups = [];
  const seen = new Set();

  const addEntity = item => {
    if (!item) return;
    const key = [norm(item.canonicalName), norm(item.legalName), norm(item.operatingGroup), norm(item.jurisdiction), domainFromUrl(item.officialWebsite)].filter(Boolean).join('|');
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    entities.push(item);
    if (item.entityType === 'operating_group' || item.relationshipToCsi === 'operating_group_of') groups.push(item);
  };

  const ingest = raw => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      for (const e of raw) addEntity(normalizeDatasetEntity(e));
      return;
    }
    for (const g of (raw.operatingGroups || [])) addEntity(normalizeDatasetEntity(g, g.name));
    for (const e of (raw.entities || [])) addEntity(normalizeDatasetEntity(e));
  };

  ingest(seed);
  ingest(aifGrounding);
  ingest(generated);

  const deleted = readDeletedEntityRegistry();
  const isDeleted = item => deleted.keys.has(entityDeleteKey(item.canonicalName, item.operatingGroup)) || deleted.keys.has(entityDeleteKey(item.canonicalName, '*'));
  const activeEntities = entities.filter(item => !isDeleted(item));
  const activeGroups = groups.filter(item => !isDeleted(item));

  const groupNames = new Set(activeGroups.map(g => norm(g.operatingGroup || g.canonicalName)));
  const grouped = activeGroups.map(g => ({
    name: g.operatingGroup || g.canonicalName,
    officialWebsite: g.officialWebsite,
    officialDomain: g.officialDomain,
    count: activeEntities.filter(e => norm(e.operatingGroup) === norm(g.operatingGroup || g.canonicalName)).length
  })).sort((a, b) => a.name.localeCompare(b.name));
  const suggestions = activeEntities.map(item => {
    const names = [item.canonicalName, item.legalName, ...(item.aliases || [])].filter(Boolean);
    return { item, names, normalizedNames: names.map(norm).filter(Boolean) };
  });

  return {
    sourcePath,
    generated: Boolean(generated),
    loadedAt: new Date().toISOString(),
    aifGrounding: Boolean(aifGrounding && ((aifGrounding.entities || []).length || (aifGrounding.operatingGroups || []).length)),
    entityCount: activeEntities.length,
    groupCount: groupNames.size || grouped.length,
    groups: grouped,
    entities: activeEntities,
    suggestions
  };
}

function dataset() {
  if (!datasetCache) datasetCache = loadCsiDataset();
  return datasetCache;
}

function datasetSourceLabel(item, ds) {
  if (item && item.sourceDocument) return item.sourceDocument;
  return ds && ds.generated ? 'generated-registry' : 'seed-registry';
}

function findDatasetMatch(entityName, dossier) {
  const ds = dataset();
  const wanted = norm(entityName);
  const siteDomain = domainFromUrl(dossier && (dossier.officialSite || dossier.officialWebsite));
  if (!wanted && !siteDomain) return null;
  let best = null;
  let bestScore = 0;
  for (const e of ds.entities) {
    const names = [e.canonicalName, e.legalName, ...(e.aliases || [])].map(norm).filter(Boolean);
    let score = 0;
    if (wanted && names.some(n => n === wanted)) score = 100;
    else if (wanted && names.some(n => n.includes(wanted) || wanted.includes(n))) score = 70;
    if (siteDomain && e.officialDomain && siteDomain === e.officialDomain) score = Math.max(score, 90);
    if (!score) continue;
    if (e.sourceDocument) score += 10;
    if (e.officialWebsite) score += 5;
    if (score > bestScore) {
      best = e;
      bestScore = score;
    }
  }
  return best;
}

function businessUnitFromDatasetMatch(match) {
  if (!match || !match.operatingGroup) return null;
  return {
    name: match.operatingGroup,
    parent: match.directParent || ('Constellation Software > ' + match.operatingGroup),
    confidence: match.confidence === 'high' ? 'High' : 'Medium',
    rationale: 'Mapped from the CSI entity dataset using ' + match.canonicalName + ' (' + (match.relationshipToCsi || match.entityType || 'portfolio relationship') + '). ' + (match.relationshipSummary || 'Validate against the dataset source and public portfolio evidence.'),
    sourceUrl: match.evidenceUrl || match.officialWebsite || ''
  };
}

function escapeRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function knownOperatingGroups() {
  const ds = dataset();
  const byName = new Map();
  for (const g of ds.groups || []) {
    const key = norm(g.name);
    if (!key) continue;
    byName.set(key, { name: g.name, officialWebsite: g.officialWebsite || '', officialDomain: g.officialDomain || '', aliases: [] });
  }
  for (const e of ds.entities || []) {
    if (!e.operatingGroup) continue;
    const key = norm(e.operatingGroup);
    if (!byName.has(key)) byName.set(key, { name: e.operatingGroup, officialWebsite: '', officialDomain: '', aliases: [] });
    const group = byName.get(key);
    if (e.entityType === 'operating_group' || e.relationshipToCsi === 'operating_group_of' || e.relationshipToCsi === 'controlled_by' || e.relationshipToCsi === 'public_subsidiary') {
      group.officialWebsite = group.officialWebsite || e.officialWebsite || '';
      group.officialDomain = group.officialDomain || e.officialDomain || '';
      group.aliases.push(e.canonicalName, e.legalName, ...(e.aliases || []));
    }
  }
  return [...byName.values()].map(g => ({ ...g, aliases: [...new Set([g.name, ...(g.aliases || [])].filter(Boolean))] }));
}

function collectBusinessUnitEvidence(dossier) {
  const urls = [];
  const text = [];
  const addText = v => { if (v !== undefined && v !== null) text.push(typeof v === 'string' ? v : JSON.stringify(v)); };
  const addUrl = v => { if (v) urls.push(String(v)); };
  const bu = dossier && dossier.businessUnit || {};
  // Only count the model's business-unit claim when it includes a source URL;
  // otherwise use external dossier fields so unsupported guesses do not pin.
  addUrl(bu.sourceUrl);
  if (bu.sourceUrl) addText([bu.name, bu.parent, bu.rationale]);
  addText(dossier && dossier.badges); addText(dossier && dossier.facts); addText(dossier && dossier.financial);
  addText(dossier && dossier.sources);
  for (const s of (Array.isArray(dossier && dossier.sources) ? dossier.sources : [])) {
    addText(s && s.title); addUrl(s && s.url);
  }
  return { text: text.join(' ').toLowerCase(), urls };
}

function inferBusinessUnitFromEvidence(dossier) {
  const { text, urls } = collectBusinessUnitEvidence(dossier);
  const groups = knownOperatingGroups();
  let best = null;
  for (const g of groups) {
    let score = 0;
    let sourceUrl = '';
    for (const u of urls) {
      const domain = domainFromUrl(u);
      if (domainMatches(domain, g.officialDomain)) { score += 6; sourceUrl = sourceUrl || u; }
      const urlText = u.toLowerCase();
      for (const alias of g.aliases) {
        const normalizedAlias = norm(alias).replace(/\s+/g, '-');
        if (normalizedAlias && urlText.includes(normalizedAlias)) { score += 2; sourceUrl = sourceUrl || u; }
      }
    }
    for (const alias of g.aliases) {
      const clean = String(alias || '').trim();
      if (clean.length < 5) continue;
      const re = new RegExp('(^|[^a-z0-9])' + escapeRegex(clean.toLowerCase()) + '([^a-z0-9]|$)');
      if (re.test(text)) score += clean === g.name ? 4 : 2;
    }
    if (!best || score > best.score) best = { group: g, score, sourceUrl };
  }
  if (!best || best.score < 4) return null;
  return {
    name: best.group.name,
    parent: 'Constellation Software > ' + best.group.name,
    confidence: best.score >= 6 ? 'High' : 'Medium',
    rationale: 'Mapped from public evidence in the returned dossier that references ' + best.group.name + '. Validate against the operating-group portfolio or acquisition announcement.',
    sourceUrl: best.sourceUrl || best.group.officialWebsite || ''
  };
}

// Rich "deep research profile" schema, modelled on a detailed analyst dossier.
const SCHEMA_SPEC = `{
  "tagline": "one-sentence plain-English description of what the entity does",
  "officialSite": "best official website URL (https://...) or empty string",
  "badges": ["3-5 very short tags: primary sector, parent/ownership group, geography, evidence quality"],
  "confidence": "short confidence statement, e.g. 'High product / bounded cloud'",
  "businessUnit": {
    "name": "the CSI operating group / business unit this entity belongs to, e.g. 'Volaris Group', 'Harris Computer', 'Jonas Software', 'Vela Software', 'Perseus Group', 'Topicus', or 'Unknown — validate'",
    "parent": "parent organization / ownership chain, e.g. 'Constellation Software > Volaris Group', or empty if not public",
    "confidence": "High / Medium / Low based on public evidence",
    "rationale": "1-2 sentences explaining why this entity is mapped to this business unit; cite acquisition/portfolio evidence when public",
    "sourceUrl": "source URL for the business-unit mapping when available, else empty"
  },
  "facts": [{"label": "Founded", "value": "..."}, {"label": "Headquarters", "value": "..."}, {"label": "Ownership", "value": "..."}, {"label": "Primary market", "value": "..."}, {"label": "Delivery / hosting signal", "value": "..."}, {"label": "Financial disclosure", "value": "..."}],
  "engagementRouting": {
    "cohort": "recommended owner, e.g. 'MSFT Account Team', 'Volaris Cohort', 'Multi-Cloud Review', 'Customer-Led'",
    "cloudSignal": "short cloud signal, e.g. 'Azure hosted', 'Cloud — host undisclosed', 'Azure + AWS'",
    "aiTooling": "GHCP / Cursor / Claude adoption status, e.g. 'Unknown — validate internally'",
    "azureLandingZone": "e.g. 'Validate Existing', 'Public Evidence Insufficient'",
    "csiSubscription": "e.g. 'Not Assigned — internal only'",
    "evidenceConfidence": "e.g. 'High product / bounded cloud'",
    "notes": "2-3 sentence owner/notes paragraph explaining the recommended engagement route and what to validate"
  },
  "software": ["3-5 bullets: software, products and services offered"],
  "products": [{"name": "exact public product / platform / module / service name from the entity's official catalog", "category": "short category such as POS, ERP, analytics, payments, scheduling, compliance", "description": "1-2 sentences on what the official source says this offering does", "targetUsers": "primary buyer/user segment or industry from public evidence", "sourceUrl": "official product/service page URL actually retrieved, else empty", "evidence": "short quote or page-title evidence from the source", "confidence": "High only for official product pages; Medium for official company pages; Low otherwise", "forumFeedback": [{"source": "Reddit / G2 / Capterra / TrustRadius / Stack Overflow / other public forum or review community", "sentiment": "Positive / Mixed / Negative / Neutral", "summary": "one concise, non-quoted summary of the public user feedback theme", "url": "real retrieved URL for the feedback source, else empty"}]}],
  "technical": ["3-5 bullets: public technical stack and architecture signals; never invent languages/db/host — say 'not publicly disclosed'"],
  "market": ["3-5 bullets: customers, market and operating scale"],
  "financial": ["3-5 bullets: ownership and financial information; say so when figures are not public"],
  "leadership": [{"name": "person name", "role": "title, e.g. CEO/CTO/VP Eng", "note": "one short relevant detail or empty", "sourceUrl": "source URL for this person / role when available, else empty", "linkedinUrl": "LinkedIn profile URL when retrieved and confidently matched, else empty"}],
  "people": [{"name": "publicly discoverable employee, executive, founder, board/advisor or department leader", "role": "title or function", "group": "Leadership / Product / Technology / Sales / Customer Success / Clinical / Board / Other", "note": "short public context or why this person matters", "sourceUrl": "source URL for this person when available, else empty", "linkedinUrl": "LinkedIn profile URL when retrieved and confidently matched, else empty", "confidence": "High / Medium / Low"}],
  "competitors": [{"name": "competitor or alternative product", "note": "one line on how they compare or overlap", "sourceUrl": "source URL for this competitor / comparison when available, else empty"}],
  "partnerships": ["3-5 bullets: named technology partners, integrations, ISV alliances, marketplace listings, resellers"],
  "recentSignals": [{"date": "approx date or period (e.g. 'Mar 2026', '2025')", "signal": "concrete recent event: funding, M&A, leadership change, product launch, expansion, layoffs, cloud migration", "implication": "one line on why it matters for engagement", "sourceUrl": "source URL for this signal when available, else empty"}],
  "buyingSignals": ["3-5 bullets: concrete buying / propensity signals — hiring for cloud/AI roles, modernization initiatives, contract renewals, tech-debt language, compliance pushes; tie each to a Microsoft/Azure angle"],
  "industry": {
    "sector": "the specific industry / vertical the entity competes in (e.g. 'hospitality POS software', 'marine ERP')",
    "marketSize": "current industry/vertical market size for the sector above, not the searched entity's revenue or company size, with figure and year if public (e.g. '~$X.XB global in 2025'); say 'not publicly quantified' if the sector market is unknown",
    "marketSizeSourceUrl": "source URL for the market-size figure when available, else empty",
    "historicalGrowth": "one or two sentences on how the market has grown historically, with rates/periods if available",
    "historicalGrowthSourceUrl": "source URL for historical growth when available, else empty",
    "projectedGrowth": "forward CAGR / projection with horizon if available (e.g. '~8% CAGR through 2030'); say so if not public",
    "projectedGrowthSourceUrl": "source URL for projected growth when available, else empty",
    "trends": ["3-5 bullets: key industry trends shaping demand (cloud migration, consolidation, regulation, AI, changing buyer behaviour)"],
    "positioning": "2-3 sentences on where this entity sits in the market — leader, niche specialist, challenger, consolidator — and on what basis",
    "competitiveAdvantages": ["3-5 bullets: the entity's durable advantages (installed base, switching costs, domain depth, integrations, ownership/capital)"],
    "threats": ["3-5 bullets: competitive and structural threats (new entrants, platform shifts, pricing pressure, substitution, regulation)"]
  },
  "salesMarketingStrategy": {
    "growthThesis": "2-3 sentence AI-built sales and marketing thesis for how this entity can grow using its products, market position, public signals and industry trends",
    "targetSegments": [{"segment": "specific buyer/customer segment", "whyNow": "why this segment is timely based on market or entity signals", "message": "buyer-facing message or value proposition"}],
    "salesPlays": [{"play": "named sales motion", "trigger": "source-backed buying trigger or account signal", "action": "recommended seller action", "metric": "practical success metric"}],
    "marketingPlays": [{"campaign": "campaign or demand-generation idea", "audience": "target audience", "message": "core market message", "channel": "recommended channel such as webinar, partner marketplace, industry event, email, analyst content"}],
    "industryPoints": ["4-6 concise buyer-facing industry points to use in sales outreach and account planning"],
    "marketplaceTrends": ["4-6 latest marketplace trends shaping demand, competition, channels, partner ecosystems or buyer expectations"],
    "partnerAngles": ["2-4 ecosystem, integration, operating-group, channel or marketplace angles for growth"],
    "sourceUrls": ["real URLs retrieved and used as evidence for the growth strategy"]
  },
  "aiImpact": {
    "summary": "2-3 sentence read on how artificial intelligence is reshaping this entity and its industry",
    "opportunities": ["3-5 bullets: concrete AI opportunities for the entity (new features, copilots, automation, analytics, new revenue)"],
    "efficiencies": ["3-4 bullets: operational efficiencies AI can unlock (support deflection, code modernization, document processing, dev productivity)"],
    "disruption": ["2-4 bullets: how AI could disrupt the industry or the entity's model (commoditization, AI-native competitors, changing buyer expectations)"],
    "competitiveRisks": ["2-4 bullets: AI-driven competitive risks if the entity moves too slowly"],
    "investments": ["2-4 bullets: investments required to adopt AI (data readiness, platform, talent, governance, Azure AI/OpenAI services)"],
    "readiness": {"level": "short rating e.g. 'Early', 'Developing', 'Advanced', 'Unknown — validate'", "note": "one or two sentences justifying the AI-adoption readiness rating based on public evidence"}
  },
  "opportunity": ["3-5 bullets: Azure, AI and developer-tooling opportunities"],
  "questions": ["3-5 bullets: priority diligence questions to validate internally"],
  "cloud": {
    "status": "short cloud status, e.g. 'System Five on Cloud hosted on Microsoft Azure'",
    "providers": ["named cloud providers / hosting signals, or empty if undisclosed"],
    "verifiedEvidence": ["2-4 bullets of verified public cloud evidence"],
    "caseStudies": ["1-3 bullets describing public case studies / customer references"],
    "correlated": ["1-3 bullets of interesting information correlated to cloud"]
  },
  "missingData": {
    "strategy": "short explanation of how missing fields were handled: source-backed completion first, reference/cache reuse second, benchmark estimates only when clearly labelled",
    "completenessScore": "0-100 estimate based on verified source coverage, products, ownership, market stats and AI/technical coverage",
    "verifiedFields": ["fields populated from official/source-backed evidence"],
    "completedFromReference": ["fields completed from curated CSI reference data, cached dossiers, or investor documents"],
    "stillMissing": [{"field": "field name", "reason": "why it remains missing", "recommendedTechnique": "official-source search / reference-table lookup / nearest-peer benchmark / human validation"}],
    "benchmarkEstimates": [{"field": "field name", "method": "nearest-peer / sector benchmark / not used", "value": "clearly labelled estimate or empty", "caveat": "why this is not a verified fact"}]
  },
  "caveat": "one-sentence confidence and caveat note (what is verified vs not public)",
  "sources": [{"title": "short source title", "url": "https://real-url-you-actually-used"}]
}`;

const AGENT_INSTRUCTIONS = [
  'You are a senior technical due-diligence analyst for CSI/Volaris producing a detailed, board-ready entity research dossier.',
  'Use the Bing grounding tool aggressively and run MANY distinct searches before answering: (1) the official company/product site, (2) exact product/service pages and product navigation pages, (3) product & technical documentation, (4) security/privacy/sub-processor pages and status pages, (5) parent/ownership and acquisition news, (6) customer case studies, (7) cloud/hosting and hyperscaler signals (Azure/AWS/GCP), (8) recent news (last 18 months), (9) leadership / executive team / public people graph (LinkedIn, about pages, press, conference speaker pages, author pages), (10) competitors and alternatives, (11) technology partners / integrations / marketplace listings, (12) hiring/jobs pages for technology and modernization signals, (13) industry / market reports for the entity\'s sector (market size, growth rate, CAGR, analyst outlook), (14) artificial-intelligence adoption and disruption in that sector and by the entity itself, and (15) sales, marketing, channel, partner-marketplace and go-to-market signals for the entity\'s sector.',
  'Be rich, specific and concrete: name real products, customers, regions, owners, executives, competitors and sources. Prefer facts you can support from search results.',
  'For "businessUnit", identify which CSI operating group / business unit the entity belongs to and show the ownership chain. Search acquisition announcements, CSI / operating-group portfolio pages, entity footer/legal pages, parent-company pages, and press releases. Populate sourceUrl only with an acquisition, portfolio, or official ownership source that supports the mapping. Do not infer the group from industry, customers, geography, or generic CSI mentions. If the mapping is not public or ambiguous, return "Unknown — validate" with Low confidence and explain the evidence gap.',
  'For "products", perform a dedicated exhaustive product-catalog pass. Search queries should include the entity name with "products", "solutions", "modules", "services", "platform", "pricing", "docs", "all products", "product catalog", and "site:<official-domain>". Include every distinct source-backed offering you can find on an official entity site, official docs/support site, official marketplace/listing, or official parent-company portfolio page, up to the schema/product validation limit. Do not stop at a representative sample when more official products are visible. Do not infer modules from generic capabilities; do not invent URLs; do not list customers, industries, integrations, payment partners, or competitors as products. If an offering lacks a retrieved source URL, omit it from products and mention the evidence gap in questions instead. For each included product, run public feedback searches using the exact product name plus "reddit", "forum", "reviews", "complaints", "G2", "Capterra", "TrustRadius", "Stack Overflow", and relevant industry community terms. Summarize only public, source-backed feedback themes in forumFeedback; include the feedback URL and sentiment, and say no public forum feedback found by leaving forumFeedback empty rather than inventing it.',
  'For "industry" provide a grounded view of the entity\'s industry / vertical market, not the entity\'s own revenue or company size: real sector market-size figures and growth/CAGR with years when public (cite the source), concrete trends, honest market positioning, durable competitive advantages and real threats. If the sector market-size figure is not public, say "not publicly quantified" rather than inventing one.',
  'For "salesMarketingStrategy", use AI analysis over the source-backed entity profile to build a practical growth strategy: target segments, sales plays, marketing plays, buyer-facing industry points, latest marketplace trends, and partner/channel angles. Tie each recommendation to the entity\'s products, industry, public signals, competitors, marketplace listings, AI impact and CSI/operating-group context. Do not invent private pipeline, customer names, budgets or financial forecasts; use public evidence and label assumptions as strategy hypotheses.',
  'For "aiImpact" analyse how artificial intelligence affects BOTH the entity and its industry: concrete opportunities, operational efficiencies, disruption risk, competitive risks of inaction, the investments required to adopt AI, and an evidence-based readiness rating for the entity\'s ability to adopt AI.',
  'For "missingData", use the right missing-data technique for this domain. Do NOT use KNN/MICE/SVD/random-forest style imputation to create factual claims such as ownership, products, executives, financials, cloud provider or logo. Those fields must be source-backed or marked missing. Use reference/cache/investor data to complete known CSI fields. Use nearest-peer or sector benchmarking only for clearly labelled analytical estimates, never as verified facts. Explain what remains missing and the next retrieval/validation step.',
  'For "leadership" name real executives with their titles when public. For "people", collect a broader public people map by searching the public internet for the entity plus leadership, team, people, management, executive, founder, product, engineering, sales, customer success, advisor, board, LinkedIn, speaker, author, conference, webinar, press release, and "site:<official-domain>" queries. Include potential employees or associated people only when a public source clearly ties the person to the entity. Populate linkedinUrl only when a retrieved LinkedIn result confidently matches the same person and entity; otherwise leave it empty so the UI can show a LinkedIn search link. Do not invent employees or expose private contact data. For "competitors" name real competing products/companies. For "recentSignals" capture concrete, recent, dated events and what they imply. For "buyingSignals" surface propensity indicators (cloud/AI hiring, modernization, renewals, compliance) and tie each to a Microsoft/Azure angle.',
  'Where the schema includes sourceUrl fields, populate them with real https URLs retrieved by Bing. Also include real URLs inline in bullets when that makes the evidence easier to inspect.',
  'Evidence discipline: never fabricate a hosting platform, programming language, database, financial figure, executive name or partnership. If the public web does not disclose something, return an empty array or explicitly say it is "not publicly disclosed" and turn it into a diligence question instead of guessing.',
  'For the "sources" array, include only real URLs you actually retrieved via the Bing tool.',
  'Respond with ONLY a single valid JSON object (no markdown fences, no prose) that exactly matches this shape: ' + SCHEMA_SPEC,
  'Emit strictly valid JSON: double-quoted keys and string values, escape any quotes inside strings, no trailing commas, no comments, and no inline citation markers.',
  'Every array should have multiple detailed entries where the evidence allows. Keep each bullet to one or two full sentences.'
].join(' ');

const AGENTIC_WORKLOAD_MODEL_VERSION = '2026-06-30.v1';

function workflowEndpoint(req, route) {
  const proto = req.headers['x-forwarded-proto'] || (isLocalRequest(req) ? 'http' : 'https');
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'csi-proxy-ca-18145.azurewebsites.net';
  return `${proto}://${host}${route}`;
}

function agenticLaunchEnvelopeSample(entityName, operatingGroup) {
  const entity = cleanDossierDisplayText(entityName || 'SmartWorks');
  const group = cleanDossierDisplayText(operatingGroup || 'Harris Computer');
  return {
    workloadType: 'csi.entity-intelligence.workflow-launch',
    modelVersion: AGENTIC_WORKLOAD_MODEL_VERSION,
    correlationId: 'wf-' + keySlug(entity) + '-20260630-001',
    requestedAt: '2026-06-30T00:00:00.000Z',
    intent: 'research_entity',
    priority: 'normal',
    subject: {
      entityName: entity,
      operatingGroup: group,
      parentChain: group ? `Constellation Software > ${group}` : '',
      sourceSystem: 'CSI Entity Intelligence',
      confidence: 'validate_with_sources'
    },
    inputs: {
      platform: 'Unknown / discovery required',
      tone: 'Executive business assessment',
      notes: `Launch an agentic research workflow for ${entity}. Validate ownership, products, public sources, AI impact, cloud signals, people, competitors, and sales actions.`,
      refresh: false
    },
    dataRequirements: [
      'entity_dossier',
      'business_unit_mapping',
      'official_products',
      'source_urls',
      'ai_impact',
      'sales_marketing_strategy',
      'missing_data'
    ],
    launchActions: [
      {
        actionId: 'extract-entity-dossier',
        method: 'POST',
        endpoint: '/api/extract',
        body: { entity, platform: 'Unknown / discovery required', tone: 'Executive business assessment', notes: '', refresh: false },
        produces: ['entityDossier', 'usage', 'cache', 'referenceStore']
      },
      {
        actionId: 'lookup-entity-reference',
        method: 'GET',
        endpoint: `/api/reference?type=entity&q=${encodeURIComponent(entity)}`,
        produces: ['referenceItems']
      },
      {
        actionId: 'search-investor-documents',
        method: 'GET',
        endpoint: `/api/investor-search?q=${encodeURIComponent(entity)}&top=5`,
        produces: ['investorEvidence']
      }
    ],
    workflowOutputs: {
      recommendedNextStep: 'Create CRM/account-planning task, assign owner, attach source-backed dossier, and queue missing-data validation.',
      handoffTargets: ['account_planning', 'technical_discovery', 'data_quality_review'],
      auditFields: ['correlationId', 'modelVersion', 'subject.entityName', 'sources', 'missingData', 'usage']
    }
  };
}

function queryAgenticWorkloadModel(req) {
  const url = new URL(req.url, 'http://localhost');
  const entity = url.searchParams.get('entity') || 'SmartWorks';
  const group = url.searchParams.get('group') || 'Harris Computer';
  const launchSample = agenticLaunchEnvelopeSample(entity, group);
  return {
    ok: true,
    modelVersion: AGENTIC_WORKLOAD_MODEL_VERSION,
    name: 'CSI Agentic Workload API Data Model',
    purpose: 'A stable contract for agents to discover CSI entity data, request source-backed dossiers, and launch downstream account-planning, diligence, enrichment, and data-quality workflows.',
    baseUrl: workflowEndpoint(req, ''),
    supportedWorkloads: [
      'research_entity',
      'refresh_entity_research',
      'lookup_reference_mapping',
      'search_investor_evidence',
      'review_acquisition_signals',
      'submit_data_quality_feedback'
    ],
    endpoints: [
      { method: 'GET', route: '/api/agentic-workload-model', description: 'Returns this contract and sample workflow launch payloads.' },
      { method: 'POST', route: '/api/extract', description: 'Launches grounded entity research and returns the full dossier.' },
      { method: 'GET', route: '/api/entity-suggestions?q={query}&top={n}', description: 'Finds canonical entity names for agent subject resolution.' },
      { method: 'GET', route: '/api/dossier-cache?q={entity}&includeDossier=true', description: 'Reads cached dossier metadata or full dossier when configured.' },
      { method: 'GET', route: '/api/reference?type=entity&q={entity}', description: 'Reads deterministic CSI reference mappings from Azure Table Storage when configured.' },
      { method: 'GET', route: '/api/investor-search?q={query}&top={n}', description: 'Searches indexed CSI investor documents for evidence snippets.' },
      { method: 'GET', route: '/api/vertical-markets', description: 'Returns operating groups, markets, vertical entities, jurisdictions, and financial-market slices.' },
      { method: 'GET', route: '/api/csi-acquisition-intelligence?months={n}&year={yyyy}', description: 'Returns acquisition/news scan signals for workflow triage.' },
      { method: 'POST', route: '/api/data-quality-feedback', description: 'Submits corrections or source-backed data quality issues.' }
    ],
    schemas: {
      workflowLaunchEnvelope: {
        workloadType: 'string: csi.entity-intelligence.workflow-launch',
        modelVersion: 'string',
        correlationId: 'string: caller supplied idempotency / trace id',
        requestedAt: 'string: ISO-8601 timestamp',
        intent: 'research_entity | refresh_entity_research | lookup_reference_mapping | search_investor_evidence | review_acquisition_signals | submit_data_quality_feedback',
        priority: 'low | normal | high',
        subject: {
          entityName: 'string: required for entity workflows',
          operatingGroup: 'string: optional but recommended when known',
          parentChain: 'string',
          sourceSystem: 'string',
          confidence: 'source_backed | validate_with_sources | unknown'
        },
        inputs: {
          platform: 'string: suspected platform or Unknown / discovery required',
          tone: 'string: output style for /api/extract',
          notes: 'string: analyst or agent context',
          refresh: 'boolean: bypass cache when true'
        },
        dataRequirements: ['string: expected evidence/data sections'],
        launchActions: [{ actionId: 'string', method: 'GET | POST', endpoint: 'string', body: 'object', produces: ['string'] }],
        workflowOutputs: { recommendedNextStep: 'string', handoffTargets: ['string'], auditFields: ['string'] }
      },
      extractRequest: {
        entity: 'string: required',
        platform: 'string: optional',
        tone: 'string: optional',
        notes: 'string: optional',
        refresh: 'boolean: optional'
      },
      dossierCoreResponse: {
        tagline: 'string',
        officialSite: 'string',
        businessUnit: { name: 'string', parent: 'string', confidence: 'High | Medium | Low', rationale: 'string', sourceUrl: 'string' },
        products: [{ name: 'string', category: 'string', description: 'string', sourceUrl: 'string', confidence: 'string' }],
        industry: { sector: 'string', marketSize: 'string', projectedGrowth: 'string', trends: ['string'] },
        salesMarketingStrategy: { growthThesis: 'string', targetSegments: ['object'], salesPlays: ['object'], marketingPlays: ['object'] },
        aiImpact: { summary: 'string', opportunities: ['string'], efficiencies: ['string'], disruption: ['string'], readiness: 'object' },
        missingData: { completenessScore: 'number', verifiedFields: ['string'], stillMissing: ['object'], recommendedNextStep: 'string' },
        sources: [{ title: 'string', url: 'string' }],
        usage: { foundry: 'object', phi: ['object'], totalTokens: 'number' },
        cache: 'object',
        referenceStore: 'object'
      }
    },
    samples: {
      launchEnvelope: launchSample,
      curlResearchEntity: `curl -s -X POST ${workflowEndpoint(req, '/api/extract')} -H "Content-Type: application/json" -d "{\"entity\":\"${launchSample.subject.entityName}\",\"platform\":\"Unknown / discovery required\",\"tone\":\"Executive business assessment\",\"notes\":\"Launch account-planning workflow after dossier returns.\",\"refresh\":false}"`,
      curlCachedDossier: `curl -s "${workflowEndpoint(req, '/api/dossier-cache')}?q=${encodeURIComponent(launchSample.subject.entityName)}&includeDossier=true"`,
      curlReferenceLookup: `curl -s "${workflowEndpoint(req, '/api/reference')}?type=entity&q=${encodeURIComponent(launchSample.subject.entityName)}"`,
      workflowEvent: {
        type: 'csi.workflow.launch.requested',
        source: 'agentic-orchestrator',
        subject: launchSample.subject,
        data: launchSample,
        expectedConsumerBehavior: 'Resolve subject, call launchActions in order, store auditFields, then hand off workflowOutputs to the target system.'
      }
    }
  };
}

let agentPromise = null;
function getAgent() {
  if (!agentPromise) {
    agentPromise = (async () => {
      const bing = ToolUtility.createBingGroundingTool([{ connectionId: BING_CONNECTION_ID }]);
      return await project.agents.createAgent(MODEL_DEPLOYMENT, {
        name: 'csi-research-agent',
        instructions: AGENT_INSTRUCTIONS,
        tools: [bing.definition]
      });
    })().catch(err => { agentPromise = null; throw err; });
  }
  return agentPromise;
}

function extractJson(text) {
  if (text && typeof text === 'object') return text;
  if (!text) return {};
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first !== -1 && last !== -1) t = t.slice(first, last + 1);
  // Strip Bing grounding citation markers (e.g. 【12†source】) that can leak in.
  t = t.replace(/【[^】]*】/g, '');
  try {
    return JSON.parse(t);
  } catch (e) {
    return JSON.parse(repairJson(t));
  }
}

function agentTextValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(agentTextValue).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    for (const key of ['value', 'text', 'content']) {
      const nested = agentTextValue(value[key]);
      if (nested) return nested;
    }
    return JSON.stringify(value);
  }
  return String(value);
}

// Best-effort repair of almost-valid JSON returned by the model: trailing /
// duplicate commas, stray control characters, and truncation (unbalanced
// braces/brackets or an unterminated string at the end).
function repairJson(input) {
  let t = String(input)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/,\s*,/g, ',')
    // Drop a dangling "key": that has no value before a closing } or ].
    .replace(/"(?:[^"\\]|\\.)*"\s*:\s*(?=[}\]])/g, '')
    .replace(/,(\s*[}\]])/g, '$1');
  for (let attempt = 0; attempt < 8; attempt++) {
    try { return JSON.parse(closeStructures(t)); }
    catch (e) {
      const m = /position (\d+)/.exec(e.message || '');
      if (!m) break;
      const pos = Number(m[1]);
      // Cut just before the offending token, then strip any dangling
      // property key / colon / comma left at the new end.
      t = t.slice(0, pos)
        .replace(/[\s,]*"[^"]*"\s*:?\s*$/, '')
        .replace(/[\s,:]+$/, '');
      if (!t) break;
    }
  }
  return JSON.parse(closeStructures(t));
}

// Append any closers needed to balance a (possibly truncated) JSON fragment.
function closeStructures(s) {
  let inStr = false, escaped = false;
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = s;
  if (inStr) out += '"';
  out = out.replace(/,\s*$/, '');
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i];
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function inferBusinessUnit(dossier, entityName) {
  const match = findDatasetMatch(entityName, dossier);
  const datasetUnit = businessUnitFromDatasetMatch(match);
  if (datasetUnit) return datasetUnit;

  const evidenceUnit = inferBusinessUnitFromEvidence(dossier);
  if (evidenceUnit) return evidenceUnit;

  const current = dossier && dossier.businessUnit;
  if (current && current.name && !/^unknown/i.test(current.name)) {
    return {
      name: 'Unknown — validate',
      parent: '',
      confidence: 'Low',
      rationale: 'The model suggested "' + current.name + '", but the proxy could not corroborate it against the CSI dataset or source-backed operating-group evidence. Validate against acquisition, portfolio, or operating-group sources.',
      sourceUrl: current.sourceUrl || ''
    };
  }
  return current || { name: 'Unknown — validate', parent: '', confidence: 'Low', rationale: 'Public evidence did not clearly map this entity to a CSI operating group.', sourceUrl: '' };
}

function hostRoot(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.').filter(Boolean);
    return parts.length > 2 ? parts.slice(-2).join('.') : host;
  } catch (_) {
    return '';
  }
}

function isSameOfficialHost(candidateUrl, officialSite) {
  const productHost = hostRoot(candidateUrl);
  const officialHost = hostRoot(officialSite);
  if (!productHost) return false;
  return !officialHost || productHost === officialHost;
}

async function urlIsReachable(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  const options = { redirect: 'follow', signal: AbortSignal.timeout(9000), headers: { 'User-Agent': 'Mozilla/5.0 (csi-extractor)' } };
  try {
    let r = await fetch(url, { ...options, method: 'HEAD' });
    if (r.status === 405 || r.status === 403) r = await fetch(url, { ...options, method: 'GET' });
    return r.status >= 200 && r.status < 400;
  } catch (_) {
    try {
      const r = await fetch(url, { ...options, method: 'GET' });
      return r.status >= 200 && r.status < 400;
    } catch (__) {
      return false;
    }
  }
}

function isSafePublicHttpUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (!/^https?:$/i.test(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '0.0.0.0' || host === '::1') return false;
    if (/^(127|10)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return false;
    const private172 = host.match(/^172\.(\d+)\./);
    if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return false;
    return true;
  } catch (_) {
    return false;
  }
}

async function urlStatus(url) {
  if (!isSafePublicHttpUrl(url)) return { url, ok: false, status: 0, hidden: true };
  const options = { redirect: 'follow', signal: AbortSignal.timeout(9000), headers: { 'User-Agent': 'Mozilla/5.0 (csi-extractor)' } };
  try {
    let r = await fetch(url, { ...options, method: 'HEAD' });
    if (r.status === 405 || r.status === 403) r = await fetch(url, { ...options, method: 'GET' });
    return { url, ok: r.status >= 200 && r.status < 400, status: r.status, hidden: r.status === 404 || r.status === 410 };
  } catch (_) {
    return { url, ok: false, status: 0, hidden: false };
  }
}

async function checkLinks(urls) {
  const unique = [...new Set((Array.isArray(urls) ? urls : []).map(v => String(v || '').trim()).filter(Boolean))].slice(0, 60);
  const results = await Promise.all(unique.map(urlStatus));
  return { results };
}

function absoluteUrl(href, baseUrl) {
  try { return new URL(href, baseUrl).toString().split('#')[0]; }
  catch (_) { return ''; }
}

function cleanText(s) {
  return decodeEntities(String(s || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function fetchHtml(url) {
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(7000), headers: { 'User-Agent': 'Mozilla/5.0 (csi-extractor)' } });
    if (!r.ok) return '';
    return (await r.text()).slice(0, 300000);
  } catch (_) {
    return '';
  }
}

function extractLinks(html, baseUrl, officialSite) {
  const links = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const url = absoluteUrl(m[1], baseUrl);
    if (!url || !isSameOfficialHost(url, officialSite)) continue;
    const text = cleanText(m[2]);
    links.push({ url, text });
  }
  return links;
}

function peoplePathScore(url, text) {
  const hay = (url + ' ' + (text || '')).toLowerCase();
  let score = 0;
  if (/\b(about|team|leadership|leaders|management|executive|executives|people|board|advisors|authors|speakers)\b/.test(hay)) score += 3;
  if (/\b(contact|support|login|privacy|terms|careers|jobs|blog|news|events|webinar|case-stud)/.test(hay)) score -= 2;
  if (/facebook|instagram|youtube|twitter|x\.com/.test(hay)) score -= 5;
  return score;
}

function personGroup(role) {
  const r = String(role || '').toLowerCase();
  if (/board|advisor|advisory/.test(r)) return 'Board / Advisor';
  if (/chief|ceo|cto|cfo|coo|president|founder|executive|general manager|managing director/.test(r)) return 'Leadership';
  if (/product|strategy|innovation/.test(r)) return 'Product';
  if (/technology|engineering|developer|architect|security|data|analytics|it\b|cio/.test(r)) return 'Technology';
  if (/clinical|medical|physician|nurse|care|domain/.test(r)) return 'Clinical / Domain';
  if (/sales|revenue|customer|success|account|marketing|growth/.test(r)) return 'Sales / Customer Success';
  return 'Other';
}

function looksLikePersonName(name) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (!/^[A-Z][A-Za-z'’-]+(?:\s+[A-Z][A-Za-z'’.\-]+){1,4}$/.test(clean)) return false;
  return !/\b(Company|Product|Solutions|Services|Privacy|Terms|Contact|Support|About|Leadership|Management|Team|Careers|News|Blog|Customer|Partner|Software|Healthcare|Education)\b/i.test(clean);
}

function extractPeopleFromHtml(html, url, entity) {
  const people = [];
  const page = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(h[1-6]|p|li|div|section|article|br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(page).replace(/\s+/g, ' ').trim();
  const roleWords = '(CEO|Chief [A-Za-z ]+ Officer|President|Founder|Co-Founder|Vice President|VP|Director|Head of [A-Za-z ]+|General Manager|Managing Director|CTO|CFO|COO|CIO|Advisor|Board Member|Product Manager|Engineering Manager|Clinical Lead|Sales Director|Customer Success)';
  const patterns = [
    new RegExp('\\b([A-Z][A-Za-z\'’-]+(?:\\s+[A-Z][A-Za-z\'’.\\-]+){1,4})\\s*(?:-|–|—|,|\\|)\\s*(' + roleWords + '[^.;]{0,90})', 'gi'),
    new RegExp('\\b(' + roleWords + '[^.;]{0,70})\\s*(?:-|–|—|,|\\|)\\s*([A-Z][A-Za-z\'’-]+(?:\\s+[A-Z][A-Za-z\'’.\\-]+){1,4})', 'gi')
  ];
  for (const pattern of patterns) {
    let m;
    while ((m = pattern.exec(text)) && people.length < 18) {
      const firstIsName = looksLikePersonName(m[1]);
      const name = firstIsName ? m[1] : m[2];
      const role = firstIsName ? m[2] : m[1];
      if (!looksLikePersonName(name)) continue;
      const cleanRole = cleanText(role).slice(0, 120);
      people.push({
        name: cleanText(name),
        role: cleanRole,
        group: personGroup(cleanRole),
        note: 'Potential public association found on the entity website for ' + entity + '.',
        sourceUrl: url,
        linkedinUrl: '',
        confidence: 'Medium - official-site text pattern'
      });
    }
  }
  return people;
}

function dedupePeople(rows) {
  const seen = new Map();
  for (const p of Array.isArray(rows) ? rows : []) {
    if (!p || !looksLikePersonName(p.name)) continue;
    const key = String(p.name).toLowerCase().replace(/[^a-z]/g, '');
    if (!seen.has(key)) seen.set(key, p);
    else seen.set(key, { ...seen.get(key), ...Object.fromEntries(Object.entries(p).filter(([, v]) => v)) });
  }
  return [...seen.values()];
}

async function scanOfficialSite(officialSite, entity, maxPages = 8) {
  if (!officialSite || !isSafePublicHttpUrl(officialSite)) return null;
  const root = absoluteUrl('/', officialSite);
  const queue = [root, absoluteUrl('/about/', root), absoluteUrl('/team/', root), absoluteUrl('/leadership/', root), absoluteUrl('/management/', root), absoluteUrl('/people/', root)].filter(Boolean);
  const seen = new Set();
  const pages = [];
  const people = [];
  while (queue.length && seen.size < maxPages) {
    const url = queue.shift();
    if (!url || seen.has(url) || !isSameOfficialHost(url, officialSite)) continue;
    seen.add(url);
    const html = await fetchHtml(url);
    if (!html) continue;
    const title = pageTitle(html) || url;
    const description = firstDescription(html, title);
    pages.push({ title, url, description });
    for (const p of extractPeopleFromHtml(html, url, entity)) people.push(p);
    for (const link of extractLinks(html, url, officialSite)) {
      if (queue.length >= 16) break;
      if (peoplePathScore(link.url, link.text) > 0 && !seen.has(link.url)) queue.push(link.url);
    }
    await sleep(250);
  }
  return { officialSite: root, pages, people: dedupePeople(people).slice(0, 25), scannedAt: new Date().toISOString() };
}

function mergeOfficialSiteScan(dossier, scan) {
  if (!scan) return dossier;
  dossier.officialSiteScan = scan;
  const people = dedupePeople([...(Array.isArray(dossier.people) ? dossier.people : []), ...scan.people]);
  dossier.people = people;
  const leadership = dedupePeople([...(Array.isArray(dossier.leadership) ? dossier.leadership : []), ...people.filter(p => p.group === 'Leadership').slice(0, 8)]);
  dossier.leadership = leadership;
  const sources = Array.isArray(dossier.sources) ? dossier.sources : [];
  for (const page of scan.pages.slice(0, 5)) {
    if (!sources.some(s => s && s.url === page.url)) sources.push({ title: page.title || 'Official site page', url: page.url });
  }
  dossier.sources = sources;
  return dossier;
}

function productPathScore(url, text) {
  let score = 0;
  const hay = (url + ' ' + (text || '')).toLowerCase();
  if (/\b(product|products|solution|solutions|service|services|platform|software|module|suite)\b/.test(hay)) score += 2;
  if (/\b(pos|erp|cloud|hardware|payment|ordering|analytics|reporting|kitchen|inventory|loyalty)\b/.test(hay)) score += 2;
  if (/\/posts?\/|\/blog\/|\/news\/|\/insights\/|customer|privacy|terms|contact|demo|login|support/.test(hay)) score -= 3;
  if (/g2\.com|facebook|linkedin|youtube|instagram|twitter|x\.com/.test(hay)) score -= 4;
  return score;
}

function pageTitle(html) {
  const h1 = cleanText(((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1]) || '');
  if (h1) return h1;
  return cleanText(((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]) || '');
}

function firstDescription(html, title) {
  const meta = ((html.match(/<meta\s+[^>]*(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']+)["'][^>]*>/i) || [])[1]) || '';
  if (meta) return cleanText(meta).slice(0, 260);
  const text = cleanText(html).replace(title || '', '').trim();
  const sentence = (text.match(/.{80,260}?[.!?](?:\s|$)/) || [text.slice(0, 240)])[0];
  return cleanText(sentence).slice(0, 260);
}

function productCategory(name, url) {
  const hay = (name + ' ' + url).toLowerCase();
  if (/hardware|terminal|device/.test(hay)) return 'POS hardware';
  if (/cloud/.test(hay)) return 'Cloud POS';
  if (/hotel|resort|casino/.test(hay)) return 'Hospitality POS solution';
  if (/multi-unit|enterprise|chain/.test(hay)) return 'Multi-location POS solution';
  if (/independent/.test(hay)) return 'Restaurant POS solution';
  if (/pos/.test(hay)) return 'POS software';
  return 'Product / solution offering';
}

function isCatalogPage(url, title) {
  const pathName = (() => { try { return new URL(url).pathname.toLowerCase(); } catch (_) { return ''; } })();
  const t = String(title || '').toLowerCase();
  return /^\/(products|solutions|services)\/?$/.test(pathName) || /learn about|reviews|grid|contact|request demo|privacy|terms/.test(t);
}

async function discoverOfficialProducts(officialSite) {
  if (!officialSite) return [];
  const maxProducts = 24;
  const root = absoluteUrl('/', officialSite);
  const queue = [root, absoluteUrl('/products/', root), absoluteUrl('/solutions/', root), absoluteUrl('/services/', root)].filter(Boolean);
  const seen = new Set();
  const productUrls = new Map();
  const products = [];
  while (queue.length && seen.size < 36) {
    const url = queue.shift();
    if (!url || seen.has(url) || !isSameOfficialHost(url, officialSite)) continue;
    seen.add(url);
    const html = await fetchHtml(url);
    if (!html) continue;
    const title = pageTitle(html);
    if (productPathScore(url, title) > 0 && !isCatalogPage(url, title)) productUrls.set(url, { url, html, title });
    for (const link of extractLinks(html, url, officialSite)) {
      if (productPathScore(link.url, link.text) <= 0) continue;
      if (!seen.has(link.url) && queue.length < 48) queue.push(link.url);
    }
  }
  for (const [url, current] of productUrls) {
    if (products.length >= maxProducts) break;
    const html = current.html || await fetchHtml(url);
    const title = pageTitle(html);
    if (!title || title.length > 110 || isCatalogPage(url, title)) continue;
    const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (products.some(p => p.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === normalized)) continue;
    products.push({
      name: title,
      category: productCategory(title, url),
      description: firstDescription(html, title),
      targetUsers: '',
      sourceUrl: url,
      evidence: 'Official page title/H1: ' + title,
      confidence: 'High official-source evidence'
    });
  }
  return products;
}

async function validateProducts(dossier) {
  const products = Array.isArray(dossier && dossier.products) ? dossier.products : [];
  const officialSite = dossier && dossier.officialSite;
  const validated = [];
  const rejected = [];
  for (const p of products) {
    if (!p || !p.name || !p.sourceUrl) { rejected.push(p && p.name ? p.name : 'unnamed product'); continue; }
    const official = isSameOfficialHost(p.sourceUrl, officialSite);
    const reachable = await urlIsReachable(p.sourceUrl);
    if (official && reachable) {
      validated.push({
        ...p,
        confidence: p.confidence || 'High official-source evidence'
      });
    } else {
      rejected.push(p.name);
    }
  }
  if (officialSite) {
    const discovered = await discoverOfficialProducts(officialSite);
    for (const p of discovered) {
      if (validated.length >= 24) break;
      if (validated.some(x => x.sourceUrl === p.sourceUrl || String(x.name).toLowerCase() === String(p.name).toLowerCase())) continue;
      validated.push(p);
    }
  }
  dossier.products = validated;
  if (rejected.length) {
    dossier.productsEvidenceNote = 'Product catalog validation excluded unsupported candidates because no reachable official product URL was returned: ' + rejected.slice(0, 6).join(', ') + '.';
  }
  if (!validated.length) {
    dossier.productsEvidenceNote = dossier.productsEvidenceNote || 'No product offering was displayed because the research response did not include reachable official product URLs. Use the software/services summary and official site as starting points for manual validation.';
  }
  return dossier;
}

function hasEvidenceValue(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some(hasEvidenceValue);
  if (typeof value === 'object') return Object.values(value).some(hasEvidenceValue);
  const text = String(value).trim();
  return Boolean(text) && !/^unknown|not publicly disclosed|not publicly quantified|validate$/i.test(text);
}

function missingField(field, reason, recommendedTechnique) {
  return { field, reason, recommendedTechnique };
}

function assessMissingData(entity, dossier) {
  const unit = dossier.businessUnit || {};
  const ind = dossier.industry || {};
  const cloud = dossier.cloud || {};
  const ai = dossier.aiImpact || {};
  const salesStrategy = dossier.salesMarketingStrategy || dossier.growthStrategy || {};
  const fields = [
    ['Official site', dossier.officialSite, 'official-source search'],
    ['Ownership / operating group', unit.name && !/^unknown/i.test(unit.name) ? unit.name : '', 'CSI reference table + acquisition/portfolio source lookup'],
    ['Ownership source', unit.sourceUrl, 'official acquisition, portfolio, or parent-company source lookup'],
    ['Products offered', dossier.products, 'official product-catalog retrieval'],
    ['Technical architecture signals', dossier.technical, 'documentation/security/status-page retrieval'],
    ['Leadership', dossier.leadership, 'official leadership/about-page retrieval'],
    ['Competitors', dossier.competitors, 'sector search + verified competitor context'],
    ['Industry sector', ind.sector, 'industry classification from source-backed market context'],
    ['Market size', ind.marketSize, 'market-report retrieval; nearest-peer benchmark only as estimate'],
    ['Projected growth', ind.projectedGrowth, 'market-report retrieval; sector benchmark only as estimate'],
    ['Cloud provider', cloud.providers || cloud.status, 'official docs/case-study/hosting evidence retrieval'],
    ['AI impact', ai.summary || ai.opportunities, 'sector AI research + entity evidence review'],
    ['Sales and marketing growth strategy', salesStrategy.growthThesis || salesStrategy.salesPlays || salesStrategy.marketingPlays || salesStrategy.marketplaceTrends, 'source-backed GTM signal search + AI strategy synthesis'],
    ['Sources', dossier.sources, 'web grounding and investor-document search']
  ];
  const verifiedFields = fields.filter(([, value]) => hasEvidenceValue(value)).map(([field]) => field);
  const stillMissing = fields
    .filter(([, value]) => !hasEvidenceValue(value))
    .map(([field, , technique]) => missingField(field, 'No reliable public/source-backed value was available in this run.', technique));
  const completedFromReference = [];
  if (dossier.datasetContext && dossier.datasetContext.matchedEntity) completedFromReference.push('Ownership and parent-chain candidate from CSI entity registry: ' + dossier.datasetContext.matchedEntity);
  if (dossier.referenceStore && dossier.referenceStore.stored) completedFromReference.push('Ownership mapping persisted in Azure Table reference store.');
  const score = Math.round((verifiedFields.length / fields.length) * 100);
  const benchmarkEstimates = [];
  if (!hasEvidenceValue(ind.marketSize) && hasEvidenceValue(ind.sector)) {
    benchmarkEstimates.push({ field: 'Market size', method: 'sector benchmark only', value: '', caveat: 'Do not show a number until a market-report source is retrieved; use sector peers only to prioritize research.' });
  }
  if (!hasEvidenceValue(cloud.providers || cloud.status)) {
    benchmarkEstimates.push({ field: 'Cloud provider', method: 'not used', value: '', caveat: 'Cloud provider is a factual architecture claim and should not be imputed from similar companies.' });
  }
  return {
    strategy: 'Source-backed completion first; curated CSI reference/cache reuse second; nearest-peer or sector benchmarks only for labelled analytical estimates, never for verified facts.',
    completenessScore: score,
    verifiedFields,
    completedFromReference,
    stillMissing,
    benchmarkEstimates,
    recommendedNextStep: stillMissing.length ? `Retrieve or validate ${stillMissing[0].field.toLowerCase()} using ${stillMissing[0].recommendedTechnique}.` : 'All core fields have source-backed coverage for this run.'
  };
}

async function research(entity, platform, tone, notes) {
  const agent = await getAgent();
  const thread = await project.agents.threads.create();
  const ds = dataset();
  const dsMatch = findDatasetMatch(entity, null);
  const investorHits = await searchInvestorDocuments(entity, 5).catch(e => {
    console.error('Investor search failed:', e.message);
    return [];
  });
  const operatingModelHits = await searchInvestorDocuments('president letter acquisition discipline capital allocation operating model culture', 4).catch(e => {
    console.error('President letters context search failed:', e.message);
    return [];
  });
  const combinedInvestorHits = [...investorHits, ...operatingModelHits].filter((hit, index, arr) => {
    const key = hit.sourceUrl || hit.blobUrl || hit.fileName || hit.title || String(index);
    return arr.findIndex(x => (x.sourceUrl || x.blobUrl || x.fileName || x.title || '') === key) === index;
  }).slice(0, 9);
  const investorContext = combinedInvestorHits.length
    ? combinedInvestorHits.map((hit, i) => `${i + 1}. ${hit.title || hit.fileName || 'Investor document'} (${hit.category || 'investor document'}${hit.documentDate ? ', ' + hit.documentDate : ''}) - ${hit.sourceUrl || hit.blobUrl || ''}\n${hit.snippet || ''}`).join('\n')
    : 'No matching indexed CSI investor-relations documents were found for this entity name.';
  const datasetContext = dsMatch
    ? `CSI dataset match: ${dsMatch.canonicalName}; operating group: ${dsMatch.operatingGroup || 'unknown'}; parent: ${dsMatch.directParent || 'unknown'}; relationship: ${dsMatch.relationshipToCsi || dsMatch.entityType || 'unknown'}; source: ${datasetSourceLabel(dsMatch, ds)}${dsMatch.sourceSection ? ', ' + dsMatch.sourceSection : ''}${dsMatch.evidenceUrl || dsMatch.officialWebsite ? ', ' + (dsMatch.evidenceUrl || dsMatch.officialWebsite) : ''}. Use this as official filing or registry grounding, but still validate current product, website, and leadership claims with live public sources.`
    : `CSI dataset available with ${ds.entityCount} records grouped into ${ds.groupCount} operating groups: ${ds.groups.map(g => g.name).join(', ')}. No exact dataset match was found for this entity; use live research to classify businessUnit.`;
  const userPrompt = `Entity to research: ${entity}\nSuspected platform (may be wrong): ${platform}\nDocument style: ${tone}\nAnalyst-provided evidence notes:\n${notes || '(none)'}\n\nLocal CSI dataset context:\n${datasetContext}\n\nIndexed CSI investor-relations document context:\n${investorContext}\n\nRun many web searches (official site, product/technical docs, security/privacy pages, parent/ownership and acquisition news, customer case studies, cloud/hosting signals, recent news, leadership/executives, competitors, technology partners, hiring/modernization signals, industry/market reports for the sector, AI adoption/disruption in the sector, and sales/marketing/channel trends for the sector) and return the single rich JSON dossier object described in your instructions. Populate every section \u2014 including the "businessUnit", "industry" market analysis, "aiImpact" analysis and "salesMarketingStrategy" growth plan \u2014 with concrete, sourced detail. Use the indexed investor-relations document context when it is relevant, especially for CSI-wide acquisition philosophy, annual information filings, statutory filings, shareholder Q&A, president letters, and financial disclosures. Where possible, logically group facts by operating group, ownership chain, product area, market, cloud evidence, industry landscape, AI impact, marketplace trends, and growth strategy.`;
  await project.agents.messages.create(thread.id, 'user', userPrompt);

  let run = await project.agents.runs.create(thread.id, agent.id);
  const deadline = Date.now() + 150000;
  while ((run.status === 'queued' || run.status === 'in_progress' || run.status === 'requires_action') && Date.now() < deadline) {
    await sleep(1500);
    run = await project.agents.runs.get(thread.id, run.id);
  }
  if (run.status !== 'completed') {
    const detail = run.lastError ? (run.lastError.message || JSON.stringify(run.lastError)) : run.status;
    throw new Error('Research run did not complete: ' + detail);
  }

  const foundryUsage = recordFoundryUsage(run.usage);

  let answer = '';
  for await (const m of project.agents.messages.list(thread.id, { order: 'desc' })) {
    if (m.role === 'assistant') {
      for (const c of (m.content || [])) {
        if (c.type === 'text' && c.text) answer += agentTextValue(c.text.value || c.text);
      }
      if (answer) break;
    }
  }
  project.agents.threads.delete(thread.id).catch(() => {});
  let dossier = normalizeDossierForDisplay(extractJson(answer));
  if (!dossier.officialSite && dsMatch && dsMatch.officialWebsite) dossier.officialSite = dsMatch.officialWebsite;
  dossier = await validateProducts(dossier);
  dossier.businessUnit = inferBusinessUnit(dossier, entity);
  const finalMatch = findDatasetMatch(entity, dossier);
  if (!dossier.officialSite && finalMatch && finalMatch.officialWebsite) dossier.officialSite = finalMatch.officialWebsite;
  const siteScan = await scanOfficialSite(dossier.officialSite, entity).catch(e => {
    console.error('Official site scan failed:', e.message);
    return null;
  });
  mergeOfficialSiteScan(dossier, siteScan);
  dossier.datasetContext = finalMatch ? {
    matchedEntity: finalMatch.canonicalName,
    operatingGroup: finalMatch.operatingGroup,
    relationshipToCsi: finalMatch.relationshipToCsi,
    officialWebsite: finalMatch.officialWebsite,
    source: datasetSourceLabel(finalMatch, dataset()),
    sourceSection: finalMatch.sourceSection || '',
    evidenceLabel: finalMatch.evidenceLabel || ''
  } : { source: datasetSourceLabel(null, dataset()), matchedEntity: null };
  dossier.entityName = dossier.entityName || (finalMatch && finalMatch.canonicalName) || cleanDossierDisplayText(entity);
  dossier.missingData = assessMissingData(entity, dossier);
  return { dossier: normalizeDossierForDisplay(dossier), usage: foundryUsage };
}

// Locally-hosted Phi models (via Ollama on Azure Container Instances) form a
// multi-lens "intelligence panel". Each model gets a focused brief and returns
// a slice of executive analysis. Calls run in parallel and are best-effort:
// any failure or timeout is swallowed so the web-grounded dossier is always
// returned. The panel is configurable via env so models can be swapped.
const PANEL_BASE = 'You are a senior Microsoft technical due-diligence analyst. You receive a JSON research dossier and produce a sharp executive layer. Be concise, concrete and grounded ONLY in the dossier content — never invent facts, names or numbers. Respond with ONLY a JSON object.';

const INTEL_PANEL = [
  {
    // Fast model carries the core executive layer (most likely to land in budget).
    model: process.env.OLLAMA_MODEL_EXEC || process.env.OLLAMA_MODEL || 'phi3:mini',
    keys: ['analystBrief', 'keyRisks', 'recommendedActions'],
    instruction: 'Return ONLY: {"analystBrief": "3-5 sentence executive narrative synthesising the dossier", "keyRisks": ["3-5 specific risks or evidence gaps from the dossier"], "recommendedActions": ["3-5 prioritised next actions for a Microsoft/CSI account team"]}'
  },
  {
    model: process.env.OLLAMA_MODEL_COMPETE || 'phi3.5:3.8b',
    keys: ['competitivePositioning', 'differentiators'],
    instruction: 'Return ONLY: {"competitivePositioning": "3-4 sentence read on where this entity sits versus competitors named in the dossier and where Microsoft/Azure changes the equation", "differentiators": ["2-4 bullets on the entity\'s defensible strengths or weaknesses relevant to a modernization deal"]}'
  },
  {
    model: process.env.OLLAMA_MODEL_DEAL || 'phi4-mini:latest',
    keys: ['valueHypotheses', 'discoveryQuestions'],
    instruction: 'Return ONLY: {"valueHypotheses": ["3-4 specific Azure/AI/GitHub value hypotheses tailored to this entity\'s signals"], "discoveryQuestions": ["3-5 sharp discovery questions a seller should ask on the first call, grounded in the dossier"]}'
  }
];

async function callPanelModel(spec, entity, dossierJson, timeoutMs) {
  const res = await fetch(OLLAMA_URL.replace(/\/$/, '') + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model: spec.model,
      stream: false,
      format: 'json',
      options: { temperature: 0.2, num_predict: 380 },
      messages: [
        { role: 'system', content: PANEL_BASE },
        { role: 'user', content: `Entity: ${entity}\nResearch dossier JSON:\n${dossierJson}\n\n${spec.instruction}` }
      ]
    })
  });
  if (!res.ok) throw new Error(spec.model + ' responded ' + res.status);
  const data = await res.json();
  recordPhiUsage(spec.model, data && data.prompt_eval_count, data && data.eval_count);
  const content = data && data.message && data.message.content;
  if (!content) throw new Error(spec.model + ' returned empty content');
  const parsed = extractJson(content);
  const out = {};
  for (const k of spec.keys) {
    if (parsed[k] === undefined) continue;
    out[k] = Array.isArray(parsed[k]) ? parsed[k] : parsed[k].toString();
  }
  return out;
}

async function enhanceWithOllama(entity, dossier, timeoutMs) {
  if (!OLLAMA_URL) return null;
  const dossierJson = JSON.stringify(dossier).slice(0, 8000);
  // Run the panel SEQUENTIALLY. On a CPU-only container, three concurrent
  // generations each get a fraction of the cores and all blow the timeout;
  // one-at-a-time gives each model the full CPU (~15-30s warm) and degrades
  // gracefully — we keep whatever models complete before the deadline.
  const deadline = Date.now() + (timeoutMs || 150000);
  const merged = {};
  const usedModels = [];
  for (const spec of INTEL_PANEL) {
    const remaining = deadline - Date.now();
    if (remaining < 12000) break; // not enough time for another model
    try {
      const out = await callPanelModel(spec, entity, dossierJson, Math.min(remaining, 60000));
      if (out && Object.keys(out).length) { Object.assign(merged, out); usedModels.push(spec.model); }
    } catch (e) {
      console.error('Panel model failed (' + spec.model + '):', e.message);
    }
  }
  if (!usedModels.length) return null;
  merged.enhancedBy = usedModels;
  return merged;
}

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent((req.url.split('?')[0]) || '/'); }
  catch (_) { res.statusCode = 400; res.end('Bad request'); return; }
  if (urlPath === '/') urlPath = '/index.html';
  urlPath = STATIC_ROUTE_MAP[urlPath.replace(/\/$/, '').toLowerCase()] || urlPath;
  const filePath = path.normalize(path.join(STATIC_DIR, urlPath));
  if (path.relative(STATIC_DIR, filePath).startsWith('..')) { res.statusCode = 403; res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, buf) => {
    if (err) { send(res, 404, { error: 'Not found' }); return; }
    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', ext === '.html' ? 'no-cache' : 'public, max-age=3600');
    res.end(buf);
  });
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Token');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 20000) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) reject(new Error('Request body too large'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

function isLocalRequest(req) {
  const address = req.socket && req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function adminAuthorized(req, body) {
  if (isLocalRequest(req) && !ADMIN_PORTAL_TOKEN) return true;
  const supplied = String(req.headers['x-admin-token'] || (body && body.adminToken) || '');
  return Boolean(ADMIN_PORTAL_TOKEN && supplied && supplied === ADMIN_PORTAL_TOKEN);
}

function runNodeScript(scriptName, args = [], env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'scripts', scriptName), ...args], {
      cwd: __dirname,
      env: { ...process.env, ...env },
      shell: false
    });
    let stdout = '';
    let stderr = '';
    const append = (target, chunk) => (target + chunk.toString()).slice(-60000);
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
    child.on('error', reject);
    child.on('close', code => {
      const result = { code, stdout, stderr };
      if (code === 0) resolve(result);
      else reject(Object.assign(new Error(stderr || stdout || `Script exited with ${code}`), result));
    });
  });
}

// ---- Latest CSI news (Google News RSS, server-side, cached) --------------
let newsCache = { at: 0, items: [] };
let newsCursor = 0;
let acquisitionIntelCache = { at: 0, key: '', result: null };
const NEWS_TTL_MS = 5 * 60 * 1000; // 5 minutes
const NEWS_QUERIES = [
  '"Constellation Software"',
  '"Constellation Software" acquisitions',
  '"Constellation Software" earnings OR results',
  '"Volaris Group" software acquisition',
  '"CSI" "vertical market software"'
];
const ACQUISITION_NEWS_QUERIES = [
  '"Constellation Software" acquisition acquired company latest',
  '"Constellation Software" acquires software',
  '"Volaris Group" acquires software company',
  '"Harris Computer" acquires software company',
  '"Jonas Software" acquires software company',
  '"Perseus Group" acquires software company',
  '"Vela Software" acquires software company',
  '"Modaxo" acquires software company',
  '"Lumine Group" acquires software company',
  '"Topicus" acquires software company'
];
const ANNOUNCEMENT_START_YEAR = 1995;
const ANNOUNCEMENT_BUCKETS = [
  { id: 'acquisition', label: 'Acquisition Announcements', test: /\b(acquir|acquisition|acquired|buys|bought|purchase|purchased|joins)\b/i },
  { id: 'capital', label: 'Capital Allocation & Financial Signals', test: /\b(earnings|results|revenue|cash flow|dividend|shareholder|annual report|quarter|fiscal|capital allocation)\b/i },
  { id: 'operating-group', label: 'Operating Group & Portfolio Moves', test: /\b(Volaris|Harris|Jonas|Perseus|Vela|Modaxo|Lumine|Topicus|Andromeda|Juniper|portfolio|operating group)\b/i },
  { id: 'market', label: 'Market Expansion & Product Themes', test: /\b(platform|cloud|AI|artificial intelligence|payments|public sector|healthcare|transport|education|utility|municipal|ERP|SaaS)\b/i },
  { id: 'governance', label: 'Leadership, Governance & Investor Context', test: /\b(board|CEO|president|leadership|management|investor|conference|AGM|letter|filing)\b/i }
];
const CSI_ANNOUNCEMENT_QUERIES = [
  '"Constellation Software" acquisition after:{afterDate}',
  '"Constellation Software" acquired after:{afterDate}',
  '"Constellation Software" annual report acquisition after:{afterDate}',
  '"Volaris Group" acquires after:{afterDate}',
  '"Harris Computer" acquires after:{afterDate}',
  '"Jonas Software" acquires after:{afterDate}',
  '"Perseus Group" acquires after:{afterDate}',
  '"Vela Software" acquires after:{afterDate}',
  '"Modaxo" acquires after:{afterDate}',
  '"Lumine Group" acquires after:{afterDate}',
  '"Topicus" acquisition after:{afterDate}',
  '"Constellation Software" earnings acquisitions after:{afterDate}',
  '"Constellation Software" investor letter acquisition after:{afterDate}'
];

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .trim();
}

async function fetchCsiNews() {
  if (Date.now() - newsCache.at < NEWS_TTL_MS && newsCache.items.length) return newsCache.items;
  const all = [];
  for (const q of NEWS_QUERIES) {
    const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=en-US&gl=US&ceid=US:en';
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (csi-extractor)' } });
      if (!r.ok) continue;
      const xml = await r.text();
      const re = /<item>([\s\S]*?)<\/item>/g;
      let m;
      while ((m = re.exec(xml)) && all.length < 60) {
        const block = m[1];
        const title = decodeEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
        const link = decodeEntities((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
        const date = decodeEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]);
        const source = decodeEntities((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1]);
        if (title && link) all.push({ title, link, date, source, ts: Date.parse(date) || 0 });
      }
    } catch (e) {
      console.error('News query failed:', q, e.message);
    }
  }
  const seen = new Set();
  const items = all
    .filter(n => {
      const key = n.title.toLowerCase().replace(/\s+-\s+[^-]+$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 30)
    .map(({ ts, ...n }) => n);
  if (items.length) newsCache = { at: Date.now(), items };
  return items;
}

function rotateNews(items, limit) {
  if (!items.length) return [];
  const out = [];
  const count = Math.min(limit || 6, items.length);
  for (let i = 0; i < count; i++) out.push(items[(newsCursor + i) % items.length]);
  newsCursor = (newsCursor + count) % items.length;
  return out;
}

function cleanCompanyCandidate(value) {
  return String(value || '')
    .replace(/\s+-\s+[^-]+$/g, '')
    .replace(/\s+\|\s+.*$/g, '')
    .replace(/\s+(?:majority|minority|controlling)?\s*stake\b.*$/i, '')
    .replace(/\s+via\s+.*$/i, '')
    .replace(/\b(Inc\.?|Ltd\.?|Limited|LLC|Corp\.?|Corporation|Group|Software)\s*$/i, match => match.trim())
    .replace(/["'“”‘’]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:,-]+|[\s:,-]+$/g, '')
    .slice(0, 180);
}

function inferAcquiredCompany(title) {
  const text = decodeEntities(title).replace(/\s+/g, ' ').trim();
  const patterns = [
    /\bacquires?\s+(.+?)(?:\s+to\s+|\s+for\s+|\s+from\s+|\s+in\s+|\s+-\s+|,|;|$)/i,
    /\bacquisition of\s+(.+?)(?:\s+by\s+|\s+from\s+|\s+-\s+|,|;|$)/i,
    /\bbuys\s+(.+?)(?:\s+from\s+|\s+for\s+|\s+-\s+|,|;|$)/i,
    /^(.+?)\s+joins\s+(?:Volaris|Harris|Jonas|Perseus|Vela|Modaxo|Lumine|Topicus|Constellation)\b/i,
    /^(.+?)\s+acquired by\s+(?:Volaris|Harris|Jonas|Perseus|Vela|Modaxo|Lumine|Topicus|Constellation)\b/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const candidate = cleanCompanyCandidate(match && match[1]);
    if (candidate && !/^constellation software$/i.test(candidate)) return candidate;
  }
  return '';
}

function inferAcquisitionGroup(text) {
  const value = String(text || '');
  for (const group of ['Volaris Group', 'Harris Computer', 'Jonas Software', 'Perseus Group', 'Vela Software', 'Modaxo', 'Lumine Group', 'Topicus', 'Andromeda', 'Juniper Group']) {
    if (new RegExp(group.replace(/\s+/g, '\\s+'), 'i').test(value)) return group;
  }
  if (/Constellation Software/i.test(value)) return 'Constellation Software';
  return '';
}

function hasCsiAcquisitionContext(item) {
  const value = `${item && item.title || ''} ${item && item.source || ''}`;
  return /\b(Constellation Software|Volaris Group|Harris Computer|Jonas Software|Perseus Group|Vela Software|Modaxo|Lumine Group|Topicus|Andromeda|Juniper Group|CSI vertical market software)\b/i.test(value);
}

function monthsAgoDate(months) {
  const d = new Date();
  d.setMonth(d.getMonth() - Number(months || 0));
  return d;
}

function isoDateOnly(d) {
  return d.toISOString().slice(0, 10);
}

function announcementQueries(afterDateValue, beforeDateValue) {
  const afterDate = afterDateValue || `${ANNOUNCEMENT_START_YEAR}-01-01`;
  return CSI_ANNOUNCEMENT_QUERIES.map(q => {
    const withAfter = q.replace('{afterDate}', afterDate);
    return beforeDateValue ? `${withAfter} before:${beforeDateValue}` : withAfter;
  });
}

function acquisitionQueries(afterDateValue, beforeDateValue) {
  const afterDate = afterDateValue || `${ANNOUNCEMENT_START_YEAR}-01-01`;
  return ACQUISITION_NEWS_QUERIES.map(q => beforeDateValue ? `${q} after:${afterDate} before:${beforeDateValue}` : `${q} after:${afterDate}`);
}

function yearScanWindow(value) {
  const currentYear = new Date().getFullYear();
  const year = Math.max(ANNOUNCEMENT_START_YEAR, Math.min(currentYear, Number(value || currentYear)));
  return {
    year,
    start: new Date(Date.UTC(year, 0, 1)),
    end: new Date(Date.UTC(year + 1, 0, 1)),
    afterDate: `${year}-01-01`,
    beforeDate: `${year + 1}-01-01`
  };
}

function classifyAnnouncement(item) {
  const text = `${item && item.title || ''} ${item && item.source || ''} ${item && item.query || ''}`;
  for (const bucket of ANNOUNCEMENT_BUCKETS) {
    if (bucket.test.test(text)) return { id: bucket.id, label: bucket.label };
  }
  return { id: 'watchlist', label: 'Watchlist & Validation Queue' };
}

function buildAnnouncementBuckets(items) {
  const map = new Map(ANNOUNCEMENT_BUCKETS.map(bucket => [bucket.id, { id: bucket.id, label: bucket.label, count: 0, items: [] }]));
  map.set('watchlist', { id: 'watchlist', label: 'Watchlist & Validation Queue', count: 0, items: [] });
  for (const item of items || []) {
    const bucket = classifyAnnouncement(item);
    const target = map.get(bucket.id) || map.get('watchlist');
    target.count += 1;
    if (target.items.length < 12) target.items.push({ title: item.title, link: item.link, date: item.date, source: item.source });
  }
  return [...map.values()].filter(bucket => bucket.count || bucket.id !== 'watchlist');
}

function buildYearlyAnnouncementTable(items, companies, startYear) {
  const byYear = new Map();
  const firstYear = Number(startYear || ANNOUNCEMENT_START_YEAR);
  for (let year = new Date().getFullYear(); year >= firstYear; year--) {
    byYear.set(year, { year, announcements: 0, acquisitionSignals: 0, companies: new Set(), operatingGroups: new Set(), sources: new Set(), topBucket: '' });
  }
  const bucketCounts = new Map();
  for (const item of items || []) {
    const parsed = Date.parse(item.date || '');
    const year = parsed ? new Date(parsed).getFullYear() : new Date().getFullYear();
    if (year < firstYear || !byYear.has(year)) continue;
    const row = byYear.get(year);
    row.announcements += 1;
    if (/\b(acquir|acquisition|bought|buys|purchas|joins)\b/i.test(item.title || '')) row.acquisitionSignals += 1;
    const group = inferAcquisitionGroup(`${item.title || ''} ${item.source || ''} ${item.query || ''}`);
    if (group) row.operatingGroups.add(group);
    if (item.source) row.sources.add(item.source);
    const bucket = classifyAnnouncement(item).label;
    const key = `${year}|${bucket}`;
    bucketCounts.set(key, (bucketCounts.get(key) || 0) + 1);
  }
  for (const company of companies || []) {
    const firstDate = Date.parse(company.learned && company.learned.latestDate || '');
    const year = firstDate ? new Date(firstDate).getFullYear() : null;
    if (year && byYear.has(year)) byYear.get(year).companies.add(company.company);
  }
  return [...byYear.values()].map(row => {
    const bucketEntries = [...bucketCounts.entries()]
      .filter(([key]) => key.startsWith(`${row.year}|`))
      .map(([key, count]) => ({ label: key.split('|')[1], count }))
      .sort((a, b) => b.count - a.count);
    return {
      year: row.year,
      announcements: row.announcements,
      acquisitionSignals: row.acquisitionSignals,
      companies: row.companies.size,
      operatingGroups: row.operatingGroups.size,
      sources: row.sources.size,
      topBucket: bucketEntries[0] ? bucketEntries[0].label : '-'
    };
  });
}

function buildKeywordCloud(items) {
  const stop = new Set('about after also and are business company computer constellations constellation csi for from group has have into its latest limited news new not now official press release says software the their this through via with will'.split(' '));
  const counts = new Map();
  for (const item of items || []) {
    const words = String(item.title || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean);
    for (const word of words) {
      if (word.length < 3 || stop.has(word)) continue;
      counts.set(word, (counts.get(word) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 36)
    .map(([term, count], index) => ({ term, count, weight: Math.max(1, Math.min(5, 5 - Math.floor(index / 8))) }));
}

function inferCompanyVertical(text) {
  const value = String(text || '').toLowerCase();
  const verticals = [
    ['Travel / Hospitality', /\b(travel|hotel|hospitality|booking|airline|reservation)\b/],
    ['Public Sector / GovTech', /\b(government|public sector|municipal|county|city|civic|justice|police|fire)\b/],
    ['Healthcare / Life Sciences', /\b(health|hospital|clinic|patient|pharma|life sciences|medical)\b/],
    ['Transportation / Mobility', /\b(transport|transit|mobility|fleet|rail|bus|logistics)\b/],
    ['Finance / Payments', /\b(finance|financial|bank|payment|billing|insurance|wealth)\b/],
    ['Education', /\b(education|school|student|campus|university|learning)\b/],
    ['Energy / Utilities', /\b(energy|utility|utilities|power|water|grid|meter)\b/],
    ['Industrial / Field Service', /\b(field service|manufacturing|industrial|maintenance|asset|construction)\b/],
    ['Enterprise SaaS / Workflow', /\b(saas|platform|workflow|erp|crm|automation|enterprise)\b/]
  ];
  for (const [label, pattern] of verticals) if (pattern.test(value)) return label;
  return 'Vertical market software - validate';
}

function buildCompanyIntel(entry, match) {
  const signals = Array.isArray(entry.signals) ? entry.signals : [];
  const text = signals.map(s => `${s.title || ''} ${s.source || ''} ${s.query || ''}`).join(' ');
  const sourceCount = signals.length;
  const officialSignals = signals.filter(s => /\b(Constellation|Volaris|Harris|Jonas|Perseus|Vela|Modaxo|Lumine|Topicus|Andromeda|Juniper|Business Wire|GlobeNewswire|PR Newswire)\b/i.test(`${s.source || ''} ${s.title || ''}`)).length;
  const latestTs = Math.max(...signals.map(s => Date.parse(s.date || '') || 0), 0);
  const ageDays = latestTs ? Math.round((Date.now() - latestTs) / 86400000) : null;
  const confidenceScore = acquisitionConfidenceScore({ match, sourceCount, officialSignals, ageDays });
  const evidenceStrength = match ? 'Registry-backed' : officialSignals || sourceCount > 1 ? 'Corroborated lead' : 'Single-source lead';
  const verificationStage = match ? 'Validated registry match' : officialSignals ? 'Official-source review' : sourceCount > 1 ? 'Cross-source review' : 'Manual validation needed';
  const priority = match ? 'Maintain' : officialSignals || sourceCount > 1 ? 'High' : 'Medium';
  return {
    vertical: inferCompanyVertical(text),
    evidenceStrength,
    verificationStage,
    priority,
    confidenceScore,
    confidenceLabel: acquisitionConfidenceLabel(confidenceScore),
    recency: ageDays == null ? 'Date unavailable' : ageDays <= 120 ? 'Recent signal' : ageDays <= 365 ? 'Within 12 months' : 'Older 36-month signal',
    sourceCount,
    officialSignalCount: officialSignals,
    recommendedAction: match
      ? 'Refresh registry metadata, evidence date, and CRM ownership if the announcement adds new context.'
      : 'Validate official source, identify product category and operating group, then add to the registry learning queue.'
  };
}

function acquisitionConfidenceLabel(score) {
  const value = Math.max(0, Math.min(100, Math.round(Number(score) || 0)));
  if (value === 0) return '0 - Lowest confidence level';
  if (value < 35) return `${value} - Low confidence`;
  if (value < 70) return `${value} - Medium confidence`;
  if (value < 90) return `${value} - High confidence`;
  return `${value} - Very high confidence`;
}

function acquisitionConfidenceScore({ match, sourceCount, officialSignals, ageDays }) {
  if (!sourceCount) return 0;
  let score = 0;
  if (match) score += 40;
  score += Math.min(30, sourceCount * 12);
  score += Math.min(20, officialSignals * 10);
  if (ageDays == null) score += 5;
  else if (ageDays <= 120) score += 10;
  else if (ageDays <= 365) score += 6;
  else score += 2;
  return Math.max(0, Math.min(100, score));
}

function scanConfidence(companies) {
  const scores = (companies || []).map(company => Number(company && company.intel && company.intel.confidenceScore) || 0);
  const score = scores.length ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length) : 0;
  return { score, label: acquisitionConfidenceLabel(score) };
}

function buildStrategyFocus(buckets, companies, keywordCloud) {
  const acquisitionCount = (buckets.find(b => b.id === 'acquisition') || {}).count || 0;
  const operatingGroupCount = (buckets.find(b => b.id === 'operating-group') || {}).count || 0;
  const newCandidates = (companies || []).filter(c => !c.inRegistry).length;
  const topKeywords = (keywordCloud || []).slice(0, 8).map(k => k.term).join(', ');
  return [
    {
      title: 'Coverage Strategy',
      text: `Prioritize operating groups with repeated announcement activity. ${acquisitionCount} acquisition-oriented signals and ${operatingGroupCount} operating-group signals suggest the highest-value account planning path is to map each newly mentioned company to its parent group, vertical, products, and integration posture.`
    },
    {
      title: 'Registry Strategy',
      text: `${newCandidates} candidate companies are not yet matched in the local registry. Treat them as a validation queue: verify official announcement source, operating group, company site, product category, and evidence URL before adding them to generated training data.`
    },
    {
      title: 'Engagement Strategy',
      text: `Use the keyword cloud (${topKeywords || 'no dominant terms yet'}) to shape outreach. Turn repeated themes into discovery tracks for modernization, cloud migration, AI enablement, security posture, and cross-portfolio integration opportunities.`
    },
    {
      title: 'Risk Strategy',
      text: 'Separate confirmed announcements from syndicated repeats. Items in the watchlist bucket should not be used as training truth until an official CSI, operating-group, acquired-company, or investor-relations source confirms the relationship.'
    }
  ];
}

async function fetchGoogleNewsItems(queries, maxItems) {
  const all = [];
  for (const q of queries) {
    const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=en-US&gl=US&ceid=US:en';
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (csi-extractor)' } });
      if (!r.ok) continue;
      const xml = await r.text();
      const re = /<item>([\s\S]*?)<\/item>/g;
      let m;
      while ((m = re.exec(xml)) && all.length < (maxItems || 100)) {
        const block = m[1];
        const title = decodeEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
        const link = decodeEntities((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
        const date = decodeEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]);
        const source = decodeEntities((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1]);
        if (title && link) all.push({ title, link, date, source, query: q, ts: Date.parse(date) || 0 });
      }
    } catch (e) {
      console.error('Acquisition news query failed:', q, e.message);
    }
  }
  const seen = new Set();
  return all.filter(item => {
    const key = (item.title + '|' + item.link).toLowerCase().replace(/[^a-z0-9|]+/g, ' ').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => b.ts - a.ts).map(({ ts, ...item }) => item);
}

async function queryCsiAcquisitionIntelligence(options = {}) {
  const requestedYear = Number(options.year || 0);
  const yearWindow = requestedYear ? yearScanWindow(requestedYear) : null;
  const months = yearWindow ? null : Math.max(1, Math.min(36, Number(options.months || 12)));
  const cutoff = yearWindow ? yearWindow.start : monthsAgoDate(months);
  cutoff.setHours(0, 0, 0, 0);
  const startYear = yearWindow ? yearWindow.year : cutoff.getFullYear();
  const afterDate = yearWindow ? yearWindow.afterDate : isoDateOnly(cutoff);
  const beforeDate = yearWindow ? yearWindow.beforeDate : '';
  const cacheKey = yearWindow ? `year:${yearWindow.year}:${afterDate}:${beforeDate}` : `months:${months}:${afterDate}`;
  if (Date.now() - acquisitionIntelCache.at < NEWS_TTL_MS && acquisitionIntelCache.key === cacheKey && acquisitionIntelCache.result) return acquisitionIntelCache.result;
  const queries = [...acquisitionQueries(afterDate, beforeDate), ...announcementQueries(afterDate, beforeDate)];
  const news = await fetchGoogleNewsItems(queries, 420);
  const announcements = news
    .filter(item => hasCsiAcquisitionContext(item))
    .filter(item => {
      const ts = Date.parse(item.date || '');
      if (!ts) return true;
      if (ts < cutoff.getTime()) return false;
      return !yearWindow || ts < yearWindow.end.getTime();
    })
    .slice(0, 260);
  const acquisitionNews = announcements.filter(item => /\b(acquir|acquisition|bought|buys|purchas|joins)\b/i.test(item.title)).slice(0, 120);
  const byCompany = new Map();
  for (const item of acquisitionNews) {
    const company = inferAcquiredCompany(item.title);
    if (!company) continue;
    const group = inferAcquisitionGroup(item.title + ' ' + item.source + ' ' + item.query);
    const existing = byCompany.get(keySlug(company)) || { company, operatingGroup: group, signals: [] };
    if (!existing.operatingGroup && group) existing.operatingGroup = group;
    existing.signals.push(item);
    byCompany.set(keySlug(company), existing);
  }
  const companies = [...byCompany.values()].slice(0, 24).map(entry => {
    const match = findDatasetMatch(entry.company, null);
    const intel = buildCompanyIntel(entry, match);
    return {
      company: entry.company,
      operatingGroup: entry.operatingGroup || (match && match.operatingGroup) || '',
      inRegistry: Boolean(match),
      intel,
      registry: match ? {
        canonicalName: match.canonicalName,
        officialWebsite: match.officialWebsite,
        relationshipToCsi: match.relationshipToCsi,
        confidence: match.confidence,
        evidenceUrl: match.evidenceUrl
      } : null,
      learned: {
        acquisitionSignal: entry.signals[0] && entry.signals[0].title,
        latestSource: entry.signals[0] && entry.signals[0].source,
        latestDate: entry.signals[0] && entry.signals[0].date,
        sourceCount: entry.signals.length,
        trainingAction: intel.recommendedAction
      },
      sources: entry.signals.slice(0, 4).map(signal => ({ title: signal.title, link: signal.link, date: signal.date, source: signal.source }))
    };
  });
  const buckets = buildAnnouncementBuckets(announcements);
  const keywordCloud = buildKeywordCloud(announcements);
  const yearlyTable = buildYearlyAnnouncementTable(announcements, companies, startYear);
  const confidence = scanConfidence(companies);
  const result = {
    generatedAt: new Date().toISOString(),
    source: yearWindow ? `Google News RSS scan for CSI acquisition signals in ${yearWindow.year} plus local CSI registry cross-reference.` : `Google News RSS scan for the past ${months} months plus local CSI registry cross-reference.`,
    startYear,
    months,
    year: yearWindow ? yearWindow.year : null,
    windowLabel: yearWindow ? `${yearWindow.year}` : `Past ${months} months`,
    windowStart: cutoff.toISOString(),
    windowEnd: yearWindow ? yearWindow.end.toISOString() : null,
    queryCount: queries.length,
    latestNews: announcements.slice(0, 28).map(({ query, ...item }) => item),
    announcementCount: announcements.length,
    yearlyTable,
    buckets,
    keywordCloud,
    strategyFocus: buildStrategyFocus(buckets, companies, keywordCloud),
    confidence,
    acquisitionNewsCount: acquisitionNews.length,
    companyCount: companies.length,
    companies
  };
  acquisitionIntelCache = { at: Date.now(), key: cacheKey, result };
  return result;
}

// ---- Azure Table Storage reference lookup --------------------------------
let referenceTableClient = null;
function getReferenceTableClient() {
  if (referenceTableClient) return referenceTableClient;
  if (AZURE_STORAGE_CONNECTION_STRING) {
    referenceTableClient = TableClient.fromConnectionString(AZURE_STORAGE_CONNECTION_STRING, CSI_REFERENCE_TABLE);
    return referenceTableClient;
  }
  if (!AZURE_STORAGE_ACCOUNT) return null;
  const endpoint = `https://${AZURE_STORAGE_ACCOUNT}.table.core.windows.net`;
  const tableCredential = AZURE_STORAGE_KEY
    ? new AzureNamedKeyCredential(AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_KEY)
    : credential;
  referenceTableClient = new TableClient(endpoint, CSI_REFERENCE_TABLE, tableCredential);
  return referenceTableClient;
}

function storageCredential() {
  return AZURE_STORAGE_KEY
    ? new AzureNamedKeyCredential(AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_KEY)
    : credential;
}

let dossierCacheTableClient = null;
function getDossierCacheTableClient() {
  if (dossierCacheTableClient) return dossierCacheTableClient;
  if (AZURE_STORAGE_CONNECTION_STRING) {
    dossierCacheTableClient = TableClient.fromConnectionString(AZURE_STORAGE_CONNECTION_STRING, CSI_DOSSIER_CACHE_TABLE);
    return dossierCacheTableClient;
  }
  if (!AZURE_STORAGE_ACCOUNT) return null;
  dossierCacheTableClient = new TableClient(`https://${AZURE_STORAGE_ACCOUNT}.table.core.windows.net`, CSI_DOSSIER_CACHE_TABLE, storageCredential());
  return dossierCacheTableClient;
}

let dossierBlobContainerClient = null;
function getDossierBlobContainerClient() {
  if (dossierBlobContainerClient) return dossierBlobContainerClient;
  if (!AZURE_STORAGE_ACCOUNT && !AZURE_STORAGE_CONNECTION_STRING) return null;
  const service = AZURE_STORAGE_CONNECTION_STRING
    ? BlobServiceClient.fromConnectionString(AZURE_STORAGE_CONNECTION_STRING)
    : new BlobServiceClient(`https://${AZURE_STORAGE_ACCOUNT}.blob.core.windows.net`, storageCredential());
  dossierBlobContainerClient = service.getContainerClient(CSI_DOSSIER_CACHE_CONTAINER);
  return dossierBlobContainerClient;
}

async function streamToString(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function compactJson(value, max) {
  return JSON.stringify(value || []).slice(0, max || 16000);
}

function dossierCacheMetadata(entityName, dossier, blobName, cacheKey) {
  const unit = dossier.businessUnit || {};
  const ind = dossier.industry || {};
  const sources = Array.isArray(dossier.sources) ? dossier.sources : [];
  const products = Array.isArray(dossier.products) ? dossier.products : [];
  const facts = Array.isArray(dossier.facts) ? dossier.facts : [];
  const now = new Date();
  const expires = new Date(now.getTime() + CSI_DOSSIER_CACHE_TTL_HOURS * 60 * 60 * 1000);
  return {
    partitionKey: 'ENTITY|' + keySlug(entityName),
    rowKey: cacheKey || 'LATEST',
    canonicalName: compactReferenceText(dossier.canonicalName || dossier.entityName || entityName, 180),
    normalizedName: keySlug(entityName),
    officialWebsite: compactReferenceText(dossier.officialSite || dossier.officialWebsite || '', 300),
    officialDomain: compactReferenceText(domainFromUrl(dossier.officialSite || dossier.officialWebsite || ''), 180),
    operatingGroup: compactReferenceText(unit.name || '', 180),
    directParent: compactReferenceText(unit.parent || '', 260),
    confidence: compactReferenceText(unit.confidence || dossier.confidence || '', 80),
    sector: compactReferenceText(ind.sector || '', 180),
    marketSize: compactReferenceText(ind.marketSize || '', 600),
    projectedGrowth: compactReferenceText(ind.projectedGrowth || '', 600),
    sourceCount: sources.length,
    productCount: products.length,
    factCount: facts.length,
    sourceUrls: compactJson(sources.map(s => s && s.url).filter(Boolean).slice(0, 20), 12000),
    productNames: compactJson(products.map(p => p && p.name).filter(Boolean).slice(0, 30), 12000),
    factLabels: compactJson(facts.map(f => f && (f.label || f.name || f.title)).filter(Boolean).slice(0, 30), 12000),
    blobName: blobName || '',
    storageMode: blobName ? 'blob+table-metadata' : 'table-chunks',
    cacheVersion: 'entity-dossier-v1',
    ttlHours: CSI_DOSSIER_CACHE_TTL_HOURS,
    updatedAt: now.toISOString(),
    expiresAt: expires.toISOString()
  };
}

async function storeDossierChunks(table, partitionKey, payload) {
  const chunkSize = 56000;
  const chunks = [];
  for (let i = 0; i < payload.length; i += chunkSize) chunks.push(payload.slice(i, i + chunkSize));
  for (let i = 0; i < chunks.length; i++) {
    await table.upsertEntity({
      partitionKey,
      rowKey: 'CHUNK|' + String(i).padStart(4, '0'),
      chunkIndex: i,
      chunkCount: chunks.length,
      payload: chunks[i],
      updatedAt: new Date().toISOString()
    }, 'Replace');
  }
  return chunks.length;
}

async function readDossierChunks(table, partitionKey) {
  const rows = [];
  const filter = odata`PartitionKey eq ${partitionKey}`;
  for await (const row of table.listEntities({ queryOptions: { filter } })) {
    if (String(row.rowKey || '').startsWith('CHUNK|')) rows.push(row);
  }
  if (!rows.length) return '';
  rows.sort((a, b) => Number(a.chunkIndex || 0) - Number(b.chunkIndex || 0));
  return rows.map(r => r.payload || '').join('');
}

async function storeDossierCache(entityName, dossier) {
  const table = getDossierCacheTableClient();
  const container = getDossierBlobContainerClient();
  if (!table || !entityName || !dossier) return { stored: false, reason: 'dossier cache table not configured' };
  await table.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
  const slug = keySlug(entityName);
  const blobName = `entities/${slug}/latest.json`;
  const cachedAt = new Date().toISOString();
  const payload = JSON.stringify({ entity: entityName, cachedAt, dossier }, null, 2);
  let storedBlobName = '';
  let blobError = '';
  if (container) {
    try {
      await container.createIfNotExists();
      await container.getBlockBlobClient(blobName).upload(payload, Buffer.byteLength(payload), {
        blobHTTPHeaders: { blobContentType: 'application/json' }
      });
      storedBlobName = blobName;
    } catch (e) {
      blobError = e.message;
      console.error('Dossier blob cache failed, falling back to table chunks:', e.message);
    }
  }
  const partitionKey = 'ENTITY|' + slug;
  const chunkCount = storedBlobName ? 0 : await storeDossierChunks(table, partitionKey, payload);
  const row = dossierCacheMetadata(entityName, dossier, storedBlobName, 'LATEST');
  row.chunkCount = chunkCount;
  row.blobError = blobError ? compactReferenceText(blobError, 900) : '';
  await table.upsertEntity(row, 'Merge');
  return { stored: true, table: CSI_DOSSIER_CACHE_TABLE, container: storedBlobName ? CSI_DOSSIER_CACHE_CONTAINER : '', storageMode: row.storageMode, partitionKey: row.partitionKey, rowKey: row.rowKey, blobName: storedBlobName, chunkCount, cachedAt, expiresAt: row.expiresAt, warning: blobError ? 'Blob cache unavailable; stored full dossier in Table chunks.' : '' };
}

function isFreshCache(row) {
  return row && row.expiresAt && Date.parse(row.expiresAt) > Date.now();
}

async function getCachedDossier(entityName) {
  const table = getDossierCacheTableClient();
  const container = getDossierBlobContainerClient();
  if (!table || !entityName) return null;
  try {
    const row = await table.getEntity('ENTITY|' + keySlug(entityName), 'LATEST');
    if (!isFreshCache(row)) return { hit: false, stale: Boolean(row), metadata: cleanReferenceEntity(row) };
    let payload = '';
    if (row.blobName && container) {
      try {
        const download = await container.getBlockBlobClient(row.blobName).download(0);
        payload = await streamToString(download.readableStreamBody);
      } catch (e) {
        console.error('Dossier blob read failed, trying table chunks:', e.message);
      }
    }
    if (!payload) payload = await readDossierChunks(table, row.partitionKey);
    if (!payload) return { hit: false, stale: false, metadata: cleanReferenceEntity(row) };
    const parsed = JSON.parse(payload);
    const dossier = normalizeDossierForDisplay(parsed.dossier || parsed);
    dossier.entityName = dossier.entityName || cleanDossierDisplayText(entityName);
    dossier.cache = { hit: true, table: CSI_DOSSIER_CACHE_TABLE, container: row.blobName ? CSI_DOSSIER_CACHE_CONTAINER : '', storageMode: row.storageMode || (row.blobName ? 'blob+table-metadata' : 'table-chunks'), partitionKey: row.partitionKey, rowKey: row.rowKey, blobName: row.blobName || '', chunkCount: row.chunkCount || 0, cachedAt: parsed.cachedAt || row.updatedAt, expiresAt: row.expiresAt };
    return { hit: true, dossier, metadata: cleanReferenceEntity(row) };
  } catch (e) {
    if (e.statusCode === 404) return null;
    throw e;
  }
}

async function queryDossierCache(req) {
  const table = getDossierCacheTableClient();
  if (!table) return { configured: false, items: [] };
  await table.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
  const url = new URL(req.url, 'http://localhost');
  const q = url.searchParams.get('q') || url.searchParams.get('entity') || '';
  const includeDossier = /^(1|true|yes)$/i.test(url.searchParams.get('includeDossier') || '');
  const limit = Math.min(Number(url.searchParams.get('limit') || 25) || 25, 100);
  const filter = q
    ? odata`PartitionKey eq ${'ENTITY|' + keySlug(q)} and RowKey eq ${'LATEST'}`
    : odata`RowKey eq ${'LATEST'}`;
  const items = [];
  for await (const row of table.listEntities({ queryOptions: { filter } })) {
    items.push(cleanReferenceEntity(row));
    if (items.length >= limit) break;
  }
  const result = { configured: true, table: CSI_DOSSIER_CACHE_TABLE, container: CSI_DOSSIER_CACHE_CONTAINER, q, count: items.length, items };
  if (includeDossier && q) {
    const cached = await getCachedDossier(q);
    result.cache = cached ? { hit: cached.hit, stale: cached.stale || false, dossier: cached.dossier || null, metadata: cached.metadata || null } : { hit: false };
  }
  return result;
}

function cleanReferenceEntity(row) {
  const out = { ...row };
  delete out.etag;
  delete out.timestamp;
  for (const key of ['groups', 'softwareCategories', 'aliases', 'sources']) {
    if (typeof out[key] === 'string') {
      try { out[key] = JSON.parse(out[key]); } catch (_) {}
    }
  }
  return out;
}

function compactReferenceText(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max || 800);
}

function sourceUrlsFromDossier(dossier, fallbackUrl) {
  const urls = [];
  if (fallbackUrl) urls.push(fallbackUrl);
  for (const source of (Array.isArray(dossier && dossier.sources) ? dossier.sources : [])) {
    if (source && source.url) urls.push(source.url);
  }
  return [...new Set(urls.filter(Boolean))].slice(0, 8);
}

async function upsertEntityOwnershipReference(entityName, dossier) {
  const client = getReferenceTableClient();
  if (!client || !entityName || !dossier) return { stored: false, reason: 'reference table not configured' };
  const unit = dossier.businessUnit || {};
  const group = String(unit.name || '').trim();
  if (!group || /^unknown/i.test(group)) return { stored: false, reason: 'no source-backed operating group' };
  const match = findDatasetMatch(entityName, dossier);
  const sourceUrl = unit.sourceUrl || (match && (match.evidenceUrl || match.officialWebsite)) || '';
  const sources = sourceUrlsFromDossier(dossier, sourceUrl);
  const row = {
    partitionKey: 'ENTITY|' + keySlug(entityName),
    rowKey: 'PROFILE',
    entityType: 'portfolio_company',
    canonicalName: compactReferenceText((match && match.canonicalName) || entityName, 180),
    normalizedName: keySlug(entityName),
    officialWebsite: compactReferenceText((dossier.officialSite || dossier.officialWebsite || (match && match.officialWebsite) || ''), 300),
    officialDomain: compactReferenceText(domainFromUrl(dossier.officialSite || dossier.officialWebsite || (match && match.officialWebsite) || ''), 180),
    operatingGroup: compactReferenceText(group, 180),
    directParent: compactReferenceText(unit.parent || (match && match.directParent) || ('Constellation Software > ' + group), 260),
    relationshipToCsi: compactReferenceText((match && match.relationshipToCsi) || 'portfolio_company_of', 120),
    confidence: compactReferenceText(unit.confidence || (match && match.confidence) || 'Medium', 80),
    relationshipSummary: compactReferenceText(unit.rationale || (match && match.relationshipSummary) || '', 1200),
    sourceUrl: compactReferenceText(sourceUrl, 500),
    sources: JSON.stringify(sources),
    aliases: JSON.stringify(match && match.aliases ? match.aliases : []),
    learnedBy: match ? 'dataset-or-source-backed-extract' : 'source-backed-extract',
    updatedAt: new Date().toISOString()
  };
  await client.createTable().catch(e => {
    if (e.statusCode !== 409) throw e;
  });
  await client.upsertEntity(row, 'Merge');
  return { stored: true, table: CSI_REFERENCE_TABLE, partitionKey: row.partitionKey, rowKey: row.rowKey, operatingGroup: row.operatingGroup };
}

async function queryReference(req) {
  const client = getReferenceTableClient();
  if (!client) return { configured: false, items: [] };
  const url = new URL(req.url, 'http://localhost');
  const type = (url.searchParams.get('type') || 'verticals').toLowerCase();
  const value = url.searchParams.get('q') || url.searchParams.get('name') || '';
  const limit = Math.min(Number(url.searchParams.get('limit') || 100) || 100, 500);
  let filter;
  if (type === 'entity') filter = odata`PartitionKey eq ${'ENTITY|' + keySlug(value)}`;
  else if (type === 'group') filter = odata`PartitionKey eq ${'GROUP|' + keySlug(value)}`;
  else if (type === 'vertical' && value) filter = odata`PartitionKey eq ${'VERTICAL'} and RowKey eq ${keySlug(value)}`;
  else filter = odata`PartitionKey eq ${'VERTICAL'}`;

  const items = [];
  for await (const row of client.listEntities({ queryOptions: { filter } })) {
    items.push(cleanReferenceEntity(row));
    if (items.length >= limit) break;
  }
  return { configured: true, table: CSI_REFERENCE_TABLE, type, q: value, count: items.length, items };
}

let investorSearchClient = null;
function getInvestorSearchClient() {
  if (investorSearchClient) return investorSearchClient;
  if (!AZURE_SEARCH_ENDPOINT || !AZURE_SEARCH_QUERY_KEY) return null;
  investorSearchClient = new SearchClient(AZURE_SEARCH_ENDPOINT.replace(/\/$/, ''), CSI_INVESTOR_SEARCH_INDEX, new AzureKeyCredential(AZURE_SEARCH_QUERY_KEY));
  return investorSearchClient;
}

async function searchInvestorDocuments(query, top) {
  const client = getInvestorSearchClient();
  if (!client || !query) return [];
  const items = [];
  const response = await client.search(query, {
    top: Math.min(Number(top || 5) || 5, 20),
    select: ['title', 'category', 'documentDate', 'sourceUrl', 'sourcePage', 'fileName', 'blobUrl'],
    highlightFields: 'content',
    highlightPreTag: '',
    highlightPostTag: ''
  });
  for await (const result of response.results) {
    const doc = result.document || {};
    const highlights = result.highlights && result.highlights.content;
    items.push({
      score: result.score,
      title: doc.title,
      category: doc.category,
      documentDate: doc.documentDate,
      sourceUrl: doc.sourceUrl,
      sourcePage: doc.sourcePage,
      fileName: doc.fileName,
      blobUrl: doc.blobUrl,
      snippet: Array.isArray(highlights) ? highlights.slice(0, 2).join(' ... ') : ''
    });
  }
  return items;
}

async function queryInvestorSearch(req) {
  const url = new URL(req.url, 'http://localhost');
  const q = url.searchParams.get('q') || url.searchParams.get('entity') || '';
  const configured = Boolean(getInvestorSearchClient());
  if (!configured) return { configured: false, items: [] };
  const items = await searchInvestorDocuments(q, url.searchParams.get('top') || 5);
  return { configured: true, index: CSI_INVESTOR_SEARCH_INDEX, q, count: items.length, items };
}

function queryEntitySuggestions(req) {
  const url = new URL(req.url, 'http://localhost');
  const raw = (url.searchParams.get('q') || '').slice(0, 120);
  const wanted = norm(raw);
  const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('top') || 40) || 40));
  const ds = dataset();
  const rows = [];
  const seen = new Map();
  const add = entry => {
    const item = entry && entry.item;
    if (!item || !item.canonicalName) return;
    const normalized = entry.normalizedNames || [];
    if (wanted && !normalized.some(name => name === wanted || name.startsWith(wanted) || name.includes(wanted))) return;
    const key = [norm(item.canonicalName), norm(item.operatingGroup), norm(item.jurisdiction)].filter(Boolean).join('|');
    if (!key) return;
    const starts = wanted ? normalized.some(name => name.startsWith(wanted)) : false;
    const exact = wanted ? normalized.some(name => name === wanted) : false;
    const row = {
      name: item.canonicalName,
      legalName: item.legalName || '',
      aliases: [...new Set((item.aliases || []).filter(Boolean))].slice(0, 6),
      entityType: item.entityType || '',
      operatingGroup: item.operatingGroup || '',
      jurisdiction: item.jurisdiction || '',
      parent: item.directParent || '',
      officialWebsite: item.officialWebsite || '',
      source: datasetSourceLabel(item, ds),
      sourceSection: item.sourceSection || '',
      sourcePdfPage: item.sourcePdfPage || '',
      printedPage: item.printedPage || '',
      score: exact ? 3 : starts ? 2 : 1
    };
    const existingIndex = seen.get(key);
    if (existingIndex !== undefined) {
      if (item.sourceDocument && !rows[existingIndex].sourceSection) rows[existingIndex] = row;
      return;
    }
    seen.set(key, rows.length);
    rows.push(row);
  };
  for (const entry of ds.suggestions || []) add(entry);
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return {
    q: raw,
    source: datasetSourceLabel(null, ds),
    aifGrounding: ds.aifGrounding,
    count: rows.length,
    items: rows.slice(0, limit).map(({ score, ...row }) => row)
  };
}

function queryVerticalMarkets() {
  const aif = readJsonIfExists(AIF_GROUNDING_PATH) || {};
  const seed = readJsonIfExists(SEED_DATASET_PATH) || { entities: [] };
  const subsidiaryCounts = (aif.materialSubsidiarySummary && aif.materialSubsidiarySummary.byOperatingGroup) || {};
  const marketFromIndustry = value => String(value || '')
    .replace(/\b(vertical market software|enterprise software|software solutions|software|systems|platforms?)\b/ig, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*[-:]\s*$/, '')
    .trim();
  const entityMarketLabels = entity => {
    const raw = String(entity && (entity.industry || entity.vertical || entity.market || entity.primaryMarket) || '').trim();
    if (!raw) return [];
    const labels = raw
      .split(/\s*\/\s*|\s+and\s+|\s*,\s*/i)
      .map(marketFromIndustry)
      .filter(label => label && label.length > 2 && !/^diversified$/i.test(label));
    return [...new Set(labels.length ? labels : [marketFromIndustry(raw)].filter(Boolean))];
  };
  const groupsByName = new Map();
  const groups = (aif.operatingGroups || []).map(group => {
    const markets = Array.isArray(group.primaryVerticalMarkets) ? group.primaryVerticalMarkets.filter(Boolean) : [];
    return {
      name: group.name || '',
      aliases: Array.isArray(group.aliases) ? group.aliases : [],
      primaryGeographicMarkets: Array.isArray(group.primaryGeographicMarkets) ? group.primaryGeographicMarkets : [],
      significantOfficeLocations: Array.isArray(group.significantOfficeLocations) ? group.significantOfficeLocations : [],
      primaryVerticalMarkets: markets,
      marketCount: markets.length,
      materialSubsidiaryCount: Number(subsidiaryCounts[group.name] || 0),
      source: 'CSI AIF 2026',
      sourceSection: group.sourceSection || 'Description of the Business - Operating Groups'
    };
  }).filter(group => group.name);
  groups.forEach(group => groupsByName.set(norm(group.name), group));
  for (const [name, count] of Object.entries(subsidiaryCounts)) {
    if (!name || groupsByName.has(norm(name))) continue;
    const group = {
      name,
      aliases: [],
      primaryGeographicMarkets: [],
      significantOfficeLocations: [],
      primaryVerticalMarkets: [],
      marketCount: 0,
      materialSubsidiaryCount: Number(count || 0),
      source: 'CSI AIF 2026',
      sourceSection: 'Material Subsidiaries and Intercorporate Relationships'
    };
    groups.push(group);
    groupsByName.set(norm(name), group);
  }
  const byMarket = new Map();
  for (const group of groups) {
    for (const market of group.primaryVerticalMarkets) {
      const key = norm(market);
      if (!key) continue;
      const row = byMarket.get(key) || { market, groups: [], count: 0, entityCount: 0, groupCount: 0 };
      if (!row.groups.includes(group.name)) row.groups.push(group.name);
      row.groupCount += 1;
      byMarket.set(key, row);
    }
  }
  for (const entity of (aif.entities || [])) {
    const groupName = entity.operatingGroup || 'Unmapped / validate';
    for (const market of entityMarketLabels(entity)) {
      const key = norm(market);
      if (!key) continue;
      const row = byMarket.get(key) || { market, groups: [], count: 0, entityCount: 0, groupCount: 0 };
      if (!row.groups.includes(groupName)) row.groups.push(groupName);
      row.entityCount += 1;
      byMarket.set(key, row);
    }
  }
  const markets = [...byMarket.values()]
    .map(row => ({ ...row, count: row.entityCount || row.groupCount || row.groups.length }))
    .sort((a, b) => b.count - a.count || b.groups.length - a.groups.length || a.market.localeCompare(b.market));
  const financePattern = /\b(account|accounting|accountancy|asset|bank|billing|capital|cash|credit|debt|finance|financial|fund|insurance|lend|lending|loan|mortgage|payment|revenue|risk|tax|treasury|wealth)\b/i;
  const financeMarkets = markets.filter(row => financePattern.test(row.market) && !/^human capital$/i.test(row.market));
  const financeGroupNames = new Set(financeMarkets.flatMap(row => row.groups || []));
  const financeGroups = groups
    .filter(group => financeGroupNames.has(group.name))
    .map(group => ({
      name: group.name,
      materialSubsidiaryCount: group.materialSubsidiaryCount,
      markets: group.primaryVerticalMarkets.filter(market => financePattern.test(market)).sort((a, b) => a.localeCompare(b))
    }))
    .sort((a, b) => b.markets.length - a.markets.length || a.name.localeCompare(b.name));
  const financeEntitiesByKey = new Map();
  function addFinanceEntity(entity, sourceLabel) {
    const name = String(entity.canonicalName || entity.entity || entity.legalName || entity.name || '').trim();
    if (!name) return;
    const text = [name, entity.industry, entity.operatingGroup, entity.relationshipSummary, entity.sourceSection, entity.jurisdiction].join(' ');
    if (!financePattern.test(text)) return;
    const key = norm(`${name}|${entity.operatingGroup || ''}|${entity.jurisdiction || ''}`);
    if (financeEntitiesByKey.has(key)) return;
    financeEntitiesByKey.set(key, {
      name,
      operatingGroup: entity.operatingGroup || 'Unmapped / validate',
      vertical: entity.industry || entity.entityType || 'Financials-related entity',
      jurisdiction: entity.jurisdiction || '',
      website: entity.officialWebsite || entity.website || '',
      source: sourceLabel
    });
  }
  for (const entity of (seed.entities || [])) addFinanceEntity(entity, 'registry');
  for (const entity of (aif.entities || [])) addFinanceEntity(entity, 'grounding');
  for (const entity of (aif.materialSubsidiaries || [])) addFinanceEntity(entity, 'grounding');
  const financeEntities = [...financeEntitiesByKey.values()]
    .sort((a, b) => a.operatingGroup.localeCompare(b.operatingGroup) || a.name.localeCompare(b.name));
  const verticalEntityRowsByKey = new Map();
  function isValidEntityDisplayName(name) {
    const value = String(name || '').trim();
    return value && !/(^|[_\s-])logo($|[_\s-])|\.(png|jpe?g|svg|webp)$|^(privacy|cookies?|terms|contact|careers|linkedin|facebook|twitter|x|youtube)$/i.test(value);
  }
  function addVerticalEntity(entity, sourceRank) {
    const entityName = String(entity.canonicalName || entity.entity || entity.legalName || entity.name || '').trim();
    const group = String(entity.operatingGroup || '').trim();
    const vertical = String(entity.industry || entity.vertical || entity.market || entity.primaryVertical || entity.primaryMarket || '').trim();
    const region = Array.isArray(entity.regions) && entity.regions.length
      ? entity.regions.filter(Boolean).join(', ')
      : String(entity.region || entity.jurisdiction || '').trim();
    if (!isValidEntityDisplayName(entityName) || !group) return;
    const key = norm(`${entityName}|${group}`);
    const existing = verticalEntityRowsByKey.get(key);
    const evidence = Array.isArray(entity.evidence) ? entity.evidence.filter(item => item && (item.url || item.title)).slice(0, 6) : [];
    const row = {
      vertical: vertical || 'Unclassified',
      entityName,
      group,
      region: region || 'Unlisted',
      legalName: entity.legalName || entityName,
      aliases: Array.isArray(entity.aliases) ? entity.aliases.filter(Boolean).slice(0, 10) : [],
      officialWebsite: entity.officialWebsite || entity.website || '',
      officialDomain: entity.officialDomain || domainFromUrl(entity.officialWebsite || entity.website || ''),
      directParent: entity.directParent || '',
      relationshipToCsi: entity.relationshipToCsi || entity.entityType || '',
      confidence: entity.confidence || '',
      sourceDocument: entity.sourceDocument || '',
      sourceSection: entity.sourceSection || entity.sourcePage || '',
      sourcePdfPage: entity.sourcePdfPage || '',
      printedPage: entity.printedPage || '',
      relationshipSummary: entity.relationshipSummary || '',
      evidence,
      sourceRank: sourceRank || 0
    };
    if (!existing || (existing.vertical === 'Unclassified' && vertical) || (existing.region === 'Unlisted' && region) || (row.sourceRank > existing.sourceRank && vertical === existing.vertical)) {
      if (existing && !region && existing.region) row.region = existing.region;
      if (existing && !row.officialWebsite && existing.officialWebsite) row.officialWebsite = existing.officialWebsite;
      if (existing && !row.directParent && existing.directParent) row.directParent = existing.directParent;
      if (existing && !row.relationshipSummary && existing.relationshipSummary) row.relationshipSummary = existing.relationshipSummary;
      verticalEntityRowsByKey.set(key, row);
    }
  }
  for (const entity of (aif.materialSubsidiaries || [])) addVerticalEntity(entity, 1);
  for (const entity of (aif.entities || [])) addVerticalEntity(entity, 2);
  for (const entity of (seed.entities || [])) addVerticalEntity(entity, 3);
  const verticalEntities = [...verticalEntityRowsByKey.values()]
    .map(({ sourceRank, ...row }) => row)
    .sort((a, b) => a.vertical.localeCompare(b.vertical) || a.entityName.localeCompare(b.entityName) || a.group.localeCompare(b.group));
  const jurisdictionCounts = new Map();
  const jurisdictionGroupCounts = new Map();
  for (const entity of (aif.materialSubsidiaries || [])) {
    const jurisdiction = String(entity.jurisdiction || '').trim();
    if (!jurisdiction) continue;
    const groupName = entity.operatingGroup || 'Unmapped / validate';
    jurisdictionCounts.set(jurisdiction, (jurisdictionCounts.get(jurisdiction) || 0) + 1);
    const groupSet = jurisdictionGroupCounts.get(jurisdiction) || new Set();
    groupSet.add(groupName);
    jurisdictionGroupCounts.set(jurisdiction, groupSet);
  }
  const jurisdictions = [...jurisdictionCounts.entries()]
    .map(([jurisdiction, count]) => ({
      jurisdiction,
      count,
      groupCount: (jurisdictionGroupCounts.get(jurisdiction) || new Set()).size
    }))
    .sort((a, b) => b.count - a.count || a.jurisdiction.localeCompare(b.jurisdiction));
  return {
    generatedAt: aif.generatedAt || new Date().toISOString(),
    source: 'CSI AIF 2026',
    document: aif.document || {},
    groupCount: groups.length,
    marketCount: markets.length,
    materialSubsidiaryCount: Array.isArray(aif.materialSubsidiaries) ? aif.materialSubsidiaries.length : 0,
    groups,
    markets,
    verticalEntities,
    jurisdictions,
    financials: {
      marketCount: financeMarkets.length,
      entityCount: financeEntities.length,
      groupCount: financeGroups.length,
      markets: financeMarkets,
      groups: financeGroups,
      entities: financeEntities
    }
  };
}

async function deleteEntityRegistryEntry(body) {
  if (!ENABLE_ENTITY_REGISTRY_DELETE) return { ok: false, disabled: true, deleted: 0 };
  const requestedName = String(body.name || body.canonicalName || '').trim();
  const requestedGroup = String(body.operatingGroup || '').trim();
  if (!requestedName) throw new Error('Missing entity name.');
  const ds = dataset();
  const wantedName = norm(requestedName);
  const wantedGroup = norm(requestedGroup);
  const matches = ds.entities.filter(item => {
    const names = [item.canonicalName, item.legalName, ...(item.aliases || [])].map(norm).filter(Boolean);
    const nameMatches = names.some(name => name === wantedName);
    const groupMatches = !wantedGroup || norm(item.operatingGroup) === wantedGroup;
    return nameMatches && groupMatches;
  });
  const deletedRegistry = readDeletedEntityRegistry();
  const existing = new Set(deletedRegistry.deleted.map(item => item.key).filter(Boolean));
  const purgeReason = String(body.reason || 'marked incorrect').slice(0, 400);
  const entries = (matches.length ? matches : [{ canonicalName: requestedName, operatingGroup: requestedGroup }]).map(item => ({
    key: entityDeleteKey(item.canonicalName, item.operatingGroup || requestedGroup || '*'),
    canonicalName: item.canonicalName,
    operatingGroup: item.operatingGroup || requestedGroup || '',
    deletedAt: new Date().toISOString(),
    reason: purgeReason
  })).filter(item => {
    if (existing.has(item.key)) return false;
    existing.add(item.key);
    return true;
  });
  const lessonText = String(body.lesson || body.learning || '').trim().slice(0, 1200) || `Do not include ${requestedName} as an active CSI entity unless a current official source verifies the relationship.`;
  const preventionRule = String(body.preventionRule || '').trim().slice(0, 1200) || 'Before future registry generation, compare candidate names against purge tombstones and require current official source evidence before re-adding.';
  const lessonRegistry = readDataQualityLessons();
  const lessonItem = {
    id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
    capturedAt: new Date().toISOString(),
    source: 'user-portal-purge',
    entityName: requestedName,
    operatingGroup: requestedGroup,
    matchedEntities: (matches.length ? matches : [{ canonicalName: requestedName, operatingGroup: requestedGroup }]).map(item => ({
      canonicalName: item.canonicalName,
      operatingGroup: item.operatingGroup || requestedGroup || ''
    })),
    deletedKeys: entries.map(item => item.key),
    reason: purgeReason,
    lesson: lessonText,
    preventionRule,
    status: 'active'
  };
  const next = {
    generatedAt: new Date().toISOString(),
    source: 'Entity registry soft-delete tombstones. Entries are filtered from suggestions and dataset lookups.',
    deleted: [...deletedRegistry.deleted, ...entries]
  };
  fs.mkdirSync(path.dirname(DELETED_DATASET_PATH), { recursive: true });
  fs.writeFileSync(DELETED_DATASET_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  const lessonsNext = writeDataQualityLessons([...lessonRegistry.lessons, lessonItem]);
  datasetCache = null;
  return { ok: true, requestedName, requestedGroup, matched: matches.length, deleted: entries.length, totalDeleted: next.deleted.length, lessonId: lessonItem.id, totalLessons: lessonsNext.lessons.length };
}

function adminDataStatus() {
  const ds = dataset();
  const scan = readJsonIfExists(path.join(__dirname, 'data', 'csi_acquired_entities_scan.json')) || {};
  const deleted = readDeletedEntityRegistry();
  const feedback = readJsonIfExists(FEEDBACK_DATASET_PATH) || { items: [] };
  const feedbackItems = Array.isArray(feedback.items) ? feedback.items : [];
  const lessonItems = readDataQualityLessons().lessons;
  return {
    ok: true,
    tokenRequired: Boolean(ADMIN_PORTAL_TOKEN),
    dataset: {
      source: ds.generated ? 'generated-registry' : 'seed-registry',
      loadedAt: ds.loadedAt,
      entityCount: ds.entityCount,
      groupCount: ds.groupCount,
      groups: ds.groups
    },
    scan: {
      generatedAt: scan.generatedAt || '',
      count: Number(scan.count || 0),
      duplicateCount: Number(scan.duplicateCount || 0),
      operatingGroups: Array.isArray(scan.operatingGroups) ? scan.operatingGroups : [],
      sample: Array.isArray(scan.entities) ? scan.entities.slice(0, 20) : []
    },
    deleted: { count: deleted.deleted.length, items: deleted.deleted.slice(-20).reverse() },
    feedback: { count: feedbackItems.length, items: feedbackItems.slice(-20).reverse() },
    lessons: { count: lessonItems.length, items: lessonItems.slice(-20).reverse() }
  };
}

async function submitDataQualityFeedback(req) {
  const body = await readJsonBody(req, 50000);
  const entityName = String(body.entityName || body.entity || '').trim().slice(0, 240);
  const issueType = String(body.issueType || '').trim().slice(0, 120);
  const fieldName = String(body.fieldName || '').trim().slice(0, 160);
  const observedValue = String(body.observedValue || '').trim().slice(0, 2000);
  const expectedValue = String(body.expectedValue || '').trim().slice(0, 2000);
  const evidenceUrl = String(body.evidenceUrl || '').trim().slice(0, 2048);
  const notes = String(body.notes || '').trim().slice(0, 4000);
  const contact = String(body.contact || '').trim().slice(0, 240);
  if (!entityName) throw new Error('Entity name is required.');
  if (!issueType) throw new Error('Issue type is required.');
  if (!observedValue && !expectedValue && !notes) throw new Error('Provide the observed value, expected value, or notes.');
  const current = readJsonIfExists(FEEDBACK_DATASET_PATH) || { items: [] };
  const items = Array.isArray(current.items) ? current.items : [];
  const item = {
    id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
    submittedAt: new Date().toISOString(),
    entityName,
    issueType,
    fieldName,
    observedValue,
    expectedValue,
    evidenceUrl,
    notes,
    contact,
    status: 'new'
  };
  const next = {
    generatedAt: new Date().toISOString(),
    source: 'Entity Intelligence data quality feedback submissions.',
    items: [...items, item]
  };
  fs.mkdirSync(path.dirname(FEEDBACK_DATASET_PATH), { recursive: true });
  fs.writeFileSync(FEEDBACK_DATASET_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return { ok: true, id: item.id, count: next.items.length };
}

async function generateBackendData(req) {
  const body = await readJsonBody(req, 50000);
  if (!adminAuthorized(req, body)) return { ok: false, unauthorized: true, error: 'Admin token required.' };
  const job = String(body.job || 'csi-portfolios');
  const dryRun = Boolean(body.dryRun);
  const scripts = {
    'csi-portfolios': 'import-csi-operating-group-portfolios.js',
    'harris-solutions': 'import-harris-solutions.js'
  };
  const script = scripts[job];
  if (!script) throw new Error('Unsupported backend data job.');
  const args = [];
  if (dryRun) args.push('--dry-run', '--details');
  else args.push('--skip-table');
  const startedAt = new Date().toISOString();
  const run = await runNodeScript(script, args);
  if (!dryRun) datasetCache = null;
  return {
    ok: true,
    job,
    dryRun,
    startedAt,
    finishedAt: new Date().toISOString(),
    stdout: run.stdout,
    stderr: run.stderr,
    status: adminDataStatus()
  };
}

const server = http.createServer((req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }

  if (req.method === 'GET' && (req.url === '/health' || req.url.startsWith('/health?') || req.url === '/healthz' || req.url.startsWith('/healthz?'))) {
    return send(res, 200, { status: 'ok', service: 'csi-extractor-proxy', mode: 'azure-ai-agent+bing', enhancement: OLLAMA_URL ? INTEL_PANEL.map(p => p.model) : 'disabled' });
  }

  if (req.method === 'GET' && req.url.startsWith('/api/usage')) {
    return send(res, 200, usageSnapshot());
  }

  if (req.method === 'GET' && req.url.startsWith('/api/agentic-workload-model')) {
    return send(res, 200, queryAgenticWorkloadModel(req));
  }

  if (req.method === 'GET' && req.url.startsWith('/api/dataset')) {
    const ds = dataset();
    return send(res, 200, {
      source: datasetSourceLabel(null, ds),
      sourcePath: isLocalRequest(req) ? ds.sourcePath : '',
      aifGrounding: ds.aifGrounding,
      loadedAt: ds.loadedAt,
      entityCount: ds.entityCount,
      groupCount: ds.groupCount,
      groups: ds.groups
    });
  }

  if (req.method === 'GET' && req.url.startsWith('/api/reference')) {
    queryReference(req).then(result => send(res, 200, result)).catch(e => send(res, 500, { error: e.message }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/dossier-cache')) {
    queryDossierCache(req).then(result => send(res, 200, result)).catch(e => send(res, 500, { error: e.message }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/investor-search')) {
    queryInvestorSearch(req).then(result => send(res, 200, result)).catch(e => send(res, 500, { error: e.message }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/entity-suggestions')) {
    return send(res, 200, queryEntitySuggestions(req));
  }

  if (req.method === 'GET' && req.url.startsWith('/api/vertical-markets')) {
    return send(res, 200, queryVerticalMarkets());
  }

  if (req.method === 'GET' && req.url.startsWith('/api/admin/data-status')) {
    return send(res, 200, adminDataStatus());
  }

  if (req.method === 'GET' && req.url.startsWith('/api/data-quality-lessons')) {
    return send(res, 200, queryDataQualityLessons(req));
  }

  if (req.method === 'POST' && req.url.startsWith('/api/admin/generate-backend-data')) {
    generateBackendData(req).then(result => send(res, result.unauthorized ? 401 : 200, result)).catch(e => send(res, 500, { error: e.message, stdout: e.stdout || '', stderr: e.stderr || '' }));
    return;
  }

  if (req.method === 'POST' && req.url.startsWith('/api/data-quality-feedback')) {
    submitDataQualityFeedback(req).then(result => send(res, 200, result)).catch(e => send(res, 400, { error: e.message }));
    return;
  }

  if (req.method === 'POST' && req.url.startsWith('/api/entity-registry/delete')) {
    readJsonBody(req).then(body => {
      if (!adminAuthorized(req, body)) return send(res, 401, { error: 'Admin token required.' });
      return deleteEntityRegistryEntry(body).then(result => send(res, result.disabled ? 403 : 200, result));
    }).catch(e => send(res, 400, { error: e.message }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/news')) {
    fetchCsiNews().then(items => send(res, 200, { items: rotateNews(items, 6), updatedAt: newsCache.at })).catch(e => send(res, 200, { items: [], error: e.message }));
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/csi-acquisition-intelligence')) {
    const requestUrl = new URL(req.url, 'http://localhost');
    queryCsiAcquisitionIntelligence({ months: requestUrl.searchParams.get('months') || 12, year: requestUrl.searchParams.get('year') || '' }).then(result => send(res, 200, result)).catch(e => send(res, 500, { error: e.message }));
    return;
  }

  if (req.method === 'POST' && req.url.startsWith('/api/check-links')) {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 200000) req.destroy(); });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        send(res, 200, await checkLinks(body.urls));
      } catch (e) {
        send(res, 400, { error: e.message });
      }
    });
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/debug/ollama')) {
    if (!ENABLE_DEBUG_ENDPOINTS && !isLocalRequest(req)) return send(res, 404, { error: 'Not found' });
    (async () => {
      const out = { ollamaUrl: OLLAMA_URL || null };
      if (!OLLAMA_URL) return send(res, 200, out);
      const started = Date.now();
      try {
        const r = await fetch(OLLAMA_URL.replace(/\/$/, '') + '/api/tags', { signal: AbortSignal.timeout(15000) });
        out.tagsStatus = r.status;
        out.body = (await r.text()).slice(0, 500);
      } catch (e) {
        out.error = e.name + ': ' + e.message;
      }
      out.ms = Date.now() - started;
      send(res, 200, out);
    })();
    return;
  }

  if (req.method === 'GET') {
    return serveStatic(req, res);
  }

  if (req.method !== 'POST' || !req.url.startsWith('/api/extract')) {
    return send(res, 404, { error: 'Not found' });
  }

  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    try {
      const body = raw ? JSON.parse(raw) : {};
      const entity = (body.entity || '').toString().trim();
      if (!entity) return send(res, 400, { error: 'entity is required' });
      if (!PROJECT_ENDPOINT || !BING_CONNECTION_ID) {
        return send(res, 500, { error: 'Server is not configured (PROJECT_ENDPOINT / BING_CONNECTION_ID).' });
      }
      const platform = (body.platform || 'Unknown / discovery required').toString();
      const tone = (body.tone || 'Executive business assessment').toString();
      const notes = (body.notes || '').toString();
      const refresh = Boolean(body.refresh || body.forceRefresh);

      if (!refresh) {
        try {
          const cached = await getCachedDossier(entity);
          if (cached && cached.hit) return send(res, 200, cached.dossier);
        } catch (e) {
          console.error('Dossier cache lookup failed:', e.message);
        }
      }

      const reqStart = Date.now();
      usageStats.requests += 1;
      const { dossier: extracted, usage: foundryUsage } = await research(entity, platform, tone, notes);
      const phiBefore = Object.fromEntries(Object.entries(usageStats.phi).map(([k, v]) => [k, v.totalTokens]));

      // Optional: enhance with a hosted Phi model (Ollama). Guarded by a time
      // budget so a slow model can never push the request past App Service's
      // ~230s limit — the web-grounded dossier is always returned.
      if (OLLAMA_URL) {
        const remaining = 215000 - (Date.now() - reqStart);
        if (remaining > 20000) {
          try {
            const enh = await enhanceWithOllama(entity, extracted, Math.min(remaining - 5000, 150000));
            if (enh) Object.assign(extracted, enh);
          } catch (e) {
            console.error('Ollama enhancement failed:', e.message);
          }
        } else {
          console.error('Skipping Ollama enhancement: insufficient time budget');
        }
      }

      // Per-request token usage (Phi delta = after - before for this request).
      const phiThisReq = Object.entries(usageStats.phi)
        .map(([model, v]) => ({ model, tokens: v.totalTokens - (phiBefore[model] || 0) }))
        .filter(x => x.tokens > 0);
      extracted.usage = {
        foundry: foundryUsage,
        phi: phiThisReq,
        totalTokens: foundryUsage.totalTokens + phiThisReq.reduce((s, x) => s + x.tokens, 0)
      };

      try {
        extracted.referenceStore = await upsertEntityOwnershipReference(entity, extracted);
      } catch (e) {
        console.error('Reference ownership upsert failed:', e.message);
        extracted.referenceStore = { stored: false, error: e.message };
      }

      try {
        extracted.cache = await storeDossierCache(entity, extracted);
      } catch (e) {
        console.error('Dossier cache store failed:', e.message);
        extracted.cache = { stored: false, error: e.message };
      }

      return send(res, 200, extracted);
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  });
});

const port = process.env.PORT || 8080;
server.listen(port, () => console.log('proxy listening on ' + port));
