import csv from 'csv-parser';
import { Readable } from 'node:stream';
import xlsx from 'xlsx';

function findHeader(headers, patterns) {
  return headers.find((header) => patterns.some((pattern) =>
    header.replace(/^\uFEFF/, '').trim().toLowerCase().includes(pattern)
  ));
}

function normalizeRecord(url, notes, country, uaType, rowIndex) {
  return {
    url: String(url ?? '').trim(),
    notes: String(notes ?? '').trim(),
    country: String(country || 'US').trim().toUpperCase().slice(0, 10),
    uaType: String(uaType || 'random').trim().toLowerCase(),
    rowIndex,
  };
}

async function parseCsv(buffer) {
  const records = await new Promise((resolve, reject) => {
    const parsed = [];
    Readable.from([buffer.toString('utf-8')])
      .pipe(csv())
      .on('data', (row) => parsed.push(row))
      .on('end', () => resolve(parsed))
      .on('error', reject);
  });
  if (!records.length) throw new Error('CSV file is empty.');
  const headers = Object.keys(records[0]);
  const urlKey = findHeader(headers, ['url', 'link', 'campaign']);
  const notesKey = findHeader(headers, ['tag', 'note', 'description']);
  const countryKey = findHeader(headers, ['country', 'location', 'region', 'geo']);
  const uaKey = findHeader(headers, ['ua-type', 'user-agent', 'ua']);
  if (!urlKey) throw new Error('No URL column found in CSV.');
  let sourceUrlPosition = 0;
  return records.flatMap((record) => {
    const url = String(record[urlKey] ?? '').trim();
    if (!url) return [];
    return [normalizeRecord(url, notesKey ? record[notesKey] : '', countryKey ? record[countryKey] : 'US', uaKey ? record[uaKey] : 'random', sourceUrlPosition++)];
  });
}

function parseXlsx(buffer) {
  const workbook = xlsx.read(buffer, { type: 'buffer' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new Error('XLSX file is empty.');
  const rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1 });
  if (!rows.length) throw new Error('XLSX file is empty.');
  const headers = rows[0].map((header) => String(header ?? '').replace(/^\uFEFF/, '').trim().toLowerCase());
  const urlIndex = headers.findIndex((header) => ['url', 'link', 'campaign'].some((pattern) => header.includes(pattern)));
  const notesIndex = headers.findIndex((header) => ['tag', 'note', 'description'].some((pattern) => header.includes(pattern)));
  const countryIndex = headers.findIndex((header) => ['country', 'location', 'region', 'geo'].some((pattern) => header.includes(pattern)));
  const uaIndex = headers.findIndex((header) => ['ua-type', 'user-agent', 'ua'].some((pattern) => header.includes(pattern)));
  if (urlIndex === -1) throw new Error('No URL column found in XLSX.');
  let sourceUrlPosition = 0;
  return rows.slice(1).flatMap((row) => {
    const url = String(row?.[urlIndex] ?? '').trim();
    if (!url) return [];
    return [normalizeRecord(url, notesIndex === -1 ? '' : row?.[notesIndex], countryIndex === -1 ? 'US' : row?.[countryIndex], uaIndex === -1 ? 'random' : row?.[uaIndex], sourceUrlPosition++)];
  });
}

export async function parseScheduledJobFile(job) {
  if (job.mime_type === 'text/csv') return parseCsv(job.file_content);
  if (job.mime_type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return parseXlsx(job.file_content);
  throw new Error(`Unsupported mime type: ${job.mime_type}`);
}
