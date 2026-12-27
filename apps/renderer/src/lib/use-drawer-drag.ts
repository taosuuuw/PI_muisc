import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { DRAWER_DISMISS_MS, drawerDragOffset, shouldDismissDrawer } from './drawer-drag';

/** 低于这个向下位移不算拖拽，避免点击横线时的手抖被当成拖动。 */
const DRAG_START_PX = 4;
/** 松手时总位移仍小于它才算点击横线。 */
const CLICK_SLOP_PX = 6;
/** 拖完紧跟的 click 要吞掉；触摸端延迟点击也在这个窗口内。 */
const SUPPRESS_CLICK_MS = 350;

export interface DrawerDragHandleProps {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onClick: () => void;
}

export interface DrawerDragState {
  drawerRef: RefObject<HTMLElement | null>;
  handleProps: DrawerDragHandleProps;
}

/**
 * 评论面板顶部拖拽：位移直接写进抽屉的 transform（rAF 合帧、不经 React 重渲染），
 * 拖拽中配合 CSS 关掉背景模糊避免每帧重采样；点击横线/键盘触发收起也走同一段动画。
 */
export function useDrawerDrag(enabled: boolean, onDismiss: () => void): DrawerDragState {
  const drawerRef = useRef<HTMLElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const resetSuppressTimerRef = useRef<number | null>(null);
  const onDismissRef = useRef(onDismiss);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const suppressNextClick = (): void => {
    suppressClickRef.current = true;
    if (resetSuppressTimerRef.current !== null) {
      window.clearTimeout(resetSuppressTimerRef.current);
    }
    resetSuppressTimerRef.current = window.setTimeout(() => {
      resetSuppressTimerRef.current = null;
      suppressClickRef.current = false;
    }, SUPPRESS_CLICK_MS);
  };

  const dismissDrawer = (drawer: HTMLElement | null): void => {
    if (drawer === null || drawer.dataset.dismissing === 'true') return;
    drawer.style.transform = '';
    delete drawer.dataset.dragging;
    drawer.dataset.dismissing = 'true';
    if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    leaveTimerRef.current = window.setTimeout(
      () => {
        leaveTimerRef.current = null;
        onDismissRef.current();
      },
      reduce ? 0 : DRAWER_DISMISS_MS,
    );
  };

  useEffect(
    () => () => {
      cleanupRef.current?.();
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
      if (resetSuppressTimerRef.current !== null) {
        window.clearTimeout(resetSuppressTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (enabled) return;
    cleanupRef.current?.();
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (resetSuppressTimerRef.current !== null) {
      window.clearTimeout(resetSuppressTimerRef.current);
      resetSuppressTimerRef.current = null;
    }
    suppressClickRef.current = false;
    const drawer = drawerRef.current;
    if (drawer !== null) {
      drawer.style.transform = '';
      delete drawer.dataset.dragging;
      delete drawer.dataset.dragUsed;
      delete drawer.dataset.dismissing;
    }
  }, [enabled]);

  const handleClick = (): void => {
    if (!enabled) return;
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    dismissDrawer(drawerRef.current);
  };

  const startDrag = (event: ReactPointerEvent<HTMLElement>): void => {
    if (!enabled || event.button !== 0) return;
    const target = event.currentTarget;
    const fromGrip = target.classList.contains('pi-home__drawer-grip');
    const control =
      event.target instanceof Element
        ? event.target.closest('button, a, input, textarea, select')
        : null;
    if (control !== null && !fromGrip) return;
    const drawer = drawerRef.current;
    if (drawer === null || drawer.dataset.dismissing === 'true') return;
    const root: HTMLElement = drawer;
    cleanupRef.current?.();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let lastY = startY;
    let lastT = performance.now();
    let velocity = 0;
    let active = true;
    let dragging = false;
    let maxDistance = 0;
    let rafId: number | null = null;
    let pendingOffset = 0;
    try {
      target.setPointerCapture(pointerId);
    } catch {
      /* 合成输入或旧环境可能没有可用 pointerId，窗口监听照样兜底。 */
    }

    function applyFrame(): void {
      rafId = null;
      root.style.transform = `translate3d(0, ${pendingOffset}px, 0)`;
    }

    function cleanup(): void {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      try {
        target.releasePointerCapture(pointerId);
      } catch {
        /* 捕获没设成功就不用释放。 */
      }
      cleanupRef.current = null;
    }

    function finish(e: PointerEvent, cancelled: boolean): void {
      if (!active) return;
      active = false;
      cleanup();
      if (!dragging) {
        if (fromGrip && (cancelled || maxDistance >= CLICK_SLOP_PX)) suppressNextClick();
        return;
      }
      delete root.dataset.dragging;
      if (fromGrip) suppressNextClick();
      if (cancelled) {
        root.style.transform = '';
        return;
      }
      const idleTooLong = performance.now() - lastT > 100;
      const velocityAtRelease = idleTooLong ? 0 : velocity;
      const distance = drawerDragOffset(startY, e.clientY);
      root.style.transform = '';
      if (shouldDismissDrawer(distance, velocityAtRelease)) {
        dismissDrawer(drawer);
      }
    }

    function onMove(e: PointerEvent): void {
      if (!active || (e.pointerId !== pointerId && e.pointerType !== 'mouse')) return;
      const now = performance.now();
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      maxDistance = Math.max(maxDistance, Math.hypot(dx, dy));
      const dt = now - lastT;
      if (dt > 0) velocity = (e.clientY - lastY) / dt;
      lastY = e.clientY;
      lastT = now;
      if (!dragging) {
        if (dy < DRAG_START_PX) return;
        dragging = true;
        root.dataset.dragging = 'true';
        root.dataset.dragUsed = 'true';
      }
      pendingOffset = Math.max(0, dy);
      if (rafId === null) rafId = window.requestAnimationFrame(applyFrame);
    }

    function onUp(e: PointerEvent): void {
      finish(e, false);
    }

    function onCancel(e: PointerEvent): void {
      finish(e, true);
    }

    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  return { drawerRef, handleProps: { onPointerDown: startDrag, onClick: handleClick } };
}
