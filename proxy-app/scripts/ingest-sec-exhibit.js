#!/usr/bin/env node
// Ingests a specific SEC exhibit into the CSI investor-document grounding store.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { BlobServiceClient, ContainerClient } = require('@azure/storage-blob');
const { DefaultAzureCredential } = require('@azure/identity');

const DEFAULT_URL = 'https://www.sec.gov/Archives/edgar/data/1113678/000119312515138334/d906182dex26.htm';
const SOURCE_URL = process.env.SEC_EXHIBIT_URL || process.argv.find(x => /^https?:\/\//i.test(x)) || DEFAULT_URL;
const CONTAINER = process.env.CSI_INVESTOR_DOC_CONTAINER || 'csi-investor-documents';
const ACCOUNT = process.env.AZURE_STORAGE_ACCOUNT;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const CONTAINER_SAS_URL = process.env.CSI_INVESTOR_DOC_CONTAINER_SAS_URL;
const SEARCH_ENDPOINT = (process.env.AZURE_SEARCH_ENDPOINT || '').replace(/\/$/, '');
const SEARCH_ADMIN_KEY = process.env.AZURE_SEARCH_ADMIN_KEY;
const SEARCH_INDEX = process.env.CSI_INVESTOR_SEARCH_INDEX || 'csi-investor-documents';
const DRY_RUN = process.argv.includes('--dry-run');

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

function text(value) {
  return decode(String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li|table)>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function slug(value) {
  return text(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 160) || 'document';
}

function meta(value, max) {
  return text(value).normalize('NFKD').replace(/[^\x20-\x7E]/g, '').slice(0, max || 512);
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: {
      'User-Agent': 'CSI Entity Intelligence Profiler contact@example.com',
      'Accept': 'text/html,application/xhtml+xml'
    }
  });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return await response.text();
}

function extractTitle(html) {
  const exhibit = text((html.match(/<type>\s*([^<]+)/i) || [])[1] || 'EX-2.6');
  const formTitle = text((html.match(/CONSTELLATION SOFTWARE INC\.[\s\S]{0,400}?Annual Information Form/i) || [])[0] || 'Constellation Software Inc. Annual Information Form');
  return `${exhibit} - ${formTitle}`;
}

function extractDate(html) {
  const body = text(html).slice(0, 4000);
  return (body.match(/March\s+30,\s+2015/i) || body.match(/(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}/i) || ['2015-03-30'])[0];
}

function cleanHtmlSnapshot(title, sourceUrl, bodyText) {
  const escape = value => String(value || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const chunks = bodyText.match(/.{1,1800}(?:\s|$)/g) || [bodyText];
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><link rel="canonical" href="${escape(sourceUrl)}"></head><body><h1>${escape(title)}</h1><p>Source: <a href="${escape(sourceUrl)}">${escape(sourceUrl)}</a></p>${chunks.map(p => `<p>${escape(p.trim())}</p>`).join('\n')}</body></html>`;
}

function summarize(bodyText) {
  const facts = [];
  const add = pattern => {
    const m = bodyText.match(pattern);
    if (m) facts.push(m[0].replace(/\s+/g, ' ').trim());
  };
  add(/Constellation Software Inc\. is a global provider of enterprise software solutions[^.]+\./i);
  add(/During the fiscal year ended December 31, 2014, the Company completed 23 acquisitions[^.]+\./i);
  add(/We maintain a database that currently includes over 10,000 software companies[^.]+\./i);
  add(/For fiscal 2014, we had an average of approximately 8,801 full-time employees globally\./i);
  add(/As at December 31, 2014, we had 9,251 full-time employees\./i);
  return facts;
}

function containerClient() {
  if (CONTAINER_SAS_URL) return new ContainerClient(CONTAINER_SAS_URL);
  if (CONNECTION_STRING) return BlobServiceClient.fromConnectionString(CONNECTION_STRING).getContainerClient(CONTAINER);
  if (!ACCOUNT) throw new Error('Set AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONNECTION_STRING, or CSI_INVESTOR_DOC_CONTAINER_SAS_URL.');
  return new BlobServiceClient(`https://${ACCOUNT}.blob.core.windows.net`, new DefaultAzureCredential()).getContainerClient(CONTAINER);
}

async function uploadSearchDocument(doc, content) {
  if (!SEARCH_ENDPOINT || !SEARCH_ADMIN_KEY) return false;
  const id = Buffer.from('sec-exhibit:' + doc.url).toString('base64url');
  const response = await fetch(`${SEARCH_ENDPOINT}/indexes/${SEARCH_INDEX}/docs/index?api-version=2024-07-01`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': SEARCH_ADMIN_KEY },
    body: JSON.stringify({
      value: [{
        '@search.action': 'upload',
        id,
        content: content.slice(0, 524000),
        title: doc.title,
        category: doc.category,
        documentDate: doc.documentDate,
        sourceUrl: doc.url,
        sourcePage: doc.sourcePage,
        fileName: path.basename(doc.blobName),
        blobUrl: `${ACCOUNT ? `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}/` : ''}${doc.blobName}`
      }]
    })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Search upload returned ${response.status}: ${body}`);
  return true;
}

(async () => {
  const html = await fetchHtml(SOURCE_URL);
  const title = extractTitle(html);
  const documentDate = extractDate(html);
  const bodyText = text(html).slice(0, 1200000);
  const category = 'statutory-filings';
  const blobName = `${category}/${slug(documentDate)}-${slug(title)}.html`;
  const outDir = path.join(os.tmpdir(), `csi-sec-exhibit-${Date.now()}`);
  const filePath = path.join(outDir, blobName.replace(/[\/]/g, path.sep));
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, cleanHtmlSnapshot(title, SOURCE_URL, bodyText), 'utf8');
  const doc = {
    title,
    url: SOURCE_URL,
    category,
    sourcePage: 'https://www.sec.gov/Archives/edgar/data/1113678/000119312515138334/',
    documentDate,
    blobName,
    filePath,
    contentType: 'text/html',
    textLength: bodyText.length,
    keyFacts: summarize(bodyText)
  };
  let searchUploaded = false;
  if (!DRY_RUN) {
    const client = containerClient();
    if (!CONTAINER_SAS_URL) await client.createIfNotExists();
    await client.getBlockBlobClient(blobName).uploadFile(filePath, {
      blobHTTPHeaders: { blobContentType: 'text/html' },
      metadata: {
        title: meta(title, 512),
        category: meta(category, 128),
        sourceUrl: meta(SOURCE_URL, 1024),
        sourcePage: meta(doc.sourcePage, 1024),
        documentDate: meta(documentDate, 128)
      }
    });
    searchUploaded = await uploadSearchDocument(doc, bodyText);
  }
  console.log(JSON.stringify({ uploaded: !DRY_RUN, searchUploaded, container: CONTAINER, ...doc, filePath: undefined }, null, 2));
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});