export async function onRequestGet(context) {
  const { env } = context;
  const AIRTABLE_TOKEN = env.AIRTABLE_TOKEN || env.AIRTABLE_API_KEY;
  const BASE_ID = env.AIRTABLE_BASE_ID;
  const BOOKS_TABLE = env.AIRTABLE_BOOKS_TABLE || 'Books';
  const MATERIALS_TABLE = env.AIRTABLE_MATERIALS_TABLE || 'Materials';

  if (!AIRTABLE_TOKEN || !BASE_ID) {
    return new Response(JSON.stringify({ error: 'Missing Airtable configuration' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  const headers = {
    Authorization: `Bearer ${AIRTABLE_TOKEN}`,
    Accept: 'application/json'
  };

  async function fetchAllRecords(tableName) {
    const records = [];
    let offset = '';
    do {
      const url = new URL(`https://api.airtable.com/v0/${BASE_ID}/${encodeURIComponent(tableName)}`);
      url.searchParams.set('pageSize', '100');
      if (offset) url.searchParams.set('offset', offset);

      const res = await fetch(url.toString(), { headers });
      if (!res.ok) {
        throw new Error(`Airtable fetch failed (${tableName}): ${res.status}`);
      }
      const data = await res.json();
      if (Array.isArray(data.records)) {
        records.push(...data.records);
      }
      offset = data.offset || '';
    } while (offset);
    return records;
  }

  function extractImagesField(raw) {
    if (!raw) return [];
    if (typeof raw === 'string') {
      return raw
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (Array.isArray(raw)) {
      return raw
        .map((item) => {
          if (!item) return '';
          if (typeof item === 'string') return item.trim();
          return (
            (item.thumbnails && item.thumbnails.large && item.thumbnails.large.url) ||
            item.url ||
            (item.thumbnails && item.thumbnails.full && item.thumbnails.full.url) ||
            ''
          );
        })
        .filter(Boolean);
    }
    return [];
  }

  try {
    const [bookRecords, materialRecords] = await Promise.all([
      fetchAllRecords(BOOKS_TABLE),
      fetchAllRecords(MATERIALS_TABLE)
    ]);

    const materialsByBook = new Map();
    for (const rec of materialRecords) {
      const f = rec.fields || {};
      const bookLinks = Array.isArray(f.book) ? f.book : Array.isArray(f.Book) ? f.Book : [];
      const bookKey = bookLinks[0] || f.bookId || f.book_id || '';
      if (!bookKey) continue;

      const matObj = {
        id: rec.id,
        chapterTitle: f.chapterTitle || f.chapter || '본문 차례',
        sectionId: f.sectionId || f.section_id || f.sectionTitle || 'default-sec',
        sectionTitle: f.sectionTitle || f.section || '',
        pageRange: f.pageRange || f.page_range || '',
        type: f.type || 'memo',
        page: f.page || '',
        title: f.title || '',
        meta: f.meta || '',
        description: f.description || '',
        quoteText: f.quoteText || f.quote || '',
        externalUrl: f.externalUrl || f.url || '',
        images: extractImagesField(
          f.images ?? f.Images ?? f.image ?? f.Image ?? f.imageUrls ?? f.imageUrl ?? null
        ),
        order: typeof f.order === 'number' ? f.order : 999
      };

      if (!materialsByBook.has(bookKey)) materialsByBook.set(bookKey, []);
      materialsByBook.get(bookKey).push(matObj);
    }

    const books = bookRecords.map((rec) => {
      const f = rec.fields || {};
      const rawMats = [
        ...(materialsByBook.get(rec.id) || []),
        ...(f.id ? materialsByBook.get(f.id) || [] : [])
      ].sort((a, b) => a.order - b.order);

      const chapterMap = new Map();
      for (const m of rawMats) {
        const chName = m.chapterTitle || '본문 차례';
        if (!chapterMap.has(chName)) chapterMap.set(chName, new Map());
        const secMap = chapterMap.get(chName);
        const secKey = m.sectionId || m.sectionTitle || 'default';
        if (!secMap.has(secKey)) {
          secMap.set(secKey, {
            id: secKey,
            title: m.sectionTitle || chName,
            pageRange: m.pageRange || m.page || '',
            materials: []
          });
        }
        secMap.get(secKey).materials.push({
          type: m.type,
          page: m.page,
          title: m.title,
          meta: m.meta,
          description: m.description,
          quoteText: m.quoteText,
          externalUrl: m.externalUrl,
          images: m.images
        });
      }

      const chapters = Array.from(chapterMap.entries()).map(([chapterTitle, secMap]) => ({
        chapterTitle,
        sections: Array.from(secMap.values())
      }));

      return {
        id: f.id || rec.id,
        title: f.title || '',
        subtitle: f.subtitle || '',
        authors: f.authors || '',
        category: f.category || '경영·투자',
        pubDate: f.pubDate || '호라이즌프레스',
        isbn: f.isbn || '',
        releaseDate: f.releaseDate || '',
        storeUrl: f.storeUrl || '',
        coverImage: f.coverImage || '',
        coverThemeClass: f.coverThemeClass || '',
        themeColor: f.themeColor || '',
        summary: f.summary || '',
        previewPdfUrl: f.previewPdfUrl || f.previewPdf || '',
        chapters
      };
    });

    return new Response(JSON.stringify({ books }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || 'Server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
}
