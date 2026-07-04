#!/usr/bin/env node
// Scans Constellation Software operating-group portfolio pages and merges
// sourced portfolio/acquisition entities into the backend registry and reference table.
const fs = require('fs/promises');
const path = require('path');
const { TableClient, AzureNamedKeyCredential } = require('@azure/data-tables');
const { DefaultAzureCredential } = require('@azure/identity');

const REGISTRY_PATH = process.env.CSI_ENTITY_REGISTRY_SEED_PATH || path.join(__dirname, '..', 'data', 'csi_entity_registry_seed.json');
const OUTPUT_PATH = process.env.CSI_PORTFOLIO_SCAN_OUTPUT || path.join(__dirname, '..', 'data', 'csi_acquired_entities_scan.json');
const TABLE_NAME = process.env.CSI_REFERENCE_TABLE || 'CsiVerticalReference';
const ACCOUNT_NAME = process.env.AZURE_STORAGE_ACCOUNT;
const ACCOUNT_KEY = process.env.AZURE_STORAGE_KEY;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const DRY_RUN = process.argv.includes('--dry-run') || process.env.CSI_PORTFOLIO_SCAN_DRY_RUN === '1';
const SKIP_TABLE = process.argv.includes('--skip-table') || process.env.CSI_PORTFOLIO_SCAN_SKIP_TABLE === '1';
const SCAN_DETAILS = process.argv.includes('--details') || process.env.CSI_PORTFOLIO_SCAN_DETAILS === '1';
const NOW = new Date().toISOString();

const EXCLUDE_LINK_TEXT = new Set([
  'home', 'about', 'about us', 'about csi', 'contact', 'contact us', 'privacy', 'privacy policy', 'legal', 'accessibility', 'cookie preferences', 'careers', 'news', 'learn more', 'view', 'view more', 'portfolio', 'our portfolio', 'our companies', 'meet the team', 'get in touch', 'tell me more', 'submit', 'menu', 'resources', 'press room', 'case studies', 'history', 'our team', 'being acquired', 'terms of use', 'gdpr', 'linkedin', 'facebook', 'youtube', 'twitter', 'x', 'email'
]);

const OPERATING_GROUPS = [
  {
    name: 'Harris Computer',
    portfolioUrl: 'https://www.harriscomputer.com/solutions',
    parser: 'harris',
    sourceTitle: 'Harris Solutions portfolio'
  },
  {
    name: 'Volaris Group',
    portfolioUrl: 'https://www.volarisgroup.com/portfolio/',
    parser: 'volaris',
    sourceTitle: 'Volaris Group portfolio'
  },
  {
    name: 'Jonas Software',
    portfolioUrl: 'https://jonassoftware.com/our-companies',
    parser: 'jonas',
    sourceTitle: 'Jonas Software portfolio'
  },
  {
    name: 'Topicus',
    portfolioUrl: 'https://topicus.com/our-companies',
    parser: 'topicus',
    sourceTitle: 'Topicus companies'
  },
  {
    name: 'Perseus Group',
    portfolioUrl: 'https://csiperseus.com/portfolio/',
    parser: 'imageAltPortfolio',
    sourceTitle: 'Perseus Group portfolio'
  },
  {
    name: 'Vela Software',
    portfolioUrl: 'https://velasoftwaregroup.com/portfolio/',
    parser: 'vela',
    sourceTitle: 'Vela Software portfolio'
  },
  {
    name: 'Lumine Group',
    portfolioUrl: 'https://www.luminegroup.com/our-companies/',
    parser: 'lumine',
    sourceTitle: 'Lumine Group companies'
  },
  {
    name: 'Modaxo',
    portfolioUrl: 'https://modaxo.com/people-transportation-brands/index.html',
    parser: 'modaxo',
    sourceTitle: 'Modaxo brands'
  },
  {
    name: 'Andromeda',
    portfolioUrl: 'https://www.csiandromeda.com/our-portfolio',
    parser: 'andromeda',
    sourceTitle: 'Andromeda portfolio'
  }
];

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
    .replace(/<\/(p|div|tr|h[1-6]|li|a|span)>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max || 32000);
}

function normalizeName(value) {
  return text(value, 180)
    .replace(/[↗→]+/g, '')
    .replace(/\.(png|jpe?g|webp|svg)$/i, '')
    .replace(/\s+logo(?:\s+in\s+.*)?$/i, '')
    .replace(/\s+company\s+logo(?:\s+in\s+.*)?$/i, '')
    .replace(/\s+symbol\s+logo(?:\s+in\s+.*)?$/i, '')
    .trim();
}

