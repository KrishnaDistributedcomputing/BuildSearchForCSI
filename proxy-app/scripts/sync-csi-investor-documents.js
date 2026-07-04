#!/usr/bin/env node
// Mirrors Constellation Software investor-relations documents into Azure Blob
// Storage so Azure AI Search can index financial reports and corporate docs.
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { BlobServiceClient } = require('@azure/storage-blob');
const { DefaultAzureCredential } = require('@azure/identity');

const ROOT = 'https://www.csisoftware.com';
const START_PAGES = [
  { category: 'financial-reports', url: `${ROOT}/investor-relations/` },
  { category: 'webcasts', url: `${ROOT}/generic-document/?category=webcasts` },
  { category: 'presidents-letters', url: `${ROOT}/generic-document/?category=presidents-letters` },
  { category: 'shareholder-qa', url: `${ROOT}/generic-document/?category=shareholder-qa` },
  { category: 'corporate-documents', url: `${ROOT}/generic-document/?category=corporate-documents` },
  { category: 'statutory-filings', url: `${ROOT}/generic-document/?category=statutory-filings` }
];
const CONTAINER = process.env.CSI_INVESTOR_DOC_CONTAINER || 'csi-investor-documents';
const ACCOUNT = process.env.AZURE_STORAGE_ACCOUNT;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const CONTAINER_SAS_URL = process.env.CSI_INVESTOR_DOC_CONTAINER_SAS_URL;
const DRY_RUN = process.argv.includes('--dry-run');

function decode(value) {
  return String(value || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'");
}

function text(value) {
  return decode(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function slug(value) {
  return text(value).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 160) || 'document';
}

function absoluteUrl(href, base) {
  try { return new URL(decode(href), base).toString().split('#')[0]; }
  catch (_) { return ''; }
}

function meta(value, max) {
  return text(value).normalize('NFKD').replace(/[^\x20-\x7E]/g, '').slice(0, max || 512);
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (csi-investor-indexer)' } });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return await response.text();
}

function dateNear(html, index) {
  const nearby = text(html.slice(index, index + 700));
  return (nearby.match(/(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}/i) || [''])[0];
}

function categoryFromUrl(url, fallback) {
  if (/president/i.test(url)) return 'presidents-letters';
  if (/aif|prospectus|statutory|filing|information-form/i.test(url)) return 'statutory-filings';
  if (/q-?a|question|interview/i.test(url)) return 'shareholder-qa';
  if (/webcast|gowebcasting|media-server/i.test(url)) return 'webcasts';
  if (/charter|mandate|bylaw|articles|policy|drip|dividend/i.test(url)) return 'corporate-documents';
  return fallback || 'financial-reports';
}

function extractLinks(html, pageUrl, category) {
  const docs = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(html))) {
    const url = absoluteUrl(match[1], pageUrl);
    const title = text(match[2]);
    if (!url || !title || /go to homepage|contact us|privacy|investor relations|operating groups/i.test(title)) continue;
    const sameOriginDoc = /^https:\/\/www\.csisoftware\.com\//i.test(url) && (/\.pdf(?:\?|$)/i.test(url) || /\/corporate-material\//i.test(url));
    const externalWebcast = /^https:\/\/(?:www\.)?(gowebcasting\.com|edge\.media-server\.com)\//i.test(url);
    if (!sameOriginDoc && !externalWebcast) continue;
    docs.push({
      title,
      url,
      category: categoryFromUrl(url + ' ' + title, category),
      sourcePage: pageUrl,
      documentDate: dateNear(html, match.index),
      external: externalWebcast
    });
  }
  return docs;
}

async function discoverDocuments() {
  const byUrl = new Map();
  for (const page of START_PAGES) {
    const html = await fetchText(page.url);
    for (const doc of extractLinks(html, page.url, page.category)) byUrl.set(doc.url, doc);
  }
  return [...byUrl.values()].sort((a, b) => (a.category + a.title).localeCompare(b.category + b.title));
}

