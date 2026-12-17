import { useCallback, useRef, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { HomeBar } from '../pages/HomePage';
import { canViewTransition } from '../lib/view-transition';
import { usePlayer } from '../state/player';
import { useUi } from '../state/ui';

/**
 * 真正换到播放页（用户第二十五轮第 2 条）。
 *
 * 为什么非 View Transition 不可：逐帧证明过副本已经**在换页前 48ms** 挂好、全程 `opacity: 1`，
 * 可换页那一瞬仍然有两帧整屏只剩底色（均值 89 → 35 35 → 83）—— 变的是 Chromium 自己
 * 在拆掉旧页、建立新页合成层之间的那点空档，靠「多盖一层 DOM」是盖不住的。
 * View Transition 把旧画面先**截成一张纹理**，新页面画好之后再让那张纹理单向淡出，
 * 于是换页这一帧不再是「什么都没有」，而是两次绘制结果之间的混合。
 *
 * ⚠️ 它有一条反过来的规矩（2026-11-11，见 `lib/view-transition.ts`）：过渡期间**真实 DOM
 * 里不许有东西继续变**，否则那些「正在淡出」的层会被烘进快照，等快照撤掉时一帧之内全没 ——
 * 就是主人这一轮说的「闪一下背景」。所以下面两条路分开走：
 *   - **整页那一路**（平凡档的歌单页 / 我的喜欢）：换页本身没有可淡出的旧层，
 *     由浏览器这一张快照负责淡出 ⇒ 开 View Transition，并且**不再挂旧页副本**
 *     （副本会被烘进「新画面」，转场结束时整页旧内容一帧消失）。
 *   - **浮层那一路**：页面根本没换（`nav` 一直是 `home`），浮层自己 300ms 交叉淡出就是
 *     这次过渡本身 ⇒ **不开** View Transition。开了等于给「还满着玻璃的浮层」拍张照片，
 *     淡出 300ms 之后那张照片还留着（420ms），最后连玻璃一起在一帧里撤掉。
 */
function switchHome(navigate: (id: 'home') => void): void {
  /* 有 View Transition：发车写在 store 的 `navigate` 里（所有「回播放页」的入口统一走那一条）。 */
  if (canViewTransition()) {
    navigate('home');
    return;
  }
  /*
   * 没有 View Transition 的旧环境：退回「旧页副本 + 三帧预挂」那条老路。
   * 副本由 `App.tsx` 按**同一个判断**挂上（`canViewTransition()`），所以这两处必须一致。
   * 三帧的来历见用户第二十五轮第 2 条：副本是重新挂载的，图片要两帧才上屏，
   * 所以真正的换页要等它画好。
   */
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => navigate('home'));
    });
  });
}

/**
 * 歌单 / 拼贴页底部的进度条部件（第十八轮第 5、8、10 条，用户 m01482）。
 *
 * 前因：第十六轮第 4 条(d) 给「我的喜欢」的拼贴墙挂过一条 `persistent`（常驻档）底栏，
 * 当时的要求是「拼贴页的键要一直看得见」。第十八轮第 5 条把这条规则**收回去**了 ——
 * 用户贴的图 3 就是那个「键全露」的截图，说它「正常应该与歌曲播放页的表现一致，
 * 即常态只显示进度条，鼠标悬停才放大显示其他功能」。所以这里挂的是**同一个** `HomeBar`
 * （不带常驻档），开合完全交给 `global.css` 的 `:hover`，和播放页逐像素一致。
 *
 * 第 8 条：点这条药丸 = 回到歌曲播放页。浮层（歌单 / 歌手 / 专辑 / 当前播放）也算
 * 「歌单页」，所以顺手把它们收掉，否则人回到播放页了上面还盖着一层玻璃。
 *
 * 第 10 条：平凡风格下它也在（两个风格共用这一个挂载组件，挂载点是 `MinePage`
 * 的「我的喜欢」页与 `SongListOverlay`）。
 *
 * 点判定：只有「原地按一下」（位移 < 6px、按下不到 400ms）才算点击。拖进度条 / 拖音量 /
 * 长按都留给控件自己，不然拖一次进度就被拽回播放页。控件（button / input）上起的点击也不抢。
 */
interface BottomBarProps {
  /** 歌曲浮层专用：底栏挂在淡出层外、层级压在浮层之上，退场时只留这一条。 */
  overlay?: boolean;
  /** 浮层正在退场：药丸保持展开档但不再接点击。 */
  closing?: boolean;
}

