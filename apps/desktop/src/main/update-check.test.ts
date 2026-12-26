/**
 * `update-check.ts` 行为锁。
 *
 * 2026-12-25 线上故障：api.github.com 对未登录请求按出口 IP 每小时只给 60 次，
 * 限流后回 403，更新检查就显示「检查失败」。这里钉住替代方案：网页版 releases/latest 的
 * 302 Location + releases.atom，都不占 API 配额。
 */
import { describe, expect, it } from 'vitest';
import {
  fetchLatestRelease,
  isNewerVersion,
  parseLatestReleaseAtom,
  parseReleaseTagUrl,
  type FetchLike,
} from './update-check.js';

const REPO = 'taosuuuw/PI_muisc';
const LATEST_URL = `https://github.com/${REPO}/releases/latest`;
const ATOM_URL = `https://github.com/${REPO}/releases.atom`;
const TAG_URL = `https://github.com/${REPO}/releases/tag/v1.0.2`;

const ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v1.0.2</id>
    <updated>2026-12-18T00:05:49Z</updated>
    <link rel="alternate" type="text/html" href="${TAG_URL}"/>
    <title>v1.0.2</title>
    <content type="html">&lt;p&gt;fix&lt;/p&gt;</content>
  </entry>
</feed>`;

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

function atom(body = ATOM_XML): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'application/atom+xml' } });
}

describe('parseReleaseTagUrl', () => {
  it('取出 release tag 并保留规范化后的页面地址', () => {
    expect(parseReleaseTagUrl(TAG_URL)).toEqual({ tag: 'v1.0.2', url: TAG_URL });
  });

  it('解码 URL 编码的 tag', () => {
    expect(parseReleaseTagUrl(`https://github.com/${REPO}/releases/tag/v1.0.3%20beta`)?.tag).toBe(
      'v1.0.3 beta',
    );
  });

  it('只接受本仓库的 release tag 页面', () => {
    expect(parseReleaseTagUrl('https://github.com/someone/else/releases/tag/v9')).toBeNull();
    expect(parseReleaseTagUrl(`https://github.com/${REPO}/releases`)).toBeNull();
    expect(parseReleaseTagUrl('https://github.com/login?return_to=%2Freleases')).toBeNull();
    expect(parseReleaseTagUrl(`https://example.com/${REPO}/releases/tag/v1.0.2`)).toBeNull();
    expect(parseReleaseTagUrl(null)).toBeNull();
  });
});

describe('isNewerVersion', () => {
  it('按主次修订段比较，v 前缀不影响', () => {
    expect(isNewerVersion('v1.0.2', '1.0.1')).toBe(true);
    expect(isNewerVersion('1.0.2', '1.0.2')).toBe(false);
    expect(isNewerVersion('1.0.1', '1.0.2')).toBe(false);
    expect(isNewerVersion('1.1', '1.0.9')).toBe(true);
  });
});

describe('parseLatestReleaseAtom', () => {
  it('读首条 entry 的 tag、链接、标题与发布时间', () => {
    expect(parseLatestReleaseAtom(ATOM_XML)).toEqual({
      tag: 'v1.0.2',
      version: '1.0.2',
      releaseUrl: TAG_URL,
      releaseName: 'v1.0.2',
      publishedAt: '2026-12-18T00:05:49Z',
    });
  });

  it('link 属性顺序颠倒、标题带 XML 实体也能读', () => {
    const xml = `<feed><entry><link href="${TAG_URL}" rel="alternate" type="text/html"/><title>v1.0.2 &amp; 修复</title><updated>2026-12-18T00:05:49Z</updated></entry></feed>`;
    expect(parseLatestReleaseAtom(xml)).toMatchObject({
      tag: 'v1.0.2',
      releaseName: 'v1.0.2 & 修复',
    });
  });

  it('空 feed、没有 alternate 链接或非本仓库地址返回 null', () => {
    expect(parseLatestReleaseAtom('<feed></feed>')).toBeNull();
    expect(
      parseLatestReleaseAtom(
        '<feed><entry><title>v1</title><updated>2026-01-01T00:00:00Z</updated></entry></feed>',
      ),
    ).toBeNull();
    expect(
      parseLatestReleaseAtom(
        '<feed><entry><link rel="alternate" href="https://github.com/other/repo/releases/tag/v1"/></entry></feed>',
      ),
    ).toBeNull();
  });

  it('发布时间不是合法日期时给 null，不让界面显示 Invalid Date', () => {
    const xml = `<feed><entry><link rel="alternate" href="${TAG_URL}"/><title>v1.0.2</title><updated>not-a-date</updated></entry></feed>`;
    expect(parseLatestReleaseAtom(xml)?.publishedAt).toBeNull();
  });
});

