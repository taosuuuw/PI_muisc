import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { ArtistAlbum, Song } from '@pi/shared';
import { Icon } from './Icons';
import { artistNames, formatDuration } from '../lib/format';
import { coverAt } from '../lib/cover';
import { latestReleaseMeta } from '../lib/artist-profile';
import {
  ARTIST_CAROUSEL_DURATION_MS,
  ARTIST_CAROUSEL_INTERVAL_MS,
  CAROUSEL_DRAG_START_PX,
  carouselPositionOf,
  clampCarouselDrag,
  resolveCarouselSwipe,
  settleCarouselPosition,
  wrapCarouselIndex,
} from '../lib/artist-carousel';

/** 已收藏页最多展示的歌曲数；查询只需要拿这么多，首屏更轻。 */
export const ARTIST_CAROUSEL_LIKED_LIMIT = 4;
const SLIDE_COUNT = 2;
const LATEST_SLIDE = 0;
const LIKED_SLIDE = 1;

export interface ArtistLikedPreview {
  loggedIn: boolean;
  isPending: boolean;
  isError: boolean;
  songs: readonly Song[];
  total?: number | undefined;
  hasMore: boolean;
}

export interface ArtistCarouselProps {
  latest: ArtistAlbum | undefined;
  latestPending: boolean;
  latestError: boolean;
  onOpenLatest: (album: ArtistAlbum) => void;
  liked: ArtistLikedPreview;
  onPlayLiked: (songs: readonly Song[], index: number) => void;
  onOpenLiked: () => void;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastT: number;
  velocity: number;
  width: number;
  from: number;
  active: boolean;
}

const LATEST_EMPTY_PENDING = '正在读取最新发行…';
const LATEST_EMPTY_ERROR = '暂时读不到发行信息。';
const LATEST_EMPTY = '暂无可展示的最新发行。';

/**
 * 歌手页的聚光轮播：在最新发行与已收藏歌曲之间定时滑移。
 * 轨道结构为 [末页克隆, 真实页…, 首页克隆]，拖拽和按钮都先滑到相邻页，
 * 动画结束后若是克隆位，就无动画复位到内容相同的真实页，因此循环时方向不变。
 */