function cleanHtmlSnapshot(title, sourceUrl, html) {
  const escape = value => String(value || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const body = text(html).slice(0, 900000);
  const paragraphs = body.match(/.{1,1800}(?:\s|$)/g) || [body];
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(text(title))}</title><link rel="canonical" href="${escape(sourceUrl)}"></head><body><h1>${escape(text(title))}</h1><p>Source: <a href="${escape(sourceUrl)}">${escape(sourceUrl)}</a></p>${paragraphs.map(p => `<p>${escape(p)}</p>`).join('\n')}</body></html>`;
}

async function materialize(doc, outDir) {
  const ext = /\.pdf(?:\?|$)/i.test(doc.url) ? '.pdf' : '.html';
  const blobName = `${doc.category}/${slug(doc.documentDate || 'undated')}-${slug(doc.title)}${ext}`;
  const filePath = path.join(outDir, blobName.replace(/[\/]/g, path.sep));
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  if (doc.external) {
    await fs.writeFile(filePath, cleanHtmlSnapshot(doc.title, doc.url, `<p>${doc.title}</p><p>${doc.url}</p>`));
  } else if (ext === '.pdf') {
    const response = await fetch(doc.url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`${doc.url} returned ${response.status}`);
    await fs.writeFile(filePath, Buffer.from(await response.arrayBuffer()));
  } else {
    const html = await fetchText(doc.url);
    await fs.writeFile(filePath, cleanHtmlSnapshot(doc.title, doc.url, html));
  }
  return { ...doc, blobName, filePath, contentType: ext === '.pdf' ? 'application/pdf' : 'text/html' };
}

function blobServiceClient() {
  if (CONNECTION_STRING) return BlobServiceClient.fromConnectionString(CONNECTION_STRING);
  if (!ACCOUNT) throw new Error('Set AZURE_STORAGE_ACCOUNT or AZURE_STORAGE_CONNECTION_STRING.');
  return new BlobServiceClient(`https://${ACCOUNT}.blob.core.windows.net`, new DefaultAzureCredential());
}

function containerClient() {
  if (CONTAINER_SAS_URL) return new (require('@azure/storage-blob').ContainerClient)(CONTAINER_SAS_URL);
  return blobServiceClient().getContainerClient(CONTAINER);
}

async function uploadDocs(docs) {
  const client = containerClient();
  if (!CONTAINER_SAS_URL) await client.createIfNotExists();
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    const blob = client.getBlockBlobClient(doc.blobName);
    await blob.uploadFile(doc.filePath, {
      blobHTTPHeaders: { blobContentType: doc.contentType },
      metadata: {
        title: meta(doc.title, 512),
        category: meta(doc.category, 128),
        sourceUrl: meta(doc.url, 1024),
        sourcePage: meta(doc.sourcePage, 1024),
        documentDate: meta(doc.documentDate, 128)
      }
    });
    if ((i + 1) % 25 === 0) process.stdout.write(`Uploaded ${i + 1}/${docs.length}\r`);
  }
  await client.getBlockBlobClient('manifest.json').upload(JSON.stringify(docs.map(({ filePath, ...doc }) => doc), null, 2), Buffer.byteLength(JSON.stringify(docs)), {
    blobHTTPHeaders: { blobContentType: 'application/json' }
  });
  process.stdout.write(`Uploaded ${docs.length}/${docs.length}\n`);
}

(async () => {
  const docs = await discoverDocuments();
  const outDir = path.join(os.tmpdir(), `csi-investor-docs-${Date.now()}`);
  const materialized = [];
  for (const doc of docs) {
    try { materialized.push(await materialize(doc, outDir)); }
    catch (error) { console.error(`Skipped ${doc.url}: ${error.message}`); }
  }
  console.log(`Discovered documents: ${docs.length}`);
  console.log(`Materialized documents: ${materialized.length}`);
  console.log(`Container: ${CONTAINER}`);
  if (DRY_RUN) {
    console.log(JSON.stringify(materialized.slice(0, 12).map(({ filePath, ...doc }) => doc), null, 2));
    return;
  }
  await uploadDocs(materialized);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});