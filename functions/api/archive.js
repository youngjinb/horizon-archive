/**
 * 호라이즌프레스 독자 자료실 — Cloudflare Pages Functions용 Airtable 보안 API 중계 함수
 *
 * [파일 위치]
 * - 반드시 프로젝트 루트의 `functions/api/archive.js` 경로에 두세요.
 * - Cloudflare Pages가 자동으로 `/api/archive` 경로로 연결해 줍니다.
 *
 * [필수 환경 변수 (Cloudflare Pages 대시보드 > Settings > Environment variables)]
 * - AIRTABLE_TOKEN   : Airtable Personal Access Token (권한: data.records:read 전용 권장)
 * - AIRTABLE_BASE_ID : Airtable Base ID (예: appXXXXXXXXXXXXXX)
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

  // 1. 기존 JSON 형식 지원
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.headers) && Array.isArray(parsed.rows)) {
        return parsed;
      }
    } catch (_e) {
      // JSON 파싱 실패 시 아래 표 텍스트 파싱으로 진행
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) return null;

  // 2. 마크다운 표 형식 지원 (예: | 항목 | 수치 |)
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
      // 구분선(| --- | --- |) 건너뛰기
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

  // 3. 엑셀·구글시트에서 드래그 복사한 탭(TSV) 구분 표 지원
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
  const urls = [];
  const pushUrlsFromText = (text) => {
    String(text)
      .split(/[\r\n,]+/)
      .map((item) => item.trim())
      .filter((item) => /^https?:\/\//i.test(item))
      .forEach((url) => urls.push(url));
  };

  if (typeof imageField === 'string') {
    pushUrlsFromText(imageField);
  } else if (Array.isArray(imageField)) {
    for (const item of imageField) {
      if (!item) continue;
      if (typeof item === 'string') {
        pushUrlsFromText(item);
      } else if (typeof item === 'object') {
        const candidate =
          item.url ||
          (item.thumbnails && item.thumbnails.large && item.thumbnails.large.url) ||
          (item.thumbnails && item.thumbnails.full && item.thumbnails.full.url) ||
          '';
        if (candidate && /^https?:\/\//i.test(String(candidate).trim())) {
          urls.push(String(candidate).trim());
        }
      }
    }
  } else if (typeof imageField === 'object') {
    const candidate =
      imageField.url ||
      (imageField.thumbnails && imageField.thumbnails.large && imageField.thumbnails.large.url) ||
      '';
    if (candidate && /^https?:\/\//i.test(String(candidate).trim())) {
      urls.push(String(candidate).trim());
    }
  }

  return Array.from(new Set(urls));
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders
    }
  });
}

// Cloudflare Pages Functions GET 핸들러
export async function onRequestGet(context) {
  const { env } = context;
  const token = env.AIRTABLE_TOKEN;
  const baseId = env.AIRTABLE_BASE_ID;

  if (!token || !baseId) {
    return jsonResponse(
      { error: 'Cloudflare 환경 변수(AIRTABLE_TOKEN, AIRTABLE_BASE_ID)가 설정되지 않았습니다.' },
      500
    );
  }

  try {
    const [bookRecords, sectionRecords, materialRecords] = await Promise.all([
      fetchAllRecords(baseId, token, TABLE_BOOKS, 'order'),
      fetchAllRecords(baseId, token, TABLE_SECTIONS, 'order'),
      fetchAllRecords(baseId, token, TABLE_MATERIALS, 'order')
    ]);

    // 1. 보충 자료(Materials)를 section 레코드 ID 기준으로 그룹화
    const materialsBySectionRecordId = new Map();
    for (const rec of materialRecords) {
      const f = rec.fields || {};
      const isPublished = f.published === true || f.Published === true;
      if (!isPublished) continue;

      const linkedSections = Array.isArray(f.section) ? f.section : [];
      const attachmentUrl = normalizeAttachmentUrl(f.attachment);
      const rawImagesField =
        f.images ?? f.Images ?? f.image ?? f.Image ?? f.imageUrls ?? f.imageUrl ?? null;

      const materialObj = {
        type: f.type || 'quote',
        page: f.page || '',
        title: f.title || '제목 없음',
        meta: f.meta || (f.page ? `${f.page} 보충 자료` : ''),
        description: f.description || '',
        quoteText: f.quoteText || '',
        chartData: parseChartJson(f.chartJson),
        images: normalizeImagesField(rawImagesField),
        externalUrl: f.externalUrl || attachmentUrl || ''
      };

      for (const secRecId of linkedSections) {
        if (!materialsBySectionRecordId.has(secRecId)) {
          materialsBySectionRecordId.set(secRecId, []);
        }
        materialsBySectionRecordId.get(secRecId).push(materialObj);
      }
    }

    // 2. 차례(Sections)를 book 레코드 ID 및 부(chapterTitle) 기준으로 그룹화
    const sectionsByBookRecordId = new Map();
    for (const rec of sectionRecords) {
      const f = rec.fields || {};
      const linkedBooks = Array.isArray(f.book) ? f.book : [];
      const sectionObj = {
        id: f.slug || rec.id,
        chapterTitle: f.chapterTitle || '본문 차례',
        title: f.title || '차례 항목',
        pageRange: f.pageRange || '',
        materials: materialsBySectionRecordId.get(rec.id) || []
      };

      for (const bookRecId of linkedBooks) {
        if (!sectionsByBookRecordId.has(bookRecId)) {
          sectionsByBookRecordId.set(bookRecId, []);
        }
        sectionsByBookRecordId.get(bookRecId).push(sectionObj);
      }
    }

    // 3. 도서(Books) 최종 조립
    const archive = bookRecords
      .filter((rec) => {
        const f = rec.fields || {};
        return f.published === true || f.Published === true;
      })
      .map((rec) => {
        const f = rec.fields || {};
        const coverUrl = normalizeAttachmentUrl(f.coverImage);
        const rawPreviewPdf = f.previewPdfUrl ?? f.preview_pdf_url ?? f.PreviewPdfUrl ?? '';
        const previewPdfUrl = Array.isArray(rawPreviewPdf)
          ? normalizeAttachmentUrl(rawPreviewPdf)
          : String(rawPreviewPdf || '').trim();
        const bookSections = sectionsByBookRecordId.get(rec.id) || [];

        const chaptersMap = new Map();
        for (const sec of bookSections) {
          if (!chaptersMap.has(sec.chapterTitle)) {
            chaptersMap.set(sec.chapterTitle, {
              chapterTitle: sec.chapterTitle,
              sections: []
            });
          }
          chaptersMap.get(sec.chapterTitle).sections.push({
            id: sec.id,
            title: sec.title,
            pageRange: sec.pageRange,
            materials: sec.materials
          });
        }

        const baseBook = {
          id: f.slug || rec.id,
          title: f.title || '제목 미정',
          subtitle: f.subtitle || '',
          authors: f.authors || '',
          category: f.category || '도서',
          pubDate: f.publisher || '호라이즌프레스',
          isbn: f.isbn || '',
          releaseDate: f.releaseDate || '',
          storeUrl: f.storeUrl || 'https://mkt.shopping.naver.com/link/683e88a5e625370ec15b0f15',
          coverImage: coverUrl,
          previewPdfUrl,
          coverThemeClass: f.coverThemeClass || 'bg-zinc-950 text-stone-100',
          summary: f.summary || '',
          chapters: Array.from(chaptersMap.values())
        };

        return baseBook;
      });

    return jsonResponse(
      { books: archive },
      200,
      { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' }
    );
  } catch (error) {
    console.error('[functions/api/archive] Error:', error);
    return jsonResponse(
      { error: error && error.message ? error.message : 'Airtable 데이터를 불러오지 못했습니다.' },
      500
    );
  }
}
```[cite: 109]