function slug(value) {
  return normalizeName(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 220) || 'unknown';
}

function attr(tag, name) {
  const match = String(tag || '').match(new RegExp(`${name}=["']([^"']+)["']`, 'i'));
  return match ? decode(match[1]) : '';
}

function absoluteUrl(href, base) {
  try { return new URL(decode(href), base).toString().split('#')[0]; }
  catch (_) { return ''; }
}

function domainFromUrl(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
  catch (_) { return ''; }
}

function keepName(name) {
  const normalized = normalizeName(name);
  if (!normalized || normalized.length < 2 || normalized.length > 90) return false;
  const key = normalized.toLowerCase();
  if (EXCLUDE_LINK_TEXT.has(key)) return false;
  if (/^(andromeda portfolios?|image|logo)$/i.test(normalized)) return false;
  if (/^(image|footer logo|go to|skip to|read more|view all|subscribe|cookie|preferences|accept|reject)$/i.test(normalized)) return false;
  if (/^(https?:|www\.)/i.test(normalized)) return false;
  if (/^[^a-zA-Z0-9]+$/.test(normalized)) return false;
  return true;
}

function makeEntity(group, row) {
  const name = normalizeName(row.name);
  return {
    canonicalName: name,
    aliases: [],
    legalName: name,
    officialWebsite: row.url || '',
    officialDomain: domainFromUrl(row.url || ''),
    operatingGroup: group.name,
    directParent: `Constellation Software > ${group.name} > ${name}`,
    entityType: row.entityType || 'portfolio_company',
    relationshipToCsi: 'portfolio_company_of',
    confidence: row.confidence || 'high',
    industry: row.industry || '',
    regions: row.regions || [],
    relationshipSummary: `${group.name} lists ${name} on its portfolio/companies page.`,
    evidence: [{ title: group.sourceTitle, url: row.sourcePage || group.portfolioUrl }]
  };
}

function addRow(rows, seen, group, row) {
  const name = normalizeName(row.name);
  if (!keepName(name)) return;
  const key = `${group.name}|${slug(name)}`;
  const existing = seen.get(key);
  if (existing) {
    existing.regions = [...new Set([...(existing.regions || []), ...(row.regions || [])])];
    existing.industry = existing.industry || row.industry || '';
    existing.url = existing.url || row.url || '';
    return;
  }
  const out = { name, url: row.url || '', industry: row.industry || '', regions: row.regions || [], sourcePage: row.sourcePage || group.portfolioUrl };
  rows.push(out);
  seen.set(key, out);
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) CSI Entity Intelligence Profiler/1.0',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
  const html = await response.text();
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  if (/Attention Required! \| Cloudflare|cf-error-code|Just a moment/i.test(html)) throw new Error(`${url} was blocked by Cloudflare or an anti-bot challenge`);
  return html;
}

function parseRegions(block) {
  return ['N. America', 'S. America', 'Europe', 'Asia', 'Africa', 'Australia'].filter(region => new RegExp(region.replace('.', '\\.'), 'i').test(block));
}

function parseIndustry(block) {
  return ['Public Sector', 'Healthcare', 'Utilities', 'Private Sector', 'Insurance', 'Education', 'Agri-food', 'Automotive', 'Communications', 'Media', 'Transportation', 'Real Estate', 'Mortgage Technology', 'Lending', 'Digital Marketing', 'Financial Planning', 'Staffing Software'].find(industry => new RegExp(industry.replace(/[ -]/g, '[\\s-]+'), 'i').test(block)) || '';
}

function parseHarris(html, group) {
  const rows = [];
  const seen = new Map();
  const cardRe = /<div\b[^>]*class=["'][^"']*bu-cell[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*bu-cell|<\/section>)/gi;
  let card;
  while ((card = cardRe.exec(html))) {
    const block = card[1];
    const anchor = block.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/i);
    const image = anchor ? anchor[0].match(/<img\b[^>]*>/i) : null;
    addRow(rows, seen, group, { name: image ? attr(image[0], 'alt') : '', url: anchor ? absoluteUrl(anchor[1], group.portfolioUrl) : '', industry: parseIndustry(block), regions: parseRegions(block) });
  }
  return rows;
}

