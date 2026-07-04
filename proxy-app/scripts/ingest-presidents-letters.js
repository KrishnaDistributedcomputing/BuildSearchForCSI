#!/usr/bin/env node
// Ingests Constellation Software Presidents' Letters into Blob Storage and
// Azure AI Search grounding documents for analysis.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { BlobServiceClient, ContainerClient } = require('@azure/storage-blob');
const { DefaultAzureCredential } = require('@azure/identity');
const { PDFParse } = require('pdf-parse');

const SOURCE_PAGE = process.env.CSI_PRESIDENTS_LETTERS_URL || 'https://www.csisoftware.com/generic-document/?category=presidents-letters';
const CATEGORY = 'presidents-letters';
const CONTAINER = process.env.CSI_INVESTOR_DOC_CONTAINER || 'csi-investor-documents';
const ACCOUNT = process.env.AZURE_STORAGE_ACCOUNT;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const CONTAINER_SAS_URL = process.env.CSI_INVESTOR_DOC_CONTAINER_SAS_URL;
const SEARCH_ENDPOINT = (process.env.AZURE_SEARCH_ENDPOINT || '').replace(/\/$/, '');
const SEARCH_ADMIN_KEY = process.env.AZURE_SEARCH_ADMIN_KEY;
const SEARCH_INDEX = process.env.CSI_INVESTOR_SEARCH_INDEX || 'csi-investor-documents';
const DRY_RUN = process.argv.includes('--dry-run');
const LIMIT = Number((process.argv.find(x => /^--limit=/.test(x)) || '').split('=')[1] || process.env.CSI_PRESIDENTS_LETTERS_LIMIT || 0) || 0;
const MAX_SEARCH_CHARS = 524000;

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

function stripTracking(url) {
  const parsed = new URL(url);
  [...parsed.searchParams.keys()].forEach(key => { if (/^utm_/i.test(key)) parsed.searchParams.delete(key); });
  return parsed.toString();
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
  return text(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 150) || 'document';
}

function meta(value, max) {
  return text(value).normalize('NFKD').replace(/[^\x20-\x7E]/g, '').slice(0, max || 512);
}

function absoluteUrl(href, base) {
  try { return stripTracking(new URL(decode(href), base).toString().split('#')[0]); }
  catch (_) { return ''; }
}

async function fetchResponse(url, accept) {
  const response = await fetch(stripTracking(url), {
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (CSI Entity Intelligence Profiler; presidents letters grounding ingestion)',
      'Accept': accept || '*/*'
    }
  });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response;
}

async function fetchText(url) {
  return await (await fetchResponse(url, 'text/html,application/xhtml+xml')).text();
}

async function fetchBuffer(url) {
  return Buffer.from(await (await fetchResponse(url, 'application/pdf,*/*')).arrayBuffer());
}

function dateNear(html, index) {
  const nearby = text(html.slice(Math.max(0, index - 350), index + 900));
  return (nearby.match(/(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}/i) || [''])[0];
}

function extractLinks(html, pageUrl) {
  const byUrl = new Map();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(html))) {
    const url = absoluteUrl(match[1], pageUrl);
    const label = text(match[2]);
    if (!url || !label) continue;
    const isCsiPdf = /^https:\/\/www\.csisoftware\.com\//i.test(url) && /\.pdf(?:\?|$)/i.test(url);
    const looksLikeLetter = /president|shareholder|letter/i.test(url + ' ' + label);
    if (!isCsiPdf || !looksLikeLetter) continue;
    byUrl.set(url, {
      title: label,
      url,
      category: CATEGORY,
      sourcePage: pageUrl,
      documentDate: dateNear(html, match.index),
      whyUseful: "Long-form president/shareholder commentary for grounding CSI analysis on acquisition discipline, operating model, capital allocation, culture, and business performance."
    });
  }
  return [...byUrl.values()].sort((a, b) => (b.documentDate || b.title).localeCompare(a.documentDate || a.title));
}

async function discoverDocuments() {
  const html = await fetchText(SOURCE_PAGE);
  const docs = extractLinks(html, SOURCE_PAGE);
  return LIMIT ? docs.slice(0, LIMIT) : docs;
}

async function extractPdfText(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return (result.text || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  } finally {
    await parser.destroy();
  }
}

function cleanHtmlSnapshot(doc, bodyText) {
  const escape = value => String(value || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const chunks = bodyText.match(/.{1,1800}(?:\s|$)/g) || [bodyText];
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(doc.title)}</title><link rel="canonical" href="${escape(doc.url)}"></head><body><h1>${escape(doc.title)}</h1><p><strong>Source:</strong> <a href="${escape(doc.url)}">${escape(doc.url)}</a></p><p><strong>Source page:</strong> <a href="${escape(doc.sourcePage)}">${escape(doc.sourcePage)}</a></p><p><strong>Why useful for grounding:</strong> ${escape(doc.whyUseful)}</p><p><strong>Document date:</strong> ${escape(doc.documentDate || 'Undated')}</p>${chunks.map(p => `<p>${escape(p.trim())}</p>`).join('\n')}</body></html>`;
}

function containerClient() {
  if (CONTAINER_SAS_URL) return new ContainerClient(CONTAINER_SAS_URL);
  if (CONNECTION_STRING) return BlobServiceClient.fromConnectionString(CONNECTION_STRING).getContainerClient(CONTAINER);
  if (!ACCOUNT) throw new Error('Set AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONNECTION_STRING, or CSI_INVESTOR_DOC_CONTAINER_SAS_URL.');
  return new BlobServiceClient(`https://${ACCOUNT}.blob.core.windows.net`, new DefaultAzureCredential()).getContainerClient(CONTAINER);
}

