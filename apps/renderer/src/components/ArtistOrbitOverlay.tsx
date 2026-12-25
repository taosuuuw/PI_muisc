import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { FollowedArtist } from '@pi/shared';
import { errorMessage } from '../bridge';
import {
  FLAT_CENTER_Y,
  FLAT_STAGE_HEIGHT,
  FLAT_STAGE_WIDTH,
  flatPlanePoints,
  nearestArtistIndex,
  nearestFocusTarget,
  panFocus,
  projectArtists,
  type FlatProjection,
  type Vec2,
} from '../lib/artist-orbit';
import { useAccount, useFollowedArtists } from '../lib/queries';
import { useUi } from '../state/ui';
import { Icon } from './Icons';
import { OrbitPortrait } from './OrbitPortrait';
import { ArtistOrbitState, type OrbitPanelState } from './ArtistOrbitState';

/**
 * 「关注歌手」星系：功能菜单里的「关注歌手」卡片打开的全屏磨砂层。
 * 所有关注的歌手都平铺在同一张 2D 平面上：离视角中心最近的那位最大、落在画面中心，
 * 越远越小；头像只保留圆形照片与柔和投影，没有外圈线框或角标。
 * 按住空白处拖动＝平移视角中心（头像在平面上的坐标不动），拖动时实时呈现近大远小；
 * 松手后视角中心平滑滑到离得最近的那位歌手，让它成为新的主角。点头像进入对应歌手页。
 */
const EMPTY_ARTISTS: FollowedArtist[] = [];
const ZERO_FOCUS: Vec2 = [0, 0];
const PAN_THRESHOLD_PX = 4;
const SNAP_MS = 420;

interface PanSession {
  pointerId: number;
  startX: number;
  startY: number;
  startFocus: Vec2;
  moved: boolean;
}

