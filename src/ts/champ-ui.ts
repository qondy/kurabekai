import {
  ChampGenre, Match, Side, Winner,
  subscribeChampGenres, subscribeMatches, addChampGenre, deleteChampGenre,
  updateCriteria, setChampion, recordMatch,
  MAX_GENRES, MAX_GENRE_NAME, MAX_CRITERIA, MAX_CRITERION, MAX_ITEM_NAME, MAX_NOTE,
} from './champ';
import { track } from './analytics';
import { daysAgoOf, olderThan, renderSouieba, resetSouieba } from './souieba';

// 「マイ一番」の画面部分（index.html の #champ-view とセットで動く）

export interface ChampDeps {
  showToast: (message: string) => void;
  /** 削除の確認（ブラウザ標準のconfirmではなくカスタムダイアログ） */
  confirmDelete: (title: string, text: string, onConfirm: () => void) => void;
  /** 選択中のジャンルが変わったときに呼ぶ（未選択・ログアウトは null）。ジャンルごとの好みノート用 */
  onSelectGenre: (genre: { id: string; name: string } | null) => void;
}

export interface ChampApi {
  /** ログイン状態が変わったときに呼ぶ（null でログアウト） */
  setUser: (uid: string | null) => void;
}

const svg = (inner: string): string =>
  `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const CROWN = svg('<path d="M12 46 L16 20 L26 32 L32 14 L38 32 L48 20 L52 46 Z"/><line x1="12" y1="52" x2="52" y2="52"/>');
const PEN = svg('<path d="M40 12 L52 24 L24 52 H12 V40 Z"/><path d="M34 18 L46 30"/>');

const SUGGESTED_CRITERIA = ['味', '香り', 'コク', 'コスパ', '使いやすさ'];
const SIDE_LABEL: Record<Side, string> = { champion: '王者', draw: '引分', challenger: '挑戦者' };

/** テキスト・属性値の両方に使えるエスケープ（引用符も変換する） */
function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(ts: { toDate: () => Date } | null): string {
  const d = ts?.toDate();
  return d ? `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}` : '';
}

interface MatchDraft {
  challenger: string;
  picks: Record<string, Side>;
  winner: Winner | null;
  note: string;
}

const emptyDraft = (): MatchDraft => ({ challenger: '', picks: {}, winner: null, note: '' });

export function initChamp(deps: ChampDeps): ChampApi {
  const $ = (id: string): HTMLElement => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`#${id} が見つかりません`);
    return el;
  };
  const loginSectionEl = $('champ-login-section');
  const appEl = $('champ-app');
  const tabsEl = $('champ-genre-tabs');
  const genreFormEl = $('champ-genre-form') as HTMLFormElement;
  const genreInputEl = $('champ-genre-input') as HTMLInputElement;
  const genreEmptyEl = $('champ-genre-empty');
  const detailEl = $('champ-detail');

  let uid: string | null = null;
  let unsubGenres: (() => void) | null = null;
  let unsubMatches: (() => void) | null = null;
  let genres: ChampGenre[] = [];
  let matches: Match[] = [];
  let selectedId: string | null = null;
  let matchesGenreId: string | null = null;

  let draft: MatchDraft = emptyDraft();
  let championDraft = '';
  let criterionDraft = '';
  let editingChampion = false;
  let busy = false;

  const selectedGenre = (): ChampGenre | undefined => genres.find((g) => g.id === selectedId);

  /** 二重送信を防ぎつつ書き込みを実行する */
  async function run(action: () => Promise<void>, failMessage: string): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      await action();
      return true;
    } catch {
      deps.showToast(failMessage);
      return false;
    } finally {
      busy = false;
    }
  }

  // ----- 勝敗の集計 -----
  function tally(genre: ChampGenre): { champion: number; challenger: number } {
    let champion = 0;
    let challenger = 0;
    genre.criteria.forEach((label) => {
      const side = draft.picks[label] ?? 'draw';
      if (side === 'champion') champion += 1;
      if (side === 'challenger') challenger += 1;
    });
    return { champion, challenger };
  }

  /** 選んだ勝者。未選択なら基準ごとの勝ち数が多い方（同数なら未決定） */
  function effectiveWinner(genre: ChampGenre): Winner | null {
    if (draft.winner) return draft.winner;
    const t = tally(genre);
    if (t.challenger > t.champion) return 'challenger';
    if (t.champion > t.challenger) return 'champion';
    return null;
  }

  // ----- 描画 -----
  function renderTabs(): void {
    genreEmptyEl.classList.toggle('hidden', genres.length > 0);
    tabsEl.innerHTML = genres
      .map((g) => `<button type="button" class="genre-tab${g.id === selectedId ? ' is-active' : ''}" data-genre="${esc(g.id)}"><span class="genre-tab__name">${esc(g.name)}</span></button>`)
      .join('');
  }

  function championHtml(genre: ChampGenre): string {
    if (!genre.champion || editingChampion) {
      const isFirst = !genre.champion;
      return `
        <div class="champ-card">
          <form data-form="champion" novalidate>
            <label class="form-field__label" for="champ-champion-input">${isFirst ? '今の一番（最初のチャンピオン）' : 'チャンピオンの名前を直す'}</label>
            <div class="champ-row">
              <input type="text" id="champ-champion-input" data-draft="champion" maxlength="${MAX_ITEM_NAME}" placeholder="例：いつも使っている醤油" autocomplete="off" value="${esc(championDraft)}">
              <button type="submit" class="btn btn--primary">${isFirst ? '登録' : '保存'}</button>
              ${isFirst ? '' : '<button type="button" class="btn btn--ghost" data-act="cancel-champion">やめる</button>'}
            </div>
          </form>
        </div>`;
    }
    const c = genre.champion;
    const since = formatDate(c.since);
    return `
      <div class="champ-card champ-card--champion">
        <div class="champ-crown">${CROWN}</div>
        <div class="champ-card__main">
          <div class="champ-card__label">現在の一番</div>
          <div class="champ-card__name">${esc(c.name)}</div>
          <div class="champ-card__meta">${c.streak > 1 ? `${c.streak}連勝中` : '新チャンピオン'}${since ? ` ・ ${since}〜` : ''}</div>
        </div>
        <button type="button" class="pref-card__btn" data-act="edit-champion" aria-label="チャンピオンの名前を直す">${PEN}</button>
      </div>`;
  }

  function criteriaHtml(genre: ChampGenre): string {
    const chips = genre.criteria
      .map((c, i) => `<span class="champ-chip">${esc(c)}<button type="button" data-remove-criterion="${i}" aria-label="${esc(c)}を削除">&times;</button></span>`)
      .join('');
    const suggestions = genre.criteria.length === 0
      ? `<div class="champ-suggest"><span>よく使う基準：</span>${SUGGESTED_CRITERIA.map((s) => `<button type="button" class="champ-suggest__btn" data-add-suggest="${esc(s)}">＋${esc(s)}</button>`).join('')}</div>`
      : '';
    return `
      <div class="champ-card">
        <div class="champ-card__label">判断基準${genre.criteria.length ? ` (${genre.criteria.length}/${MAX_CRITERIA})` : ''}</div>
        <div class="champ-chips">${chips || '<span class="champ-hint">まだありません。比べるポイントを登録しましょう。</span>'}</div>
        <form data-form="criterion" novalidate>
          <div class="champ-row">
            <input type="text" data-draft="criterion" maxlength="${MAX_CRITERION}" placeholder="例：コク" autocomplete="off" aria-label="判断基準を追加" value="${esc(criterionDraft)}">
            <button type="submit" class="btn btn--ghost">追加</button>
          </div>
        </form>
        ${suggestions}
      </div>`;
  }

  function matchFormHtml(genre: ChampGenre): string {
    if (!genre.champion || editingChampion) return '';
    const champName = genre.champion.name;
    if (genre.criteria.length === 0) {
      return `
        <div class="champ-card">
          <div class="champ-card__label">挑戦する</div>
          <p class="champ-hint">先に上の「判断基準」を1つ以上登録すると、チャンピオンと比べられます。</p>
        </div>`;
    }
    const t = tally(genre);
    const winner = effectiveWinner(genre);
    const rows = genre.criteria.map((label, i) => {
      const side = draft.picks[label] ?? 'draw';
      const buttons = (['champion', 'draw', 'challenger'] as Side[])
        .map((s) => `<button type="button" class="champ-pick__btn champ-pick__btn--${s}${side === s ? ' is-active' : ''}" data-pick="${i}" data-side="${s}" aria-pressed="${side === s}">${SIDE_LABEL[s]}</button>`)
        .join('');
      return `<div class="champ-pick"><div class="champ-pick__label">${esc(label)}</div><div class="champ-pick__group" role="group" aria-label="${esc(label)}の勝者">${buttons}</div></div>`;
    }).join('');
    return `
      <div class="champ-card">
        <div class="champ-card__label">挑戦する</div>
        <form data-form="match" novalidate>
          <div class="form-field">
            <label class="form-field__label" for="champ-challenger-input">最近買った物（挑戦者）</label>
            <input type="text" id="champ-challenger-input" data-draft="challenger" maxlength="${MAX_ITEM_NAME}" placeholder="例：新しく買った醤油" autocomplete="off" value="${esc(draft.challenger)}">
          </div>
          <div class="champ-vs">
            <span class="champ-vs__side">${esc(champName)}</span>
            <span class="champ-vs__mark">VS</span>
            <span class="champ-vs__side champ-vs__side--challenger">${esc(draft.challenger.trim() || '挑戦者')}</span>
          </div>
          <div class="champ-picks">${rows}</div>
          <div class="champ-tally">王者 <strong>${t.champion}</strong> － <strong>${t.challenger}</strong> 挑戦者</div>
          <div class="form-field">
            <span class="form-field__label">勝負の結果</span>
            <div class="champ-winner" role="group" aria-label="勝負の結果">
              <button type="button" class="champ-winner__btn${winner === 'champion' ? ' is-active' : ''}" data-winner="champion" aria-pressed="${winner === 'champion'}">王者が防衛</button>
              <button type="button" class="champ-winner__btn champ-winner__btn--challenger${winner === 'challenger' ? ' is-active' : ''}" data-winner="challenger" aria-pressed="${winner === 'challenger'}">挑戦者が勝利</button>
            </div>
            <p class="champ-hint">${winner ? (winner === 'challenger' ? '勝つと新しい一番になり、次回はこれと比べます。' : '防衛成功！連勝数が増えます。') : '同数のときは、勝者を選んでください。'}</p>
          </div>
          <div class="form-field">
            <label class="form-field__label" for="champ-note-input">メモ（任意）</label>
            <textarea id="champ-note-input" data-draft="note" maxlength="${MAX_NOTE}" placeholder="例：香りは新しい方が上。でも値段が倍。">${esc(draft.note)}</textarea>
          </div>
          <div class="modal__actions">
            <button type="submit" class="btn btn--primary">勝負を記録する</button>
          </div>
        </form>
      </div>`;
  }

  function historyHtml(): string {
    if (matches.length === 0) return '';
    const cards = matches.map((m) => {
      const chips = m.criteria
        .map((c) => `<span class="champ-result champ-result--${c.winner}">${esc(c.label)}：${c.winner === 'draw' ? '引分' : c.winner === 'champion' ? '王者' : '挑戦者'}</span>`)
        .join('');
      return `
        <div class="champ-history__card">
          <div class="champ-history__head">
            <span class="champ-history__date">${formatDate(m.createdAt)}</span>
            <span class="champ-badge champ-badge--${m.winner}">${m.winner === 'challenger' ? '新チャンピオン' : '防衛'}</span>
          </div>
          <div class="champ-history__title">${esc(m.challenger)} <span>vs</span> ${esc(m.championName)}</div>
          <div class="champ-history__results">${chips}</div>
          ${m.note ? `<div class="champ-history__note">${esc(m.note)}</div>` : ''}
        </div>`;
    }).join('');
    return `<div class="section__head"><h3 class="section__title section__title--sm">対戦履歴</h3></div><div class="champ-history">${cards}</div>`;
  }

  function renderDetail(): void {
    const genre = selectedGenre();
    if (!genre) {
      detailEl.innerHTML = '';
      return;
    }
    detailEl.innerHTML = `
      <div class="section__head">
        <h2 class="section__title">${esc(genre.name)}</h2>
        <button type="button" class="champ-delete" data-act="delete-genre">このジャンルを削除</button>
      </div>
      ${championHtml(genre)}
      ${criteriaHtml(genre)}
      ${matchFormHtml(genre)}
      ${historyHtml()}`;
  }

  // 30日以上、一番のままのジャンルを、1日1件だけ聞き返す
  function renderRecall(): void {
    const box = document.getElementById('souieba-box');
    if (!box || !uid) return;
    const sinceOf = (g: ChampGenre): number => g.champion?.since?.toMillis() ?? 0;
    renderSouieba({
      box,
      storageKey: `kurabekai-souieba:${uid}`,
      heading: 'そういえば、この一番、今もいちばん？',
      items: genres.filter((g) => g.champion && olderThan(sinceOf(g), 30)),
      idOf: (g) => g.id,
      view: (g) => ({
        title: g.champion?.name ?? '',
        meta: [g.name, `${daysAgoOf(sinceOf(g))}日前から一番`, (g.champion?.streak ?? 1) > 1 ? `${g.champion?.streak}連勝中` : ''].filter(Boolean).join(' ・ '),
      }),
      actions: [
        { label: '今も一番', track: 'souieba_still', primary: true, run: () => '揺るがない一番があるのは、いいことです。' },
        {
          label: '挑戦させる',
          track: 'souieba_challenge',
          run: (g) => {
            select(g.id);
            return `「${g.name}」を開きました。下の「挑戦する」に、最近買った物を入れてみましょう。`;
          },
        },
      ],
    });
  }

  function render(): void {
    renderRecall();
    renderTabs();
    renderDetail();
  }

  // ----- ジャンル選択・履歴の購読 -----
  function resetDrafts(): void {
    draft = emptyDraft();
    championDraft = '';
    criterionDraft = '';
    editingChampion = false;
  }

  function select(id: string | null): void {
    if (id !== selectedId) resetDrafts();
    selectedId = id;
    const picked = genres.find((g) => g.id === id);
    deps.onSelectGenre(picked ? { id: picked.id, name: picked.name } : null);
    if (matchesGenreId !== id) {
      unsubMatches?.();
      unsubMatches = null;
      matches = [];
      matchesGenreId = id;
      if (uid && id) {
        unsubMatches = subscribeMatches(uid, id, (list) => {
          matches = list;
          renderDetail();
        });
      }
    }
    render();
  }

  tabsEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-genre]');
    if (btn?.dataset.genre) select(btn.dataset.genre);
  });

  // ----- ジャンル追加 -----
  genreFormEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!uid) return;
    const name = genreInputEl.value.trim();
    if (!name) {
      deps.showToast('ジャンル名を入力してください');
      genreInputEl.focus();
      return;
    }
    if (genres.length >= MAX_GENRES) {
      deps.showToast(`ジャンルは${MAX_GENRES}個まで登録できます`);
      return;
    }
    if (genres.some((g) => g.name === name)) {
      deps.showToast('同じ名前のジャンルがあります');
      return;
    }
    let newId: string | null = null;
    const ok = await run(async () => {
      newId = await addChampGenre(uid!, name);
    }, 'ジャンルの追加に失敗しました');
    if (ok) {
      track('genre_add');
      genreFormEl.reset();
      deps.showToast(`「${name}」を追加しました`);
      // 追加したジャンルを選んで、そのまま最初の一番を登録できるようにする
      if (newId) select(newId);
    }
  });
  genreInputEl.maxLength = MAX_GENRE_NAME;

  // ----- 詳細エリアの入力・操作 -----
  detailEl.addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement | HTMLTextAreaElement;
    switch (target.dataset.draft) {
      case 'champion': championDraft = target.value; break;
      case 'criterion': criterionDraft = target.value; break;
      case 'challenger':
        draft.challenger = target.value;
        // 対戦カードの表示だけ更新（入力欄は作り直さない）
        detailEl.querySelector('.champ-vs__side--challenger')!.textContent = target.value.trim() || '挑戦者';
        break;
      case 'note': draft.note = target.value; break;
      default: break;
    }
  });

  async function addCriterion(genre: ChampGenre, raw: string): Promise<boolean> {
    const label = raw.trim();
    if (!uid || !label) return false;
    if (genre.criteria.length >= MAX_CRITERIA) {
      deps.showToast(`判断基準は${MAX_CRITERIA}個まで登録できます`);
      return false;
    }
    if (genre.criteria.includes(label)) {
      deps.showToast('同じ判断基準があります');
      return false;
    }
    return run(() => updateCriteria(uid!, genre.id, [...genre.criteria, label]), '判断基準の追加に失敗しました');
  }

  detailEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const genre = selectedGenre();
    const kind = (e.target as HTMLElement).dataset.form;
    if (!uid || !genre) return;

    if (kind === 'champion') {
      const name = championDraft.trim();
      if (!name) {
        deps.showToast('名前を入力してください');
        return;
      }
      const wasFirst = !genre.champion;
      const ok = await run(() => setChampion(uid!, genre, name), '保存に失敗しました');
      if (ok) {
        track(wasFirst ? 'champion_register' : 'champion_rename');
        championDraft = '';
        editingChampion = false;
        renderDetail();
        deps.showToast(wasFirst ? `「${name}」を今の一番に登録しました` : '名前を更新しました');
      }
    } else if (kind === 'criterion') {
      const ok = await addCriterion(genre, criterionDraft);
      if (ok) criterionDraft = '';
      renderDetail();
    } else if (kind === 'match') {
      await submitMatch(genre);
    }
  });

  async function submitMatch(genre: ChampGenre): Promise<void> {
    if (!uid || !genre.champion) return;
    const challenger = draft.challenger.trim();
    if (!challenger) {
      deps.showToast('挑戦者（最近買った物）を入力してください');
      detailEl.querySelector<HTMLInputElement>('#champ-challenger-input')?.focus();
      return;
    }
    if (genre.criteria.length === 0) {
      deps.showToast('判断基準を登録してください');
      return;
    }
    const winner = effectiveWinner(genre);
    if (!winner) {
      deps.showToast('同数です。勝者を選んでください');
      return;
    }
    const criteria = genre.criteria.map((label) => ({ label, winner: draft.picks[label] ?? ('draw' as Side) }));
    const ok = await run(
      () => recordMatch(uid!, genre, { challenger, criteria, winner, note: draft.note }),
      '記録に失敗しました。時間をおいて再度お試しください',
    );
    if (ok) {
      track('match_record', { result: winner === 'challenger' ? 'new_champion' : 'defended' });
      draft = emptyDraft();
      renderDetail();
      deps.showToast(winner === 'challenger' ? `「${challenger}」が新しい一番になりました！` : `「${genre.champion.name}」が防衛成功！`);
    }
  }

  detailEl.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement;
    const genre = selectedGenre();
    if (!uid || !genre) return;

    const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'edit-champion') {
      editingChampion = true;
      championDraft = genre.champion?.name ?? '';
      renderDetail();
      detailEl.querySelector<HTMLInputElement>('#champ-champion-input')?.focus();
      return;
    }
    if (act === 'cancel-champion') {
      editingChampion = false;
      championDraft = '';
      renderDetail();
      return;
    }
    if (act === 'delete-genre') {
      deps.confirmDelete(
        `「${genre.name}」を削除しますか？`,
        'チャンピオン・対戦履歴・好みノートもすべて削除されます。この操作は取り消せません。',
        () => {
          if (!uid) return;
          const deletedId = genre.id;
          void run(() => deleteChampGenre(uid!, deletedId), '削除に失敗しました').then((ok) => {
            if (ok) {
              track('genre_delete');
              deps.showToast('ジャンルを削除しました');
            }
          });
        },
      );
      return;
    }

    const suggest = target.closest<HTMLElement>('[data-add-suggest]')?.dataset.addSuggest;
    if (suggest) {
      await addCriterion(genre, suggest);
      return;
    }

    const removeIndex = target.closest<HTMLElement>('[data-remove-criterion]')?.dataset.removeCriterion;
    if (removeIndex !== undefined) {
      const index = Number(removeIndex);
      const next = genre.criteria.filter((_, i) => i !== index);
      const removed = genre.criteria[index];
      await run(() => updateCriteria(uid!, genre.id, next), '削除に失敗しました');
      delete draft.picks[removed];
      renderDetail();
      return;
    }

    const pick = target.closest<HTMLElement>('[data-pick]');
    if (pick?.dataset.side) {
      const label = genre.criteria[Number(pick.dataset.pick)];
      if (label) {
        draft.picks[label] = pick.dataset.side as Side;
        renderDetail();
      }
      return;
    }

    const winnerBtn = target.closest<HTMLElement>('[data-winner]');
    if (winnerBtn?.dataset.winner) {
      draft.winner = winnerBtn.dataset.winner as Winner;
      renderDetail();
    }
  });

  return {
    setUser(nextUid) {
      unsubGenres?.();
      unsubMatches?.();
      unsubGenres = null;
      unsubMatches = null;
      uid = nextUid;
      genres = [];
      matches = [];
      selectedId = null;
      matchesGenreId = null;
      resetDrafts();
      resetSouieba(document.getElementById('souieba-box'));
      loginSectionEl.classList.toggle('hidden', !!nextUid);
      appEl.classList.toggle('hidden', !nextUid);
      if (!nextUid) {
        deps.onSelectGenre(null);
        render();
        return;
      }
      unsubGenres = subscribeChampGenres(nextUid, (list) => {
        genres = list;
        // 選択中のジャンルが消えた・未選択のときは先頭を選ぶ
        const next = selectedId && list.some((g) => g.id === selectedId) ? selectedId : (list[0]?.id ?? null);
        select(next);
      });
    },
  };
}