export function ArtistCarousel({
  latest,
  latestPending,
  latestError,
  onOpenLatest,
  liked,
  onPlayLiked,
  onOpenLiked,
}: ArtistCarouselProps) {
  const [index, setIndex] = useState(LATEST_SLIDE);
  const [position, setPosition] = useState(1);
  const [animate, setAnimate] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [moving, setMoving] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [keyFocused, setKeyFocused] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const indexRef = useRef(LATEST_SLIDE);
  const movingRef = useRef(false);
  const settleTimerRef = useRef<number | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = (): void => setReduceMotion(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    },
    [],
  );

  const completeMove = useCallback((target: number) => {
    settleTimerRef.current = null;
    movingRef.current = false;
    setMoving(false);
    setAnimate(false);
    setPosition(settleCarouselPosition(target, SLIDE_COUNT));
  }, []);

  const moveTo = useCallback(
    (target: number, nextIndex: number): void => {
      if (movingRef.current) return;
      movingRef.current = true;
      setMoving(true);
      setAnimate(true);
      setPosition(target);
      indexRef.current = nextIndex;
      setIndex(nextIndex);
      settleTimerRef.current = window.setTimeout(
        () => completeMove(target),
        ARTIST_CAROUSEL_DURATION_MS + 40,
      );
    },
    [completeMove],
  );

  const step = useCallback(
    (direction: -1 | 1): void => {
      if (movingRef.current) return;
      const from = carouselPositionOf(indexRef.current, SLIDE_COUNT);
      const next = wrapCarouselIndex(indexRef.current + direction, SLIDE_COUNT);
      moveTo(from + direction, next);
    },
    [moveTo],
  );

  const goTo = (targetIndex: number): void => {
    if (movingRef.current || targetIndex === indexRef.current) return;
    const from = carouselPositionOf(indexRef.current, SLIDE_COUNT);
    const direction = targetIndex > indexRef.current ? 1 : -1;
    moveTo(from + direction, targetIndex);
  };

  const paused = hovered || keyFocused || dragging || moving || reduceMotion;
  useEffect(() => {
    if (paused) return undefined;
    const timer = window.setTimeout(() => step(1), ARTIST_CAROUSEL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [paused, index, step]);

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const session = dragRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!session.active) return;
    const viewport = event.currentTarget;
    if (viewport.hasPointerCapture(event.pointerId))
      viewport.releasePointerCapture(event.pointerId);
    const deltaPx = clampCarouselDrag(event.clientX - session.startX, session.width);
    const idleMs = event.timeStamp - session.lastT;
    const velocity = cancelled || idleMs > 80 ? 0 : session.velocity;
    const direction = cancelled
      ? 0
      : resolveCarouselSwipe(deltaPx, velocity, session.width, SLIDE_COUNT);
    // 这一次 pointerup 之后的 click 属于拖拽收尾，不让它触发专辑或歌曲按钮。
    suppressClickRef.current = true;
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    setDragging(false);
    const next = wrapCarouselIndex(session.from - 1 + direction, SLIDE_COUNT);
    moveTo(session.from + direction, next);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (movingRef.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const width = viewportRef.current?.clientWidth ?? 0;
    if (width <= 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastT: event.timeStamp,
      velocity: 0,
      width,
      from: carouselPositionOf(indexRef.current, SLIDE_COUNT),
      active: false,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const session = dragRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (!session.active) {
      if (Math.abs(dx) < CAROUSEL_DRAG_START_PX) return;
      // 竖向意图交还给列表滚动；只有明确的横向拖动才接管指针。
      if (Math.abs(dy) > Math.abs(dx)) {
        dragRef.current = null;
        return;
      }
      session.active = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
      setAnimate(false);
    }
    event.preventDefault();
    const dt = event.timeStamp - session.lastT;
    if (dt > 0) {
      const instantVelocity = (event.clientX - session.lastX) / dt;
      session.velocity = session.velocity * 0.65 + instantVelocity * 0.35;
    }
    session.lastX = event.clientX;
    session.lastT = event.timeStamp;
    const deltaPx = clampCarouselDrag(dx, session.width);
    setPosition(session.from - deltaPx / session.width);
  };

  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  const likedSongs = liked.songs.slice(0, ARTIST_CAROUSEL_LIKED_LIMIT);
  const latestPage = (
    <div className="pi-artist__carousel-page">
      <p className="pi-artist__eyebrow">最新发行</p>
      {latest !== undefined ? (
        <button
          type="button"
          className="pi-artist__latest-card"
          data-latest-album-card={latest.id}
          aria-label={`查看最新发行专辑：${latest.name}`}
          onClick={() => onOpenLatest(latest)}
        >
          <span className="pi-artist__latest-art">
            {coverAt(latest.coverUrl, 400) === undefined ? (
              <Icon name="album" size={30} />
            ) : (
              <img src={coverAt(latest.coverUrl, 400)} alt="" draggable={false} />
            )}
          </span>
          <span className="pi-artist__latest-copy">
            <span className="pi-artist__latest-kind">专辑</span>
            <strong className="pi-artist__latest-name">{latest.name}</strong>
            <span className="pi-artist__latest-meta">{latestReleaseMeta(latest)}</span>
            {latest.company !== undefined && latest.company !== '' ? (
              <span className="pi-artist__latest-company">{latest.company}</span>
            ) : null}
          </span>
        </button>
      ) : (
        <div className="pi-artist__latest-empty">
          {latestPending ? LATEST_EMPTY_PENDING : latestError ? LATEST_EMPTY_ERROR : LATEST_EMPTY}
        </div>
      )}
    </div>
  );

  const likedPage = (
    <div className="pi-artist__carousel-page">
      <div className="pi-artist__liked-head">
        <p className="pi-artist__eyebrow">已收藏歌曲</p>
        {likedSongs.length > 0 && liked.hasMore ? (
          <button
            type="button"
            className="pi-artist__liked-more"
            aria-label="查看全部已收藏歌曲"
            onClick={onOpenLiked}
          >
            {liked.total !== undefined && liked.total > likedSongs.length
              ? `查看全部 ${liked.total.toLocaleString('zh-CN')} 首`
              : '查看全部'}
            <Icon name="chevronRight" size={14} />
          </button>
        ) : null}
      </div>
      {likedSongs.length > 0 ? (
        <ul className="pi-artist__liked-list" aria-label="已收藏歌曲">
          {likedSongs.map((song, order) => {
            const cover = coverAt(song.album?.coverUrl, 160);
            return (
              <li key={song.id}>
                <button
                  type="button"
                  className="pi-artist__liked-item"
                  aria-label={`播放已收藏歌曲：${song.name} - ${artistNames(song)}`}
                  onClick={() => onPlayLiked(likedSongs, order)}
                >
                  <span className="pi-artist__liked-art" aria-hidden="true">
                    {cover === undefined ? (
                      <Icon name="heart" size={19} />
                    ) : (
                      <img src={cover} alt="" draggable={false} />
                    )}
                  </span>
                  <span className="pi-artist__liked-copy">
                    <strong className="pi-artist__liked-name">{song.name}</strong>
                    <span className="pi-artist__liked-artists">{artistNames(song)}</span>
                  </span>
                  {song.durationMs !== undefined && song.durationMs > 0 ? (
                    <span className="pi-artist__liked-time">{formatDuration(song.durationMs)}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div
          className="pi-artist__liked-empty"
          data-liked-state={
            liked.isError
              ? 'error'
              : liked.isPending
                ? 'pending'
                : !liked.loggedIn
                  ? 'guest'
                  : 'empty'
          }
        >
          <span className="pi-artist__liked-empty-icon" aria-hidden="true">
            <Icon name="heart" size={18} />
          </span>
          <span>
            {liked.isError
              ? '暂时读不到已收藏歌曲，稍后再试试。'
              : liked.isPending
                ? '正在读取已收藏歌曲…'
                : !liked.loggedIn
                  ? '登录后在这里查看你收藏的歌曲。'
                  : '还没有收藏歌曲，去给喜欢的歌点个爱心吧。'}
          </span>
        </div>
      )}
    </div>
  );

  const renderedSlides = [
    { key: 'clone-last', body: likedPage, clone: true, slide: LIKED_SLIDE },
    { key: 'latest', body: latestPage, clone: false, slide: LATEST_SLIDE },
    { key: 'liked', body: likedPage, clone: false, slide: LIKED_SLIDE },
    { key: 'clone-first', body: latestPage, clone: true, slide: LATEST_SLIDE },
  ];

  return (
    <section
      className="pi-artist__panel pi-artist__carousel"
      data-artist-section="latest"
      data-artist-carousel="true"
      data-carousel-index={index}
      data-key-focus={keyFocused ? 'true' : undefined}
      aria-label="最新发行与已收藏歌曲"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLElement && event.target.matches(':focus-visible'))
          setKeyFocused(true);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setKeyFocused(false);
      }}
      onDragStart={(event) => event.preventDefault()}
    >
      <div
        ref={viewportRef}
        className="pi-artist__carousel-viewport"
        data-dragging={dragging ? 'true' : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => finishDrag(event, false)}
        onPointerCancel={(event) => finishDrag(event, true)}
        onClickCapture={onClickCapture}
      >
        <div
          className="pi-artist__carousel-track"
          data-animating={animate ? 'true' : undefined}
          style={{ transform: `translate3d(${-position * 100}%, 0, 0)` }}
        >
          {renderedSlides.map(({ key, body, clone, slide }) => {
            const active = !clone && slide === index;
            return (
              <div
                key={key}
                className="pi-artist__carousel-slide"
                role={clone ? undefined : 'group'}
                aria-roledescription={clone ? undefined : '幻灯片'}
                aria-label={
                  clone
                    ? undefined
                    : `${slide === LATEST_SLIDE ? '最新发行' : '已收藏歌曲'}，第 ${slide + 1} 项，共 2 项`
                }
                aria-hidden={active ? undefined : true}
                inert={!active}
              >
                {body}
              </div>
            );
          })}
        </div>
      </div>
      <button
        type="button"
        className="pi-artist__carousel-control pi-artist__carousel-control--previous"
        aria-label="上一项"
        onClick={() => step(-1)}
      >
        <Icon name="chevronLeft" size={18} />
      </button>
      <button
        type="button"
        className="pi-artist__carousel-control pi-artist__carousel-control--next"
        aria-label="下一项"
        onClick={() => step(1)}
      >
        <Icon name="chevronRight" size={18} />
      </button>
      <div className="pi-artist__carousel-dock">
        <div className="pi-artist__carousel-dots" role="group" aria-label="轮播位置">
          {['最新发行', '已收藏歌曲'].map((label, dot) => (
            <button
              key={label}
              type="button"
              className="pi-artist__carousel-dot"
              data-active={dot === index ? 'true' : undefined}
              aria-label={`查看${label}`}
              aria-current={dot === index ? 'true' : undefined}
              onClick={() => goTo(dot)}
            >
              <span aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
