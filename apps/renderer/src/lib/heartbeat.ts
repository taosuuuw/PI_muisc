import { usePatchSettings, useSettings } from './queries';
import { usePlayer } from '../state/player';

/**
 * 「心动模式」这一个开关的两个入口共用的一小段逻辑（2026-11-11）。
 *
 * 主人要求它同时出现在**下滑功能菜单的自定义功能**里和**详情设置页**里 —— 两处读写的是
 * 同一个字段（`Settings.heartbeatMode`），所以显示状态必须来自同一个真源：react-query 里
 * 那份 `['settings']` 缓存（`usePatchSettings` 落盘成功后会 `setQueryData`，两处一起更新）。
 *
 * 为什么开关不能只写设置：`Settings.heartbeatMode` 只是「要不要续歌」的意愿，
 * 真正接管播放的是 `usePlayer.startHeartbeat()`（先向网易云要一批、要到了才换队列）。
 * 所以顺序必须是**先要歌、要到了再写设置** —— 反过来的话，接口失败时开关会停在「开」
 * 而队列里一首新歌都没有，用户只会觉得「点了没反应」。
 */
export function useHeartbeatSwitch(): {
  /** 开关当前状态（真源是设置）。 */
  on: boolean;
  /** 正在向网易云要第一批歌（按钮该转圈/禁用）。 */
  busy: boolean;
  /** 设置正在落盘。 */
  pending: boolean;
  /** 翻转开关：开 = 要歌 → 成功才写设置；关 = 立刻停续货、再写设置。 */
  toggle: () => void;
} {
  const settings = useSettings();
  const patch = usePatchSettings();
  const on = settings.data?.heartbeatMode === true;
  const busy = usePlayer((state) => state.heartbeatBusy);
  const pending = patch.isPending;

  const toggle = (): void => {
    if (busy || pending) return;
    if (on) {
      /* 关：先把「以后还续不续」关掉（已经续进来的歌留在队列里照旧播），再落盘。 */
      usePlayer.getState().stopHeartbeat();
      patch.mutate({ heartbeatMode: false });
      return;
    }
    void usePlayer
      .getState()
      .startHeartbeat()
      .then((started) => {
        if (!started) return;
        patch.mutate({ heartbeatMode: true });
      })
      .catch(() => undefined);
  };

  return { on, busy, pending, toggle };
}
