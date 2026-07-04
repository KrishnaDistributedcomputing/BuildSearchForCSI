#!/usr/bin/env node
// Ingests targeted Constellation Software investor documents into Blob Storage
// and Azure AI Search grounding documents.
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { BlobServiceClient, ContainerClient } = require('@azure/storage-blob');
const { DefaultAzureCredential } = require('@azure/identity');
const { PDFParse } = require('pdf-parse');

const ROOT = 'https://www.csisoftware.com';
const CONTAINER = process.env.CSI_INVESTOR_DOC_CONTAINER || 'csi-investor-documents';
const ACCOUNT = process.env.AZURE_STORAGE_ACCOUNT;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const CONTAINER_SAS_URL = process.env.CSI_INVESTOR_DOC_CONTAINER_SAS_URL;
const SEARCH_ENDPOINT = (process.env.AZURE_SEARCH_ENDPOINT || '').replace(/\/$/, '');
const SEARCH_ADMIN_KEY = process.env.AZURE_SEARCH_ADMIN_KEY;
const SEARCH_INDEX = process.env.CSI_INVESTOR_SEARCH_INDEX || 'csi-investor-documents';
const DRY_RUN = process.argv.includes('--dry-run');
const MAX_SEARCH_CHARS = 524000;

const SEEDS = [
  {
    title: "Q1 2026 Shareholders' Report",
    url: 'https://www.csisoftware.com/wp-content/uploads/2026/05/Q1-2026-Shareholder-Report.pdf',
    category: 'financial-reports',
    documentDate: 'March 31, 2026',
    whyUseful: 'Executive commentary, acquisitions, operating results, and segment performance.'
  },
  {
    title: 'Q1 2026 Interim Financial Statements',
    url: 'https://www.csisoftware.com/wp-content/uploads/2026/05/CSI-Financial-Statement-Q126-Final.pdf',
    category: 'financial-reports',
    documentDate: 'March 31, 2026',
    whyUseful: 'Complete IFRS financial statements for the quarter ended March 31, 2026.'
  },
  {
    title: 'Q1 2026 Management Discussion & Analysis (MD&A)',
    url: 'https://www.csisoftware.com/wp-content/uploads/2026/05/CSI-MDA-Q1-2026-Final.pdf',
    category: 'financial-reports',
    documentDate: 'March 31, 2026',
    whyUseful: 'Detailed discussion of financial performance, acquisitions, capital allocation, and risks.'
  },
  {
    title: 'Annual Information Form (AIF)',
    url: `${ROOT}/generic-document/?category=statutory-filings`,
    category: 'statutory-filings',
    documentDate: 'March 31, 2025',
    whyUseful: 'Corporate structure, subsidiaries, operating groups, risk factors, and governance.',
    resolve: 'latest-aif'
  },
  {
    title: 'Statutory Filings Repository',
    url: 'https://www.csisoftware.com/category/stat-filings',
    category: 'statutory-filings',
    documentDate: 'Current',
    whyUseful: 'Central repository of quarterly and annual regulatory PDFs.'
  },
  {
    title: 'Investor Relations',
    url: 'https://www.csisoftware.com/investor-relations/',
    category: 'corporate-documents',
    documentDate: 'Current',
    whyUseful: 'Investor relations entry point for annual reports, shareholder letters, Q&A, and governance documents.'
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
  return text(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 140) || 'document';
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
      'User-Agent': 'Mozilla/5.0 (CSI Entity Intelligence Profiler; grounding ingestion)',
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

function extractLinks(html, pageUrl) {
  const links = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(html))) {
    const url = absoluteUrl(match[1], pageUrl);
    const label = text(match[2]);
    if (url && label) links.push({ url, label, index: match.index });
  }
  return links;
}

function dateNear(html, index) {
  const nearby = text(html.slice(Math.max(0, index - 300), index + 900));
  return (nearby.match(/(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}/i) || [''])[0];
}

async function resolveSeed(seed) {
  if (seed.resolve !== 'latest-aif') return { ...seed, url: stripTracking(seed.url), sourcePage: seed.url };
  const html = await fetchText(seed.url);
  const candidates = extractLinks(html, seed.url)
    .filter(link => /\.pdf(?:\?|$)/i.test(link.url) && /annual information form|\bAIF\b/i.test(link.label + ' ' + link.url))
    .map(link => ({ ...link, date: dateNear(html, link.index) }));
  const preferred = candidates.find(link => /2025|march-31-2025/i.test(link.url + ' ' + link.label + ' ' + link.date)) || candidates[0];
  if (!preferred) throw new Error(`Could not resolve latest AIF from ${seed.url}`);
  return {
    ...seed,
    title: preferred.label || seed.title,
    url: preferred.url,
    sourcePage: seed.url,
    documentDate: preferred.date || seed.documentDate,
    resolvedFrom: seed.url
  };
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
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(doc.title)}</title><link rel="canonical" href="${escape(doc.url)}"></head><body><h1>${escape(doc.title)}</h1><p><strong>Source:</strong> <a href="${escape(doc.url)}">${escape(doc.url)}</a></p><p><strong>Why useful for grounding:</strong> ${escape(doc.whyUseful)}</p><p><strong>Document date:</strong> ${escape(doc.documentDate)}</p>${chunks.map(p => `<p>${escape(p.trim())}</p>`).join('\n')}</body></html>`;
}

function containerClient() {
  if (CONTAINER_SAS_URL) return new ContainerClient(CONTAINER_SAS_URL);
  if (CONNECTION_STRING) return BlobServiceClient.fromConnectionString(CONNECTION_STRING).getContainerClient(CONTAINER);
  if (!ACCOUNT) throw new Error('Set AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONNECTION_STRING, or CSI_INVESTOR_DOC_CONTAINER_SAS_URL.');
  return new BlobServiceClient(`https://${ACCOUNT}.blob.core.windows.net`, new DefaultAzureCredential()).getContainerClient(CONTAINER);
}

