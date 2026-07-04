#!/usr/bin/env node
// Creates an Azure AI Search index, blob data source and indexer for CSI
// investor-relations documents uploaded by sync-csi-investor-documents.js.
const ENDPOINT = (process.env.AZURE_SEARCH_ENDPOINT || '').replace(/\/$/, '');
const ADMIN_KEY = process.env.AZURE_SEARCH_ADMIN_KEY;
const INDEX_NAME = process.env.CSI_INVESTOR_SEARCH_INDEX || 'csi-investor-documents';
const DATASOURCE_NAME = process.env.CSI_INVESTOR_SEARCH_DATASOURCE || `${INDEX_NAME}-blob`;
const INDEXER_NAME = process.env.CSI_INVESTOR_SEARCH_INDEXER || `${INDEX_NAME}-indexer`;
const CONTAINER = process.env.CSI_INVESTOR_DOC_CONTAINER || 'csi-investor-documents';
const STORAGE_RESOURCE_ID = process.env.AZURE_STORAGE_RESOURCE_ID;
const STORAGE_CONNECTION_STRING = process.env.AZURE_SEARCH_STORAGE_CONNECTION_STRING;
const API_VERSION = '2024-07-01';

async function request(method, path, body) {
  if (!ENDPOINT || !ADMIN_KEY) throw new Error('Set AZURE_SEARCH_ENDPOINT and AZURE_SEARCH_ADMIN_KEY.');
  const response = await fetch(`${ENDPOINT}${path}${path.includes('?') ? '&' : '?'}api-version=${API_VERSION}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'api-key': ADMIN_KEY },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

const index = {
  name: INDEX_NAME,
  fields: [
    { name: 'id', type: 'Edm.String', key: true, filterable: false, sortable: false, facetable: false },
    { name: 'content', type: 'Edm.String', searchable: true, filterable: false, sortable: false, facetable: false, analyzer: 'en.microsoft' },
    { name: 'title', type: 'Edm.String', searchable: true, filterable: true, sortable: true, facetable: false },
    { name: 'category', type: 'Edm.String', searchable: true, filterable: true, sortable: true, facetable: true },
    { name: 'documentDate', type: 'Edm.String', searchable: false, filterable: true, sortable: true, facetable: false },
    { name: 'sourceUrl', type: 'Edm.String', searchable: false, filterable: false, sortable: false, facetable: false },
    { name: 'sourcePage', type: 'Edm.String', searchable: false, filterable: false, sortable: false, facetable: false },
    { name: 'fileName', type: 'Edm.String', searchable: true, filterable: true, sortable: true, facetable: false },
    { name: 'blobUrl', type: 'Edm.String', searchable: false, filterable: false, sortable: false, facetable: false },
    { name: 'metadata_storage_content_type', type: 'Edm.String', searchable: false, filterable: true, sortable: false, facetable: true },
    { name: 'metadata_storage_last_modified', type: 'Edm.DateTimeOffset', searchable: false, filterable: true, sortable: true, facetable: false }
  ],
  semantic: {
    configurations: [{ name: 'default', prioritizedFields: { titleField: { fieldName: 'title' }, prioritizedContentFields: [{ fieldName: 'content' }] } }]
  }
};

const dataSource = {
  name: DATASOURCE_NAME,
  type: 'azureblob',
  credentials: { connectionString: STORAGE_CONNECTION_STRING || `ResourceId=${STORAGE_RESOURCE_ID};` },
  container: { name: CONTAINER }
};

const indexer = {
  name: INDEXER_NAME,
  dataSourceName: DATASOURCE_NAME,
  targetIndexName: INDEX_NAME,
  schedule: { interval: 'PT2H' },
  fieldMappings: [
    { sourceFieldName: 'metadata_storage_path', targetFieldName: 'id', mappingFunction: { name: 'base64Encode' } },
    { sourceFieldName: 'metadata_storage_name', targetFieldName: 'fileName' },
    { sourceFieldName: 'metadata_storage_path', targetFieldName: 'blobUrl' },
    { sourceFieldName: 'metadata_title', targetFieldName: 'title' },
    { sourceFieldName: 'metadata_category', targetFieldName: 'category' },
    { sourceFieldName: 'metadata_documentDate', targetFieldName: 'documentDate' },
    { sourceFieldName: 'metadata_sourceUrl', targetFieldName: 'sourceUrl' },
    { sourceFieldName: 'metadata_sourcePage', targetFieldName: 'sourcePage' }
  ],
  parameters: {
    configuration: {
      dataToExtract: 'contentAndMetadata',
      parsingMode: 'default',
      indexedFileNameExtensions: '.pdf,.html,.json',
      failOnUnsupportedContentType: false,
      failOnUnprocessableDocument: false
    }
  }
};

(async () => {
  if (!STORAGE_RESOURCE_ID && !STORAGE_CONNECTION_STRING) throw new Error('Set AZURE_STORAGE_RESOURCE_ID or AZURE_SEARCH_STORAGE_CONNECTION_STRING.');
  await request('PUT', `/indexes/${INDEX_NAME}`, index);
  await request('PUT', `/datasources/${DATASOURCE_NAME}`, dataSource);
  await request('PUT', `/indexers/${INDEXER_NAME}`, indexer);
  await request('POST', `/indexers/${INDEXER_NAME}/run`, null).catch(error => {
    if (!/429|already running/i.test(error.message)) throw error;
  });
  console.log(`Configured index ${INDEX_NAME}, data source ${DATASOURCE_NAME}, indexer ${INDEXER_NAME}`);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});