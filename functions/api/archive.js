/**
 * 호라이즌프레스 독자 자료실 — Cloudflare Pages Functions용 Airtable 보안 API 중계 함수
 */

const AIRTABLE_API_BASE = 'https://api.airtable.com/v0';

const TABLE_BOOKS = 'Books';
const TABLE_SECTIONS = 'Sections';
const TABLE_MATERIALS = 'Materials';

async function fetchAllRecords(baseId, token, tableName, sortField = 'order') {
  const records = [];
  let offset = null;

  do {
    const params = new URLSearchParams();
    if (sortField) {
      params.append('sort[0][field]', sortField);
      params.append('sort[0][direction]', 'asc');
    }
    if (offset) {
      params.append('offset', offset);
    }

    const url = `${AIRTABLE_API_BASE}/${encodeURIComponent(baseId)}/${encodeURIComponent(tableName)}?${params.toString()}`;
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Airtable [${tableName}] 조회 실패 (${response.status}): ${errorText}`);
    }

    const data = await response.json();
    if (Array.isArray(data.records)) {
      records.push(...data.records);
    }
    offset = data.offset || null;
  } while (offset);

  return records;
}

function parseChartJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && Array.isArray(raw.headers) && Array.isArray(raw.rows)) {
    return raw;
  }

  const text = String(raw).trim();
  if (!text) return null;

  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.headers) && Array.isArray(parsed.rows)) {
        return parsed;
      }
    } catch (_e) {}
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) return null;

  if (lines[0].includes('|')) {
    const parsePipeRow = (line) =>
      line
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim());

    const headers = parsePipeRow(lines[0]);
    const rows = [];

    for (let i = 1; i < lines.length; i++) {
      if (/^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i])) continue;
      const cells = parsePipeRow(lines[i]);
      if (cells.length > 0) {
        rows.push(headers.map((_, idx) => cells[idx] ?? ''));
      }
    }

    if (headers.length > 0 && rows.length > 0) {
      return { headers, rows };
    }
  }

  if (lines[0].includes('\t')) {
    const headers = lines[0].split('\t').map((c) => c.trim());
    const rows = lines.slice(1).map((line) => {
      const cells = line.split('\t').map((c) => c.trim());
      return headers.map((_, idx) => cells[idx] ?? '');
    });
    if (headers.length > 0 && rows.length > 0) {
      return { headers, rows };
    }
  }

  return null;
}

function normalizeAttachmentUrl(attachmentField) {
  if (!Array.isArray(attachmentField) || attachmentField.length === 0) return '';
  return attachmentField[0].url || '';
}

function normalizeImagesField(imageField) {
  if (!imageField) return [];

  if (Array.isArray(imageField)) {
    return imageField
      .map((item) => {
        if (!item) return '';
        if (typeof item === 'string') return item.trim();
        return (item.thumbnails && item.thumbnails.large && item.thumbnails.large.