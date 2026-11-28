import {
  collection, onSnapshot, doc, addDoc, updateDoc, getDocs, writeBatch,
  query, orderBy, limit, serverTimestamp, Timestamp,
} from 'firebase/firestore';
import { db } from './firebase';

// 「マイ一番」: 自分で決めたジャンルごとに、今の一番（チャンピオン）に新しく買った物が挑戦して、
// 判断基準ごとに比べて勝てば新しい一番になる。データは users/{uid} 配下（本人だけが読み書きできる）

export type Side = 'champion' | 'challenger' | 'draw';
export type Winner = 'champion' | 'challenger';

export interface Champion {
  name: string;
  /** 連勝数（防衛した回数。新チャンピオンは1から） */
  streak: number;
  since: Timestamp | null;
}

export interface ChampGenre {
  id: string;
  name: string;
  criteria: string[];
  champion: Champion | null;
}

export interface MatchCriterion {
  label: string;
  winner: Side;
}

export interface Match {
  id: string;
  challenger: string;
  championName: string;
  criteria: MatchCriterion[];
  winner: Winner;
  note: string;
  createdAt: Timestamp | null;
}

export type NewMatch = Pick<Match, 'challenger' | 'criteria' | 'winner' | 'note'>;

export const MAX_GENRES = 30;
export const MAX_GENRE_NAME = 20;
export const MAX_CRITERIA = 10;
export const MAX_CRITERION = 12;
export const MAX_ITEM_NAME = 40;
export const MAX_NOTE = 200;
const HISTORY_LIMIT = 30;

const clean = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const safeSide = (v: unknown): Side => (v === 'champion' || v === 'challenger' ? v : 'draw');

const genresCol = (uid: string) => collection(db, 'users', uid, 'champGenres');
const matchesCol = (uid: string, genreId: string) => collection(db, 'users', uid, 'champGenres', genreId, 'matches');

function parseChampion(raw: unknown): Champion | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const name = clean(data.name, MAX_ITEM_NAME);
  if (!name) return null;
  const streak = typeof data.streak === 'number' && data.streak >= 1 ? Math.floor(data.streak) : 1;
  return { name, streak, since: (data.since as Timestamp | undefined) ?? null };
}

export function subscribeChampGenres(uid: string, callback: (genres: ChampGenre[]) => void): () => void {
  const q = query(genresCol(uid), orderBy('createdAt', 'asc'));
  return onSnapshot(q, (snapshot) => {
    const genres: ChampGenre[] = [];
    snapshot.docs.forEach((d) => {
      const data = d.data();
      const name = clean(data.name, MAX_GENRE_NAME);
      if (!name) return;
      const criteria = Array.isArray(data.criteria)
        ? data.criteria.map((c) => clean(c, MAX_CRITERION)).filter(Boolean).slice(0, MAX_CRITERIA)
        : [];
      genres.push({ id: d.id, name, criteria, champion: parseChampion(data.champion) });
    });
    callback(genres);
  });
}

export function subscribeMatches(uid: string, genreId: string, callback: (matches: Match[]) => void): () => void {
  const q = query(matchesCol(uid, genreId), orderBy('createdAt', 'desc'), limit(HISTORY_LIMIT));
  return onSnapshot(q, (snapshot) => {
    const matches: Match[] = [];
    snapshot.docs.forEach((d) => {
      const data = d.data();
      const challenger = clean(data.challenger, MAX_ITEM_NAME);
      if (!challenger) return;
      const criteria: MatchCriterion[] = Array.isArray(data.criteria)
        ? data.criteria
          .map((c: Record<string, unknown>) => ({ label: clean(c?.label, MAX_CRITERION), winner: safeSide(c?.winner) }))
          .filter((c: MatchCriterion) => c.label)
        : [];
      matches.push({
        id: d.id,
        challenger,
        championName: clean(data.championName, MAX_ITEM_NAME),
        criteria,
        winner: data.winner === 'challenger' ? 'challenger' : 'champion',
        note: clean(data.note, MAX_NOTE),
        createdAt: data.createdAt ?? null,
      });
    });
    callback(matches);
  });
}