function parseModaxo(html, group) {
  const rows = [];
  const seen = new Map();
  const headingRe = /<h6\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h6>/gi;
  let match;
  while ((match = headingRe.exec(html))) addRow(rows, seen, group, { name: match[2], url: absoluteUrl(match[1], group.portfolioUrl), industry: 'Transportation' });
  return rows;
}

function parseAndromeda(html, group) {
  const rows = [];
  const seen = new Map();
  const sections = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|<footer|<\/main>)/gi)];
  for (const section of sections) {
    const industry = normalizeName(section[1]);
    const block = section[2];
    const itemRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<img\b[^>]*alt=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi;
    let match;
    while ((match = itemRe.exec(block))) addRow(rows, seen, group, { name: match[2], url: absoluteUrl(match[1], group.portfolioUrl), industry });
  }
  return rows;
}

function parseImageAltPortfolio(html, group) {
  const rows = [];
  const seen = new Map();
  const itemRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]*?<img\b[^>]*(?:alt|title)=["']([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi;
  let match;
  while ((match = itemRe.exec(html))) addRow(rows, seen, group, { name: match[2], url: absoluteUrl(match[1], group.portfolioUrl), industry: parseIndustry(html.slice(Math.max(0, match.index - 500), match.index + 800)) });
  return rows;
}

function parseVolaris(html, group) {
  const rows = parseImageAltPortfolio(html, group);
  const seen = new Map(rows.map(row => [`${group.name}|${slug(row.name)}`, row]));
  const textRe = /<h[2-5][^>]*>([\s\S]{2,120}?)<\/h[2-5]>[\s\S]{0,900}?(?:VIEW|LEARN MORE|Learn More)/gi;
  let match;
  while ((match = textRe.exec(html))) addRow(rows, seen, group, { name: match[1], industry: parseIndustry(html.slice(match.index, match.index + 900)) });
  return rows;
}

function parseJonas(html, group) {
  const rows = [];
  const seen = new Map();
  const blockStart = html.search(/Jonas Portfolios/i);
  const body = blockStart >= 0 ? html.slice(blockStart) : html;
  const headingRe = /<h2\b[^>]*>([\s\S]*?)<\/h2>[\s\S]*?(?:<a\b[^>]*href=["']([^"']+)["'][^>]*>|<\/section>|<h2)/gi;
  let match;
  while ((match = headingRe.exec(body))) addRow(rows, seen, group, { name: match[1], url: match[2] ? absoluteUrl(match[2], group.portfolioUrl) : '' });
  return rows;
}

function parseTopicus(html, group) {
  const rows = [];
  const seen = new Map();
  const headingRe = /<h4\b[^>]*>([\s\S]*?)<\/h4>[\s\S]{0,1200}?<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = headingRe.exec(html))) addRow(rows, seen, group, { name: match[1], url: absoluteUrl(match[2], group.portfolioUrl) });
  if (!rows.length) {
    for (const fallback of ['Topicus', 'Total Specific Solutions']) addRow(rows, seen, group, { name: fallback, url: fallback === 'Topicus' ? 'https://topicus.nl/' : 'https://totalspecificsolutions.com/' });
  }
  return rows;
}

function parseVela(html, group) {
  const rows = parseImageAltPortfolio(html, group);
  const seen = new Map(rows.map(row => [`${group.name}|${slug(row.name)}`, row]));
  const linkRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]{2,120}?)<\/a>/gi;
  let match;
  while ((match = linkRe.exec(html))) {
    const name = normalizeName(match[2]);
    const href = absoluteUrl(match[1], group.portfolioUrl);
    if (/velasoftwaregroup\.com\/(automotive|cpg|education|construction|erp|financial|glass|government|hr|healthcare|legal|logistics|manufacturing|metals|nonprofit|oil|people|retail|risk|travel|wholesale)/i.test(href)) continue;
    addRow(rows, seen, group, { name, url: href, industry: parseIndustry(html.slice(Math.max(0, match.index - 500), match.index + 800)) });
  }
  return rows;
}

function parseLumine(html, group) {
  const rows = [];
  const seen = new Map();
  const linkRe = /<a\b[^>]*href=["']([^"']*\/our-companies\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkRe.exec(html))) {
    const rawLabel = text(match[2], 220);
    const label = rawLabel
      .split(/\n/)[0]
      .replace(/\s+(Information Technology|Communications|Media|Network|Acquired in \d{4}).*$/i, '')
      .trim();
    addRow(rows, seen, group, { name: label, url: absoluteUrl(match[1], group.portfolioUrl), industry: parseIndustry(match[2]) });
  }
  return rows;
}

