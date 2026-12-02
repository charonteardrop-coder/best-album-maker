'use strict';
/* ==========================================================
   スクリーンショットからアルバムを読み取る
   1. 文字認識（Tesseract.js・端末内で処理。画像は外部に送らない）
   2. 「作品名」と、その下の「アーティスト名」の行を組にする
   3. iTunes / Deezer で照合し、読み間違いの補正・リリース年・種別・ジャケットを取得
   4. 一覧で確認・修正してからライブラリに追加
   ========================================================== */
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let tessWorkerP = null, ocrProgress = () => {};
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.onload = res;
    s.onerror = () => rej(new Error('文字認識エンジンを読み込めませんでした。ネット接続を確認してください'));
    document.head.appendChild(s);
  });
}
function getWorker() {
  return tessWorkerP ||= (async () => {
    if (!window.Tesseract) await loadScript(TESS_URL);
    return Tesseract.createWorker(['jpn', 'eng'], 1, { logger: m => ocrProgress(m) });
  })().catch(e => { tessWorkerP = null; throw e; });
}

// 読み取りやすく整える：グレースケール化、ダークモードは白黒反転、小さい画像は拡大
async function prepImage(file) {
  const img = await loadImage(URL.createObjectURL(file));
  if (!img) throw new Error('画像を開けませんでした');
  const scale = img.width < 1100 ? 2 : 1;
  const c = document.createElement('canvas');
  c.width = img.width * scale; c.height = img.height * scale;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, c.width, c.height);
  const d = x.getImageData(0, 0, c.width, c.height), p = d.data;
  let sum = 0;
  for (let i = 0; i < p.length; i += 4) { const g = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2]; p[i] = p[i + 1] = p[i + 2] = g; sum += g; }
  if (sum / (p.length / 4) < 110) for (let i = 0; i < p.length; i += 4) p[i] = p[i + 1] = p[i + 2] = 255 - p[i];
  x.putImageData(d, 0, 0);
  return c;
}

