import { useEffect, useState, type ReactNode } from 'react';
import type { FollowedArtist } from '@pi/shared';

/** 圆形头像：网易云图片加载失败或没给图时，退回歌手名字首字。 */
export function OrbitPortrait({ artist }: { artist: FollowedArtist }): ReactNode {
  const [failed, setFailed] = useState(false);
  const url = artist.avatarUrl;
  useEffect(() => setFailed(false), [url]);
  if (url === undefined || failed) {
    const initial = Array.from(artist.name.trim())[0] ?? '歌';
    return (
      <span className="pi-orbit__initial" aria-hidden="true">
        {initial}
      </span>
    );
  }
  return <img src={url} alt="" draggable={false} onError={() => setFailed(true)} />;
}