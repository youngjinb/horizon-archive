/**
 * 호라이즌프레스 독자 자료실 — Cloudflare Pages Functions용 Airtable + KV 중계 함수
 */

const AIRTABLE_API_BASE = 'https://api.airtable.com/v0';

const TABLE_BOOKS = 'Books';
const TABLE_SECTIONS = 'Sections';
const TABLE_MATERIALS = 'Materials';
const TABLE_ERRATA = 'Errata';
const TABLE_NOTICE = 'Notice';

const KV_PAYLOAD_KEY = 'archive_payload_v1';
const KV_META_KEY = 'archive_meta_v1';
const MIN_REFRESH_INTERVAL_MS = 10 * 60 * 1000; // 자동 갱신 최소 간격: 10분(600초)

const R2_PUBLIC_BASE = 'https://assets.horizonpress.kr';
const R2_BUCKET_BINDING = 'ASSETS_BUCKET';

function guessExtAndContentType(url, contentTypeHeader = '') {
  const ct = String(contentTypeHeader || '').split(';')[0].trim().toLowerCase();
  const ctMap = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'application/pdf': 'pdf'
  };
  if (ctMap[ct]) return { ext: ctMap[ct], contentType: ct };

  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const m = pathname.match(/\.(jpe?g|png|webp|gif|svg|pdf)$/);
    if (m) {
      const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
      const revMap = {
        jpg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        gif: 'image/gif',
        svg: 'image/svg+xml',
        pdf: 'application/pdf'
      };
      return { ext, contentType: revMap[ext] || 'application/octet-stream' };
    }
  } catch (_e) {}

  return { ext: 'bin', contentType: ct || 'application/octet-stream' };
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function mirrorUrlToR2(env, sourceUrl, prefix = 'airtable', cacheMap = null, stats = null) {
  const rawUrl = String(sourceUrl || '').trim();
  if (!rawUrl) return '';
  if (rawUrl.startsWith(`${R2_PUBLIC_BASE}/`)) return rawUrl;

  if (stats) stats.attempted += 1;

  const bucket = env && env[R2_BUCKET_BINDING] ? env[R2_BUCKET_BINDING] : null;
  if (!bucket) {
    if (stats) {
      stats.skipped += 1;
      if (!stats.sampleError) stats.sampleError = 'MISSING_BUCKET_BINDING';
    }
    return rawUrl;
  }

  if (cacheMap && cacheMap.has(rawUrl)) {
    return cacheMap.get(rawUrl);
  }

  try {
    const hash = await sha256Hex(rawUrl);
    const keyBase = `${prefix}/${hash.slice(0, 24)}`;

    const preGuess = guessExtAndContentType(rawUrl);
    if (preGuess.ext !== 'bin') {
      const keyWithExt = `${keyBase}.${preGuess.ext}`;
      const existingHead = await bucket.head(keyWithExt);
      if (existingHead) {
        const publicUrl = `${R2_PUBLIC_BASE}/${keyWithExt}`;
        if (cacheMap) cacheMap.set(rawUrl, publicUrl);
        if (stats) stats.existed += 1;
        return publicUrl;
      }
    }

    const res = await fetch(rawUrl);
    if (!res.ok) {
      if (stats) {
        stats.failed += 1;
        if (!stats.sampleError) stats.sampleError = `FETCH_${res.status}`;
      }
      if (cacheMap) cacheMap.set(rawUrl, rawUrl);
      return rawUrl;
    }

    const arrayBuf = await res.arrayBuffer();
    const { ext, contentType } = guessExtAndContentType(rawUrl, res.headers.get('content-type') || '');
    const objectKey = `${keyBase}.${ext}`;

    await bucket.put(objectKey, arrayBuf, {
      httpMetadata: {
        contentType,
        cacheControl: 'public, max-age=31536000, immutable'
      }
    });

    const publicUrl = `${R2_PUBLIC_BASE}/${objectKey}`;
    if (cacheMap) cacheMap.set(rawUrl, publicUrl);
    if (stats) stats.uploaded += 1;
    return publicUrl;
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.error('[functions/api/archive] R2 mirror error:', msg);
    if (stats) {
      stats.failed += 1;
      if (!stats.sampleError) stats.sampleError = msg;
    }
    if (cacheMap) cacheMap.set(rawUrl, rawUrl);
    return rawUrl;
  }
}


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

  const r2Cache = new Map();
  const r2Stats = {
    bucketBound: Boolean(env && env[R2_BUCKET_BINDING]),
    attempted: 0,
    uploaded: 0,
    existed: 0,
    skipped: 0,
    failed: 0,
    sampleError: ''
  };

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

    const rawImageList = normalizeImagesField(rawImages);
    const mirroredImages = await Promise.all(
      rawImageList.map((u) => mirrorUrlToR2(env, u, 'airtable/materials', r2Cache, r2Stats))
    );
    const mirroredAttachmentUrl = attachmentUrl
      ? await mirrorUrlToR2(env, attachmentUrl, 'airtable/attachments', r2Cache, r2Stats)
      : '';

    const materialObj = {
      type: f.type || 'quote',
      page: f.page || '',
      title: f.title || '제목 없음',
      meta: f.meta || (f.page ? `${f.page} 보충 자료` : ''),
      description: f.description || '',
      quoteText: f.quoteText || '',
      chartData: parseChartJson(f.chartJson),
      images: mirroredImages,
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
      externalUrl: f.externalUrl || mirroredAttachmentUrl || ''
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

  const publishedBookRecords = bookRecords.filter((rec) => {
    const f = rec.fields || {};
    return f.published === true || f.Published === true;
  });

  const archive = await Promise.all(
    publishedBookRecords.map(async (rec) => {
      const f = rec.fields || {};
      const rawCoverUrl = normalizeAttachmentUrl(f.coverImage);
      const coverUrl = rawCoverUrl
        ? await mirrorUrlToR2(env, rawCoverUrl, 'airtable/covers', r2Cache, r2Stats)
        : '';
      const rawPreviewPdf = f.previewPdfUrl || f.preview_pdf_url || f.PreviewPdfUrl || '';
      const rawPreviewPdfUrl = Array.isArray(rawPreviewPdf)
        ? normalizeAttachmentUrl(rawPreviewPdf)
        : String(rawPreviewPdf || '').trim();
      const mirroredPreviewPdfUrl = rawPreviewPdfUrl
        ? await mirrorUrlToR2(env, rawPreviewPdfUrl, 'airtable/pdfs', r2Cache, r2Stats)
        : '';
      let previewPdfUrl = mirroredPreviewPdfUrl;
      if (previewPdfUrl && previewPdfUrl.startsWith(`${R2_PUBLIC_BASE}/airtable/pdfs/`)) {
        const pdfKey = previewPdfUrl.slice(R2_PUBLIC_BASE.length + 1);
        previewPdfUrl = `/api/preview-pdf?key=${encodeURIComponent(pdfKey)}`;
      }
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
    })
  );

  return {
    status: 200,
    body: { books: archive, notices },
    r2Stats
  };
}