const CJK = '\\u3000-\\u30ff\\u3400-\\u9fff\\uff00-\\uffef';
const cleanOcr = s => s.normalize('NFKC')
  .replace(new RegExp(`(?<=[${CJK}])\\s+(?=[${CJK}])`, 'g'), '')   // 日本語の文字間に入る空白を除く
  .replace(/^[<>‹›〈〉«»\s]+/, '')
  .replace(/[|_~^`«»©®]+/g, '').replace(/\s{2,}/g, ' ').replace(/\s+[E🅴]$/, '').trim();
// 音楽アプリの画面上の見出し・ボタンなど（作品名ではない文字）
const UI_WORDS = /^(ライブラリ|アルバム|プレイリスト|アーティスト|曲|ソング|ミュージックビデオ|ダウンロード済み|最近追加した項目|最近追加した|並べ替え|編集|検索|ホーム|見つける|ラジオ|今すぐ聴く|ブラウズ|新着|作成|すべて|最近再生した項目|最近再生|シャッフル|再生|設定|お気に入りの曲|ポッドキャスト.*|ダウンロード|フォロー中|Library|Albums?|Playlists?|Artists?|Songs?|Recently Added|Recents?|Sort|Edit|Search|Home|Browse|Radio|Listen Now|New|Your Library|Liked Songs|Downloaded|Play|Shuffle|Done|完了|キャンセル|Cancel)$/i;
const isNoise = t => !t || /^[^\p{L}\p{N}]+$/u.test(t) || /^\d{1,2}[:：]\d{2}/.test(t) || /^\d{1,3}\s?%$/.test(t)
  || UI_WORDS.test(t) || t.split(/\s+/).every(w => UI_WORDS.test(w)) || (t.length < 2 && !/[㐀-鿿]/.test(t));

// 2行目（アーティスト行）の表記ゆれを整える：「アルバム・Artist」「Artist · 2026」など
function parsePair(title, sub) {
  let artist = sub || '', yr = null;
  artist = artist.replace(/^(アルバム|album|ep|シングル|single|コンピレーション|compilation)\s*[•·・\-]\s*/i, '');
  const ym = artist.match(/\s*[•·・]\s*((?:19|20)\d{2})\s*$/);
  if (ym) { yr = Number(ym[1]); artist = artist.slice(0, ym.index).trim(); }
  return { title, artist, year: yr };
}
// 行の位置関係から「作品名＋すぐ下のアーティスト名」を組にする（グリッド表示・リスト表示どちらにも対応）
function pairLines(lines, W) {
  lines.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const used = new Set(), out = [];
  for (const L of lines) {
    if (used.has(L)) continue;
    used.add(L);
    const M = lines.find(m => !used.has(m) && Math.abs(m.x0 - L.x0) < W * 0.035
      && m.y0 > L.y0 + L.h * 0.5 && m.y0 - L.y1 < L.h * 1.4);
    if (M) used.add(M);
    out.push(parsePair(L.t, M ? M.t : ''));
  }
  return out;
}

async function ocrImage(file) {
  const worker = await getWorker();
  const canvas = await prepImage(file);
  const { data } = await worker.recognize(canvas);
  return pairLines(splitColumns(data.lines || []).filter(l => l.conf >= 45 && !isNoise(l.t)), canvas.width);
}
// 横に並んだ別の作品（グリッドの左右の列）が1行にまとまって認識されるので、単語の間隔が大きい所で分ける
function splitColumns(lines) {
  const segOf = ws => {
    const box = { x0: Math.min(...ws.map(w => w.bbox.x0)), y0: Math.min(...ws.map(w => w.bbox.y0)),
      x1: Math.max(...ws.map(w => w.bbox.x1)), y1: Math.max(...ws.map(w => w.bbox.y1)) };
    return { words: ws, t: cleanOcr(ws.map(w => w.text).join(' ')), conf: ws.reduce((s, w) => s + w.confidence, 0) / ws.length, ...box, h: box.y1 - box.y0 };
  };
  // ① 大きな空白で区切る
  let segs = [];
  for (const l of lines) {
    const words = (l.words || []).filter(w => w.text.trim()).sort((a, b) => a.bbox.x0 - b.bbox.x0);
    if (!words.length) continue;
    const h = l.bbox.y1 - l.bbox.y0;
    let cur = [];
    for (const w of words) {
      if (cur.length && w.bbox.x0 - cur[cur.length - 1].bbox.x1 > h * 1.6) { segs.push(segOf(cur)); cur = []; }
      cur.push(w);
    }
    segs.push(segOf(cur));
  }
  // ② 列の開始位置（複数の行で同じx座標から始まる位置）を求め、そこから始まる単語の手前でも区切る
  const xs = segs.map(s => s.x0).sort((a, b) => a - b), starts = [];
  for (const x of xs) {
    const tol = Math.max(12, x * 0.015);
    if (starts.some(s => Math.abs(s.x - x) <= tol)) { starts.find(s => Math.abs(s.x - x) <= tol).n++; continue; }
    starts.push({ x, n: 1 });
  }
  const cols = starts.filter(s => s.n >= 2).map(s => s.x);
  const out = [];
  for (const s of segs) {
    let cur = [];
    for (const w of s.words) {
      const atCol = cols.some(c => c > s.x0 + s.h && Math.abs(w.bbox.x0 - c) <= Math.max(12, c * 0.015));
      if (cur.length && atCol && w.bbox.x0 - cur[cur.length - 1].bbox.x1 > s.h * 0.25) { out.push(segOf(cur)); cur = []; }
      cur.push(w);
    }
    if (cur.length) out.push(segOf(cur));
  }
  return out;
}

/* ---------- 照合（読み間違いを補正） ---------- */
function lev(a, b) {
  const m = a.length, n = b.length, d = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= n; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[n];
}
function fuzzy(a, b) {
  a = core(a); b = core(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const r = Math.min(a.length, b.length) / Math.max(a.length, b.length);
  if ((a.includes(b) || b.includes(a)) && r >= 0.5) return 0.9;
  return 1 - lev(a, b) / Math.max(a.length, b.length);
}
async function searchItunes(q, c) {
  await gate('itunes', 400);
  const d = await jsonp(`${IT}search?term=${enc(q.slice(0, 120))}&entity=album&limit=15&country=${c}`);
  return (d.results || []).map(r => ({ title: r.collectionName, artist: r.artistName, year: year(r.releaseDate),
    tracks: r.trackCount, art: r.artworkUrl100 && itArt(r.artworkUrl100), src: 'Apple Music' }));
}
const DZ_KIND = { album: 'album', ep: 'ep', single: 'single', compile: 'comp' };
async function searchDeezer(q) {
  await gate('deezer', 200);
  const d = await jsonp(`https://api.deezer.com/search/album?q=${enc(q)}&limit=15&output=jsonp`);
  return (d.data || []).map(r => ({ title: r.title, artist: r.artist?.name, year: null, tracks: r.nb_tracks,
    art: r.cover_xl, kind: DZ_KIND[r.record_type], id: r.id, src: 'Deezer' }));
}
async function identify(item) {
  const ja = HAS_JA.test(item.title + item.artist), c = ja ? 'JP' : 'US';
  const q = `${item.title} ${item.artist}`.trim();
  const tries = [() => searchItunes(q, c), () => searchDeezer(q)];
  if (item.artist) tries.push(() => searchItunes(item.title, c), () => searchDeezer(item.title));
  // 作品名・アーティスト名とも一致 → 確定（日本語⇔英語の表記違いは同一アーティストか確かめてから）

  for (const t of tries) {
    let list; try { list = await t(); } catch { continue; }
    let best = null, bs = 0;
    for (const r of list) {
      const ft = fuzzy(r.title, item.title);
      if (ft < 0.72) continue;
      const fa = item.artist ? fuzzy(r.artist, item.artist) : 0.7;
      // 同名のシングルとアルバムがあればアルバムを優先
      const kindBias = (r.kind === 'album' || r.tracks >= 7 ? 0.05 : 0) - (r.kind === 'single' || /\s-\s*single$/i.test(r.title) ? 0.05 : 0);
      if (fa >= 0.6) { const s = ft * 2 + fa + kindBias; if (s > bs) { bs = s; best = r; } }
      else if (ft >= 0.95 && item.artist && HAS_JA.test(r.artist) !== HAS_JA.test(item.artist)) {
        // 「宇多田ヒカル」⇔「Hikaru Utada」のように表記体系が違う → 同一アーティストか確かめる
        // 確かめられない（通信エラー等）場合は採用しない：誤ったジャケットや年を入れるより「未確認」で残す
        try { if (await sameArtist(r.artist, item.artist)) { best = { ...r, artist: item.artist }; bs = 9; break; } } catch {}
      }
    }
    if (best) return finishMatch(best, item);
  }
  return null;
}
async function finishMatch(m, item) {
  if (!m.year && m.id) {
    try { await gate('deezer', 200); const d = await jsonp(`https://api.deezer.com/album/${m.id}?output=jsonp`); m.year = year(d.release_date); } catch {}
  }
  // 配信サービス側の表記（全角・すべて大文字など）より、画面に表示されていた表記が自然なら そちらを使う
  const nice = (store, seen) => {
    store = clean(store).normalize('NFKC');
    const shouting = store === store.toUpperCase() && /[A-Z]{3}/.test(store);
    return seen && (shouting || store.toLowerCase() === seen.toLowerCase()) && fuzzy(store, seen) >= 0.85 ? seen : store;
  };
  return { ...m, title: nice(m.title, item.title), artist: nice(m.artist, item.artist) };
}

/* ---------- 画面 ---------- */
let shotItems = [];
const shotKey = it => core(it.title) + '|' + core(it.artist);
const shotEl = {
  box: $('#shot'), title: $('#shot-title'), status: $('#shot-status'), prog: $('#shot-prog'), list: $('#shot-list'), add: $('#shot-add'),
};
function shotProgress(label, ratio) {
  shotEl.status.textContent = label;
  shotEl.prog.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
}
async function importScreenshots(files) {
  files = files.filter(f => f.type.startsWith('image/'));
  if (!files.length) return;
  shotEl.box.hidden = false;
  shotEl.add.disabled = true;
  shotEl.title.textContent = `${files.length}枚のスクリーンショットを読み取り中…`;
  shotEl.box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const found = [];
  try {
    for (let i = 0; i < files.length; i++) {
      ocrProgress = m => {
        if (m.status === 'recognizing text') shotProgress(`文字を読み取り中（${i + 1}/${files.length}枚目）`, (i + m.progress) / files.length * 0.5);
        else if (/load/.test(m.status)) shotProgress('文字認識の準備中（初回のみ少し時間がかかります）', (m.progress || 0) * 0.05);
      };
      found.push(...await ocrImage(files[i]));
    }
  } catch (e) {
    shotEl.title.textContent = '読み取りに失敗しました';
    shotProgress(e.message, 0);
    return;
  }
  // スクロールして撮った画像の重複を除く
  const seen = new Set(shotItems.map(shotKey));
  const fresh = found.filter(it => { const k = shotKey(it); if (seen.has(k)) return false; seen.add(k); return true; });
  shotEl.title.textContent = `${fresh.length}件の候補を照合中…`;
  for (let i = 0; i < fresh.length; i++) {
    shotProgress(`作品を照合中 ${i + 1} / ${fresh.length}`, 0.5 + (i + 1) / fresh.length * 0.5);
    const it = fresh[i];
    it.ocr = `${it.title}${it.artist ? ' / ' + it.artist : ''}`;
    const m = await identify(it);
    if (m) Object.assign(it, { title: m.title, artist: m.artist, year: m.year || it.year, tracks: m.tracks, art: m.art, kind: m.kind, src: m.src, ok: !m.unsure, unsure: !!m.unsure });
    it.checked = it.ok;
    // 照合後の名前で再度重複チェック
    if (shotItems.some(x => shotKey(x) === shotKey(it))) continue;
    shotItems.push(it);
    renderShot();
  }
  const ok = shotItems.filter(x => x.ok).length;
  shotEl.title.textContent = shotItems.length ? `${shotItems.length}件を読み取りました（照合できた作品 ${ok}件）` : '作品を読み取れませんでした';
  shotProgress(shotItems.length ? '内容を確認して「選んだ作品を追加」を押してください。間違いはその場で直せます。'
    : 'アルバム一覧の画面（作品名とアーティスト名が見える状態）を撮影してください', 1);
  renderShot();
}
function inLibrary(it) {
  const k = norm(it.artist) + '|' + norm(it.title);
  return state.albums.has(k) || state.albums.has(state.aliases[k]);
}
function renderShot() {
  shotEl.list.innerHTML = shotItems.map((it, i) => `
    <li class="${it.checked ? '' : 'off'}" data-i="${i}">
      <input type="checkbox" ${it.checked ? 'checked' : ''} aria-label="追加する">
      <div class="art">${it.art ? `<img src="${esc(it.art)}" alt="" crossorigin="anonymous">` : esc([...it.title][0] || '?')}</div>
      <div class="shot-fields">
        <input data-f="title" value="${esc(it.title)}" placeholder="作品名">
        <input data-f="artist" value="${esc(it.artist)}" placeholder="アーティスト">
        <div class="shot-meta">
          <input data-f="year" type="number" value="${it.year || ''}" placeholder="年">
          <span class="tag ${it.ok ? 'ok' : 'warn'}">${it.ok ? '照合済み ・ ' + esc(it.src) : it.unsure ? '要確認 ・ ' + esc(it.src) : '未確認'}</span>
          ${inLibrary(it) ? '<span class="tag">ライブラリにあり</span>' : ''}
          ${(it.ok || it.unsure) && it.ocr ? `<small class="muted" title="読み取った文字">読取：${esc(it.ocr)}</small>` : ''}
        </div>
      </div>
    </li>`).join('');
  const n = shotItems.filter(x => x.checked).length;
  shotEl.add.textContent = `選んだ ${n} 作品を追加`;
  shotEl.add.disabled = !n;
}
shotEl.list.addEventListener('input', e => {
  const li = e.target.closest('li'); if (!li) return;
  const it = shotItems[li.dataset.i];
  if (e.target.type === 'checkbox') { it.checked = e.target.checked; li.classList.toggle('off', !it.checked); renderShotCount(); return; }
  it[e.target.dataset.f] = e.target.dataset.f === 'year' ? Number(e.target.value) || null : e.target.value;
});
// 作品名・アーティスト名を手で直したら、その内容で照合し直す
shotEl.list.addEventListener('change', async e => {
  const f = e.target.dataset.f;
  if (f !== 'title' && f !== 'artist') return;
  const li = e.target.closest('li'), it = shotItems[li.dataset.i];
  const tag = li.querySelector('.tag'); tag.className = 'tag'; tag.textContent = '照合中…';
  const m = await identify({ title: it.title, artist: it.artist });
  if (m) Object.assign(it, { title: m.title, artist: m.artist, year: m.year || it.year, tracks: m.tracks, art: m.art, kind: m.kind, src: m.src, ok: !m.unsure, unsure: !!m.unsure, checked: true });
  else Object.assign(it, { ok: false, unsure: false });
  renderShot();
});
function renderShotCount() {
  const n = shotItems.filter(x => x.checked).length;
  shotEl.add.textContent = `選んだ ${n} 作品を追加`; shotEl.add.disabled = !n;
}
shotEl.add.onclick = async () => {
  const picked = shotItems.filter(x => x.checked && clean(x.title));
  for (const it of picked) {
    addTrack({ artist: it.artist, album: it.title, release: it.year, trackTotal: it.tracks, art: it.art, kind: it.kind,
      added: new Date().getFullYear(), source: 'スクリーンショット' });
  }
  importLog.unshift({ cls: '', name: 'スクリーンショット', info: `${picked.length}作品を追加` });
  shotItems = shotItems.filter(x => !x.checked);
  const merged = await runMerge();
  saveAlbums(); renderLoaded();
  toast(`${picked.length}作品をライブラリに追加しました${merged ? `（重複 ${merged}件を統合）` : ''}`);
  if (!shotItems.length) shotEl.box.hidden = true; else renderShot();
};
$('#shot-cancel').onclick = () => { shotItems = []; shotEl.box.hidden = true; };
$('#shot-file').onchange = e => { importScreenshots([...e.target.files]); e.target.value = ''; };
const shotDrop = $('#shot-drop');
['dragenter', 'dragover'].forEach(ev => shotDrop.addEventListener(ev, e => { e.preventDefault(); shotDrop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => shotDrop.addEventListener(ev, e => { e.preventDefault(); shotDrop.classList.remove('over'); }));
shotDrop.addEventListener('drop', e => importScreenshots([...e.dataTransfer.files]));