function parseByGroup(html, group) {
  switch (group.parser) {
    case 'harris': return parseHarris(html, group);
    case 'modaxo': return parseModaxo(html, group);
    case 'andromeda': return parseAndromeda(html, group);
    case 'volaris': return parseVolaris(html, group);
    case 'jonas': return parseJonas(html, group);
    case 'topicus': return parseTopicus(html, group);
    case 'vela': return parseVela(html, group);
    case 'lumine': return parseLumine(html, group);
    case 'imageAltPortfolio': return parseImageAltPortfolio(html, group);
    default: return [];
  }
}

async function scanGroups() {
  const all = [];
  const sourceResults = [];
  for (const group of OPERATING_GROUPS) {
    try {
      const html = await fetchHtml(group.portfolioUrl);
      const rows = parseByGroup(html, group).map(row => ({ ...row, operatingGroup: group.name }));
      sourceResults.push({ operatingGroup: group.name, url: group.portfolioUrl, count: rows.length });
      all.push(...rows.map(row => ({ group, row })));
    } catch (error) {
      sourceResults.push({ operatingGroup: group.name, url: group.portfolioUrl, count: 0, error: error.message });
    }
  }
  return { all, sourceResults };
}

function mergeEvidence(existing, addition) {
  const items = [...(existing || []), ...(addition || [])];
  return items.filter((item, index, arr) => item && item.url && arr.findIndex(other => other.url === item.url && other.title === item.title) === index);
}

