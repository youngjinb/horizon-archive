/**
 * 호라이즌프레스 — Cloudflare Pages Functions용 Notion 보안 API 중계 함수
 *
 * 지원 경로:
 * - GET /api/posts
 * - GET /api/posts?id=<page_id>
 */

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const CACHE_TTL_SECONDS = 600; // 10분 캐싱으로 API 호출량 절감

function isValidNotionId(rawId) {
  if (typeof rawId !== 'string') return false;
  const trimmed = rawId.trim();
  const compact = trimmed.replace(/-/g, '');
  return /^[0-9a-fA-F]{32}$/.test(compact);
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

function notionHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json'
  };
}

function extractPlainText(richTextArr) {
  if (!Array.isArray(richTextArr)) return '';
  return richTextArr
    .map((item) => (item && typeof item.plain_text === 'string' ? item.plain_text : ''))
    .join('');
}

function extractTitle(prop) {
  if (!prop || typeof prop !== 'object') return '';
  if (prop.type === 'title') {
    return extractPlainText(prop.title);
  }
  if (prop.type === 'rich_text') {
    return extractPlainText(prop.rich_text);
  }
  return '';
}

function extractRichText(prop) {
  if (!prop || typeof prop !== 'object') return '';
  if (prop.type === 'rich_text') {
    return extractPlainText(prop.rich_text);
  }
  if (prop.type === 'title') {
    return extractPlainText(prop.title);
  }
  return '';
}

function extractDate(prop) {
  if (!prop || typeof prop !== 'object') return '';
  if (prop.type === 'date' && prop.date && prop.date.start) {
    return String(prop.date.start).slice(0, 10);
  }
  if (prop.type === 'created_time' && prop.created_time) {
    return String(prop.created_time).slice(0, 10);
  }
  if (prop.type === 'last_edited_time' && prop.last_edited_time) {
    return String(prop.last_edited_time).slice(0, 10);
  }
  return '';
}

function extractCheckbox(prop) {
  if (!prop || typeof prop !== 'object') return false;
  if (prop.type === 'checkbox') {
    return Boolean(prop.checkbox);
  }
  return false;
}

function extractSelect(prop) {
  if (!prop || typeof prop !== 'object') return '';
  if (prop.type === 'select' && prop.select && prop.select.name) {
    return String(prop.select.name);
  }
  if (prop.type === 'status' && prop.status && prop.status.name) {
    return String(prop.status.name);
  }
  return '';
}

function extractMultiSelect(prop) {
  if (!prop || typeof prop !== 'object') return [];
  if (prop.type === 'multi_select' && Array.isArray(prop.multi_select)) {
    return prop.multi_select
      .map((item) => (item && item.name ? String(item.name) : ''))
      .filter(Boolean);
  }
  return [];
}

function extractUrl(prop) {
  if (!prop || typeof prop !== 'object') return '';
  if (prop.type === 'url' && typeof prop.url === 'string') {
    return prop.url;
  }
  if (prop.type === 'files' && Array.isArray(prop.files) && prop.files.length > 0) {
    const first = prop.files[0];
    if (first.type === 'external' && first.external && first.external.url) {
      return first.external.url;
    }
    if (first.type === 'file' && first.file && first.file.url) {
      return first.file.url;
    }
  }
  return '';
}

function findProperty(properties, candidateNames) {
  if (!properties || typeof properties !== 'object') return null;

  for (const name of candidateNames) {
    if (Object.prototype.hasOwnProperty.call(properties, name) && properties[name]) {
      return properties[name];
    }
  }

  const lowerMap = new Map();
  for (const [key, val] of Object.entries(properties)) {
    lowerMap.set(key.toLowerCase().trim(), val);
  }

  for (const name of candidateNames) {
    const found = lowerMap.get(name.toLowerCase().trim());
    if (found) return found;
  }

  return null;
}

