import type { ReactNode } from 'react';
import { Icon } from './Icons';

export type OrbitPanelState = 'checking' | 'guest' | 'loading' | 'error' | 'empty';

export interface ArtistOrbitStateProps {
  state: OrbitPanelState;
  errorText?: string;
  onLogin: () => void;
  onRetry: () => void;
  onClose: () => void;
}

/** 关注歌手星系在「还没准备好」时的面板内容：检查登录、未登录、读名单中、失败、空名单。 */
export function ArtistOrbitState({
  state,
  errorText,
  onLogin,
  onRetry,
  onClose,
}: ArtistOrbitStateProps): ReactNode {
  const spinning = state === 'checking' || state === 'loading';
  const title =
    state === 'guest'
      ? '登录后查看关注的歌手'
      : state === 'error'
        ? '关注的歌手暂时没读到'
        : state === 'empty'
          ? '还没有关注歌手'
          : '正在整理你关注的歌手…';
  const text =
    state === 'guest'
      ? '登录网易云账号后，你关注的歌手会围成一圈出现在这里。'
      : state === 'error'
        ? (errorText ?? '请稍后再试。')
        : state === 'empty'
          ? '去任意歌手页点一下「关注歌手」，他们就会出现在这里。'
          : '马上就好。';
  return (
    <div
      className="pi-orbit__state"
      role={state === 'error' ? 'alert' : 'status'}
      data-orbit-state-body={state}
    >
      <span className="pi-orbit__state-icon" data-spin={spinning ? 'true' : undefined} aria-hidden="true">
        <Icon name={spinning || state === 'error' ? 'refresh' : 'userPlus'} size={28} />
      </span>
      <h2 className="pi-orbit__state-title">{title}</h2>
      <p className="pi-orbit__state-text">{text}</p>
      {state === 'guest' ? (
        <button type="button" className="pi-orbit__state-btn" data-orbit-login="true" onClick={onLogin}>
          去登录
        </button>
      ) : null}
      {state === 'error' ? (
        <button type="button" className="pi-orbit__state-btn" data-orbit-retry="true" onClick={onRetry}>
          再试一次
        </button>
      ) : null}
      {state === 'empty' ? (
        <button type="button" className="pi-orbit__state-btn" onClick={onClose}>
          知道了
        </button>
      ) : null}
    </div>
  );
}