describe('fetchLatestRelease', () => {
  it('默认走 releases/latest 的手动跳转，并用 atom 补标题和发布时间', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (url === LATEST_URL) return redirect(TAG_URL);
      if (url === ATOM_URL) return atom();
      throw new Error(`unexpected ${url}`);
    };
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toEqual({
      ok: true,
      via: 'redirect',
      release: {
        tag: 'v1.0.2',
        version: '1.0.2',
        releaseUrl: TAG_URL,
        releaseName: 'v1.0.2',
        publishedAt: '2026-12-18T00:05:49Z',
      },
    });
    expect(calls.map((call) => call.url)).toEqual([LATEST_URL, ATOM_URL]);
    expect(calls[0]?.init?.redirect).toBe('manual');
  });

  it('跳转已拿到版本时，atom 元数据失败不影响更新结果', async () => {
    const fetchImpl: FetchLike = async (url) =>
      url === LATEST_URL ? redirect(TAG_URL) : new Response('down', { status: 503 });
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toEqual({
      ok: true,
      via: 'redirect',
      release: {
        tag: 'v1.0.2',
        version: '1.0.2',
        releaseUrl: TAG_URL,
        releaseName: null,
        publishedAt: null,
      },
    });
  });

  it('fetch 自动跟随跳转时用 response.url 兜底', async () => {
    const fetchImpl: FetchLike = async () => {
      const response = new Response('<html></html>', { status: 200 });
      Object.defineProperty(response, 'url', { value: TAG_URL });
      return response;
    };
    const result = await fetchLatestRelease({ fetchImpl });
    expect(result).toMatchObject({ ok: true, via: 'redirect', release: { version: '1.0.2' } });
  });

  it('latest 跳不到 tag 页（例如仓库还没发 release）时回落 releases.atom', async () => {
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      seen.push(url);
      if (url === LATEST_URL) return redirect(`https://github.com/${REPO}/releases`);
      if (url === ATOM_URL) return atom();
      throw new Error(`unexpected ${url}`);
    };
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toEqual({
      ok: true,
      via: 'atom',
      release: {
        tag: 'v1.0.2',
        version: '1.0.2',
        releaseUrl: TAG_URL,
        releaseName: 'v1.0.2',
        publishedAt: '2026-12-18T00:05:49Z',
      },
    });
    expect(seen).toEqual([LATEST_URL, ATOM_URL]);
  });

  it('latest 与 atom 都被 403 时返回说明，不抛错', async () => {
    const fetchImpl: FetchLike = async () => new Response('denied', { status: 403 });
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toEqual({
      ok: false,
      error: 'GitHub 返回 HTTP 403（请求被限流或拒绝）',
    });
  });

  it('仓库不存在（404）立即返回，不再多打 atom', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response('not found', { status: 404 });
    };
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toEqual({
      ok: false,
      error: 'GitHub 返回 HTTP 404（仓库或 release 不存在）',
    });
    expect(calls).toBe(1);
  });

  it('atom 返回无法识别的正文时明确报错', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url === LATEST_URL) return new Response('oops', { status: 500 });
      return new Response('<html>captive portal</html>', { status: 200 });
    };
    await expect(fetchLatestRelease({ fetchImpl })).resolves.toEqual({
      ok: false,
      error: 'GitHub 未返回可识别的版本信息',
    });
  });

  it('网络异常返回「检查失败」，超时返回「检查超时」', async () => {
    const offline: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(fetchLatestRelease({ fetchImpl: offline })).resolves.toEqual({
      ok: false,
      error: '检查失败（网络不通？）',
    });

    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      });
    await expect(fetchLatestRelease({ fetchImpl: hanging, timeoutMs: 5 })).resolves.toEqual({
      ok: false,
      error: '检查超时（网络不通？）',
    });
  });
});
