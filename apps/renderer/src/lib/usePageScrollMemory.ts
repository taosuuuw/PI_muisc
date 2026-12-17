import { useLayoutEffect, useRef } from 'react';

/** 各歌单选择页在主滚动容器里的位置（模块级，跨页面卸载/重新挂载保留）。 */
const positions = new Map<string, number>();

/**
 * 记住 key 这一页的滚动位置，并在它重新出现且内容就绪后放回。
 *
 * 锚点元素（页面标题）必须已经挂进 `.pi-main`：取最近的主滚动容器订阅 scroll。
 * 恢复放在 layout effect 里，反向封面转场 flushSync 提交时就能同步落位，新快照不会先闪顶部。
 */
export function usePageScrollMemory(key: string, ready: boolean) {
  const anchorRef = useRef<HTMLHeadingElement>(null);
  const memoryRef = useRef({ key: '', saved: 0, restored: false });
  if (memoryRef.current.key !== key) {
    memoryRef.current = { key, saved: positions.get(key) ?? 0, restored: false };
  }

  useLayoutEffect(() => {
    const main = anchorRef.current?.closest<HTMLElement>('.pi-main') ?? null;
    const state = memoryRef.current;
    if (main === null || !ready || state.key !== key) return undefined;
    /* 同一组件实例可能被几个分页复用：每次就绪都重新取该页最新的记录。 */
    state.saved = positions.get(key) ?? 0;
    state.restored = false;

    let last = main.scrollTop;
    let frame = 0;
    let tries = 0;
    const onScroll = (): void => {
      if (!state.restored || main.dataset.page !== key) return;
      last = main.scrollTop;
      positions.set(key, last);
    };
    const restore = (): void => {
      if (main.dataset.page !== key) return;
      main.scrollTop = state.saved;
      if (Math.abs(main.scrollTop - state.saved) > 1 && tries < 12) {
        tries += 1;
        frame = window.requestAnimationFrame(restore);
        return;
      }
      state.restored = true;
      last = main.scrollTop;
      positions.set(key, last);
    };

    main.addEventListener('scroll', onScroll, { passive: true });
    restore();
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      main.removeEventListener('scroll', onScroll);
      if (state.restored) positions.set(key, last);
    };
  }, [key, ready]);

  return anchorRef;
}