async function uploadSearchDocuments(docs) {
  if (!SEARCH_ENDPOINT || !SEARCH_ADMIN_KEY) return false;
  const value = docs.map(doc => ({
    '@search.action': 'upload',
    id: Buffer.from('csi-grounding:' + doc.url).toString('base64url'),
    content: doc.text.slice(0, MAX_SEARCH_CHARS),
    title: doc.title,
    category: doc.category,
    documentDate: doc.documentDate,
    sourceUrl: doc.url,
    sourcePage: doc.sourcePage,
    fileName: path.basename(doc.groundingBlobName),
    blobUrl: `${ACCOUNT ? `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}/` : ''}${doc.groundingBlobName}`
  }));
  const response = await fetch(`${SEARCH_ENDPOINT}/indexes/${SEARCH_INDEX}/docs/index?api-version=2024-07-01`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': SEARCH_ADMIN_KEY },
    body: JSON.stringify({ value })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Search upload returned ${response.status}: ${body}`);
  return true;
}

async function materialize(seed, outDir) {
  const doc = await resolveSeed(seed);
  const isPdf = /\.pdf(?:\?|$)/i.test(doc.url);
  const binaryBlobName = isPdf ? `${doc.category}/${slug(doc.documentDate)}-${slug(doc.title)}.pdf` : null;
  const groundingBlobName = `grounding-documents/${doc.category}/${slug(doc.documentDate)}-${slug(doc.title)}.html`;
  let bodyText;
  let binaryPath = null;
  if (isPdf) {
    const buffer = await fetchBuffer(doc.url);
    binaryPath = path.join(outDir, binaryBlobName.replace(/[\/]/g, path.sep));
    await fs.mkdir(path.dirname(binaryPath), { recursive: true });
    await fs.writeFile(binaryPath, buffer);
    bodyText = await extractPdfText(buffer);
  } else {
    bodyText = text(await fetchText(doc.url));
  }
  const groundingPath = path.join(outDir, groundingBlobName.replace(/[\/]/g, path.sep));
  await fs.mkdir(path.dirname(groundingPath), { recursive: true });
  await fs.writeFile(groundingPath, cleanHtmlSnapshot(doc, bodyText), 'utf8');
  return {
    ...doc,
    binaryBlobName,
    binaryPath,
    groundingBlobName,
    groundingPath,
    contentType: isPdf ? 'application/pdf' : 'text/html',
    groundingContentType: 'text/html',
    textLength: bodyText.length,
    text: bodyText
  };
}

async function uploadDocs(docs) {
  const client = containerClient();
  if (!CONTAINER_SAS_URL) await client.createIfNotExists();
  for (const doc of docs) {
    if (doc.binaryBlobName) {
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
    }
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
  await client.getBlockBlobClient('grounding-documents/csi-grounding-manifest.json').upload(manifestText, Buffer.byteLength(manifestText), {
    blobHTTPHeaders: { blobContentType: 'application/json' }
  });
}

(async () => {
  const outDir = path.join(os.tmpdir(), `csi-grounding-docs-${Date.now()}`);
  const docs = [];
  for (const seed of SEEDS) {
    try {
      const doc = await materialize(seed, outDir);
      docs.push(doc);
      console.log(`Prepared ${doc.title} (${doc.textLength} chars)`);
    } catch (error) {
      console.error(`Skipped ${seed.title}: ${error.message}`);
    }
  }
  if (!DRY_RUN) {
    await uploadDocs(docs);
    const searchUploaded = await uploadSearchDocuments(docs);
    console.log(JSON.stringify({ uploaded: true, searchUploaded, container: CONTAINER, count: docs.length, docs: docs.map(({ text, binaryPath, groundingPath, ...doc }) => doc) }, null, 2));
    return;
  }
  console.log(JSON.stringify({ uploaded: false, searchUploaded: false, container: CONTAINER, count: docs.length, docs: docs.map(({ text, binaryPath, groundingPath, ...doc }) => doc) }, null, 2));
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});