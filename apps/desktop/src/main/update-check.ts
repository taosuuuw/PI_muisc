/**
 * 检查更新的上游仓库（GitHub release）。改仓库只改这一处。
 */
export const UPDATE_REPO = 'taosuuuw/PI_muisc';
const GITHUB_ORIGIN = 'https://github.com';
const REQUEST_TIMEOUT_MS = 6000;
/** 跳转成功后补标题/发布时间的附加请求：拿不到就作罢，不拖延更新判断。 */
const METADATA_TIMEOUT_MS = 2500;
const REQUEST_UA = 'pi-desktop-update-check';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface LatestRelease {
  tag: string;
  version: string;
  releaseUrl: string;
  releaseName: string | null;
  publishedAt: string | null;
}

export type LatestReleaseResult =
  { ok: true; release: LatestRelease; via: 'redirect' | 'atom' } | { ok: false; error: string };

/** 版本号切成数字段：`v0.9.10` → [0, 9, 10]；非数字段按 0 处理。 */
export function versionParts(value: string): number[] {
  return value
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((part) => {
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
}

/** 语义化比较：latest 比 current 新就 true（只认主次修订三段，预发布后缀忽略）。 */
export function isNewerVersion(latest: string, current: string): boolean {
  const next = versionParts(latest);
  const now = versionParts(current);
  for (let index = 0; index < Math.max(next.length, now.length); index += 1) {
    const left = next[index] ?? 0;
    const right = now[index] ?? 0;
    if (left !== right) return left > right;
  }
  return false;
}

function versionFromTag(tag: string): string {
  return tag.replace(/^v/i, '');
}

/**
 * 从 GitHub release 页面地址里取出 tag：`/<repo>/releases/tag/<tag>`。
 * `/releases/latest` 成功时 302 到这里，不消耗 api.github.com 的配额。
 */
export function parseReleaseTagUrl(
  location: string | null | undefined,
  repo = UPDATE_REPO,
): { tag: string; url: string } | null {
  if (!location) return null;
  let target: URL;
  try {
    target = new URL(location, `${GITHUB_ORIGIN}/${repo}/releases/latest`);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.hostname.toLowerCase() !== 'github.com') return null;
  const prefix = `/${repo.toLowerCase()}/releases/tag/`;
  if (!target.pathname.toLowerCase().startsWith(prefix)) return null;
  const encoded = target.pathname.slice(prefix.length).split('/')[0];
  if (!encoded) return null;
  let tag: string;
  try {
    tag = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (!tag) return null;
  return { tag, url: `${GITHUB_ORIGIN}${target.pathname}` };
}

function decodeXmlText(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 解析 releases.atom 的首条 entry；格式不对或不是本仓库的 tag 时返回 null。 */
export function parseLatestReleaseAtom(xml: string): LatestRelease | null {
  const entry = /<entry\b[^>]*>([\s\S]*?)<\/entry>/i.exec(xml)?.[1];
  if (!entry) return null;
  const links = /<link\b[^>]*>/gi;
  let href: string | null = null;
  for (let match = links.exec(entry); match !== null; match = links.exec(entry)) {
    if (!/\brel=["']alternate["']/i.test(match[0])) continue;
    href = /\bhref=["']([^"']+)["']/i.exec(match[0])?.[1] ?? null;
    if (href) break;
  }
  if (!href) return null;
  const target = parseReleaseTagUrl(decodeXmlText(href));
  if (!target) return null;
  const rawTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(entry)?.[1]?.trim() ?? '';
  const updated = /<updated\b[^>]*>([^<]+)<\/updated>/i.exec(entry)?.[1]?.trim() ?? '';
  const publishedAt = updated && !Number.isNaN(Date.parse(updated)) ? updated : null;
  return {
    tag: target.tag,
    version: versionFromTag(target.tag),
    releaseUrl: target.url,
    releaseName: rawTitle ? decodeXmlText(rawTitle) : null,
    publishedAt,
  };
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function describeHttpStatus(status: number): string {
  if (status === 403 || status === 429) return `GitHub 返回 HTTP ${status}（请求被限流或拒绝）`;
  if (status === 404) return 'GitHub 返回 HTTP 404（仓库或 release 不存在）';
  return `GitHub 返回 HTTP ${status}`;
}

function makeRelease(
  hit: { tag: string; url: string },
  releaseName: string | null = null,
  publishedAt: string | null = null,
): LatestRelease {
  return {
    tag: hit.tag,
    version: versionFromTag(hit.tag),
    releaseUrl: hit.url,
    releaseName,
    publishedAt,
  };
}

type AtomAttempt =
  | { ok: true; release: LatestRelease }
  | { ok: false; reason: 'http'; status: number }
  | { ok: false; reason: 'abort' | 'parse' | 'network' };

async function fetchAtomRelease(
  fetchImpl: FetchLike,
  repo: string,
  timeoutMs: number,
): Promise<AtomAttempt> {
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${GITHUB_ORIGIN}/${repo}/releases.atom`,
      { headers: { accept: 'application/atom+xml', 'user-agent': REQUEST_UA } },
      timeoutMs,
    );
    if (!response.ok) return { ok: false, reason: 'http', status: response.status };
    const release = parseLatestReleaseAtom(await response.text());
    return release ? { ok: true, release } : { ok: false, reason: 'parse' };
  } catch (error) {
    return { ok: false, reason: isAbort(error) ? 'abort' : 'network' };
  }
}

/**
 * 查最新正式 release：先走网页版 `releases/latest` 的 302 跳转，失败再读 `releases.atom`。
 * 两条都不消耗 api.github.com 的未登录配额（按出口 IP 每小时只有 60 次，很容易被限流）。
 */
export async function fetchLatestRelease(
  options: { fetchImpl?: FetchLike; timeoutMs?: number; repo?: string } = {},
): Promise<LatestReleaseResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const repo = options.repo ?? UPDATE_REPO;
  const htmlHeaders = { accept: 'text/html,application/xhtml+xml', 'user-agent': REQUEST_UA };
  let redirectNote: string | null = null;

  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${GITHUB_ORIGIN}/${repo}/releases/latest`,
      { redirect: 'manual', headers: htmlHeaders },
      timeoutMs,
    );
    const hit =
      parseReleaseTagUrl(response.headers.get('location'), repo) ??
      (response.ok ? parseReleaseTagUrl(response.url, repo) : null);
    if (hit) {
      const release = makeRelease(hit);
      const meta = await fetchAtomRelease(
        fetchImpl,
        repo,
        Math.min(timeoutMs, METADATA_TIMEOUT_MS),
      );
      if (meta.ok && meta.release.tag === release.tag) {
        release.releaseName = meta.release.releaseName;
        release.publishedAt = meta.release.publishedAt;
      }
      return { ok: true, release, via: 'redirect' };
    }
    if (response.status === 404) return { ok: false, error: describeHttpStatus(404) };
    redirectNote =
      response.ok && response.status >= 200 && response.status < 300
        ? `GitHub 返回异常响应（HTTP ${response.status}）`
        : describeHttpStatus(response.status);
  } catch (error) {
    if (isAbort(error)) return { ok: false, error: '检查超时（网络不通？）' };
    redirectNote = '检查失败（网络不通？）';
  }

  const atom = await fetchAtomRelease(fetchImpl, repo, timeoutMs);
  if (atom.ok) return { ok: true, release: atom.release, via: 'atom' };
  if (atom.reason === 'abort') return { ok: false, error: '检查超时（网络不通？）' };
  if (atom.reason === 'http') {
    const atomNote = describeHttpStatus(atom.status);
    return {
      ok: false,
      error: atomNote === redirectNote ? atomNote : `${redirectNote}；备用源${atomNote}`,
    };
  }
  if (atom.reason === 'parse') return { ok: false, error: 'GitHub 未返回可识别的版本信息' };
  return { ok: false, error: redirectNote ?? '检查失败（网络不通？）' };
}