export function BottomBar({ overlay = false, closing = false }: BottomBarProps): ReactNode {
  const song = usePlayer((s) => s.currentSong);
  const navigate = useUi((s) => s.navigate);
  const closePlaylist = useUi((s) => s.closePlaylist);
  const closeSongs = useUi((s) => s.closeSongs);
  const arriveHome = useUi((s) => s.arriveHome);
  /*
   * 第二十三轮第 2 条：这一下是不是「浮层退场」那一档。
   * 浮层（`.pi-listoverlay`）自己会带着 `data-closing` 淡出，播放页在它底下一直挂着 ⇒
   * 那一路不铺薄幕（铺了就是把正在交接的两边一起糊住）。平凡档的歌单页是**整页**换掉的，
   * 没有能淡出的旧层，所以还是要薄幕。
   */
  const overlayOpen = useUi((s) => s.openedSongs !== null || s.openedPlaylist !== null);
  const press = useRef<{ x: number; y: number; at: number } | null>(null);

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    press.current = { x: event.clientX, y: event.clientY, at: event.timeStamp };
  }, []);

  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      const start = press.current;
      press.current = null;
      if (start === null) return;
      const target = event.target;
      /*
       * **只有两个控件不抢这一下**（用户第五轮第 15 条）。
       *
       * 用户原话：「在歌单选择页或者歌曲选择页点击底部进度条的暂停键，不会回到歌曲播放页，
       * 点击其他地方会回到」——所以暂停/播放、上一首/下一首这些**按键**也要回播放页。
       * 这条底栏只挂在「我的喜欢」页与歌曲浮层上（`MinePage` / `SongListOverlay`），
       * 播放页用的是另一条 `HomeBar`，所以这里让按键回播放页不会把「点播放键变成跳页」带过去。
       *
       * 仍然让开的是**拖拽类控件**：
       *   - `input[type=range]`（进度条）：拖进度条 / 原地按一下设位置，都不该被拽回播放页；
       *   - `[data-home-track]`（用户本轮第 1 条）：指针交互整条搬到了轨道那一层，`<input>`
       *     现在是 `pointer-events: none` 的纯键盘通道 ⇒ 命中的目标从 `input` 变成了轨道。
       *     不认这一层的话，在拼贴页点一下进度条就会连人带页一起被送回播放页
       *     （「原地按一下 = 回播放页」那条判定会吃下这一下）；
       *   - `[data-home-volrange]`：音量条是自接指针的 div（`components/VolumeSlider.tsx`），
       *     同上。
       * 原来的判定是 `button, input, select, a, …` 一把全让，于是暂停键永远回不去。
       */
      if (
        target instanceof HTMLElement &&
        target.closest('input, [data-home-track], [data-home-volrange], [role="slider"]') !== null
      ) {
        return;
      }
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6) return;
      if (event.timeStamp - start.at > 400) return;
      /*
       * 用户第二十二轮第 4 条：「从歌单页点击进度条部件回到歌曲播放页的加个过渡动画，
       * 不只是指歌单选择页，还指歌单**歌曲展示页**」。
       * 前者是换页（`navigate('home')` 自己会记那一下），后者是**浮层**（`nav` 一直是 home），
       * 所以这里主动声明一次「我回播放页了」，让 `App.tsx` 那层过渡照常放。
       */
      arriveHome(overlayOpen ? 'overlay' : 'page');
      closePlaylist();
      closeSongs();
      /*
       * **两条路分开走**（2026-11-11，理由见 `switchHome` 上面那一大段）。
       *
       * 浮层那一路：页面根本没换（`nav` 一直是 `home`），浮层自己那 300ms 交叉淡出就是
       * 这次过渡本身 ⇒ 只 `navigate('home')` 收个尾，**不开 View Transition**。
       * 原来这里也发了一张快照：它的「新画面」里浮层还满着玻璃，浮层 300ms 淡完了
       * 那张快照还要再挂到 420ms，最后一帧连玻璃一起撤掉 —— 主人看到的「闪一下背景」就是它。
       *
       * 整页那一路：由浏览器那张「旧页面纹理」单向淡出负责（用户第二十五轮第 2 条：
       * 光靠 DOM 副本盖不住 Chromium 拆建合成层的那两帧空档）。**不再推迟三帧** ——
       * 那三帧是给「旧页副本」预挂并画好用的，而副本在有 View Transition 时根本不挂
       * （`App.tsx` 用同一个判断），推迟只会让点下去到下笔之间多出 ~50ms 的空白，
       * 还让 `data-arrive` 的窗口和真动画对不齐。
       */
      if (overlayOpen) {
        navigate('home');
      } else {
        switchHome(navigate);
      }
    },
    [arriveHome, closePlaylist, closeSongs, navigate, overlayOpen],
  );

  if (song === null) return null;

  return (
    <div
      className={overlay ? 'pi-collage-bar pi-collage-bar--overlay' : 'pi-collage-bar'}
      data-collage-bar="true"
      data-closing={closing ? 'true' : undefined}
      onPointerDown={onPointerDown}
      onClick={onClick}
    >
      <HomeBar song={song} />
    </div>
  );
}