/** 追加したジャンルのIDを返す */
export function addChampGenre(uid: string, name: string): Promise<string> {
  return addDoc(genresCol(uid), {
    name: clean(name, MAX_GENRE_NAME),
    criteria: [],
    champion: null,
    createdAt: serverTimestamp(),
  }).then((ref) => ref.id);
}

/** ジャンルと、そのジャンルの対戦履歴・好みノートをまとめて削除する */
export async function deleteChampGenre(uid: string, genreId: string): Promise<void> {
  const [matches, notes] = await Promise.all([
    getDocs(matchesCol(uid, genreId)),
    getDocs(collection(db, 'users', uid, 'champGenres', genreId, 'prefNotes')),
  ]);
  const refs = [...matches.docs, ...notes.docs].map((d) => d.ref);
  // バッチの上限（500件）に収まるよう分割して消し、最後にジャンル本体を消す
  for (let i = 0; i < refs.length; i += 400) {
    const batch = writeBatch(db);
    refs.slice(i, i + 400).forEach((ref) => batch.delete(ref));
    await batch.commit();
  }
  const last = writeBatch(db);
  last.delete(doc(db, 'users', uid, 'champGenres', genreId));
  await last.commit();
}

export function updateCriteria(uid: string, genreId: string, criteria: string[]): Promise<void> {
  const cleaned = criteria.map((c) => clean(c, MAX_CRITERION)).filter(Boolean).slice(0, MAX_CRITERIA);
  return updateDoc(doc(db, 'users', uid, 'champGenres', genreId), { criteria: cleaned });
}

/** 最初の一番を登録する。登録済みなら名前だけ直す（連勝数などはそのまま） */
export function setChampion(uid: string, genre: ChampGenre, name: string): Promise<void> {
  const cleaned = clean(name, MAX_ITEM_NAME);
  const champion = genre.champion
    ? { name: cleaned, streak: genre.champion.streak, since: genre.champion.since }
    : { name: cleaned, streak: 1, since: serverTimestamp() };
  return updateDoc(doc(db, 'users', uid, 'champGenres', genre.id), { champion });
}

/** 勝負の結果を履歴に残し、挑戦者が勝てば一番を入れ替える（防衛なら連勝数を増やす）。1回の書き込みで行う */
export async function recordMatch(uid: string, genre: ChampGenre, match: NewMatch): Promise<void> {
  if (!genre.champion) throw new Error('チャンピオンが未登録です');
  const batch = writeBatch(db);
  const matchRef = doc(matchesCol(uid, genre.id));
  batch.set(matchRef, {
    challenger: clean(match.challenger, MAX_ITEM_NAME),
    championName: genre.champion.name,
    criteria: match.criteria.map((c) => ({ label: clean(c.label, MAX_CRITERION), winner: safeSide(c.winner) })),
    winner: match.winner,
    note: clean(match.note, MAX_NOTE),
    createdAt: serverTimestamp(),
  });
  const genreRef = doc(db, 'users', uid, 'champGenres', genre.id);
  if (match.winner === 'challenger') {
    batch.update(genreRef, {
      champion: { name: clean(match.challenger, MAX_ITEM_NAME), streak: 1, since: serverTimestamp() },
    });
  } else {
    batch.update(genreRef, {
      champion: { name: genre.champion.name, streak: genre.champion.streak + 1, since: genre.champion.since },
    });
  }
  await batch.commit();
}

// ============================================================
// 一番調味からの引っ越し（一番調味の「引っ越し用データ」を読み込む）
// ジャンル・今の一番・対戦履歴は「マイ一番」へ、ジャンルごとの好みノートは
// くらべ会の好みノート（users/{uid}/prefNotes）へ「何について」にジャンル名を付けて入れる。
// ============================================================
interface ImportGenre {
  id: string;
  name: string;
  criteria: string[];
  champion: { name: string; streak: number; since: number | null } | null;
  createdAt: number;
  matches: { challenger: string; championName: string; criteria: MatchCriterion[]; winner: Winner; note: string; createdAt: number }[];
  prefNotes: { verdict: 'like' | 'dislike'; subject: string; text: string; createdAt: number }[];
}

