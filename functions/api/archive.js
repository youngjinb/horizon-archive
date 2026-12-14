/**
 * 호라이즌프레스 독자 자료실 — Cloudflare Pages Functions용 Airtable 보안 API 중계 함수
 */

const AIRTABLE_API_BASE = 'https://api.airtable.com/v0';

const TABLE_BOOKS = 'Books';
const TABLE_SECTIONS = 'Sections';
const TABLE_MATERIALS = 'Materials';
const TABLE_ERRATA = 'Errata';
const TABLE_NOTICE = 'Notice';

const CACHE_TTL_SECONDS = 600; // 10분 캐싱으로 무료 플랜 API 호출량 절감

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
      console.error(`[functions/api/archive] Airtable [${tableName}] 조회 실패 (${response.status}):`, errorText);
      throw new Error(`Airtable [${tableName}] 조회 실패 (${response.status})`);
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
        return (item.thumbnails && item.thumbnails.large && item.thumbnails.large.url) || item.url || '';
      })
      .filter(Boolean);
  }

  if (typeof imageField === 'string') {
    return imageField
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return [];
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  });
}

async function buildArchivePayload(env) {
  const token = env.AIRTABLE_TOKEN;
  const baseId = env.AIRTABLE_BASE_ID;

  if (!token || !baseId) {
    return {
      status: 500,
      body: { error: '서버 환경 변수가 설정되지 않았습니다.' }
    };
  }

  const [bookRecords, sectionRecords, materialRecords, errataRecords, noticeRecords] = await Promise.all([
    fetchAllRecords(baseId, token, TABLE_BOOKS, 'order'),
    fetchAllRecords(baseId, token, TABLE_SECTIONS, 'order'),
    fetchAllRecords(baseId, token, TABLE_MATERIALS, 'order'),
    fetchAllRecords(baseId, token, TABLE_ERRATA, null).catch((err) => {
      console.error('[functions/api/archive] Errata 조회 오류:', err && err.message ? err.message : err);
      return [];
    }),
    fetchAllRecords(baseId, token, TABLE_NOTICE, null).catch((err) => {
      console.error('[functions/api/archive] Notice 조회 오류:', err && err.message ? err.message : err);
      return [];
    })
  ]);

  const parseOrderNum = (val) => {
    if (val === null || val === undefined || val === '') return Number.POSITIVE_INFINITY;
    const n = Number(String(val).replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
  };

  const notices = noticeRecords
    .filter((rec) => {
      const f = rec.fields || {};
      const pubVal = f.published ?? f.Published ?? f.공개 ?? f.노출;
      if (pubVal === false) return false;
      return Boolean(
        String(
          f.title ??
            f.제목 ??
            f.summary ??
            f.내용 ??
            f.content ??
            f.description ??
            f.설명 ??
            f.name ??
            f.Name ??
            ''
        ).trim()
      );
    })
    .map((rec, idx) => {
      const f = rec.fields || {};
      const rawOrder = f.order ?? f.Order ?? f.순서 ?? null;
      const dateVal = f.date ?? f.날짜 ?? f.created ?? f.작성일 ?? '';
      const formattedDate =
        dateVal && typeof dateVal === 'object'
          ? String(dateVal.start || dateVal.name || '').trim()
          : String(dateVal ?? '').trim();
      return {
        _idx: idx,
        _order: parseOrderNum(rawOrder),
        id: rec.id,
        title: String(f.title ?? f.제목 ?? f.name ?? f.Name ?? '').trim(),
        summary: String(f.summary ?? f.내용 ?? f.content ?? f.description ?? f.설명 ?? '').trim(),
        date: formattedDate,
        url: String(f.url ?? f.URL ?? f.link ?? f.링크 ?? '').trim(),
        linkLabel: String(f.linkLabel ?? f.link_label ?? f.버튼명 ?? f.라벨 ?? '').trim()
      };
    })
    .sort((a, b) => {
      const parseDateTs = (dStr) => {
        if (!dStr) return Number.NEGATIVE_INFINITY;
        const m = String(dStr).match(/(\d{4})[.\-\/\s]*(\d{1,2})?[.\-/\s]*(\d{1,2})?/);
        if (m) {
          const y = Number(m[1]);
          const mo = m[2] ? Math.max(0, Number(m[2]) - 1) : 0;
          const da = m[3] ? Number(m[3]) : 1;
          const ts = Date.UTC(y, mo, da);
          if (Number.isFinite(ts)) return ts;
        }
        const parsed = Date.parse(String(dStr));
        return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
      };
      const ta = parseDateTs(a.date);
      const tb = parseDateTs(b.date);
      if (ta !== tb) return tb - ta;
      if (a._order !== b._order) return a._order - b._order;
      return a._idx - b._idx;
    })
    .map(({ _idx, _order, ...rest }) => rest);

  const errataByBookRecordId = new Map();
  for (const rec of errataRecords) {
    const f = rec.fields || {};
    const linkedBooks = Array.isArray(f.Books)
      ? f.Books
      : Array.isArray(f.books)
      ? f.books
      : Array.isArray(f.book)
      ? f.book
      : [];
    const pageVal = f.page ?? f.Page ?? f.쪽 ?? '';
    const editionVal = f.edition ?? f.Edition ?? f.쇄수 ?? '초판 1쇄';
    const locationVal = f.location ?? f.Location ?? f.위치 ?? '';
    const beforeVal = f.before ?? f.Before ?? f['수정 전'] ?? '';
    const afterVal = f.after ?? f.After ?? f['수정 후'] ?? '';
    const noteVal = f.note ?? f.Note ?? f.비고 ?? '';

    if (
      String(pageVal).trim() === '' &&
      String(beforeVal).trim() === '' &&
      String(afterVal).trim() === ''
    ) {
      continue;
    }

    const errataItem = {
      edition: String(editionVal || '초판 1쇄').trim() || '초판 1쇄',
      page: String(pageVal ?? '').trim(),
      location: String(locationVal ?? '').trim(),
      before: String(beforeVal ?? '').trim(),
      after: String(afterVal ?? '').trim(),
      note: String(noteVal ?? '').trim()
    };

    for (const bookRecId of linkedBooks) {
      if (!errataByBookRecordId.has(bookRecId)) {
        errataByBookRecordId.set(bookRecId, []);
      }
      errataByBookRecordId.get(bookRecId).push(errataItem);
    }
  }

  const parsePageSortNum = (pageStr) => {
    const m = String(pageStr || '').match(/\d+/);
    if (!m) return Number.POSITIVE_INFINITY;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
  };

  for (const [, list] of errataByBookRecordId.entries()) {
    list.sort((a, b) => {
      const pa = parsePageSortNum(a.page);
      const pb = parsePageSortNum(b.page);
      if (pa !== pb) return pa - pb;
      return 0;
    });
  }

  const materialsBySectionRecordId = new Map();
  for (const rec of materialRecords) {
    const f = rec.fields || {};
    const isPublished = f.published === true || f.Published === true;
    if (!isPublished) continue;

    const linkedSections = Array.isArray(f.section) ? f.section : [];
    const attachmentUrl = normalizeAttachmentUrl(f.attachment);
    const rawImages = f.images || f.Images || f.image || f.imageUrl || null;

    const materialObj = {
      type: f.type || 'quote',
      page: f.page || '',
      title: f.title || '제목 없음',
      meta: f.meta || (f.page ? `${f.page} 보충 자료` : ''),
      description: f.description || '',
      quoteText: f.quoteText || '',
      chartData: parseChartJson(f.chartJson),
      images: normalizeImagesField(rawImages),
      youtubeUrl:
        f.youtubeUrl ||
        f.youtube_url ||
        f.youtube ||
        f.videoUrl ||
        f.video_url ||
        f.embedUrl ||
        f.embed_url ||
        '',
      youtubeId: f.youtubeId || f.youtube_id || '',
      externalUrl: f.externalUrl || attachmentUrl || ''
    };

    for (const secRecId of linkedSections) {
      if (!materialsBySectionRecordId.has(secRecId)) {
        materialsBySectionRecordId.set(secRecId, []);
      }
      materialsBySectionRecordId.get(secRecId).push(materialObj);
    }
  }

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

  const archive = bookRecords
    .filter((rec) => {
      const f = rec.fields || {};
      return f.published === true || f.Published === true;
    })
    .map((rec) => {
      const f = rec.fields || {};
      const coverUrl = normalizeAttachmentUrl(f.coverImage);
      const rawPreviewPdf = f.previewPdfUrl || f.preview_pdf_url || f.PreviewPdfUrl || '';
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

      return {
        id: f.slug || rec.id,
        title: f.title || '제목 미정',
        originalTitle: String(
          f.originalTitle ?? f.original_title ?? f.OriginalTitle ?? f['원제'] ?? ''
        ).trim(),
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
        errata: errataByBookRecordId.get(rec.id) || [],
        chapters: Array.from(chaptersMap.values())
      };
    });

  return {
    status: 200,
    body: { books: archive, notices }
  };
}

export async function onRequestGet(context) {
  const { env, request, waitUntil } = context;

  if (!env || !env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) {
    return jsonResponse(
      { error: '서버 환경 변수가 설정되지 않았습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }

  const originUrl = new URL(request.url);
  const canonicalCacheKey = new Request(`${originUrl.origin}${originUrl.pathname}`, {
    method: 'GET'
  });
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;

  if (cache) {
    try {
      const cachedResponse = await cache.match(canonicalCacheKey);
      if (cachedResponse) {
        const headers = new Headers(cachedResponse.headers);
        headers.set('X-Archive-Cache', 'HIT');
        return new Response(cachedResponse.body, {
          status: cachedResponse.status,
          statusText: cachedResponse.statusText,
          headers
        });
      }
    } catch (_cacheReadErr) {}
  }

  try {
    const result = await buildArchivePayload(env);
    if (result.status !== 200) {
      return jsonResponse(result.body, result.status, { 'Cache-Control': 'no-store' });
    }

    const responseToCache = jsonResponse(result.body, 200, {
      'Cache-Control': `public, max-age=120, s-maxage=${CACHE_TTL_SECONDS}, stale-while-revalidate=1800`,
      'X-Archive-Cache': 'MISS'
    });

    if (cache) {
      const putPromise = cache.put(canonicalCacheKey, responseToCache.clone()).catch(() => {});
      if (typeof waitUntil === 'function') {
        waitUntil(putPromise);
      } else {
        await putPromise;
      }
    }

    return responseToCache;
  } catch (error) {
    console.error('[functions/api/archive] Error:', error);
    return jsonResponse(
      { error: '데이터를 불러오는 중 문제가 발생했습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }
}