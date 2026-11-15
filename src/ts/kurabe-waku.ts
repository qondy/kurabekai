// くらべ会のワクワク要素: 比べ会を開いた数・決着をつけた数・比べたものの数で、ランク（称号）が上がる。
// 保存データは増やさず、記録（tastings）から計算する。
import { Tasting } from './tastings';
import { RankDef, RankState, rankOf } from './wakuwaku';

export const RANKS: RankDef[] = [
  { name: '比べ見習い', min: 0 },
  { name: '舌ならし', min: 50 },
  { name: '味きき人', min: 150 },
  { name: '目利き', min: 350 },
  { name: '比べの達人', min: 700 },
  { name: '一番の神様', min: 1200 },
];

export const XP_HINT = '比べ会を開く +10 / 決着をつける +20 / 比べたもの1つ +1';

/** 経験値 = 比べ会×10 ＋ 決着×20 ＋ 比べたものの数 */
export function computeRank(list: Tasting[]): RankState {
  let xp = 0;
  list.forEach((t) => {
    xp += 10 + t.entries.length;
    if (t.status === 'done') xp += 20;
  });
  return rankOf(xp, RANKS);
}
