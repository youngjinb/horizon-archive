/**
 * 호라이즌프레스 독자 자료실 — Airtable 보안 API 중계 함수
 *
 * [지원 환경]
 * - Vercel Serverless Functions (파일 위치: /api/archive.js)
 * - Cloudflare Pages Functions 등 표준 Web Request/Response 환경도 아래 주석 참고 가능
 *
 * [필수 환경 변수 (호스팅 대시보드에서 설정, 코드에 직접 적지 마세요)]
 * - AIRTABLE_TOKEN   : Airtable Personal Access Token (권한: data.records:read 전용 권장)
 * - AIRTABLE_BASE_ID : Airtable Base ID (예: appXXXXXXXXXXXXXX)
 */

const AIRTABLE_API_BASE = 'https://api.airtable.com/v0';

// Airtable 테이블 이름 (에어테이블에서 아래 이름과 동일하게 생성)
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
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    if (parsed && Array.isArray(parsed.headers) && Array.isArray(parsed.rows)) {
      return parsed;
    }
  } catch (_e) {
    // JSON 형식이 아니면 무시
  }
  return null;
}

function normalizeAttachmentUrl(attachmentField) {
  if (!Array.isArray(attachmentField) || attachmentField.length === 0) return '';
  return attachmentField[0].url || '';
}

function normalizeGalleryAttachments(attachmentField, fallbackCoverUrl, book) {
  if (Array.isArray(attachmentField) && attachmentField.length > 0) {
    return attachmentField.map((att, idx) => ({
      src: att.url || '',
      label: idx === 0 ? '앞·뒤표지' : `이미지 ${idx + 1}`,
      caption: att.filename || book.title,
      subCaption: '',
      themeClass: book.coverThemeClass
    }));
  }
  if (fallbackCoverUrl) {
    return [
      {
        src: fallbackCoverUrl,
        label: '앞·뒤표지',
        caption: book.title,
        subCaption: book.subtitle,
        themeClass: book.coverThemeClass
      }
    ];
  }
  return [];
}

export default async function handler(req, res) {
  // 읽기 전용(GET)만 허용
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const token = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;

  if (!token || !baseId) {
    return res.status(500).json({
      error: '서버 환경 변수(AIRTABLE_TOKEN, AIRTABLE_BASE_ID)가 설정되지 않았습니다.'
    });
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
      if (f.published === false) continue;

      const linkedSections = Array.isArray(f.section) ? f.section : [];
      const attachmentUrl = normalizeAttachmentUrl(f.attachment);

      const materialObj = {
        type: f.type || 'quote',
        page: f.page || '',
        title: f.title || '제목 없음',
        meta: f.meta || (f.page ? `${f.page} 보충 자료` : ''),
        description: f.description || '',
        quoteText: f.quoteText || '',
        chartData: parseChartJson(f.chartJson),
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
      .filter((rec) => (rec.fields || {}).published !== false)
      .map((rec) => {
        const f = rec.fields || {};
        const coverUrl = normalizeAttachmentUrl(f.coverImage);
        const bookSections = sectionsByBookRecordId.get(rec.id) || [];

        // chapterTitle 순서 유지하며 장별 그룹화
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
          storeUrl: f.storeUrl || 'https://mkt.shopping.naver.com/link/683e88a5e625370ec15b0f15',
          coverImage: coverUrl,
          coverThemeClass: f.coverThemeClass || 'bg-zinc-950 text-stone-100',
          summary: f.summary || '',
          chapters: Array.from(chaptersMap.values())
        };

        baseBook.galleryImages = normalizeGalleryAttachments(f.galleryImages, coverUrl, baseBook);
        return baseBook;
      });

    // 60초간 CDN 캐시 허용 (에어테이블 API 호출량 절약 및 속도 향상)
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=300');
    return res.status(200).json({ books: archive });
  } catch (error) {
    console.error('[api/archive] Error:', error);
    return res.status(500).json({
      error: error && error.message ? error.message : 'Airtable 데이터를 불러오지 못했습니다.'
    });
  }
}