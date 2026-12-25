import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { getBridge } from './bridge';
import { queryClient } from './lib/query-client';
import { applyCachedTheme } from './lib/theme-cache';
import { applyCachedAccent } from './lib/accent';
import './styles/tokens.css';
import './styles/global.css';
// 「降低性能开销」模式（`[data-perf='low']`）：关装饰层 / 毛玻璃 / 多余合成层。
import './styles/low-power.css';
import './styles/search-overlay.css';
import './styles/liked-wall.css';
import './styles/lyric-stage.css';
import './styles/song-cards.css';
// 第十三轮第 7 条（用户 m04663）：队列拼贴（`components/SongCollage.tsx`）。
// 组件里也 import 了同一份，这里再引一次是照本仓既有约定（样式统一在 main.tsx 集中引入）。
import './styles/song-collage.css';
// 用户 m08768 第 8 条：设置页改成参考图那样的「带外框的整页 + 分类 tab」。
import './styles/settings-frame.css';
import './styles/settings-about.css';
// 用户 m08768 第 5 条：播放页的情绪背景（App 的播放页里由 `<StageMood>` 挂上）。
import './styles/immersive-background.css';
// 主人本轮：播放页的「雨窗」效果（`components/RainWindow.tsx`，开关在设置 → 界面 → 播放页背景）。
import './styles/rain-window.css';
// 用户 m08768 第 4 条：歌词舞台的另外五套主题（云阶/倾诉/时计 与 浮名/心象）。
import './styles/lyric-themes.css';
import './styles/lyric-moods.css';
// 复刻 folia 的 `monet`（莫奈）：左列标题 + 歌词轨道、右列肖像、左下音频条的样式。
import './styles/lyric-monet.css';
// 复刻 folia 的 `tempera`（凝彩）：Pixi 色块构图 PV 的舞台承载样式。
import './styles/lyric-tempera.css';
// 复刻 folia 的 `sonnet`（商籁）：Pixi 日式 MG 分镜 PV 的舞台承载样式。
import './styles/lyric-sonnet.css';
// 用户第八轮第 1/6/7 条：无操作自动隐藏、设置框浮层、歌曲卡片列表浮层、悬浮球塌缩。
// 必须放在最后：它要盖过 global.css 里名片/进度条/悬浮球/歌单详情的既有取值。
import './styles/overlays.css';
// 用户第十五轮第 2 条：歌单改用歌曲卡片那种卡片展示（悬浮球的歌单面板 + 歌单卡的观感）。
// overlays.css 里没有任何 `.pi-plcard*` / `.pi-plgrid` 规则，所以排在它之后不冲突；
// 放末尾是为了稳拿「同特异性靠后者」的覆盖权（`.pi-plcard*` 的旧值在 global.css 里）。
import './styles/playlist-cards.css';
// 歌单卡片 → 歌单详情的共享封面转场（原生 View Transition 伪元素与目标封面命名）。
import './styles/playlist-cover-transition.css';
// 用户第十七轮第 ②③⑤ 条：平凡风格的竖排歌曲列表。
// （先锋那套「全屏歌单封面卡片」原来另有一个 `playlist-coverflow.css`；第十八轮第 ③ 条把它并进
//  搜索那套 `SongCards` 之后，那个文件删了，外壳样式收口到 `playlist-cards.css` 的 `.pi-pllist*`。）
// 排在所有既有样式之后：新组件没有历史取值要盖，放末尾只为拿「同特异性靠后者」的稳定顺序。
import './styles/song-list.css';
// Apple Music 式歌手主页（`pages/ArtistPage.tsx`）：排在歌曲行样式之后，复用并微调其行布局。
import './styles/artist-page.css';
// 歌手页顶部的「最新发行 / 已收藏歌曲」轮播：排在歌手页之后，复用其标题与卡片文字样式。
import './styles/artist-carousel.css';
// 功能菜单「关注歌手」打开的圆形头像星系。
import './styles/artist-orbit.css';
// 歌手页收藏轮播进入的完整「已收藏歌曲」二级页。
import './styles/liked-songs.css';
// 专辑页的暖棕玻璃材质：与快捷面板、歌手页共用令牌，仅作用于 --album 外壳。
import './styles/album-page.css';
// M5「下载与本地库」：`我的下载` 页的下载队列 + 本地库只读清单（`.pi-dl*` / `.pi-lib*`）。
// 同样排在末尾：新 class 前缀没有历史取值要覆盖，放这里只为顺序稳定。
import './styles/download-list.css';
// 用户 m02898 第 3 条：「收藏到歌单」的选歌单浮窗（`components/PlaylistPickerOverlay.tsx`）。
// 同样是新 class 前缀（`.pi-picker*`），没有历史取值要覆盖；放末尾只为顺序稳定。
import './styles/playlist-picker.css';
// 先锋档的第二套皮「莱茵风」（`components/RhineLayer.tsx` + `src/rhine/*`）：
// 波浪流动式 CD 盒阵列的外壳与三层浮层（列名牌 / 右侧详情栏 / 完整曲目单）。
// 放在最后：它自带 `.pi-rhine*` 前缀（没有历史取值要盖），排末尾只为顺序稳定。
import './styles/rhine.css';
// 主人本轮：下滑打开的功能菜单（）——
// 一块磨砂面板 + 可拖动的功能卡片 + 右上角增删功能的小面板。
import './styles/feature-menu.css';
// 桌面透明（2026-11-11）：只在「桌面封面 + 桌面透明」同时成立时把页面背景让开。
// 排在这里（最后）是为了它在「谁把底盖住了」这件事上不被前面的规则抢先生效。
import './styles/desktop-transparent.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('找不到 #root 挂载点：index.html 被改坏了？');
}

/*
 * 诊断（临时）：生产构建里那条 `Uncaught TypeError: e is not a function` 会被主进程转发成
 * 一行没有文件名/行号的 message，无从定位。这里把 `error.stack` 拼进 message，转发到
 * `pi-launch.log` 就能看到压缩后的调用栈位置（配合 build 的 sourcemap 可还原）。
 * 排查完删掉。
 */
window.addEventListener('error', (event) => {
  const stack = event.error instanceof Error ? event.error.stack : '';
  console.error(`[pi/renderer:error] ${event.message}${stack ? `\n${stack}` : ''}`);
});
window.addEventListener('unhandledrejection', (event) => {
  const reason: unknown = event.reason;
  const stack = reason instanceof Error ? reason.stack : String(reason);
  console.error(`[pi/renderer:error] unhandledrejection: ${stack}`);
});

/**
 * 没有 preload 桥就**什么都做不了**，所以不要假装没事继续渲染空壳。
 *
 * 之前 main 进程把 preload 路径写错时，界面照样画得出来、只是数据全空，
 * 看起来像「后端没数据」而不是「桥断了」——所以这里直接摊开说清楚。
 */
if (!getBridge()) {
  createRoot(container).render(
    <div className="pi-fatal">
      <h1>预加载桥不可用</h1>
      <p>
        preload 脚本没有加载成功，渲染进程拿不到任何数据通道。 请检查{' '}
        <code>apps/desktop/out/preload.cjs</code> 是否存在（重新构建一次通常就好了）。
      </p>
    </div>,
  );
} else {
  // 首帧先把上次已知的明暗铺上，别让深色用户先看到一帧白（开场动画会放大这一下）。
  applyCachedTheme();
  // 主色也要首帧就位：π 的渐变色读 `--pi-primary`，晚一拍就会“最后变色”。
  applyCachedAccent();
  createRoot(container).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}
