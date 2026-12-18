/**
 * 호라이즌프레스 도서 미리 보기 PDF 동일 오리진 중계 함수
 * 경로: functions/api/preview-pdf.js
 *
 * 사용 예:
 *   /api/preview-pdf?key=airtable/pdfs/<hash>.pdf
 *   /api/preview-pdf?url=https://assets.horizonpress.kr/airtable/pdfs/<hash>.pdf
 */

const R2_BUCKET_BINDING = 'ASSETS_BUCKET';
const R2_PUBLIC_HOST = 'assets.horizonpress.kr';
const ALLOWED_PREFIX = 'airtable/pdfs/';

function extractObjectKey(url) {
  const keyParam = String(url.searchParams.get('key') || '').trim();
  if (keyParam) {
    return keyParam.replace(/^\/+/, '');
  }

  const urlParam = String(url.searchParams.get('url') || '').trim();
  if (!urlParam) return '';

  try {
    const parsed = new URL(urlParam);
    if (parsed.hostname !== R2_PUBLIC_HOST) return '';
    return parsed.pathname.replace(/^\/+/, '');
  } catch (_e) {
    return '';
  }
}

export async function onRequestGet(context) {
  const { env, request } = context;
  const reqUrl = new URL(request.url);
  const objectKey = extractObjectKey(reqUrl);

  if (!objectKey || !objectKey.startsWith(ALLOWED_PREFIX) || objectKey.includes('..')) {
    return new Response('Invalid PDF key', {
      status: 400,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }

  const bucket = env && env[R2_BUCKET_BINDING] ? env[R2_BUCKET_BINDING] : null;
  if (!bucket) {
    return new Response('ASSETS_BUCKET binding is missing', {
      status: 500,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }

  try {
    const object = await bucket.get(objectKey);
    if (!object) {
      return new Response('PDF not found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store'
        }
      });
    }

    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('Content-Type', 'application/pdf');
    headers.set('Content-Disposition', 'inline');
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Accept-Ranges', 'bytes');

    return new Response(object.body, {
      status: 200,
      headers
    });
  } catch (err) {
    console.error('[functions/api/preview-pdf] Error:', err && err.message ? err.message : err);
    return new Response('Failed to load PDF', {
      status: 500,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }
}
