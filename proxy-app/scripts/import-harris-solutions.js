#!/usr/bin/env node
// Extracts Harris Solutions portfolio businesses and updates the local CSI
// registry seed plus the Azure reference table used by the backend.
const fs = require('fs/promises');
const path = require('path');
const { TableClient, AzureNamedKeyCredential } = require('@azure/data-tables');
const { DefaultAzureCredential } = require('@azure/identity');

const START_URL = process.env.HARRIS_SOLUTIONS_URL || 'https://www.harriscomputer.com/solutions';
const REGISTRY_PATH = process.env.CSI_ENTITY_REGISTRY_SEED_PATH || path.join(__dirname, '..', 'data', 'csi_entity_registry_seed.json');
const TABLE_NAME = process.env.CSI_REFERENCE_TABLE || 'CsiVerticalReference';
const ACCOUNT_NAME = process.env.AZURE_STORAGE_ACCOUNT;
const ACCOUNT_KEY = process.env.AZURE_STORAGE_KEY;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const DRY_RUN = process.argv.includes('--dry-run') || process.env.HARRIS_SOLUTIONS_DRY_RUN === '1';
const SKIP_TABLE = process.argv.includes('--skip-table') || process.env.HARRIS_SOLUTIONS_SKIP_TABLE === '1';
const MAX_PAGES = Number(process.env.HARRIS_SOLUTIONS_MAX_PAGES || 20) || 20;
const INDUSTRIES = ['Public Sector', 'Healthcare', 'Utilities', 'Private Sector', 'Insurance'];
const REGIONS = ['N. America', 'S. America', 'Europe', 'Asia', 'Africa', 'Australia'];

function decode(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function text(value, max) {
  return decode(String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li|a)>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max || 32000);
}

function slug(value) {
  return text(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 220) || 'unknown';
}

function domainFromUrl(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
  catch (_) { return ''; }
}

function absoluteUrl(href, base) {
  try { return new URL(decode(href), base).toString().split('#')[0]; }
  catch (_) { return ''; }
}

function compactJson(value, max) {
  return JSON.stringify(value || []).slice(0, max || 32000);
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Mozilla/5.0 (CSI Entity Intelligence Profiler; Harris solutions extractor)' }
  });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return await response.text();
}

function isPortfolioUrl(url) {
  if (!/^https?:\/\//i.test(url)) return false;
  const domain = domainFromUrl(url);
  if (!domain) return false;
  if (domain === 'harriscomputer.com') return false;
  if (/instagram|linkedin|facebook|csiesg\.com/i.test(domain)) return false;
  return true;
}

function parseRegions(chunk) {
  return REGIONS.filter(region => new RegExp(region.replace('.', '\\.'), 'i').test(chunk));
}

function parseIndustry(chunk) {
  return INDUSTRIES.find(industry => new RegExp(industry.replace(' ', '\\s+'), 'i').test(chunk)) || '';
}

function normalizeName(name) {
  return text(name, 180).replace(/[↗→]+/g, '').trim();
}

function attr(tag, name) {
  const match = String(tag || '').match(new RegExp(`${name}=["']([^"']+)["']`, 'i'));
  return match ? decode(match[1]) : '';
}

function extractPage(html, pageUrl) {
  const rows = [];
  const cardRe = /<div\b[^>]*class=["'][^"']*bu-cell[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*bu-cell|<\/section>)/gi;
  let card;
  while ((card = cardRe.exec(html))) {
    const block = card[1];
    const anchor = block.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/i);
    const image = anchor ? anchor[0].match(/<img\b[^>]*>/i) : null;
    const name = normalizeName(image ? attr(image[0], 'alt') : '');
    const url = anchor ? absoluteUrl(anchor[1], pageUrl) : '';
    if (name && isPortfolioUrl(url)) {
      const industry = parseIndustry(block);
      const regions = parseRegions(block);
      rows.push({ name, url, industry, regions, sourcePage: pageUrl });
    }
  }
  if (rows.length) return rows;

  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const anchors = [];
  let match;
  while ((match = anchorRe.exec(html))) {
    anchors.push({ href: match[1], label: normalizeName(match[2]), index: match.index, end: anchorRe.lastIndex });
  }
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i];
    const url = absoluteUrl(anchor.href, pageUrl);
    const name = anchor.label;
    if (!name || /^(home|solutions|company|contact|privacy policy|accessibility statement|sitemap|vendor upload|next page)$/i.test(name)) continue;
    if (!isPortfolioUrl(url)) continue;
    const nextIndex = anchors[i + 1] ? anchors[i + 1].index : Math.min(html.length, anchor.end + 1200);
    const chunk = text(html.slice(anchor.end, nextIndex), 2000);
    const industry = parseIndustry(chunk);
    const regions = parseRegions(chunk);
    if (!industry && !regions.length) continue;
    rows.push({ name, url, industry, regions, sourcePage: pageUrl });
  }
  return rows;
}

function nextPage(html, pageUrl) {
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(html))) {
    if (/next page/i.test(text(match[2], 80))) return absoluteUrl(match[1], pageUrl);
  }
  return '';
}