function isAuthorizedRefresh(request, env, url) {
  const secret = env && env.ARCHIVE_REFRESH_SECRET ? String(env.ARCHIVE_REFRESH_SECRET).trim() : '';
  if (!secret) return false;

  const queryKey = String(url.searchParams.get('key') || '').trim();
  const headerKey = String(request.headers.get('X-Refresh-Key') || '').trim();
  const authHeader = String(request.headers.get('Authorization') || '').trim();
  const bearerKey = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  return queryKey === secret || headerKey === secret || bearerKey === secret;
}

async function syncArchiveToKv(env, force = false) {
  const kv = env && env.ARCHIVE_KV ? env.ARCHIVE_KV : null;
  const now = Date.now();

  if (kv && !force) {
    try {
      const metaRaw = await kv.get(KV_META_KEY, 'json');
      const lastUpdated = metaRaw && typeof metaRaw.updatedAt === 'number' ? metaRaw.updatedAt : 0;
      if (lastUpdated > 0 && now - lastUpdated < MIN_REFRESH_INTERVAL_MS) {
        const remainSec = Math.ceil((MIN_REFRESH_INTERVAL_MS - (now - lastUpdated)) / 1000);
        return {
          refreshed: false,
          throttled: true,
          remainingSeconds: remainSec,
          updatedAt: lastUpdated
        };
      }
    } catch (_me) {}
  }

  const built = await buildArchivePayload(env);
  if (built.status !== 200) {
    throw new Error((built.body && built.body.error) || 'Airtable 데이터 생성 실패');
  }

  if (kv) {
    await Promise.all([
      kv.put(KV_PAYLOAD_KEY, JSON.stringify(built.body)),
      kv.put(KV_META_KEY, JSON.stringify({ updatedAt: now }))
    ]);
  }

  return {
    refreshed: true,
    throttled: false,
    updatedAt: now,
    payload: built.body,
    r2: built.r2Stats
  };
}

