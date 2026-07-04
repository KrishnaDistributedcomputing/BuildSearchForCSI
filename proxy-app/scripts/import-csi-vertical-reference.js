#!/usr/bin/env node
// Imports the public CSI Vertical Markets Intelligence Portal dataset into
// Azure Table Storage as a low-cost reference table.
const PORTAL_URL = process.env.CSI_VERTICAL_PORTAL_URL || 'https://csi-vertical-markets-blqw.azurewebsites.net/';
const TABLE_NAME = process.env.CSI_REFERENCE_TABLE || 'CsiVerticalReference';
const ACCOUNT_NAME = process.env.AZURE_STORAGE_ACCOUNT;
const ACCOUNT_KEY = process.env.AZURE_STORAGE_KEY;
const CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING;
const DRY_RUN = process.argv.includes('--dry-run') || process.env.CSI_REFERENCE_DRY_RUN === '1';

function slug(value) {
  return String(value || 'unknown')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 220) || 'unknown';
}

function text(value, max) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max || 32000);
}

function json(value, max) {
  return JSON.stringify(value || []).slice(0, max || 32000);
}

async function fetchPortalData() {
  const response = await fetch(PORTAL_URL, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Portal returned ${response.status} ${response.statusText}`);
  const html = await response.text();
  const start = html.indexOf('const DATA=');
  const end = html.indexOf('const OV_DATA=', start);
  if (start < 0 || end < 0) throw new Error('Could not find embedded DATA array in portal HTML.');
  let raw = html.slice(start + 'const DATA='.length, end).trim();
  if (raw.endsWith(';')) raw = raw.slice(0, -1);
  return JSON.parse(raw);
}

function tableClient() {
  const { TableClient, AzureNamedKeyCredential } = require('@azure/data-tables');
  if (CONNECTION_STRING) return TableClient.fromConnectionString(CONNECTION_STRING, TABLE_NAME);
  if (!ACCOUNT_NAME) throw new Error('Set AZURE_STORAGE_ACCOUNT, or set AZURE_STORAGE_CONNECTION_STRING.');
  const endpoint = `https://${ACCOUNT_NAME}.table.core.windows.net`;
  const credential = ACCOUNT_KEY
    ? new AzureNamedKeyCredential(ACCOUNT_NAME, ACCOUNT_KEY)
    : new (require('@azure/identity').DefaultAzureCredential)();
  return new TableClient(endpoint, TABLE_NAME, credential);
}

function buildRows(verticals) {
  const rows = [];
  for (const vertical of verticals) {
    const verticalId = slug(vertical.id || vertical.name);
    rows.push({
      partitionKey: 'VERTICAL',
      rowKey: verticalId,
      recordType: 'vertical',
      verticalId,
      verticalName: text(vertical.name, 256),
      groups: json(vertical.groups, 2048),
      companyCount: Number(vertical.count || 0),
      tagline: text(vertical.tagline, 1024),
      marketSize: text(vertical.msize, 512),
      marketGrowth: text(vertical.mgrowth, 512),
      softwareCategories: json(vertical.sw, 4096),
      description: text(vertical.desc, 32000),
      updatedAt: new Date().toISOString()
    });

    for (const company of Array.isArray(vertical.cos) ? vertical.cos : []) {
      const companyName = text(company.name, 512);
      if (!companyName) continue;
      const companyKey = slug(companyName);
      const group = text(company.group, 128);
      const country = text(company.country, 128);
      rows.push({
        partitionKey: `ENTITY|${companyKey}`,
        rowKey: verticalId,
        recordType: 'entityVertical',
        entityName: companyName,
        entityKey: companyKey,
        operatingGroup: group,
        country,
        officialUrl: text(company.url, 2048),
        verticalId,
        verticalName: text(vertical.name, 256),
        entityDescription: text(company.entity_desc, 32000),
        reputation: typeof company.reputation === 'string' ? text(company.reputation, 4096) : json(company.reputation, 4096),
        updatedAt: new Date().toISOString()
      });
      if (group) {
        rows.push({
          partitionKey: `GROUP|${slug(group)}`,
          rowKey: `${companyKey}|${verticalId}`,
          recordType: 'groupEntity',
          entityName: companyName,
          entityKey: companyKey,
          operatingGroup: group,
          country,
          officialUrl: text(company.url, 2048),
          verticalId,
          verticalName: text(vertical.name, 256),
          updatedAt: new Date().toISOString()
        });
      }
    }
  }
  return rows;
}

async function upsertAll(client, rows) {
  await client.createTable().catch(error => {
    if (error.statusCode !== 409) throw error;
  });
  let count = 0;
  for (const row of rows) {
    await client.upsertEntity(row, 'Replace');
    count += 1;
    if (count % 100 === 0) process.stdout.write(`Imported ${count}/${rows.length}\r`);
  }
  process.stdout.write(`Imported ${count}/${rows.length}\n`);
}

(async () => {
  const verticals = await fetchPortalData();
  const rows = buildRows(verticals);
  const companies = rows.filter(row => row.recordType === 'entityVertical').length;
  console.log(`Source verticals: ${verticals.length}`);
  console.log(`Detailed company rows: ${companies}`);
  console.log(`Azure table: ${TABLE_NAME}`);
  if (DRY_RUN) {
    console.log(`Dry run rows: ${rows.length}`);
    console.log(JSON.stringify(rows.slice(0, 3), null, 2));
    return;
  }
  await upsertAll(tableClient(), rows);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});