async function discoverSolutions() {
  const byName = new Map();
  let url = START_URL;
  const seenPages = new Set();
  for (let page = 0; url && page < MAX_PAGES && !seenPages.has(url); page++) {
    seenPages.add(url);
    const html = await fetchHtml(url);
    for (const row of extractPage(html, url)) {
      const key = slug(row.name);
      const existing = byName.get(key);
      if (!existing) byName.set(key, row);
      else {
        existing.regions = [...new Set([...(existing.regions || []), ...(row.regions || [])])];
        existing.industry = existing.industry || row.industry;
        existing.url = existing.url || row.url;
      }
    }
    url = nextPage(html, url);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function registryEntity(row) {
  return {
    canonicalName: row.name,
    aliases: [],
    legalName: row.name,
    officialWebsite: row.url,
    officialDomain: domainFromUrl(row.url),
    operatingGroup: 'Harris Computer',
    directParent: `Constellation Software > Harris Computer > ${row.name}`,
    entityType: 'portfolio_company',
    relationshipToCsi: 'portfolio_company_of',
    confidence: 'high',
    industry: row.industry,
    regions: row.regions,
    relationshipSummary: `Harris Computer lists ${row.name} in its Solutions portfolio${row.industry ? ` under ${row.industry}` : ''}.`,
    evidence: [{ title: 'Harris Solutions portfolio', url: row.sourcePage || START_URL }]
  };
}

async function updateRegistry(rows) {
  const raw = JSON.parse(await fs.readFile(REGISTRY_PATH, 'utf8'));
  const entities = Array.isArray(raw.entities) ? raw.entities : [];
  const byName = new Map(entities.map(entity => [slug(entity.canonicalName || entity.name || entity.legalName), entity]));
  let added = 0;
  let updated = 0;
  for (const row of rows) {
    const entity = registryEntity(row);
    const key = slug(entity.canonicalName);
    const existing = byName.get(key);
    if (existing) {
      Object.assign(existing, {
        officialWebsite: existing.officialWebsite || entity.officialWebsite,
        officialDomain: existing.officialDomain || entity.officialDomain,
        operatingGroup: 'Harris Computer',
        directParent: existing.directParent || entity.directParent,
        entityType: existing.entityType || entity.entityType,
        relationshipToCsi: existing.relationshipToCsi || entity.relationshipToCsi,
        confidence: existing.confidence || entity.confidence,
        industry: existing.industry || entity.industry,
        regions: [...new Set([...(existing.regions || []), ...(entity.regions || [])])],
        relationshipSummary: existing.relationshipSummary || entity.relationshipSummary,
        evidence: [...(existing.evidence || []), ...entity.evidence].filter((item, index, arr) => item && item.url && arr.findIndex(x => x.url === item.url && x.title === item.title) === index)
      });
      updated += 1;
    } else {
      entities.push(entity);
      byName.set(key, entity);
      added += 1;
    }
  }
  raw.entities = entities.sort((a, b) => String(a.canonicalName || '').localeCompare(String(b.canonicalName || '')));
  raw.generatedAt = new Date().toISOString();
  raw.source = `${raw.source || 'CSI entity registry seed'} Updated with Harris Solutions portfolio from ${START_URL}.`;
  if (!DRY_RUN) await fs.writeFile(REGISTRY_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  return { added, updated, total: raw.entities.length };
}

function tableClient() {
  if (CONNECTION_STRING) return TableClient.fromConnectionString(CONNECTION_STRING, TABLE_NAME);
  if (!ACCOUNT_NAME) throw new Error('Set AZURE_STORAGE_ACCOUNT or AZURE_STORAGE_CONNECTION_STRING.');
  const endpoint = `https://${ACCOUNT_NAME}.table.core.windows.net`;
  const credential = ACCOUNT_KEY ? new AzureNamedKeyCredential(ACCOUNT_NAME, ACCOUNT_KEY) : new DefaultAzureCredential();
  return new TableClient(endpoint, TABLE_NAME, credential);
}

function tableRows(rows) {
  const now = new Date().toISOString();
  const out = [];
  for (const row of rows) {
    const entityKey = slug(row.name);
    out.push({
      partitionKey: `ENTITY|${entityKey}`,
      rowKey: 'PROFILE',
      recordType: 'entityProfile',
      entityName: row.name,
      canonicalName: row.name,
      entityKey,
      operatingGroup: 'Harris Computer',
      directParent: `Constellation Software > Harris Computer > ${row.name}`,
      relationshipToCsi: 'portfolio_company_of',
      confidence: 'high',
      officialUrl: row.url,
      officialWebsite: row.url,
      officialDomain: domainFromUrl(row.url),
      verticalName: row.industry,
      industry: row.industry,
      regions: compactJson(row.regions, 2048),
      sourceUrl: row.sourcePage || START_URL,
      relationshipSummary: `Harris Computer lists ${row.name} in its Solutions portfolio${row.industry ? ` under ${row.industry}` : ''}.`,
      updatedAt: now
    });
    out.push({
      partitionKey: `GROUP|${slug('Harris Computer')}`,
      rowKey: `${entityKey}|harris-solutions`,
      recordType: 'groupEntity',
      entityName: row.name,
      entityKey,
      operatingGroup: 'Harris Computer',
      officialUrl: row.url,
      verticalName: row.industry,
      regions: compactJson(row.regions, 2048),
      sourceUrl: row.sourcePage || START_URL,
      updatedAt: now
    });
  }
  return out;
}

async function upsertRows(rows) {
  if (SKIP_TABLE || DRY_RUN) return { skipped: true, rows: 0 };
  const client = tableClient();
  await client.createTable().catch(error => { if (error.statusCode !== 409) throw error; });
  const records = tableRows(rows);
  let count = 0;
  for (const row of records) {
    await client.upsertEntity(row, 'Merge');
    count += 1;
    if (count % 100 === 0) process.stdout.write(`Upserted ${count}/${records.length}\r`);
  }
  process.stdout.write(`Upserted ${count}/${records.length}\n`);
  return { skipped: false, rows: count };
}

(async () => {
  const solutions = await discoverSolutions();
  const registry = await updateRegistry(solutions);
  const table = await upsertRows(solutions);
  console.log(JSON.stringify({ source: START_URL, dryRun: DRY_RUN, count: solutions.length, registry, table, sample: solutions.slice(0, 12) }, null, 2));
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