export function ArtistOrbitOverlay(): ReactNode {
  const open = useUi((state) => state.artistOrbitOpen);
  const closeOrbit = useUi((state) => state.closeArtistOrbit);
  const openArtistPage = useUi((state) => state.openSongPage);
  const openLogin = useUi((state) => state.openLogin);
  const accountQuery = useAccount();
  const loggedIn = accountQuery.data?.loggedIn === true;
  const userId = loggedIn ? accountQuery.data?.userId : undefined;
  const artistsQuery = useFollowedArtists(open ? userId : undefined);
  const artists = artistsQuery.data?.artists ?? EMPTY_ARTISTS;
  const points = useMemo(() => flatPlanePoints(artists.length), [artists.length]);
  const pointsRef = useRef(points);
  pointsRef.current = points;

  const [focus, setFocus] = useState<Vec2>(ZERO_FOCUS);
  const focusRef = useRef<Vec2>(focus);
  const projections = useMemo(() => projectArtists(points, focus), [points, focus]);
  const activeIndex = useMemo(() => nearestArtistIndex(projections), [projections]);
  const activeArtist = activeIndex >= 0 ? artists[activeIndex] : undefined;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageWidth, setStageWidth] = useState(0);
  const snapFrameRef = useRef(0);
  const panRef = useRef<PanSession | null>(null);
  const cleanupPanRef = useRef<(() => void) | null>(null);
  const [panning, setPanning] = useState(false);
  const suppressClickRef = useRef(false);

  let state: OrbitPanelState | 'ready' = 'ready';
  if (accountQuery.isPending) state = 'checking';
  else if (!loggedIn) state = 'guest';
  else if (artistsQuery.isError && artistsQuery.data === undefined) state = 'error';
  else if (artistsQuery.isPending && artistsQuery.data === undefined) state = 'loading';
  else if (activeArtist === undefined) state = 'empty';
  const hasStage = open && state === 'ready' && activeArtist !== undefined;

  const applyFocus = (next: Vec2): void => {
    focusRef.current = next;
    setFocus(next);
  };

  const cancelSnap = (): void => {
    if (snapFrameRef.current === 0) return;
    window.cancelAnimationFrame(snapFrameRef.current);
    snapFrameRef.current = 0;
  };

  // 名单到位或人数变化时，把视角中心对准平面里离它最近的那位（首次是第 0 位）。
  useEffect(() => {
    if (!open || artistsQuery.data === undefined) return;
    cancelSnap();
    const list = pointsRef.current;
    if (list.length === 0) return;
    applyFocus(nearestFocusTarget(list, focusRef.current).focus);
  }, [points, open, artistsQuery.data]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      closeOrbit();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, closeOrbit]);

  useEffect(() => {
    if (open) return;
    cleanupPanRef.current?.();
    cleanupPanRef.current = null;
    panRef.current = null;
    setPanning(false);
    cancelSnap();
  }, [open]);

  useEffect(
    () => () => {
      cleanupPanRef.current?.();
      cleanupPanRef.current = null;
      window.cancelAnimationFrame(snapFrameRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!hasStage) return;
    const element = stageRef.current;
    if (element === null) return;
    const update = (): void => {
      // 用布局宽度（clientWidth），不受面板入场动画的 scale 影响。
      const width = element.clientWidth;
      if (width > 0) setStageWidth(width);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasStage]);

  const scale = (stageWidth > 0 ? stageWidth : FLAT_STAGE_WIDTH) / FLAT_STAGE_WIDTH;

  const openArtist = (artist: FollowedArtist): void => {
    // 关掉前先把视角中心落到最近的头像上，下次打开时中间是稳的。
    const list = pointsRef.current;
    if (list.length > 0) {
      applyFocus(nearestFocusTarget(list, focusRef.current).focus);
    }
    closeOrbit();
    openArtistPage({ kind: 'artist', id: artist.id, title: artist.name });
  };

  const startSnap = (): void => {
    const list = pointsRef.current;
    if (list.length === 0) return;
    const from = focusRef.current;
    const to = nearestFocusTarget(list, from).focus;
    const distance = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || distance < 0.01) {
      applyFocus(to);
      return;
    }
    const started = performance.now();
    const tick = (now: number): void => {
      const progress = Math.min(1, (now - started) / SNAP_MS);
      const eased = 1 - Math.pow(1 - progress, 3);
      applyFocus([from[0] + (to[0] - from[0]) * eased, from[1] + (to[1] - from[1]) * eased]);
      if (progress < 1) {
        snapFrameRef.current = window.requestAnimationFrame(tick);
      } else {
        snapFrameRef.current = 0;
        applyFocus(to);
      }
    };
    snapFrameRef.current = window.requestAnimationFrame(tick);
  };

  const finishPan = (event: PointerEvent | null, cancelled: boolean): void => {
    const current = panRef.current;
    if (current === null) return;
    if (event !== null && event.pointerId !== current.pointerId) return;
    cleanupPanRef.current?.();
    cleanupPanRef.current = null;
    panRef.current = null;
    setPanning(false);
    if (!cancelled && current.moved) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    startSnap();
  };

  const beginPan = (event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || panRef.current !== null) return;
    const target = event.target as Element | null;
    if (target?.closest('button') != null) return;
    cancelSnap();
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startFocus: focusRef.current,
      moved: false,
    };
    const onMove = (native: PointerEvent): void => {
      const current = panRef.current;
      if (current === null || native.pointerId !== current.pointerId) return;
      const dxPx = native.clientX - current.startX;
      const dyPx = native.clientY - current.startY;
      if (!current.moved) {
        if (Math.hypot(dxPx, dyPx) < PAN_THRESHOLD_PX) return;
        current.moved = true;
        setPanning(true);
      }
      const layoutWidth = stageRef.current?.clientWidth ?? FLAT_STAGE_WIDTH;
      const designPerPx = FLAT_STAGE_WIDTH / Math.max(1, layoutWidth);
      applyFocus(panFocus(current.startFocus, dxPx * designPerPx, dyPx * designPerPx));
    };
    const onUp = (native: PointerEvent): void => finishPan(native, false);
    const onCancel = (native: PointerEvent): void => finishPan(native, true);
    const onBlur = (): void => finishPan(null, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('blur', onBlur);
    cleanupPanRef.current = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('blur', onBlur);
    };
  };

  const handleAvatarClick = (event: ReactMouseEvent<HTMLButtonElement>, artist: FollowedArtist): void => {
    if (suppressClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
      suppressClickRef.current = false;
      return;
    }
    openArtist(artist);
  };

  const renderAvatar = (artist: FollowedArtist, projection: FlatProjection, isActive: boolean): ReactNode => {
    const diameter = projection.diameter * scale;
    const style: CSSProperties = {
      left: projection.x * scale - diameter / 2,
      top: projection.y * scale - diameter / 2,
      width: diameter,
      height: diameter,
      fontSize: diameter * 0.36,
      opacity: projection.opacity,
    };
    return (
      <button
        key={artist.id}
        type="button"
        draggable={false}
        className={`pi-orbit__avatar${isActive ? ' pi-orbit__avatar--center' : ''}`}
        style={style}
        data-orbit-artist={artist.id}
        data-orbit-active={isActive ? 'true' : undefined}
        data-orbit-center={isActive ? 'true' : undefined}
        data-orbit-visible="true"
        data-orbit-distance={projection.distance.toFixed(1)}
        data-orbit-label-above={projection.y > FLAT_CENTER_Y + 48 ? 'true' : undefined}
        aria-label={isActive ? `${artist.name}，当前对准中心，点击进入歌手页` : `${artist.name}，点击进入歌手页`}
        title={artist.name}
        onClick={(event) => handleAvatarClick(event, artist)}
        onDragStart={(event) => event.preventDefault()}
      >
        <span className="pi-orbit__portrait">
          <OrbitPortrait artist={artist} />
        </span>
        {isActive ? null : (
          <span className="pi-orbit__name-tag" aria-hidden="true">
            {artist.name}
          </span>
        )}
      </button>
    );
  };

  if (!open) return null;

  // 远的先画、近的后画：离视角中心最近的那位始终压在最上层。
  const visible = projections.filter((projection) => projection.visible).sort((a, b) => b.distance - a.distance);

  return (
    <div
      className="pi-orbit-overlay"
      data-artist-orbit-overlay="true"
      data-orbit-dragging={panning ? 'true' : undefined}
      onClick={(event) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.target === event.currentTarget) closeOrbit();
      }}
    >
      <section
        className={`pi-orbit${state === 'ready' ? '' : ' pi-orbit--state'}`}
        role="dialog"
        aria-modal="true"
        aria-label="关注歌手"
        data-artist-orbit-state={state}
        data-artist-orbit-count={state === 'ready' ? artists.length : undefined}
        data-artist-orbit-center={state === 'ready' ? activeArtist?.id : undefined}
        onPointerDown={state === 'ready' ? beginPan : undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="pi-orbit__close"
          data-artist-orbit-close="true"
          aria-label="关闭关注歌手"
          title="关闭"
          onClick={closeOrbit}
        >
          <Icon name="close" size={16} />
        </button>
        {state === 'ready' && activeArtist !== undefined ? (
          <>
            <header className="pi-orbit__head">
              <p className="pi-orbit__eyebrow">关注歌手 · {artists.length} 位</p>
              <h2 className="pi-orbit__title" data-artist-orbit-center-name="true">
                {activeArtist.name}
              </h2>
            </header>
            <div
              className="pi-orbit__stage"
              ref={stageRef}
              style={{ aspectRatio: `${FLAT_STAGE_WIDTH} / ${FLAT_STAGE_HEIGHT}` }}
              role="group"
              aria-label="平面上的关注歌手头像：拖拽空白处移动视角，点击头像进入歌手页"
              data-orbit-stage="true"
              data-orbit-active={activeArtist.id}
              data-orbit-visible={visible.length}
              data-orbit-panning={panning ? 'true' : undefined}
            >
              {visible.map((projection) => {
                const artist = artists[projection.index];
                if (artist === undefined) return null;
                return renderAvatar(artist, projection, projection.index === activeIndex);
              })}
            </div>
            <footer className="pi-orbit__foot">
              <p className="pi-orbit__hint" data-orbit-hint="true">
                拖动空白处移动视角 · 点击头像进入歌手页
              </p>
            </footer>
          </>
        ) : (
          <ArtistOrbitState
            state={state === 'ready' ? 'loading' : state}
            errorText={state === 'error' ? errorMessage(artistsQuery.error) : undefined}
            onLogin={() => {
              closeOrbit();
              openLogin();
            }}
            onRetry={() => void artistsQuery.refetch()}
            onClose={closeOrbit}
          />
        )}
      </section>
    </div>
  );
}