async function updateRegistry(items) {
  const registry = JSON.parse(await fs.readFile(REGISTRY_PATH, 'utf8'));
  const sourceUrls = new Set(OPERATING_GROUPS.map(group => group.portfolioUrl));
  const scannedKeys = new Set(items.map(item => `${item.group.name}|${slug(item.row.name)}`));
  const entities = (Array.isArray(registry.entities) ? registry.entities : []).filter(entity => {
    const key = `${entity.operatingGroup || ''}|${slug(entity.canonicalName || entity.name || entity.legalName)}`;
    const fromPortfolioScan = (entity.evidence || []).some(evidence => sourceUrls.has(evidence.url));
    return !fromPortfolioScan || scannedKeys.has(key);
  });
  const byGroupName = new Map(entities.map(entity => [`${entity.operatingGroup || ''}|${slug(entity.canonicalName || entity.name || entity.legalName)}`, entity]));
  let added = 0;
  let updated = 0;
  for (const item of items) {
    const entity = makeEntity(item.group, item.row);
    const key = `${entity.operatingGroup}|${slug(entity.canonicalName)}`;
    const existing = byGroupName.get(key);
    if (existing) {
      Object.assign(existing, {
        officialWebsite: existing.officialWebsite || entity.officialWebsite,
        officialDomain: existing.officialDomain || entity.officialDomain,
        operatingGroup: entity.operatingGroup,
        directParent: existing.directParent || entity.directParent,
        entityType: existing.entityType || entity.entityType,
        relationshipToCsi: existing.relationshipToCsi || entity.relationshipToCsi,
        confidence: existing.confidence || entity.confidence,
        industry: existing.industry || entity.industry,
        regions: [...new Set([...(existing.regions || []), ...(entity.regions || [])])],
        relationshipSummary: existing.relationshipSummary || entity.relationshipSummary,
        evidence: mergeEvidence(existing.evidence, entity.evidence)
      });
      updated += 1;
    } else {
      entities.push(entity);
      byGroupName.set(key, entity);
      added += 1;
    }
  }
  registry.entities = entities.sort((a, b) => String(a.operatingGroup || '').localeCompare(String(b.operatingGroup || '')) || String(a.canonicalName || '').localeCompare(String(b.canonicalName || '')));
  registry.generatedAt = NOW;
  registry.source = 'CSI operating-group/entity registry updated from official Constellation Software operating-group and operating-group portfolio pages.';
  if (!DRY_RUN) await fs.writeFile(REGISTRY_PATH, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  return { added, updated, total: registry.entities.length };
}

function tableClient() {
  if (CONNECTION_STRING) return TableClient.fromConnectionString(CONNECTION_STRING, TABLE_NAME);
  if (!ACCOUNT_NAME) throw new Error('Set AZURE_STORAGE_ACCOUNT or AZURE_STORAGE_CONNECTION_STRING.');
  const endpoint = `https://${ACCOUNT_NAME}.table.core.windows.net`;
  const credential = ACCOUNT_KEY ? new AzureNamedKeyCredential(ACCOUNT_NAME, ACCOUNT_KEY) : new DefaultAzureCredential();
  return new TableClient(endpoint, TABLE_NAME, credential);
}

function tableRows(items) {
  const out = [];
  for (const item of items) {
    const entity = makeEntity(item.group, item.row);
    const entityKey = slug(entity.canonicalName);
    out.push({
      partitionKey: `ENTITY|${entityKey}`,
      rowKey: 'PROFILE',
      recordType: 'entityProfile',
      entityName: entity.canonicalName,
      canonicalName: entity.canonicalName,
      entityKey,
      operatingGroup: entity.operatingGroup,
      directParent: entity.directParent,
      relationshipToCsi: entity.relationshipToCsi,
      confidence: entity.confidence,
      officialUrl: entity.officialWebsite,
      officialWebsite: entity.officialWebsite,
      officialDomain: entity.officialDomain,
      verticalName: entity.industry,
      industry: entity.industry,
      regions: JSON.stringify(entity.regions || []).slice(0, 2048),
      sourceUrl: entity.evidence[0].url,
      relationshipSummary: entity.relationshipSummary,
      updatedAt: NOW
    });
    out.push({
      partitionKey: `GROUP|${slug(entity.operatingGroup)}`,
      rowKey: `${entityKey}|portfolio`,
      recordType: 'groupEntity',
      entityName: entity.canonicalName,
      entityKey,
      operatingGroup: entity.operatingGroup,
      officialUrl: entity.officialWebsite,
      verticalName: entity.industry,
      sourceUrl: entity.evidence[0].url,
      updatedAt: NOW
    });
  }
  return out;
}

async function upsertTable(items) {
  if (SKIP_TABLE || DRY_RUN) return { skipped: true, rows: 0 };
  const rows = tableRows(items);
  const client = tableClient();
  await client.createTable().catch(error => { if (error.statusCode !== 409) throw error; });
  let count = 0;
  for (const row of rows) {
    await client.upsertEntity(row, 'Merge');
    count += 1;
    if (count % 100 === 0) process.stdout.write(`Upserted ${count}/${rows.length}\r`);
  }
  process.stdout.write(`Upserted ${count}/${rows.length}\n`);
  return { skipped: false, rows: count };
}

function dedupeItems(items) {
  const map = new Map();
  for (const item of items) {
    const key = `${item.group.name}|${slug(item.row.name)}`;
    const existing = map.get(key);
    if (!existing) map.set(key, item);
    else {
      existing.row.url = existing.row.url || item.row.url;
      existing.row.industry = existing.row.industry || item.row.industry;
      existing.row.regions = [...new Set([...(existing.row.regions || []), ...(item.row.regions || [])])];
    }
  }
  return [...map.values()].sort((a, b) => a.group.name.localeCompare(b.group.name) || a.row.name.localeCompare(b.row.name));
}

async function writeOutput(items, sourceResults) {
  const entities = items.map(item => ({
    name: normalizeName(item.row.name),
    operatingGroup: item.group.name,
    website: item.row.url || '',
    domain: domainFromUrl(item.row.url || ''),
    industry: item.row.industry || '',
    regions: item.row.regions || [],
    sourcePage: item.row.sourcePage || item.group.portfolioUrl
  }));
  const duplicateKeys = new Map();
  for (const entity of entities) {
    const key = `${entity.operatingGroup}|${slug(entity.name)}`;
    duplicateKeys.set(key, (duplicateKeys.get(key) || 0) + 1);
  }
  const duplicates = [...duplicateKeys.entries()].filter(([, count]) => count > 1).map(([key, count]) => ({ key, count }));
  const output = { generatedAt: NOW, root: 'https://www.csisoftware.com/', operatingGroups: sourceResults, count: entities.length, duplicateCount: duplicates.length, duplicates, entities };
  if (!DRY_RUN) await fs.writeFile(OUTPUT_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  return output;
}

(async () => {
  const { all, sourceResults } = await scanGroups();
  const items = dedupeItems(all);
  const output = await writeOutput(items, sourceResults);
  const registry = await updateRegistry(items);
  const table = await upsertTable(items);
  const summary = { dryRun: DRY_RUN, scannedSources: sourceResults, count: output.count, duplicateCount: output.duplicateCount, registry, table };
  if (SCAN_DETAILS) summary.sample = output.entities.slice(0, 40);
  console.log(JSON.stringify(summary, null, 2));
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