function isPostPublished(properties) {
  const pubProp = findProperty(properties, [
    'Published',
    'published',
    '공개',
    '발행',
    '게시',
    'Status',
    'status',
    '상태'
  ]);

  if (!pubProp) {
    return true;
  }

  if (pubProp.type === 'checkbox') {
    return Boolean(pubProp.checkbox);
  }

  if (pubProp.type === 'select' && pubProp.select && pubProp.select.name) {
    const val = String(pubProp.select.name).trim().toLowerCase();
    return ['published', 'publish', 'public', 'live', '공개', '발행', '게시', '완료'].includes(val);
  }

  if (pubProp.type === 'status' && pubProp.status && pubProp.status.name) {
    const val = String(pubProp.status.name).trim().toLowerCase();
    return ['published', 'publish', 'public', 'live', '공개', '발행', '게시', '완료', 'done'].includes(val);
  }

  return true;
}

function mapPageToPostSummary(page) {
  const props = (page && page.properties) || {};

  let titleProp = findProperty(props, ['Title', 'title', '제목', '이름', 'Name', 'name']);
  if (!titleProp) {
    titleProp = Object.values(props).find((p) => p && p.type === 'title') || null;
  }

  const dateProp = findProperty(props, [
    'Date',
    'date',
    '날짜',
    '작성일',
    '발행일',
    'Published Date',
    'Created'
  ]);

  const summaryProp = findProperty(props, [
    'Summary',
    'summary',
    '요약',
    '설명',
    'Excerpt',
    'Description',
    'description'
  ]);

  const categoryProp = findProperty(props, [
    'Category',
    'category',
    '카테고리',
    '분류',
    'Type',
    'type',
    'Tags',
    'tags',
    '태그'
  ]);

  const slugProp = findProperty(props, ['Slug', 'slug', '슬러그', 'ID', 'id']);
  const coverProp = findProperty(props, ['Cover', 'cover', '커버', 'Thumbnail', 'thumbnail', '이미지']);
  const linkProp = findProperty(props, ['Link', 'link', 'URL', 'url', '링크']);

  const title = extractTitle(titleProp) || '제목 없음';
  const date = extractDate(dateProp) || (page.created_time ? String(page.created_time).slice(0, 10) : '');
  const summary = extractRichText(summaryProp);

  let category = '';
  if (categoryProp) {
    if (categoryProp.type === 'multi_select') {
      category = extractMultiSelect(categoryProp).join(', ');
    } else if (categoryProp.type === 'select' || categoryProp.type === 'status') {
      category = extractSelect(categoryProp);
    } else {
      category = extractRichText(categoryProp);
    }
  }

  const slug = extractRichText(slugProp) || extractTitle(slugProp);
  const externalUrl = extractUrl(linkProp);

  let coverImage = extractUrl(coverProp);
  if (!coverImage && page && page.cover) {
    if (page.cover.type === 'external' && page.cover.external && page.cover.external.url) {
      coverImage = page.cover.external.url;
    } else if (page.cover.type === 'file' && page.cover.file && page.cover.file.url) {
      coverImage = page.cover.file.url;
    }
  }

  return {
    id: page.id,
    slug,
    title,
    date,
    category,
    summary,
    coverImage,
    externalUrl
  };
}

function blockRichTextToMarkdown(richTextArr) {
  if (!Array.isArray(richTextArr) || richTextArr.length === 0) return '';

  return richTextArr
    .map((item) => {
      if (!item) return '';
      let text = typeof item.plain_text === 'string' ? item.plain_text : '';
      if (!text) return '';

      const ann = item.annotations || {};
      if (ann.code) {
        text = `\`${text.replace(/`/g, '\\`')}\``;
      }
      if (ann.bold) {
        text = `**${text}**`;
      }
      if (ann.italic) {
        text = `*${text}*`;
      }
      if (ann.strikethrough) {
        text = `~~${text}~~`;
      }
      if (ann.underline) {
        text = `<u>${text}</u>`;
      }

      const href = item.href || (item.text && item.text.link && item.text.link.url) || '';
      if (href) {
        text = `[${text}](${href})`;
      }

      return text;
    })
    .join('');
}