export async function onRequestGet(context) {
  const { env, request } = context;

  if (!env || !env.AIRTABLE_TOKEN || !env.AIRTABLE_BASE_ID) {
    return jsonResponse(
      { error: '서버 환경 변수가 설정되지 않았습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }

  const url = new URL(request.url);
  const isRefreshRequest = url.searchParams.has('refresh');
  const isForceRefresh = url.searchParams.get('force') === '1';

  // 자동화 웹훅 / 갱신 요청 처리 (비밀 키 검증 + 10분 쿨다운 적용)
  if (isRefreshRequest) {
    if (!isAuthorizedRefresh(request, env, url)) {
      return jsonResponse({ error: '갱신 권한이 없습니다.' }, 401, { 'Cache-Control': 'no-store' });
    }

    try {
      const syncResult = await syncArchiveToKv(env, isForceRefresh);
      return jsonResponse(
        {
          ok: true,
          refreshed: syncResult.refreshed,
          throttled: syncResult.throttled,
          remainingSeconds: syncResult.remainingSeconds || 0,
          updatedAt: syncResult.updatedAt,
          r2: syncResult.r2 || null
        },
        200,
        { 'Cache-Control': 'no-store' }
      );
    } catch (error) {
      console.error('[functions/api/archive] Refresh error:', error);
      return jsonResponse(
        { error: '아카이브 갱신 중 문제가 발생했습니다.' },
        500,
        { 'Cache-Control': 'no-store' }
      );
    }
  }

  const kv = env.ARCHIVE_KV || null;

  // 1) 평소 조회: KV에 저장된 데이터가 있으면 Airtable 호출 없이 즉시 반환
  if (kv) {
    try {
      const cachedPayload = await kv.get(KV_PAYLOAD_KEY, 'json');
      if (cachedPayload && Array.isArray(cachedPayload.books)) {
        return jsonResponse(cachedPayload, 200, {
          'Cache-Control': 'public, max-age=120, s-maxage=300, stale-while-revalidate=1800',
          'X-Archive-Source': 'KV-HIT'
        });
      }
    } catch (_kvReadErr) {}
  }

  // 2) KV가 비어 있을 때(최초 1회 등): Airtable 조회 후 KV에 저장
  try {
    const built = await buildArchivePayload(env);
    if (built.status !== 200) {
      return jsonResponse(built.body, built.status, { 'Cache-Control': 'no-store' });
    }

    if (kv) {
      try {
        await Promise.all([
          kv.put(KV_PAYLOAD_KEY, JSON.stringify(built.body)),
          kv.put(KV_META_KEY, JSON.stringify({ updatedAt: Date.now() }))
        ]);
      } catch (_kvWriteErr) {}
    }

    return jsonResponse(built.body, 200, {
      'Cache-Control': 'public, max-age=120, s-maxage=300, stale-while-revalidate=1800',
      'X-Archive-Source': 'AIRTABLE-INIT'
    });
  } catch (error) {
    console.error('[functions/api/archive] Error:', error);
    return jsonResponse(
      { error: '데이터를 불러오는 중 문제가 발생했습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }
}

export async function onRequestPost(context) {
  const { env, request } = context;
  const url = new URL(request.url);

  if (!isAuthorizedRefresh(request, env, url)) {
    return jsonResponse({ error: '갱신 권한이 없습니다.' }, 401, { 'Cache-Control': 'no-store' });
  }

  const isForceRefresh = url.searchParams.get('force') === '1';

  try {
    const syncResult = await syncArchiveToKv(env, isForceRefresh);
    return jsonResponse(
      {
        ok: true,
        refreshed: syncResult.refreshed,
        throttled: syncResult.throttled,
        remainingSeconds: syncResult.remainingSeconds || 0,
        updatedAt: syncResult.updatedAt,
        r2: syncResult.r2 || null
      },
      200,
      { 'Cache-Control': 'no-store' }
    );
  } catch (error) {
    console.error('[functions/api/archive] POST refresh error:', error);
    return jsonResponse(
      { error: '아카이브 갱신 중 문제가 발생했습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }
}