async function materialize(doc, outDir) {
  const buffer = await fetchBuffer(doc.url);
  const safeDate = doc.documentDate || 'undated';
  const binaryBlobName = `${CATEGORY}/${slug(safeDate)}-${slug(doc.title)}.pdf`;
  const groundingBlobName = `grounding-documents/${CATEGORY}/${slug(safeDate)}-${slug(doc.title)}.html`;
  const binaryPath = path.join(outDir, binaryBlobName.replace(/[\/]/g, path.sep));
  const groundingPath = path.join(outDir, groundingBlobName.replace(/[\/]/g, path.sep));
  await fs.mkdir(path.dirname(binaryPath), { recursive: true });
  await fs.mkdir(path.dirname(groundingPath), { recursive: true });
  await fs.writeFile(binaryPath, buffer);
  const bodyText = await extractPdfText(buffer);
  await fs.writeFile(groundingPath, cleanHtmlSnapshot(doc, bodyText), 'utf8');
  return { ...doc, binaryBlobName, groundingBlobName, binaryPath, groundingPath, contentType: 'application/pdf', groundingContentType: 'text/html', textLength: bodyText.length, text: bodyText };
}

async function uploadDocs(docs) {
  const client = containerClient();
  if (!CONTAINER_SAS_URL) await client.createIfNotExists();
  for (const doc of docs) {
    await client.getBlockBlobClient(doc.binaryBlobName).uploadFile(doc.binaryPath, {
      blobHTTPHeaders: { blobContentType: doc.contentType },
      metadata: {
        title: meta(doc.title, 512),
        category: meta(doc.category, 128),
        sourceUrl: meta(doc.url, 1024),
        sourcePage: meta(doc.sourcePage, 1024),
        documentDate: meta(doc.documentDate, 128),
        whyUseful: meta(doc.whyUseful, 512)
      }
    });
    await client.getBlockBlobClient(doc.groundingBlobName).uploadFile(doc.groundingPath, {
      blobHTTPHeaders: { blobContentType: doc.groundingContentType },
      metadata: {
        title: meta(doc.title, 512),
        category: meta(doc.category, 128),
        sourceUrl: meta(doc.url, 1024),
        sourcePage: meta(doc.sourcePage, 1024),
        documentDate: meta(doc.documentDate, 128),
        whyUseful: meta(doc.whyUseful, 512)
      }
    });
  }
  const manifest = docs.map(({ text, binaryPath, groundingPath, ...doc }) => doc);
  const manifestText = JSON.stringify(manifest, null, 2);
  await client.getBlockBlobClient(`grounding-documents/${CATEGORY}/manifest.json`).upload(manifestText, Buffer.byteLength(manifestText), {
    blobHTTPHeaders: { blobContentType: 'application/json' }
  });
}

async function uploadSearchDocuments(docs) {
  if (!SEARCH_ENDPOINT || !SEARCH_ADMIN_KEY) return false;
  for (const doc of docs) {
    const response = await fetch(`${SEARCH_ENDPOINT}/indexes/${SEARCH_INDEX}/docs/index?api-version=2024-07-01`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': SEARCH_ADMIN_KEY },
      body: JSON.stringify({
        value: [{
          '@search.action': 'upload',
          id: Buffer.from(`${CATEGORY}:${doc.url}`).toString('base64url'),
          content: doc.text.slice(0, MAX_SEARCH_CHARS),
          title: doc.title,
          category: doc.category,
          documentDate: doc.documentDate || '',
          sourceUrl: doc.url,
          sourcePage: doc.sourcePage,
          fileName: path.basename(doc.groundingBlobName),
          blobUrl: `${ACCOUNT ? `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}/` : ''}${doc.groundingBlobName}`
        }]
      })
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Search upload returned ${response.status} for ${doc.title}: ${body}`);
  }
  return true;
}

(async () => {
  const discovered = await discoverDocuments();
  const outDir = path.join(os.tmpdir(), `csi-presidents-letters-${Date.now()}`);
  const docs = [];
  for (const doc of discovered) {
    try {
      const materialized = await materialize(doc, outDir);
      docs.push(materialized);
      console.log(`Prepared ${materialized.title} (${materialized.textLength} chars)`);
    } catch (error) {
      console.error(`Skipped ${doc.url}: ${error.message}`);
    }
  }
  if (!DRY_RUN) {
    await uploadDocs(docs);
    const searchUploaded = await uploadSearchDocuments(docs);
    console.log(JSON.stringify({ uploaded: true, searchUploaded, container: CONTAINER, sourcePage: SOURCE_PAGE, count: docs.length, docs: docs.map(({ text, binaryPath, groundingPath, ...doc }) => doc) }, null, 2));
    return;
  }
  console.log(JSON.stringify({ uploaded: false, searchUploaded: false, container: CONTAINER, sourcePage: SOURCE_PAGE, count: docs.length, docs: docs.map(({ text, binaryPath, groundingPath, ...doc }) => doc) }, null, 2));
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