const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const arrOf = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') as Record<string, unknown>[] : []);

export function parseIchibanExport(text: string): ImportGenre[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('引っ越し用データの形式が正しくありません');
  }
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (o.app !== 'ichiban-chomi' || !Array.isArray(o.genres)) throw new Error('一番調味の引っ越し用データではありません');
  const now = Date.now();
  return arrOf(o.genres).slice(0, MAX_GENRES).map((g) => {
    const ch = g.champion && typeof g.champion === 'object' ? g.champion as Record<string, unknown> : null;
    const champName = ch ? clean(ch.name, MAX_ITEM_NAME) : '';
    return {
      id: clean(g.id, 80),
      name: clean(g.name, MAX_GENRE_NAME),
      criteria: (Array.isArray(g.criteria) ? g.criteria : []).map((c) => clean(c, MAX_CRITERION)).filter(Boolean).slice(0, MAX_CRITERIA),
      champion: champName ? { name: champName, streak: Math.max(1, Math.floor(num(ch!.streak, 1))), since: typeof ch!.since === 'number' ? ch!.since : null } : null,
      createdAt: num(g.createdAt, now),
      matches: arrOf(g.matches).slice(0, 500).map((m) => ({
        challenger: clean(m.challenger, MAX_ITEM_NAME),
        championName: clean(m.championName, MAX_ITEM_NAME),
        criteria: arrOf(m.criteria).map((c) => ({ label: clean(c.label, MAX_CRITERION), winner: safeSide(c.winner) })).filter((c) => c.label),
        winner: (m.winner === 'challenger' ? 'challenger' : 'champion') as Winner,
        note: clean(m.note, MAX_NOTE),
        createdAt: num(m.createdAt, now),
      })).filter((m) => m.challenger),
      prefNotes: arrOf(g.prefNotes).slice(0, 300).map((n) => ({
        verdict: (n.verdict === 'dislike' ? 'dislike' : 'like') as 'like' | 'dislike',
        subject: clean(n.subject, 40),
        text: clean(n.text, 300),
        createdAt: num(n.createdAt, now),
      })).filter((n) => n.text),
    };
  }).filter((g) => g.id && g.name);
}

/** 取り込み。すでに取り込んだジャンル（importedFrom が同じ）は飛ばす */
export async function importIchiban(uid: string, data: ImportGenre[]): Promise<{ genres: number; matches: number; notes: number; skipped: number }> {
  const existing = await getDocs(genresCol(uid));
  const done = new Set(existing.docs.map((d) => d.data().importedFrom).filter((v): v is string => typeof v === 'string'));
  const targets = data.filter((g) => !done.has(`ichiban:${g.id}`));
  const ops: ((b: ReturnType<typeof writeBatch>) => void)[] = [];
  let matchCount = 0;
  let noteCount = 0;
  targets.forEach((g) => {
    const genreRef = doc(genresCol(uid));
    ops.push((b) => b.set(genreRef, {
      name: g.name,
      criteria: g.criteria,
      champion: g.champion ? { name: g.champion.name, streak: g.champion.streak, since: g.champion.since ? Timestamp.fromMillis(g.champion.since) : null } : null,
      importedFrom: `ichiban:${g.id}`,
      createdAt: Timestamp.fromMillis(g.createdAt),
    }));
    g.matches.forEach((m) => {
      matchCount += 1;
      ops.push((b) => b.set(doc(matchesCol(uid, genreRef.id)), { ...m, createdAt: Timestamp.fromMillis(m.createdAt) }));
    });
    g.prefNotes.forEach((n) => {
      noteCount += 1;
      const subject = `［${g.name}］${n.subject}`.slice(0, 40);
      ops.push((b) => b.set(doc(collection(db, 'users', uid, 'prefNotes')), { verdict: n.verdict, subject, text: n.text, createdAt: Timestamp.fromMillis(n.createdAt) }));
    });
  });
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    ops.slice(i, i + 400).forEach((op) => op(batch));
    await batch.commit();
  }
  return { genres: targets.length, matches: matchCount, notes: noteCount, skipped: data.length - targets.length };
}