function blocksToMarkdown(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';

  const lines = [];
  let numberedIndex = 0;

  for (const block of blocks) {
    if (!block || !block.type) continue;
    const type = block.type;
    const data = block[type] || {};

    if (type !== 'numbered_list_item') {
      numberedIndex = 0;
    }

    switch (type) {
      case 'paragraph': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        lines.push(txt);
        lines.push('');
        break;
      }
      case 'heading_1': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        lines.push(`# ${txt}`);
        lines.push('');
        break;
      }
      case 'heading_2': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        lines.push(`## ${txt}`);
        lines.push('');
        break;
      }
      case 'heading_3': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        lines.push(`### ${txt}`);
        lines.push('');
        break;
      }
      case 'bulleted_list_item': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        lines.push(`- ${txt}`);
        break;
      }
      case 'numbered_list_item': {
        numberedIndex += 1;
        const txt = blockRichTextToMarkdown(data.rich_text);
        lines.push(`${numberedIndex}. ${txt}`);
        break;
      }
      case 'to_do': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        const checked = data.checked ? 'x' : ' ';
        lines.push(`- [${checked}] ${txt}`);
        break;
      }
      case 'quote': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        const quoted = txt
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n');
        lines.push(quoted);
        lines.push('');
        break;
      }
      case 'callout': {
        const txt = blockRichTextToMarkdown(data.rich_text);
        const icon = data.icon && data.icon.type === 'emoji' && data.icon.emoji ? `${data.icon.emoji} ` : '';
        const calloutLines = `${icon}${txt}`
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n');
        lines.push(calloutLines);
        lines.push('');
        break;
      }
      case 'code': {
        const txt = extractPlainText(data.rich_text);
        const lang = data.language && data.language !== 'plain text' ? data.language : '';
        lines.push(`\`\`\`${lang}`);
        lines.push(txt);
        lines.push('\`\`\`');
        lines.push('');
        break;
      }
      case 'divider': {
        lines.push('---');
        lines.push('');
        break;
      }
      case 'image': {
        const caption = blockRichTextToMarkdown(data.caption) || '이미지';
        let url = '';
        if (data.type === 'external' && data.external && data.external.url) {
          url = data.external.url;
        } else if (data.type === 'file' && data.file && data.file.url) {
          url = data.file.url;
        }
        if (url) {
          lines.push(`![${caption}](${url})`);
          lines.push('');
        }
        break;
      }
      case 'bookmark':
      case 'link_preview':
      case 'embed': {
        const url = data.url || '';
        const caption = blockRichTextToMarkdown(data.caption) || url;
        if (url) {
          lines.push(`[${caption}](${url})`);
          lines.push('');
        }
        break;
      }
      default: {
        if (Array.isArray(data.rich_text)) {
          const txt = blockRichTextToMarkdown(data.rich_text);
          if (txt) {
            lines.push(txt);
            lines.push('');
          }
        }
        break;
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function queryAllDatabasePages(databaseId, token) {
  const results = [];
  let cursor = undefined;

  do {
    const body = { page_size: 100 };
    if (cursor) {
      body.start_cursor = cursor;
    }

    const res = await fetch(`${NOTION_API_BASE}/databases/${encodeURIComponent(databaseId)}/query`, {
      method: 'POST',
      headers: notionHeaders(token),
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error(`[functions/api/posts] Notion DB 쿼리 실패 (${res.status}):`, errText);
      throw new Error(`Notion 데이터베이스 조회 실패 (${res.status})`);
    }

    const data = await res.json();
    if (Array.isArray(data.results)) {
      results.push(...data.results);
    }
    cursor = data.has_more && data.next_cursor ? data.next_cursor : undefined;
  } while (cursor);

  return results;
}

async function fetchAllBlockChildren(blockId, token) {
  const blocks = [];
  let cursor = undefined;

  do {
    const params = new URLSearchParams({ page_size: '100' });
    if (cursor) {
      params.set('start_cursor', cursor);
    }

    const res = await fetch(
      `${NOTION_API_BASE}/blocks/${encodeURIComponent(blockId)}/children?${params.toString()}`,
      {
        method: 'GET',
        headers: notionHeaders(token)
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      console.error(`[functions/api/posts] Notion 블록 조회 실패 (${res.status}):`, errText);
      throw new Error(`Notion 본문 블록 조회 실패 (${res.status})`);
    }

    const data = await res.json();
    if (Array.isArray(data.results)) {
      blocks.push(...data.results);
    }
    cursor = data.has_more && data.next_cursor ? data.next_cursor : undefined;
  } while (cursor);

  return blocks;
}

async function handlePostsList(env) {
  const token = env.NOTION_TOKEN;
  const databaseId = env.NOTION_DATABASE_ID;

  if (!token || !databaseId) {
    return {
      status: 500,
      body: { error: '서버 환경 변수가 설정되지 않았습니다.' }
    };
  }

  const pages = await queryAllDatabasePages(databaseId, token);

  const posts = pages
    .filter((page) => page && page.object === 'page' && !page.archived && isPostPublished(page.properties))
    .map(mapPageToPostSummary)
    .sort((a, b) => {
      if (!a.date && !b.date) return 0;
      if (!a.date) return 1;
      if (!b.date) return -1;
      return b.date.localeCompare(a.date);
    });

  return {
    status: 200,
    body: { posts }
  };
}

async function handlePostDetail(env, pageId) {
  const token = env.NOTION_TOKEN;

  if (!token) {
    return {
      status: 500,
      body: { error: '서버 환경 변수가 설정되지 않았습니다.' }
    };
  }

  if (!isValidNotionId(pageId)) {
    return {
      status: 400,
      body: { error: '유효하지 않은 게시글 ID 형식입니다.' }
    };
  }

  const normalizedId = pageId.trim();

  const [pageRes, blocks] = await Promise.all([
    fetch(`${NOTION_API_BASE}/pages/${encodeURIComponent(normalizedId)}`, {
      method: 'GET',
      headers: notionHeaders(token)
    }),
    fetchAllBlockChildren(normalizedId, token)
  ]);

  if (!pageRes.ok) {
    const errText = await pageRes.text();
    console.error(`[functions/api/posts?id=] Notion 페이지 조회 실패 (${pageRes.status}):`, errText);
    return {
      status: pageRes.status === 404 ? 404 : 502,
      body: { error: pageRes.status === 404 ? '게시글을 찾을 수 없습니다.' : '게시글 조회에 실패했습니다.' }
    };
  }

  const pageData = await pageRes.json();
  if (!isPostPublished(pageData.properties)) {
    return {
      status: 404,
      body: { error: '게시글을 찾을 수 없습니다.' }
    };
  }

  const summary = mapPageToPostSummary(pageData);
  const contentMarkdown = blocksToMarkdown(blocks);

  return {
    status: 200,
    body: {
      post: {
        ...summary,
        contentMarkdown
      }
    }
  };
}

export async function onRequestGet(context) {
  const { env, request, waitUntil } = context;

  if (!env || !env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) {
    return jsonResponse(
      { error: '서버 환경 변수가 설정되지 않았습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }

  const url = new URL(request.url);
  const postId = url.searchParams.get('id');
  const trimmedPostId = postId ? postId.trim() : '';

  if (trimmedPostId && !isValidNotionId(trimmedPostId)) {
    return jsonResponse(
      { error: '유효하지 않은 게시글 ID 형식입니다.' },
      400,
      { 'Cache-Control': 'no-store' }
    );
  }

  const cacheKeyUrl = trimmedPostId
    ? `${url.origin}${url.pathname}?id=${encodeURIComponent(trimmedPostId)}`
    : `${url.origin}${url.pathname}`;
  const canonicalCacheKey = new Request(cacheKeyUrl, { method: 'GET' });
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
    const result = trimmedPostId
      ? await handlePostDetail(env, trimmedPostId)
      : await handlePostsList(env);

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
    console.error('[functions/api/posts] Error:', error);
    return jsonResponse(
      { error: '공지/게시글 데이터를 불러오는 중 문제가 발생했습니다.' },
      500,
      { 'Cache-Control': 'no-store' }
    );
  }
}
