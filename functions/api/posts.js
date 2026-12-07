/**
 * Horizon Press — 더 읽을거리 (www.generalfox.kr)
 * Cloudflare Pages Functions용 Notion API 보안 중계 함수
 *
 * [파일 위치]
 * - generalfox 저장소의 `functions/api/posts.js` 경로에 업로드하세요.
 * - Cloudflare Pages가 자동으로 `/api/posts` 경로로 연결해 줍니다.
 *
 * [필수 환경 변수 (Cloudflare Pages > Settings > Environment variables)]
 * - NOTION_TOKEN       : 노션 API 통합 시크릿 토큰 (secret_... 또는 ntn_...)
 * - NOTION_DATABASE_ID : 노션 데이터베이스 ID (32자리 영문/숫자)
 */

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders
    }
  });
}

// 노션 다양한 속성(Title, Rich Text, Select, Multi-select, Date, Files, URL 등)에서 안전하게 값 추출
function extractPlainText(richTextArr) {
  if (!Array.isArray(richTextArr)) return '';
  return richTextArr.map((t) => t.plain_text || '').join('');
}

function getPropertyByNames(properties, candidateNames) {
  if (!properties) return null;
  for (const name of candidateNames) {
    if (properties[name] !== undefined) return properties[name];
  }
  const lowerMap = Object.keys(properties).reduce((acc, k) => {
    acc[k.trim().toLowerCase()] = properties[k];
    return acc;
  }, {});
  for (const name of candidateNames) {
    const found = lowerMap[name.trim().toLowerCase()];
    if (found !== undefined) return found;
  }
  return null;
}

function readTextProp(prop) {
  if (!prop) return '';
  switch (prop.type) {
    case 'title':
      return extractPlainText(prop.title);
    case 'rich_text':
      return extractPlainText(prop.rich_text);
    case 'select':
      return prop.select ? prop.select.name || '' : '';
    case 'status':
      return prop.status ? prop.status.name || '' : '';
    case 'url':
      return prop.url || '';
    case 'number':
      return prop.number !== null && prop.number !== undefined ? String(prop.number) : '';
    case 'formula':
      if (prop.formula?.type === 'string') return prop.formula.string || '';
      if (prop.formula?.type === 'number') return String(prop.formula.number ?? '');
      return '';
    default:
      return '';
  }
}

function readMultiSelectProp(prop) {
  if (!prop) return [];
  if (prop.type === 'multi_select' && Array.isArray(prop.multi_select)) {
    return prop.multi_select.map((item) => item.name).filter(Boolean);
  }
  if (prop.type === 'select' && prop.select?.name) {
    return [prop.select.name];
  }
  const rawText = readTextProp(prop);
  if (rawText) {
    return rawText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function readDateProp(prop, fallbackIso) {
  if (prop && prop.type === 'date' && prop.date?.start) {
    return prop.date.start.slice(0, 10);
  }
  const textDate = readTextProp(prop);
  if (textDate) return textDate;
  return fallbackIso ? String(fallbackIso).slice(0, 10) : '';
}

function readFileOrUrlProp(prop, pageCover) {
  if (prop) {
    if (prop.type === 'files' && Array.isArray(prop.files) && prop.files.length > 0) {
      const first = prop.files[0];
      if (first.type === 'external' && first.external?.url) return first.external.url;
      if (first.type === 'file' && first.file?.url) return first.file.url;
    }
    if (prop.type === 'url' && prop.url) {
      return prop.url;
    }
  }
  // 썸네일 속성이 비어 있으면 노션 페이지 상단 커버(Cover) 이미지 폴백
  if (pageCover) {
    if (pageCover.type === 'external' && pageCover.external?.url) return pageCover.external.url;
    if (pageCover.type === 'file' && pageCover.file?.url) return pageCover.file.url;
  }
  return '';
}

function mapNotionPageToPost(page) {
  const props = page.properties || {};

  const titleProp = getPropertyByNames(props, ['제목', 'Title', 'Name', '이름']);
  const thinkerProp = getPropertyByNames(props, ['thinker', 'Thinker', '사상가', '저자']);
  const categoryProp = getPropertyByNames(props, ['카테고리', 'Category', '분류']);
  const tagsProp = getPropertyByNames(props, ['태그', 'Tags', 'Tag']);
  const descProp = getPropertyByNames(props, ['설명', 'Description', '요약', 'Summary']);
  const dateProp = getPropertyByNames(props, ['날짜', 'Date', '작성일', 'Published Date']);
  const introProp = getPropertyByNames(props, ['소개글', 'Intro', 'Introduction', '머리말']);
  const thumbProp = getPropertyByNames(props, ['썸네일', 'Thumbnail', 'Cover', '이미지']);
  const translationProp = getPropertyByNames(props, ['본문 번역', '번역', 'Translation', 'Content', '본문']);

  return {
    id: page.id,
    title: readTextProp(titleProp) || '제목 없음',
    thinker: readTextProp(thinkerProp),
    category: readTextProp(categoryProp) || '아티클',
    tags: readMultiSelectProp(tagsProp),
    description: readTextProp(descProp),
    date: readDateProp(dateProp, page.created_time),
    intro: readTextProp(introProp),
    thumbnail: readFileOrUrlProp(thumbProp, page.cover),
    bodyImage: '',
    translation: readTextProp(translationProp),
    blocks: []
  };
}

async function fetchFirstBodyImage(pageId, token) {
  try {
    const url = new URL(`${NOTION_API_BASE}/blocks/${encodeURIComponent(pageId)}/children`);
    url.searchParams.set('page_size', '50');
    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION
      }
    });
    if (!res.ok) return '';
    const data = await res.json();
    if (Array.isArray(data.results)) {
      for (const b of data.results) {
        if (b.type === 'image' && b.image) {
          const imgUrl = b.image.type === 'external' ? b.image.external?.url : b.image.file?.url;
          if (imgUrl) return imgUrl;
        }
      }
    }
  } catch (_e) {
    // 본문 이미지 조회 실패 시 무시
  }
  return '';
}

