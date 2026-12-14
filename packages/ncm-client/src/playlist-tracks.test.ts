/**
 * `/playlist/tracks` 的返回体形状回归（2026-12-14）。
 *
 * 内嵌 API 的 `module/playlist_tracks.js` 对成功结果多包了一层：
 * `{ status: 200, body: { status: 200, body: <上游响应>, cookie } }`。
 * 旧代码只读顶层 `code`，于是明明加歌成功（日志里 `code: undefined`）也抛
 * 「加进歌单失败（可能是未登录或没有权限）」。这里把成功/失败两种包装都钉住。
 *
 * 全程离线：`call()` 换成按路由返回预置响应的假实现。
 */

import { describe, expect, it } from 'vitest';
import { NcmApiError, NcmClient } from './index.js';

function createFakeClient(response: unknown) {
  const calls: { route: string; params: Record<string, unknown> }[] = [];
  const client = new NcmClient({ getBaseUrl: () => 'http://127.0.0.1:1' });
  client.call = async (route: string, params: Record<string, unknown> = {}) => {
    calls.push({ route, params });
    return response;
  };
  return { client, calls };
}

describe('playlistTracksEdit', () => {
  it('成功时兼容内嵌 API 多包的一层 body', async () => {
    const fake = createFakeClient({
      status: 200,
      body: { status: 200, body: { code: 200, playlist: { id: 9 } }, cookie: [] },
    });

    await expect(fake.client.playlistTracksEdit(9, [1, 2])).resolves.toBeUndefined();
    expect(fake.calls[0]).toEqual({
      route: '/playlist/tracks',
      params: { op: 'add', pid: 9, tracks: '1,2' },
    });
  });

  it('成功体里没有 code 时，只要外层 status=200 也按成功处理', async () => {
    const fake = createFakeClient({
      status: 200,
      body: { status: 200, body: { added: true }, cookie: [] },
    });

    await expect(fake.client.playlistTracksEdit(9, [1])).resolves.toBeUndefined();
  });

  it('真实失败仍抛错，并带出上游 message', async () => {
    const fake = createFakeClient({
      status: 200,
      body: { code: 512, msg: '歌单里已经有这首了' },
    });

    await expect(fake.client.playlistTracksEdit(9, [1])).rejects.toThrow(NcmApiError);
    await expect(fake.client.playlistTracksEdit(9, [1])).rejects.toThrow('歌单里已经有这首了');
  });

  it('兼容重试分支直接返回的未包装响应', async () => {
    const fake = createFakeClient({ status: 200, body: { code: 200 } });

    await expect(fake.client.playlistTracksEdit(9, [1])).resolves.toBeUndefined();
  });
});