async function fetchPageBlocks(pageId, token) {
  const blocks = [];
  let cursor = null;

  do {
    const url = new URL(`${NOTION_API_BASE}/blocks/${encodeURIComponent(pageId)}/children`);
    url.searchParams.set('page_size', '100');
    if (cursor) url.searchParams.set('start_cursor', cursor);

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION
      }
    });

    if (!res.ok) break;
    const data = await res.json();
    if (Array.isArray(data.results)) {
      for (const b of data.results) {
        const type = b.type;
        const content = b[type] || {};
        if (type === 'image') {
          const imgUrl = content.type === 'external' ? content.external?.url : content.file?.url;
          blocks.push({
            type: 'image',
            url: imgUrl || '',
            caption: extractPlainText(content.caption)
          });
        } else if (type === 'divider') {
          blocks.push({ type: 'divider' });
        } else if (Array.isArray(content.rich_text)) {
          blocks.push({
            type,
            text: extractPlainText(content.rich_text)
          });
        }
      }
    }
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);

  return blocks;
}

export async function onRequestGet(context) {
  const { env, request } = context;
  const token = env.NOTION_TOKEN;
  const databaseId = env.NOTION_DATABASE_ID;

  if (!token || !databaseId) {
    return jsonResponse(
      { error: 'Cloudflare 환경 변수(NOTION_TOKEN, NOTION_DATABASE_ID)가 설정되지 않았습니다.' },
      500
    );
  }

  const url = new URL(request.url);
  const singlePostId = url.searchParams.get('id');

  try {
    // 1. 개별 글 상세 조회 (?id=...)
    if (singlePostId) {
      const pageRes = await fetch(`${NOTION_API_BASE}/pages/${encodeURIComponent(singlePostId)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': NOTION_VERSION
        }
      });

      if (!pageRes.ok) {
        return jsonResponse({ error: '노션 페이지를 찾을 수 없습니다.' }, pageRes.status);
      }

      const pageData = await pageRes.json();
      const post = mapNotionPageToPost(pageData);
      post.blocks = await fetchPageBlocks(singlePostId, token);
      const firstImgBlock = post.blocks.find((b) => b.type === 'image' && b.url);
      if (firstImgBlock) post.bodyImage = firstImgBlock.url;

      return jsonResponse(
        { post },
        200,
        { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' }
      );
    }

    // 2. 전체 데이터베이스 목록 조회
    const queryRes = await fetch(`${NOTION_API_BASE}/databases/${encodeURIComponent(databaseId)}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        page_size: 100
      })
    });

    if (!queryRes.ok) {
      const errText = await queryRes.text();
      throw new Error(`Notion 데이터베이스 조회 실패 (${queryRes.status}): ${errText}`);
    }

    const queryData = await queryRes.json();
    const rawPosts = (queryData.results || [])
      .map(mapNotionPageToPost)
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));

    // 각 노션 페이지 본문의 첫 번째 이미지를 병렬로 추출해 메인 카드용 bodyImage에 채움
    const posts = await Promise.all(
      rawPosts.map(async (post) => {
        const firstBodyImg = await fetchFirstBodyImage(post.id, token);
        return {
          ...post,
          bodyImage: firstBodyImg || post.thumbnail || ''
        };
      })
    );

    return jsonResponse(
      { posts },
      200,
      { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300' }
    );
  } catch (error) {
    console.error('[functions/api/posts] Error:', error);
    return jsonResponse(
      { error: error && error.message ? error.message : '노션 데이터를 불러오지 못했습니다.' },
      500
    );
  }
}