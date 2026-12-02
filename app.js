'use strict';

/* ========== 定数 ========== */
const CRITERIA = [
  { id: 'song',  name: '楽曲・作曲',             desc: 'メロディー、コード、楽曲そのものの魅力' },
  { id: 'perf',  name: '演奏・歌唱',             desc: '演奏技術、表現力、アンサンブル' },
  { id: 'sound', name: 'サウンド・プロダクション', desc: '音色、録音、編曲、ミックス' },
  { id: 'art',   name: '作品性・独創性',          desc: 'アルバムとしての構成、思想、新鮮さ' },
  { id: 'love',  name: '個人的な好み',            desc: '感動、愛着、繰り返し聴きたくなるか' },
];
const MAX = CRITERIA.length * 10;
const KINDS = [
  ['album', 'オリジナルアルバム'],
  ['ep', 'EP'],
  ['single', 'シングル'],
  ['comp', 'ベスト・編集盤'],
  ['live', 'ライブ盤'],
];
const KIND_LABEL = Object.fromEntries(KINDS);
const LS = 'bestalbum.';

/* ========== 状態 ========== */
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(LS + k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(LS + k, JSON.stringify(v)); return true; } catch { return false; } };

const state = {
  albums: new Map((load('albums', [])).map(a => [a.key, a])),
  ratings: load('ratings', {}),
  art: load('art', {}),           // key -> 画像URL / dataURL
  excluded: load('excluded', {}),
  kinds: load('kinds', {}),       // key -> 種別の手動上書き
  aliases: load('aliases', {}),   // 統合済みアルバムの旧key -> 統合先key
  artistPairs: load('artistPairs', {}), // 日本語名|英語名 -> 同一アーティストか
  settings: Object.assign({ basis: 'release', year: null, show: ['album'], sort: 'plays', q: '' }, load('settings', {})),
  out: Object.assign({ count: 16, theme: 'paper' }, load('out', {})),
};

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => (s == null ? '' : String(s)).trim();
const norm = s => clean(s).normalize('NFKC').toLowerCase()
  .replace(/\s*-\s*(single|ep)$/i, '').replace(/[\s'’"“”.,!?:;・\-–—_]/g, '');
const num = v => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const year = v => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v >= 1900 && v <= 2100 ? v : null;
  const m = String(v).match(/(?:19|20)\d{2}/);
  return m ? Number(m[0]) : null;
};
const trackCount = a => Object.keys(a.tracks).length;
const dispTitle = a => a.title.replace(/\s+-\s+(Single|EP)$/i, '');
const saveAlbums = () => save('albums', [...state.albums.values()]);
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ========== ライブラリ取り込み ========== */
function addTrack(t) {
  const album = clean(t.album);
  if (!album) return false;
  const artist = clean(t.albumArtist) || clean(t.artist) || '不明なアーティスト';
  let key = norm(artist) + '|' + norm(album);
  if (state.aliases[key] && state.albums.has(state.aliases[key])) key = state.aliases[key];
  let a = state.albums.get(key);
  if (!a) {
    a = { key, title: album, artist, tracks: {}, plays: 0, releaseYear: null, addedYear: null, playedYears: {}, artUrl: null, sources: [],
      trackTotal: 0, durationMs: 0, compilation: false, hint: null };
    state.albums.set(key, a);
  }
  if (t.title) {
    const k = norm(t.title);
    if (!a.tracks[k]) { a.tracks[k] = 1; a.durationMs = (a.durationMs || 0) + num(t.duration); }
  }
  a.plays += num(t.plays);
  a.trackTotal = Math.max(a.trackTotal || 0, num(t.trackTotal));
  if (t.compilation === true || /^(1|true|yes|はい)$/i.test(clean(t.compilation))) a.compilation = true;
  if (t.kind && !a.hint) a.hint = t.kind;
  const ry = year(t.release); if (ry && (!a.releaseYear || ry < a.releaseYear)) a.releaseYear = ry;
  const ay = year(t.added);   if (ay && (!a.addedYear || ay < a.addedYear)) a.addedYear = ay;
  const py = year(t.played);  if (py) a.playedYears[py] = (a.playedYears[py] || 0) + 1;
  if (t.art && !a.artUrl) a.artUrl = t.art;
  if (t.source && !a.sources.includes(t.source)) a.sources.push(t.source);
  return true;
}

function decode(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf);
  if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf);
  return new TextDecoder('utf-8').decode(buf).replace(/^﻿/, '');
}

async function parseFile(file) {
  const text = decode(await file.arrayBuffer());
  const head = text.slice(0, 500);
  if (head.includes('<plist') || head.includes('<!DOCTYPE plist')) return parseAppleXml(text);
  if (/^\s*[\[{]/.test(head)) return parseJson(JSON.parse(text));
  return parseDelimited(text);
}

// --- Apple Music ライブラリ.xml (plist) ---
function plistNode(n) {
  switch (n.tagName) {
    case 'dict': {
      const o = {}, k = n.children;
      for (let i = 0; i + 1 < k.length; i += 2) o[k[i].textContent] = plistNode(k[i + 1]);
      return o;
    }
    case 'array': return [...n.children].map(plistNode);
    case 'integer': case 'real': return Number(n.textContent);
    case 'true': return true;
    case 'false': return false;
    default: return n.textContent;
  }
}
function parseAppleXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('XMLを解析できませんでした');
  const root = doc.querySelector('plist > dict');
  let tracksNode = null;
  for (let i = 0; i < root.children.length; i += 2) {
    if (root.children[i].textContent === 'Tracks') { tracksNode = root.children[i + 1]; break; }
  }
  if (!tracksNode) throw new Error('Apple Music のライブラリ.xml ではないようです');
  let n = 0;
  for (const t of Object.values(plistNode(tracksNode))) {
    if (t.Podcast || t.Movie || t['TV Show'] || t['Music Video'] || t.Audiobook) continue;
    if (addTrack({
      title: t.Name, artist: t.Artist, albumArtist: t['Album Artist'], album: t.Album,
      release: t['Release Date'] || t.Year, added: t['Date Added'], played: t['Play Date UTC'],
      plays: t['Play Count'], trackTotal: t['Track Count'], duration: t['Total Time'], compilation: t.Compilation,
      source: 'Apple Music',
    })) n++;
  }
  return { source: 'Apple Music', count: n };
}

// --- Spotify JSON ---
function parseJson(data) {
  let n = 0;
  if (data && !Array.isArray(data) && (Array.isArray(data.tracks) || Array.isArray(data.albums))) {
    for (const t of data.tracks || []) if (addTrack({ title: t.track, artist: t.artist, album: t.album, source: 'Spotify' })) n++;
    for (const a of data.albums || []) if (addTrack({ artist: a.artist, album: a.album, kind: 'album', source: 'Spotify' })) n++;
    return { source: 'Spotify ライブラリ', count: n };
  }
  if (Array.isArray(data) && data.length && 'master_metadata_album_album_name' in data[0]) {
    for (const r of data) {
      if (!r.master_metadata_album_album_name || (r.ms_played ?? 0) < 30000) continue;
      if (addTrack({
        title: r.master_metadata_track_name, artist: r.master_metadata_album_artist_name,
        album: r.master_metadata_album_album_name, played: r.ts, plays: 1, source: 'Spotify',
      })) n++;
    }
    return { source: 'Spotify 再生履歴', count: n, unit: '再生' };
  }
  if (Array.isArray(data) && data.length && 'artistName' in data[0]) {
    return { source: 'Spotify 簡易履歴', count: 0, warn: 'アルバム名が含まれない形式です。YourLibrary.json か拡張ストリーミング履歴を使ってください' };
  }
  throw new Error('対応していないJSON形式です');
}

// --- CSV / TSV ---
function csvRows(text, d) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"' && cur === '') q = true;
    else if (c === d) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
const COLS = {
  title:       ['track name', 'song title', 'title', 'name', 'song', '名前', '曲名', 'タイトル'],
  artist:      ['artist name(s)', 'artist name', 'artist name 1', 'artist', 'artists', 'アーティスト'],
  albumArtist: ['album artist name(s)', 'album artist', 'アルバムアーティスト'],
  album:       ['album name', 'album title', 'album', 'アルバム', 'アルバム名'],
  release:     ['album release date', 'release date', 'release year', 'year', 'リリース日', '発売日', '年'],
  added:       ['added at', 'date added', '追加日', '追加日時'],
  played:      ['last played', 'play date', '最後に再生した日', '最終再生日'],
  plays:       ['play count', 'plays', '再生回数'],
  art:         ['album image url', 'artwork url', 'image url'],
  kind:        ['album type', 'album_type', 'release type'],
  trackTotal:  ['track count', 'total tracks', 'album total tracks', 'トラック数'],
  durationMs:  ['track duration (ms)', 'duration (ms)', 'duration_ms'],
  durationS:   ['時間', 'total time'],
  compilation: ['compilation', 'コンピレーション'],
};
const KIND_MAP = { album: 'album', single: 'single', ep: 'ep', compilation: 'comp', live: 'live' };
function parseDelimited(text) {
  const first = text.split(/\r?\n/, 1)[0];
  const d = first.includes('\t') ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
  const rows = csvRows(text, d).filter(r => r.some(c => c.trim()));
  if (rows.length < 2) throw new Error('データ行がありません');
  const header = rows.shift().map(h => h.trim().toLowerCase());
  const idx = {};
  for (const [k, cands] of Object.entries(COLS)) idx[k] = cands.map(c => header.indexOf(c)).find(i => i >= 0) ?? -1;
  if (idx.album < 0) throw new Error('「アルバム」列が見つかりません');
  const source = header.includes('track uri') || header.includes('spotify id') ? 'Spotify'
    : header.includes('名前') || header.includes('アルバムアーティスト') ? 'Apple Music'
    : header.includes('song title') || header.includes('artist name 1') ? 'YouTube Music' : 'CSV';
  let n = 0;
  for (const r of rows) {
    const g = k => (idx[k] >= 0 ? r[idx[k]] ?? '' : '');
    let artist = g('artist'), albumArtist = g('albumArtist');
    if (source === 'Spotify') { artist = artist.split(/,(?! )|;/)[0]; albumArtist = albumArtist.split(/,(?! )|;/)[0]; }
    const dur = idx.durationMs >= 0 ? num(g('durationMs')) : num(g('durationS')) * 1000;
    if (addTrack({ title: g('title'), artist, albumArtist, album: g('album'), release: g('release'),
      added: g('added'), played: g('played'), plays: g('plays'), art: g('art'),
      kind: KIND_MAP[clean(g('kind')).toLowerCase()], trackTotal: g('trackTotal'), duration: dur, compilation: g('compilation'),
      source })) n++;
  }
  return { source, count: n };
}

/* ========== 作品種別の判定 ========== */
const RE_SINGLE = /(\s-\s*single|\(single\)|［シングル］)$/i;
const RE_EP = /(\s-\s*ep|\(ep\)|\sep)$/i;
const RE_COMP = /\b(greatest hits|best of|the best|essentials?|anthology|collection|the singles|singles collection|hits collection|retrospective)\b|ベスト|コレクション|オールタイム|ゴールデン/i;
const RE_LIVE = /\blive (at|in|from|on)\b|\(live\)|\[live\]|\s-\s*live$|\bunplugged\b|\bin concert\b|ライブ|ライヴ|live!/i;
function autoKind(a) {
  const t = a.title;
  if (RE_SINGLE.test(t)) return 'single';
  if (RE_EP.test(t)) return 'ep';
  if (a.hint && a.hint !== 'album') return a.hint;
  if (a.compilation || /^(various artists|v\.?a\.?|ヴァリアス・アーティスト)$/i.test(a.artist) || RE_COMP.test(t)) return 'comp';
  if (RE_LIVE.test(t)) return 'live';
  const total = a.trackTotal || 0;
  const mins = a.durationMs && trackCount(a) >= total ? a.durationMs / 60000 : null;
  if (total && total <= 3 && (mins == null || mins < 30)) return 'single';
  if (total && total <= 6 && (mins == null || mins < 30)) return 'ep';
  return 'album';
}
const kindOf = a => state.kinds[a.key] || autoKind(a);

/* ========== 範囲 ========== */
function albumYears(a, basis) {
  if (basis === 'release') return a.releaseYear ? [a.releaseYear] : [];
  if (basis === 'added') return a.addedYear ? [a.addedYear] : [];
  return Object.keys(a.playedYears).map(Number);
}
const inYear = a => state.settings.year === 'all' || albumYears(a, state.settings.basis).includes(Number(state.settings.year));
const inRange = a => inYear(a) && state.settings.show.includes(kindOf(a));
function sortAlbums(list) {
  const cmp = {
    plays: (x, y) => y.plays - x.plays || x.artist.localeCompare(y.artist, 'ja'),
    artist: (x, y) => x.artist.localeCompare(y.artist, 'ja') || x.title.localeCompare(y.title, 'ja'),
    year: (x, y) => (y.releaseYear || 0) - (x.releaseYear || 0) || x.artist.localeCompare(y.artist, 'ja'),
  }[state.settings.sort] || (() => 0);
  return list.sort(cmp);
}
const candidates = () => sortAlbums([...state.albums.values()].filter(inRange));
const targets = () => candidates().filter(a => !state.excluded[a.key]);

/* ========== ジャケット検索（複数の情報源を横断） ========== */
const HAS_JA = /[぀-ヿ㐀-鿿]/;
const enc = encodeURIComponent;
function jsonp(url, param = 'callback') {
  return new Promise((res, rej) => {
    const cb = '__jp' + Math.random().toString(36).slice(2);
    const s = document.createElement('script');
    const done = () => { clearTimeout(t); window[cb] = () => {}; s.remove(); };
    const t = setTimeout(() => { done(); rej(new Error('timeout')); }, 9000);
    window[cb] = d => { done(); res(d); };
    s.onerror = () => { done(); rej(new Error('network')); };
    s.src = url + (url.includes('?') ? '&' : '?') + param + '=' + cb;
    document.head.appendChild(s);
  });
}
// 同じサービスへの連続アクセスに間隔をあける
const gates = {};
async function gate(name, gap) {
  const now = Date.now(), at = Math.max(now, gates[name] || 0);
  gates[name] = at + gap;
  if (at > now) await sleep(at - now);
}
// 比較用：版違いの表記（Deluxe / Remaster / - Single など）を除いて比べる
const core = s => norm(String(s ?? '').replace(/\s*[\(\[【（].*?[\)\]】）]/g, '')
  .replace(/\s+-\s+(single|ep|deluxe.*|remaster.*|expanded.*)$/i, ''));
function sim(a, b) {
  a = core(a); b = core(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return l.includes(s) && s.length / l.length >= 0.5 ? 0.8 : 0;
}
// 2.0 = 作品名・アーティストとも一致 / 1.5 = 作品名一致・表記体系違い（Foo Fighters ↔ フー・ファイターズ）/ 0.5 = 作品名のみ一致
function scoreOf(a, title, artist) {
  const t = sim(title, dispTitle(a));
  if (t < 0.8) return 0;
  const ar = Math.max(...[a.artist, ...(a.aliases || [])].map(n => sim(artist, n)));
  if (ar >= 0.8) return t + ar;
  if (t === 1 && artist && HAS_JA.test(artist) !== HAS_JA.test(a.artist)) return 1.5;
  return 0.5;
}
const cand = (url, src, score, note, prio) => ({ url, src, score, note, prio });

const IT = 'https://itunes.apple.com/';
const itArt = u => u.replace(/\/\d+x\d+bb\./, '/1000x1000bb.');
const artistCache = {};
const finders = {
  async itunes(a, c, entity) {
    await gate('itunes', 400);
    const d = await jsonp(`${IT}search?term=${enc(`${a.artist} ${dispTitle(a)}`.slice(0, 120))}&entity=${entity}&limit=${entity === 'song' ? 50 : 25}&country=${c}`);
    return (d.results || []).filter(r => r.collectionName && r.artworkUrl100)
      .map(r => cand(itArt(r.artworkUrl100), 'Apple Music', scoreOf(a, r.collectionName, r.artistName), `${r.artistName} — ${r.collectionName}`, 4));
  },
  async itunesArtist(a, c) {
    const k = c + '|' + norm(a.artist);
    if (!artistCache[k]) {
      await gate('itunes', 400);
      const d = await jsonp(`${IT}search?term=${enc(a.artist)}&entity=musicArtist&limit=3&country=${c}`);
      const ar = (d.results || []).find(r => sim(r.artistName, a.artist) >= 0.8);
      await gate('itunes', 400);
      artistCache[k] = ar ? (await jsonp(`${IT}lookup?id=${ar.artistId}&entity=album&limit=200&country=${c}`)).results.filter(r => r.collectionName) : [];
    }
    return artistCache[k].map(r => cand(itArt(r.artworkUrl100), 'Apple Music', scoreOf(a, r.collectionName, a.artist), `${r.artistName} — ${r.collectionName}`, 4));
  },
  async deezer(a) {
    const out = [];
    for (const q of [`artist:"${a.artist}" album:"${dispTitle(a)}"`, `${a.artist} ${dispTitle(a)}`]) {
      await gate('deezer', 200);
      const d = await jsonp(`https://api.deezer.com/search/album?q=${enc(q)}&limit=25&output=jsonp`);
      for (const r of d.data || []) if (r.cover_xl) out.push(cand(r.cover_xl, 'Deezer', scoreOf(a, r.title, r.artist?.name), `${r.artist?.name} — ${r.title}`, 3));
      if (out.some(x => x.score >= 1.5)) break;
    }
    return out;
  },
  async musicbrainz(a) {
    await gate('mb', 1100);
    const q = `releasegroup:"${dispTitle(a).replace(/"/g, '')}" AND artist:"${a.artist.replace(/"/g, '')}"`;
    const j = await (await fetch(`https://musicbrainz.org/ws/2/release-group/?fmt=json&limit=6&query=${enc(q)}`)).json();
    return (j['release-groups'] || []).map(g => {
      const credit = (g['artist-credit'] || []).map(x => x.name + (x.joinphrase || '')).join('');
      return cand(`https://coverartarchive.org/release-group/${g.id}/front-500`, 'MusicBrainz', scoreOf(a, g.title, credit),
        `${credit} — ${g.title}${g['first-release-date'] ? ' (' + g['first-release-date'].slice(0, 4) + ')' : ''}`, 2);
    }).filter(x => x.score > 0);
  },
  async wikipedia(a, lang) {
    await gate('wiki', 150);
    const u = `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrlimit=6`
      + `&gsrsearch=${enc(`${dispTitle(a)} ${a.artist}`)}&prop=pageimages|description&piprop=original&pilicense=any`;
    const j = await (await fetch(u)).json();
    const wantSingle = kindOf(a) === 'single';
    return Object.values(j.query?.pages || {}).filter(p => p.original?.source).map(p => {
      const desc = p.description || '';
      const isSong = /\b(song|single)\b|曲|シングル/i.test(desc) || /\((song|single)|の曲\)|シングル\)/i.test(p.title);
      const isAlbum = /album|\bEP\b|アルバム|ミニアルバム/i.test(desc + p.title);
      let s = sim(p.title, dispTitle(a)) >= 0.8 ? 0.5 : 0;
      if (s && norm(desc).includes(norm(a.artist)) && (isAlbum || wantSingle) && (!isSong || wantSingle)) s = 1.8;
      return cand(p.original.source, 'Wikipedia', s, `${p.title}${desc ? ' — ' + desc : ''}`, 1);
    }).filter(x => x.score > 0);
  },
};

// 自動取得：速い情報源から順に、確実に一致したものだけ採用
async function findArt(a) {
  const ja = HAS_JA.test(a.artist + a.title);
  const [c1, c2] = ja ? ['JP', 'US'] : ['US', 'JP'];
  const phases = [
    () => [finders.itunes(a, c1, 'song'), finders.deezer(a), finders.wikipedia(a, ja ? 'ja' : 'en')],
    () => [finders.musicbrainz(a), finders.itunes(a, c1, 'album'), finders.wikipedia(a, ja ? 'en' : 'ja')],
    () => [finders.itunes(a, c2, 'album'), finders.itunes(a, c2, 'song'), finders.itunesArtist(a, c1)],
  ];
  let errors = 0;
  for (const ph of phases) {
    const rs = await Promise.allSettled(ph());
    const list = [];
    rs.forEach(r => r.status === 'fulfilled' ? list.push(...r.value) : errors++);
    const good = list.filter(x => x.score >= 1.5).sort((x, y) => y.score - x.score || y.prio - x.prio);
    for (const g of good.slice(0, 3)) {
      if (g.prio >= 3 || await loadImage(g.url)) return { url: g.url };
    }
  }
  return { url: null, errors };
}

// 候補一覧（ジャケット選択画面用）：全情報源を一斉に検索して逐次表示
function allCandidates(a, onAdd) {
  const ja = HAS_JA.test(a.artist + a.title);
  const [c1, c2] = ja ? ['JP', 'US'] : ['US', 'JP'];
  const jobs = [
    finders.itunes(a, c1, 'album'), finders.itunes(a, c1, 'song'), finders.deezer(a), finders.musicbrainz(a),
    finders.wikipedia(a, 'en'), finders.wikipedia(a, 'ja'), finders.itunes(a, c2, 'album'), finders.itunesArtist(a, c1),
  ];
  return Promise.allSettled(jobs.map(p => p.then(list => onAdd(list.filter(x => x.score >= 0.5)))));
}

const artTried = new Set(), artPending = {}, artQueue = [];
let artWorkers = 0;
function getArt(a) {
  if (state.art[a.key]) return Promise.resolve(state.art[a.key]);
  if (a.artUrl) return Promise.resolve(a.artUrl);
  if (artTried.has(a.key)) return Promise.resolve(null);
  return artPending[a.key] ||= new Promise(res => { artQueue.push({ a, res, retry: 0 }); pumpArt(); });
}
function pumpArt() {
  while (artWorkers < 3 && artQueue.length) {
    artWorkers++;
    runArtJob(artQueue.shift()).finally(() => { artWorkers--; pumpArt(); });
  }
}
async function runArtJob(job) {
  const { a, res } = job;
  const finish = url => { delete artPending[a.key]; res(url); };
  if (state.art[a.key]) return finish(state.art[a.key]);
  const { url, errors } = await findArt(a);
  if (url) { state.art[a.key] = url; save('art', state.art); return finish(url); }
  if (errors && job.retry < 2) { job.retry++; await sleep(4000 * job.retry); artQueue.push(job); return; }
  artTried.add(a.key); finish(null);
}
const knownArt = a => state.art[a.key] || a.artUrl || null;

/* ========== 結果画像 ========== */
const THEMES = {
  paper: { bg: '#f3eee4', ink: '#151515', sub: '#6d665b', accent: '#d3262c', faint: '#c9bfae', ph: '#ddd3c2' },
  dark:  { bg: '#111112', ink: '#f4f4f4', sub: '#9a9aa0', accent: '#ff4d4d', faint: '#3a3a3e', ph: '#26262a' },
};
const SANS = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP","Yu Gothic",sans-serif';
const SERIF = '"Hiragino Mincho ProN","Yu Mincho","Noto Serif JP",serif';

function loadImage(url) {
  return new Promise(res => {
    if (!url) return res(null);
    const img = new Image();
    if (!url.startsWith('data:')) img.crossOrigin = 'anonymous';
    img.onload = () => res(img);
    img.onerror = () => res(null);
    img.src = url;
  });
}
function tokens(text) {
  return String(text).match(/[A-Za-z0-9'’&.,!?:\-()]+\s*|\s+|./gu) || [];
}
function wrap(ctx, text, maxW, maxLines) {
  const lines = []; let cur = ''; let overflow = false;
  const q = tokens(text);
  while (q.length) {
    const tk = q.shift();
    if (ctx.measureText(cur + tk).width <= maxW) { cur += tk; continue; }
    if (!cur) { // 1トークンが長すぎる → 文字単位に分割
      const chars = [...tk]; q.unshift(...chars.slice(1)); cur = chars[0]; continue;
    }
    if (ctx.measureText(tk).width > maxW && tk.length > 1) { q.unshift(...[...tk]); continue; }
    lines.push(cur.trimEnd()); cur = tk.trimStart();
    if (lines.length === maxLines) { overflow = true; break; }
  }
  if (!overflow && cur) lines.push(cur.trimEnd());
  if (overflow) {
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxW) last = [...last].slice(0, -1).join('');
    lines[maxLines - 1] = last + '…';
  }
  return lines;
}
function drawCover(ctx, img, x, y, w, h, a = { title: "?" }, th = THEMES.paper) {
  if (img) {
    const s = Math.max(w / img.width, h / img.height);
    const sw = w / s, sh = h / s;
    ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, x, y, w, h);
  } else {
    ctx.fillStyle = th.ph; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = th.sub; ctx.font = `700 ${Math.round(w * 0.4)}px ${SERIF}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText([...dispTitle(a)][0] || '?', x + w / 2, y + h / 2 + w * 0.02);
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  }
}
function line(ctx, x1, y, x2, w, color, dash) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = w; if (dash) ctx.setLineDash(dash);
  ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke(); ctx.restore();
}

function drawRanking(list, ratedCount, imgs, opt) {
  const th = THEMES[opt.theme] || THEMES.paper;
  const W = 1200, P = 56, S = 2;
  const heroN = Math.min(2, list.length);
  const rest = list.slice(heroN);
  const heroGap = 40;
  const heroW = heroN === 2 ? (W - 2 * P - heroGap) / 2 : Math.min(640, W - 2 * P);
  const colGap = 44, colW = (W - 2 * P - colGap) / 2, rowH = 122;
  const rows = Math.ceil(rest.length / 2);

  // タイトルの文字サイズを決める
  const meas = document.createElement('canvas').getContext('2d');
  let ts = 150;
  const titleFont = s => `900 ${s}px ${SANS}`;
  meas.font = titleFont(ts);
  while (ts > 40 && meas.measureText(opt.title).width > W - 2 * P) { ts -= 2; meas.font = titleFont(ts); }

  const headerH = 40 + 18 + ts * 1.02 + 30;
  const heroH = heroN ? heroW + 178 : 0;
  const tableH = rest.length ? 52 + rows * rowH : 0;
  const footH = 74;
  const H = Math.round(P + headerH + heroH + tableH + footH);

  const cv = document.createElement('canvas');
  cv.width = W * S; cv.height = H * S;
  const ctx = cv.getContext('2d');
  ctx.scale(S, S);
  ctx.fillStyle = th.bg; ctx.fillRect(0, 0, W, H);

  // ヘッダー
  let y = P;
  ctx.fillStyle = th.ink; ctx.font = `700 22px ${SANS}`;
  ctx.fillText(opt.sub, P, y + 22);
  ctx.textAlign = 'right'; ctx.font = `600 19px ${SANS}`; ctx.fillStyle = th.sub;
  ctx.fillText(`全${ratedCount}作品 / ${MAX}点満点`, W - P, y + 22);
  ctx.textAlign = 'left';
  y += 40;
  line(ctx, P, y, W - P, 3, th.ink);
  y += 18;
  ctx.font = titleFont(ts);
  const m = opt.title.match(/^(\S*\d{2,}\S*)(\s+.*)$/);   // 先頭の年などを赤字に
  const base = y + ts * 0.86;
  if (m) {
    ctx.fillStyle = th.accent; ctx.fillText(m[1], P, base);
    const w1 = ctx.measureText(m[1]).width;
    ctx.fillStyle = th.ink; ctx.fillText(m[2], P + w1, base);
  } else { ctx.fillStyle = th.ink; ctx.fillText(opt.title, P, base); }
  y += ts * 1.02 + 12;
  line(ctx, P, y, W - P, 1.5, th.ink);
  y += 18;

  // 上位2作品
  for (let i = 0; i < heroN; i++) {
    const it = list[i];
    const x = heroN === 2 ? P + i * (heroW + heroGap) : (W - heroW) / 2;
    drawCover(ctx, imgs[i], x, y, heroW, heroW, it.a, th);
    let iy = y + heroW + 42;
    ctx.fillStyle = th.accent; ctx.font = `800 32px ${SANS}`;
    const rk = `${it.rank}位`;
    ctx.fillText(rk, x, iy);
    const rkW = ctx.measureText(rk).width;
    // 得点
    ctx.textAlign = 'right';
    ctx.fillStyle = th.sub; ctx.font = `600 20px ${SANS}`;
    ctx.fillText(`/${MAX}`, x + heroW, iy);
    const slashW = ctx.measureText(`/${MAX}`).width;
    ctx.fillStyle = th.ink; ctx.font = `800 50px ${SANS}`;
    ctx.fillText(String(it.score), x + heroW - slashW - 6, iy + 2);
    const scW = ctx.measureText(String(it.score)).width + slashW + 18;
    ctx.textAlign = 'left';
    ctx.fillStyle = th.ink; ctx.font = `600 21px ${SANS}`;
    ctx.fillText(wrap(ctx, it.a.artist, heroW - rkW - scW - 20, 1)[0] || '', x + rkW + 16, iy - 3);
    ctx.font = `800 40px ${SERIF}`;
    wrap(ctx, dispTitle(it.a), heroW, 2).forEach((l, k) => ctx.fillText(l, x, iy + 56 + k * 48));
  }
  y += heroH;

  // 3位以降（2列）
  if (rest.length) {
    for (let c = 0; c < 2; c++) {
      const x = P + c * (colW + colGap);
      ctx.fillStyle = th.sub; ctx.font = `600 15px ${SANS}`;
      ctx.fillText('順位', x, y + 20);
      ctx.fillText('作品', x + 74, y + 20);
      ctx.textAlign = 'right'; ctx.fillText('得点', x + colW, y + 20); ctx.textAlign = 'left';
      line(ctx, x, y + 34, x + colW, 1.5, th.ink);
    }
    const top = y + 40;
    rest.forEach((it, j) => {
      const c = j % 2, r = Math.floor(j / 2);
      const x = P + c * (colW + colGap), ry = top + r * rowH;
      ctx.fillStyle = th.ink; ctx.font = `800 34px ${SANS}`;
      ctx.textAlign = 'center'; ctx.fillText(String(it.rank), x + 26, ry + 72); ctx.textAlign = 'left';
      drawCover(ctx, imgs[heroN + j], x + 64, ry + 16, 90, 90, it.a, th);
      const tx = x + 64 + 90 + 18, tw = colW - (tx - x) - 70;
      ctx.fillStyle = th.sub; ctx.font = `600 17px ${SANS}`;
      ctx.fillText(wrap(ctx, it.a.artist, tw, 1)[0] || '', tx, ry + 40);
      ctx.fillStyle = th.ink; ctx.font = `800 25px ${SERIF}`;
      wrap(ctx, dispTitle(it.a), tw, 2).forEach((l, k) => ctx.fillText(l, tx, ry + 72 + k * 30));
      ctx.font = `800 34px ${SANS}`; ctx.textAlign = 'right';
      ctx.fillText(String(it.score), x + colW, ry + 74); ctx.textAlign = 'left';
      line(ctx, x, ry + rowH, x + colW, 1, th.faint, [3, 4]);
    });
    y += tableH;
  }

  // フッター
  y += 18;
  line(ctx, P, y, W - P, 1.5, th.ink);
  ctx.fillStyle = th.sub; ctx.font = `500 15px ${SANS}`;
  ctx.fillText('評価項目：楽曲・演奏・サウンド・作品性・好み（各10点）', P, y + 32);
  const d = new Date();
  ctx.textAlign = 'right';
  ctx.fillText(`ジャケット出典：Apple Music ほか　${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`, W - P, y + 32);
  ctx.textAlign = 'left';
  return cv;
}


/* ========== 表記違いの重複アルバムを統合 ==========
   例：Apple Music（日本語設定）「テデスキ・トラックス・バンド / Future Soul」と
       Spotify「Tedeschi Trucks Band / Future Soul」
   条件：作品名が一致 ・ リリース年が一致（±1年、片方不明は可）・ アーティスト名の表記体系が違う
         ・ iTunes で同一アーティストと確認できる（同名タイトルの別アーティストを誤って統合しないため） */
async function sameArtist(x, y) {
  const ck = [core(x), core(y)].sort().join('|');
  if (ck in state.artistPairs) return state.artistPairs[ck];
  const [ja, en] = HAS_JA.test(x) ? [x, y] : [y, x];
  const remember = ok => { state.artistPairs[ck] = ok; save('artistPairs', state.artistPairs); return ok; };
  // ① iTunes：日本ストアでは英語名の検索結果が日本語表記で返る
  let itunes = null;
  try {
    itunes = false;
    for (const [term, c, want] of [[en, 'JP', ja], [ja, 'US', en]]) {
      await gate('itunes', 400);
      const d = await jsonp(`${IT}search?term=${enc(term)}&entity=musicArtist&limit=8&country=${c}`);
      if ((d.results || []).some(r => sim(r.artistName, want) >= 0.8)) { itunes = true; break; }
    }
  } catch { itunes = null; }
  if (itunes) return remember(true);
  // ② MusicBrainz：アーティストの別名（日本語表記）を登録している
  let mb = null;
  try {
    mb = false;
    for (const [q, want] of [[ja, en], [en, ja]]) {
      await gate('mb', 1100);
      const j = await (await fetch(`https://musicbrainz.org/ws/2/artist/?fmt=json&limit=3&query=${enc(`"${q.replace(/"/g, '')}"`)}`)).json();
      if ((j.artists || []).some(a => (a.score || 0) >= 90 &&
        [a.name, a['sort-name'], ...(a.aliases || []).map(x => x.name)].some(n => sim(n, want) >= 0.8))) { mb = true; break; }
    }
  } catch { mb = null; }
  if (mb) return remember(true);
  if (itunes === false) return remember(false);
  throw new Error('照合できず');   // どちらにも聞けなかった → 後で再挑戦
}
function absorb(a, b) {
  for (const k in b.tracks) a.tracks[k] = 1;
  a.plays += b.plays;
  for (const f of ['releaseYear', 'addedYear']) if (b[f] && (!a[f] || b[f] < a[f])) a[f] = b[f];
  for (const [y, n] of Object.entries(b.playedYears)) a.playedYears[y] = (a.playedYears[y] || 0) + n;
  a.artUrl ||= b.artUrl;
  b.sources.forEach(s => a.sources.includes(s) || a.sources.push(s));
  a.trackTotal = Math.max(a.trackTotal || 0, b.trackTotal || 0);
  a.durationMs = Math.max(a.durationMs || 0, b.durationMs || 0);
  a.compilation ||= b.compilation; a.hint ||= b.hint;
  a.aliases = [...new Set([...(a.aliases || []), b.artist, ...(b.aliases || [])])].filter(n => n !== a.artist);
  for (const m of [state.ratings, state.art, state.kinds]) { if (m[b.key] != null && m[a.key] == null) m[a.key] = m[b.key]; delete m[b.key]; }
  delete state.excluded[b.key];
  for (const k in state.aliases) if (state.aliases[k] === b.key) state.aliases[k] = a.key;
  state.aliases[b.key] = a.key;
  state.albums.delete(b.key);
}
async function mergeDuplicates() {
  const groups = {};
  for (const a of state.albums.values()) { const t = core(dispTitle(a)); if (t) (groups[t] ||= []).push(a); }
  const yearOk = (x, y) => !x.releaseYear || !y.releaseYear || Math.abs(x.releaseYear - y.releaseYear) <= 1;
  let merged = 0, failed = false;
  for (const list of Object.values(groups)) {
    if (list.length < 2 || !list.some(a => HAS_JA.test(a.artist)) || list.every(a => HAS_JA.test(a.artist))) continue;
    for (const b of list) {
      if (!state.albums.has(b.key)) continue;
      const partners = list.filter(a => a !== b && state.albums.has(a.key) && HAS_JA.test(a.artist) !== HAS_JA.test(b.artist) && yearOk(a, b));
      if (partners.length !== 1) continue;
      const a = partners[0];
      if (list.indexOf(a) > list.indexOf(b)) continue;   // 先に読み込んだ方を残す
      try { if (!(await sameArtist(a.artist, b.artist))) continue; } catch { failed = true; continue; }
      absorb(a, b); merged++;
    }
  }
  if (merged) {
    saveAlbums();
    ['ratings', 'art', 'kinds', 'excluded', 'aliases'].forEach(k => save(k, state[k]));
  }
  // 通信エラー（回数制限など）で照合できなかった組は、1分後にもう一度試す
  if (failed && mergeRetries++ < 5) setTimeout(() => runMerge().then(n => {
    if (!n) return;
    toast(`アーティスト名の表記違いで重複していた ${n} 作品を統合しました`, 4000);
    if (current === 'pick') renderPick(); else if (current === 'import') renderLoaded();
  }), 60000);
  return merged;
}
let mergeRetries = 0;
let mergeChain = Promise.resolve(0);
const runMerge = () => (mergeChain = mergeChain.then(mergeDuplicates, mergeDuplicates));

/* ========== ジャケット表示 ========== */
const artHtml = (a, cls = '') => `<div class="art ${cls}" data-art="${esc(a.key)}">${esc([...dispTitle(a)][0] || '?')}</div>`;
function setImg(el, url) {
  let img = el.querySelector('img');
  if (img && img.getAttribute('src') === url) return;
  if (!img) { img = document.createElement('img'); img.alt = ''; el.appendChild(img); }
  if (!url.startsWith('data:')) img.crossOrigin = 'anonymous';
  img.onerror = () => img.remove();
  img.src = url;
}
const paintArt = (key, url) => document.querySelectorAll(`[data-art="${CSS.escape(key)}"]`).forEach(el => setImg(el, url));
const artObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    artObserver.unobserve(e.target);
    const a = state.albums.get(e.target.dataset.art);
    if (a) getArt(a).then(u => u && paintArt(a.key, u));
  }
}, { rootMargin: '300px' });
function hydrate(root) {
  root.querySelectorAll('[data-art]').forEach(el => {
    const a = state.albums.get(el.dataset.art); if (!a) return;
    const u = knownArt(a);
    if (u) setImg(el, u); else artObserver.observe(el);
  });
}
function setArt(a, url) {
  state.art[a.key] = url;
  if (!save('art', state.art)) toast('保存容量が足りないため、次回起動時にこの画像が消える可能性があります');
  paintArt(a.key, url);
  if (current === 'result') scheduleGen();
}

/* ========== 画面切り替え ========== */
let current = 'import';
function show(step) {
  current = step;
  document.querySelectorAll('#steps button').forEach(b => b.classList.toggle('active', b.dataset.step === step));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + step));
  if (step !== 'import') resolveYear();
  if (step === 'pick') renderPick();
  if (step === 'rate') enterRate();
  if (step === 'result') enterResult();
  history.replaceState(null, '', '#' + step);
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('[data-step]').forEach(b => b.onclick = () => show(b.dataset.step));
document.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => show(b.dataset.goto));

/* ========== 1. 読み込む ========== */
const HELP = {
  apple: `<ol><li>Mac の <b>ミュージック</b> App を開く</li><li>メニューの <b>ファイル ▸ ライブラリ ▸ ライブラリを書き出す…</b></li><li>保存された <code>ライブラリ.xml</code> をここにドロップ</li></ol>`,
  spotify: `<ol><li>Spotify のアカウントページ ▸ <b>プライバシー設定</b> ▸ データをダウンロード を申請</li><li>届いたZIPの <code>YourLibrary.json</code>（保存済みの曲・アルバム）や、拡張ストリーミング履歴 <code>Streaming_History_Audio_*.json</code>（「再生した年」で絞れる）をドロップ</li><li>すぐ試したいときは Exportify で書き出したCSVでもOK</li></ol>`,
  youtube: `<ol><li>Google Takeout で「YouTube と YouTube Music」を選んで書き出し</li><li>ZIP内の <code>music library songs.csv</code> をドロップ</li></ol>`,
  shot: `<ol><li>音楽アプリで <b>ライブラリ ▸ アルバム</b> を開く（Apple Music・Spotify・YouTube Music など）</li><li>作品名とアーティスト名が見える状態でスクリーンショット。スクロールしながら何枚でもOK（重複は自動で除きます）</li><li>画像をまとめて選ぶと読み取り、配信サービスで照合してリリース年やジャケットを補います。結果は追加前に確認・修正できます</li></ol>`,
  csv: `「アーティスト」「アルバム」の列があるCSV / TSVなら読み込めます。年・追加日・再生回数・トラック数の列があれば絞り込みに使います。`,
};
document.querySelectorAll('[data-help]').forEach(b => b.onclick = () => {
  const open = b.classList.contains('on');
  document.querySelectorAll('[data-help]').forEach(x => x.classList.remove('on'));
  $('#help').hidden = open;
  if (!open) { b.classList.add('on'); $('#help').innerHTML = HELP[b.dataset.help]; }
});

const importLog = [];
async function importFiles(files) {
  const images = files.filter(f => f.type.startsWith('image/'));
  if (images.length) importScreenshots(images);
  files = files.filter(f => !f.type.startsWith('image/'));
  if (!files.length) return;
  for (const f of files) {
    const before = state.albums.size;
    try {
      const r = await parseFile(f);
      importLog.unshift({ cls: r.warn ? 'warn' : '', name: f.name,
        info: `${r.source} ・ ${r.count.toLocaleString()}${r.unit || '曲'} ・ 新しいアルバム ${(state.albums.size - before).toLocaleString()}`, warn: r.warn });
    } catch (e) {
      importLog.unshift({ cls: 'err', name: f.name, info: e.message });
    }
  }
  const merged = await runMerge();
  if (merged) toast(`アーティスト名の表記違いで重複していた ${merged} 作品を統合しました`, 4000);
  if (!saveAlbums()) toast('ライブラリが大きくブラウザに保存できませんでした。次回は再読み込みが必要です（評価は保存されます）', 5000);
  renderLoaded();
}
function renderLoaded() {
  const n = state.albums.size;
  $('#loaded').innerHTML = importLog.map(l => `
    <li class="${l.cls}"><span class="dot"></span><span><b>${esc(l.name)}</b><br><small>${esc(l.info)}${l.warn ? '<br>' + esc(l.warn) : ''}</small></span></li>`).join('')
    + (n ? `<li class="total">ライブラリに <b>${n.toLocaleString()}</b> 作品</li>` : '');
}
$('#file').onchange = e => { importFiles([...e.target.files]); e.target.value = ''; };
const drop = $('#drop');
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => importFiles([...e.dataTransfer.files]));
$('#manual').onsubmit = e => {
  e.preventDefault();
  const artist = $('#m-artist').value, album = $('#m-album').value;
  addTrack({ artist, album, release: $('#m-year').value, added: new Date().getFullYear(), kind: 'album', source: '手動' });
  saveAlbums();
  importLog.unshift({ cls: '', name: `${artist} — ${album}`, info: '手動で追加' });
  renderLoaded();
  e.target.reset();
};
$('#reset').onclick = () => {
  if (!confirm('読み込んだライブラリ・評価・ジャケット設定をすべて削除します。元に戻せません。よろしいですか？')) return;
  Object.keys(localStorage).filter(k => k.startsWith(LS)).forEach(k => localStorage.removeItem(k));
  location.hash = ''; location.reload();
};

/* ========== 2. 選ぶ ========== */
// 年が未設定・範囲外なら「今年（なければ最新の年）」に決めて保存する。どの画面から開いても範囲が定まるように
function resolveYear() {
  const s = state.settings, count = {};
  for (const a of state.albums.values()) for (const y of albumYears(a, s.basis)) count[y] = (count[y] || 0) + 1;
  const years = Object.keys(count).map(Number).sort((a, b) => b - a);
  if (s.year !== 'all' && !years.includes(Number(s.year))) {
    const now = new Date().getFullYear();
    s.year = years.includes(now) ? now : (years[0] ?? 'all');
    save('settings', s);
  }
  return years;
}
function renderYearOptions() {
  const s = state.settings, years = resolveYear();
  $('#year').innerHTML = years.map(y => `<option value="${y}">${y}年</option>`).join('') + `<option value="all">すべての年</option>`;
  $('#year').value = String(s.year);
}
function tileHtml(a) {
  const k = kindOf(a);
  return `<div class="tile ${state.excluded[a.key] ? 'off' : ''}" data-key="${esc(a.key)}">
    ${artHtml(a)}<span class="check">✓</span>
    <select class="kind" title="種別を変更">${KINDS.map(([id, l]) => `<option value="${id}" ${id === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <div class="tt">${esc(dispTitle(a))}</div>
    <div class="ta">${esc(a.artist)}${a.releaseYear ? ' · ' + a.releaseYear : ''}</div>
  </div>`;
}
function renderPick() {
  const s = state.settings;
  $('#basis').value = s.basis; $('#sort').value = s.sort;
  if (document.activeElement !== $('#q')) $('#q').value = s.q;
  renderYearOptions();
  const inY = [...state.albums.values()].filter(inYear);
  const cnt = {}; inY.forEach(a => { const k = kindOf(a); cnt[k] = (cnt[k] || 0) + 1; });
  $('#kinds').innerHTML = KINDS.map(([id, l]) =>
    `<button class="chip ${s.show.includes(id) ? 'on' : ''}" data-kind="${id}">${l}<em>${cnt[id] || 0}</em></button>`).join('');
  const all = candidates();
  const q = norm(s.q);
  const shown = q ? all.filter(a => norm(a.artist + a.title).includes(q)) : all;
  updatePickCount(all);
  const LIMIT = 400;
  const grid = $('#grid');
  if (!state.albums.size) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">まだライブラリが読み込まれていません。<br><button class="cta" onclick="show('import')">ライブラリを読み込む</button></div>`;
    return;
  }
  grid.innerHTML = shown.length
    ? shown.slice(0, LIMIT).map(tileHtml).join('') + (shown.length > LIMIT ? `<div class="empty" style="grid-column:1/-1">ほか ${shown.length - LIMIT} 作品 ・ 検索で絞り込めます</div>` : '')
    : `<div class="empty" style="grid-column:1/-1">この条件の作品はありません。<br>年や種別を変えてみてください。</div>`;
  hydrate(grid);
}
function updatePickCount(all = candidates()) {
  const on = all.filter(a => !state.excluded[a.key]).length;
  $('#pick-count').innerHTML = `<b>${all.length}</b> 作品のうち <b>${on}</b> 作品を評価`;
  $('#pick-dock').textContent = `${on} 作品を選択中`;
}
const saveSettings = () => save('settings', state.settings);
$('#basis').onchange = e => { state.settings.basis = e.target.value; saveSettings(); renderPick(); };
$('#year').onchange = e => { state.settings.year = e.target.value === 'all' ? 'all' : Number(e.target.value); saveSettings(); renderPick(); };
$('#sort').onchange = e => { state.settings.sort = e.target.value; saveSettings(); renderPick(); };
$('#q').oninput = e => { state.settings.q = e.target.value; renderPick(); };
$('#kinds').onclick = e => {
  const b = e.target.closest('[data-kind]'); if (!b) return;
  const s = state.settings, k = b.dataset.kind;
  s.show = s.show.includes(k) ? s.show.filter(x => x !== k) : [...s.show, k];
  saveSettings(); renderPick();
};
$('#grid').addEventListener('change', e => {
  if (!e.target.matches('.kind')) return;
  const a = state.albums.get(e.target.closest('.tile').dataset.key);
  if (e.target.value === autoKind(a)) delete state.kinds[a.key]; else state.kinds[a.key] = e.target.value;
  save('kinds', state.kinds);
  if (!state.settings.show.includes(e.target.value)) toast(`「${KIND_LABEL[e.target.value]}」に変更しました（現在は非表示の種別です）`);
  renderPick();
});
$('#grid').addEventListener('click', e => {
  const tile = e.target.closest('.tile');
  if (!tile || e.target.matches('.kind')) return;
  const k = tile.dataset.key;
  if (state.excluded[k]) delete state.excluded[k]; else state.excluded[k] = 1;
  save('excluded', state.excluded);
  tile.classList.toggle('off', !!state.excluded[k]);
  updatePickCount();
});
const bulk = on => {
  document.querySelectorAll('#grid .tile').forEach(t => { const k = t.dataset.key; if (on) delete state.excluded[k]; else state.excluded[k] = 1; });
  save('excluded', state.excluded); renderPick();
};
$('#sel-all').onclick = () => bulk(true);
$('#sel-none').onclick = () => bulk(false);

/* ========== 3. 評価する ========== */
function total(key) {
  const r = state.ratings[key];
  if (!r) return null;
  let s = 0;
  for (const c of CRITERIA) { if (r[c.id] == null) return null; s += r[c.id]; }
  return s;
}
const partial = key => CRITERIA.reduce((s, c) => s + ((state.ratings[key] || {})[c.id] || 0), 0);

let rateList = [], rateIdx = 0, rateKey = null, activeCrit = 0;
function enterRate() {
  rateList = targets();
  const empty = !rateList.length;
  $('#rate-empty').hidden = !empty; $('#rate-body').hidden = empty;
  if (empty) {
    $('#rate-empty').innerHTML = `評価するアルバムがありません。<br><button class="cta" onclick="show('pick')">アルバムを選ぶ</button>`;
    return;
  }
  const i = rateList.findIndex(a => a.key === rateKey);
  if (i >= 0) rateIdx = i;
  else { const u = rateList.findIndex(a => total(a.key) == null); rateIdx = u < 0 ? 0 : u; }
  $('#strip').innerHTML = rateList.map((a, i) => `<button data-i="${i}" title="${esc(a.artist + ' — ' + dispTitle(a))}">${artHtml(a)}</button>`).join('');
  hydrate($('#strip'));
  $('#criteria').innerHTML = CRITERIA.map((c, ci) => `
    <div class="crit" data-ci="${ci}">
      <div class="crit-h"><b>${c.name}</b><span class="v"></span></div>
      <p>${c.desc}</p>
      <div class="scale">${Array.from({ length: 10 }, (_, i) => `<button data-v="${i + 1}">${i + 1}</button>`).join('')}</div>
    </div>`).join('');
  renderAlbum();
}
function renderAlbum() {
  const a = rateList[rateIdx]; rateKey = a.key;
  const r = state.ratings[a.key] || {};
  $('#r-cover').innerHTML = artHtml(a); hydrate($('#r-cover'));
  $('#r-artist').textContent = a.artist;
  $('#r-album').textContent = dispTitle(a);
  $('#r-info').textContent = [a.releaseYear && a.releaseYear + '年', KIND_LABEL[kindOf(a)], a.plays ? a.plays.toLocaleString() + '回再生' : '', a.sources.join(' / ')].filter(Boolean).join(' ・ ');
  const u = CRITERIA.findIndex(c => r[c.id] == null);
  activeCrit = u < 0 ? 0 : u;
  $('#r-pos').textContent = `${rateIdx + 1} / ${rateList.length}`;
  $('#prev').disabled = rateIdx === 0;
  document.querySelectorAll('#strip button').forEach((b, i) => {
    b.classList.toggle('cur', i === rateIdx);
    b.classList.toggle('done', total(rateList[i].key) != null);
  });
  document.querySelector('#strip .cur')?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  paintCriteria();
}
function paintCriteria() {
  const key = rateKey, r = state.ratings[key] || {};
  document.querySelectorAll('#criteria .crit').forEach((el, ci) => {
    const v = r[CRITERIA[ci].id];
    el.classList.toggle('active', ci === activeCrit);
    const ve = el.querySelector('.v'); ve.textContent = v ?? '–'; ve.classList.toggle('none', v == null);
    el.querySelectorAll('.scale button').forEach(b => {
      const n = Number(b.dataset.v);
      b.classList.toggle('on', n === v);
      b.classList.toggle('lit', v != null && n < v);
    });
  });
  const t = total(key);
  const tb = $('#r-total');
  tb.textContent = t ?? (partial(key) || '—');
  tb.classList.toggle('partial', t == null);
  const last = rateIdx === rateList.length - 1;
  $('#next').textContent = last ? '仕上げへ →' : '次へ →';
  $('#next').classList.toggle('ready', t != null);
  const sb = document.querySelectorAll('#strip button')[rateIdx];
  sb?.classList.toggle('done', t != null);
}
function setScore(ci, v) {
  const r = state.ratings[rateKey] ||= {};
  r[CRITERIA[ci].id] = v;
  save('ratings', state.ratings);
  const next = CRITERIA.findIndex((c, i) => i > ci && r[c.id] == null);
  const first = CRITERIA.findIndex(c => r[c.id] == null);
  activeCrit = next >= 0 ? next : first >= 0 ? first : ci;
  paintCriteria();
}
function go(d) {
  const n = rateIdx + d;
  if (n >= rateList.length) return show('result');
  if (n < 0) return;
  rateIdx = n; renderAlbum();
}
$('#criteria').onclick = e => {
  const crit = e.target.closest('.crit'); if (!crit) return;
  const ci = Number(crit.dataset.ci);
  const b = e.target.closest('.scale button');
  if (b) setScore(ci, Number(b.dataset.v)); else { activeCrit = ci; paintCriteria(); }
};
$('#prev').onclick = () => go(-1);
$('#next').onclick = () => go(1);
$('#strip').onclick = e => { const b = e.target.closest('button'); if (b) { rateIdx = Number(b.dataset.i); renderAlbum(); } };
$('#r-cover').onclick = () => openPicker(state.albums.get(rateKey));
$('#skip').onclick = () => {
  state.excluded[rateKey] = 1; save('excluded', state.excluded);
  toast('ランキングから外しました（「選ぶ」で戻せます）');
  rateKey = rateList[rateIdx + 1]?.key || rateList[rateIdx - 1]?.key || null;
  enterRate();
};
document.addEventListener('keydown', e => {
  if (current !== 'rate' || !$('#picker').hidden || e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey || !rateList.length) return;
  if (/^[0-9]$/.test(e.key)) { setScore(activeCrit, e.key === '0' ? 10 : Number(e.key)); }
  else if (e.key === 'ArrowDown') { activeCrit = Math.min(CRITERIA.length - 1, activeCrit + 1); paintCriteria(); }
  else if (e.key === 'ArrowUp') { activeCrit = Math.max(0, activeCrit - 1); paintCriteria(); }
  else if (e.key === 'ArrowRight' || e.key === 'Enter') go(1);
  else if (e.key === 'ArrowLeft') go(-1);
  else return;
  e.preventDefault();
});

/* ========== ジャケット選択 ========== */
let pkAlbum = null, pkToken = null;
function openPicker(a) {
  if (!a) return;
  pkAlbum = a;
  $('#picker').hidden = false;
  $('#pk-name').textContent = `${a.artist} — ${dispTitle(a)}`;
  const grid = $('#pk-grid'); grid.innerHTML = '';
  const cur = knownArt(a), seen = new Set(), token = pkToken = {};
  let found = 0;
  const add = c => {
    if (c.src !== '使用中') found++;
    if (seen.has(c.url)) {   // 使用中の画像と同じ → ラベルに出典を追記
      const t = grid.querySelector(`.pk.sel span`);
      if (c.url === cur && t && !t.dataset.src) { t.dataset.src = 1; t.textContent = `${c.src}${c.score >= 1.5 ? ' ・ 一致' : ''} ・ 使用中`; }
      return;
    }
    seen.add(c.url);
    const b = document.createElement('button');
    b.className = 'pk' + (c.url === cur ? ' sel' : '');
    b.dataset.url = c.url; b.dataset.score = c.score;
    b.innerHTML = `<div class="art"></div><span>${esc(c.src)}${c.score >= 1.5 ? ' ・ 一致' : ''}</span><small title="${esc(c.note)}">${esc(c.note)}</small>`;
    const img = document.createElement('img'); img.alt = ''; if (!c.url.startsWith('data:')) img.crossOrigin = 'anonymous';
    img.onerror = () => b.remove(); img.src = c.url; b.firstChild.appendChild(img);
    grid.insertBefore(b, [...grid.children].find(x => Number(x.dataset.score) < c.score) || null);
  };
  if (cur) add(cand(cur, '使用中', 9, '', 9));
  $('#pk-status').textContent = 'Apple Music・Deezer・MusicBrainz・Wikipedia を検索中…';
  allCandidates(a, list => { if (pkToken === token) list.sort((x, y) => y.score - x.score).forEach(add); }).then(() => {
    if (pkToken !== token) return;
    const n = grid.children.length;
    $('#pk-status').textContent = found > 0 ? `${n} 件の候補（Apple Music・Deezer・MusicBrainz・Wikipedia）` : '候補が見つかりませんでした。画像のアップロードかURLで設定できます。';
  });
}
function closePicker() { $('#picker').hidden = true; pkToken = null; }
$('#pk-close').onclick = closePicker;
$('#picker').onclick = e => { if (e.target.id === 'picker') closePicker(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#picker').hidden) closePicker(); });
$('#pk-grid').onclick = e => {
  const b = e.target.closest('.pk'); if (!b) return;
  setArt(pkAlbum, b.dataset.url); closePicker(); toast('ジャケットを変更しました');
};
async function useImageFile(f) {
  if (!f || !f.type.startsWith('image/')) return toast('画像ファイルを選んでください');
  const img = await loadImage(URL.createObjectURL(f));
  if (!img) return toast('画像を読み込めませんでした');
  const c = document.createElement('canvas'); c.width = c.height = 800;
  drawCover(c.getContext('2d'), img, 0, 0, 800, 800);
  setArt(pkAlbum, c.toDataURL('image/jpeg', 0.88)); closePicker(); toast('ジャケットを設定しました');
}
async function useImageUrl(url) {
  url = clean(url); if (!/^https?:\/\//.test(url)) return toast('http(s):// から始まる画像URLを入力してください');
  const img = await loadImage(url);
  if (!img) return toast('この画像はサイト側の制限で使えません。画像を保存してアップロードしてください', 4500);
  setArt(pkAlbum, url); closePicker(); toast('ジャケットを設定しました');
}
$('#pk-file').onchange = e => { useImageFile(e.target.files[0]); e.target.value = ''; };
$('#pk-url').onsubmit = e => { e.preventDefault(); useImageUrl($('#pk-url-in').value); $('#pk-url-in').value = ''; };
const sheet = document.querySelector('#picker .sheet');
sheet.addEventListener('dragover', e => { e.preventDefault(); sheet.classList.add('over'); });
sheet.addEventListener('dragleave', () => sheet.classList.remove('over'));
sheet.addEventListener('drop', e => {
  e.preventDefault(); sheet.classList.remove('over');
  const f = e.dataTransfer.files[0];
  if (f) useImageFile(f); else useImageUrl(e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain'));
});

/* ========== 4. 仕上げる ========== */
function defaultTitles() {
  const s = state.settings;
  const y = s.year === 'all' ? '' : s.year;
  const onlyAlbums = s.show.length === 1 && s.show[0] === 'album';
  const noun = onlyAlbums ? 'アルバム' : '作品';
  return {
    title: y ? `${y} BEST ALBUMS` : 'BEST ALBUMS',
    sub: !y ? `オールタイム・ベスト${noun}ランキング`
      : s.basis === 'release' ? `年間ベスト${noun}ランキング`
      : s.basis === 'added' ? `${y}年に出会った${noun} ランキング` : `${y}年によく聴いた${noun} ランキング`,
  };
}
function enterResult() {
  const d = defaultTitles();
  $('#o-title').value = state.out.title || d.title;
  $('#o-sub').value = state.out.sub || d.sub;
  document.querySelectorAll('#o-count button').forEach(b => b.classList.toggle('on', Number(b.dataset.v) === state.out.count));
  document.querySelectorAll('#o-theme button').forEach(b => b.classList.toggle('on', b.dataset.v === state.out.theme));
  generate();
}
let genTimer, genSeq = 0, lastUrl = null;
const imgCache = new Map();
const scheduleGen = () => { clearTimeout(genTimer); genTimer = setTimeout(generate, 450); };
async function generate() {
  const seq = ++genSeq, st = $('#o-status'), dl = $('#dl');
  const rated = targets().filter(a => total(a.key) != null)
    .map(a => ({ a, score: total(a.key), love: state.ratings[a.key].love }))
    .sort((x, y) => y.score - x.score || y.love - x.love || x.a.title.localeCompare(y.a.title, 'ja'));
  if (!rated.length) {
    st.textContent = 'まだ評価が完了したアルバムがありません。5項目すべてを採点すると、ここにランキングが表示されます。';
    $('#o-img').removeAttribute('src'); dl.classList.add('disabled'); $('#o-missing').innerHTML = '';
    lastShare = null; $('#share-x').classList.add('disabled');
    return;
  }
  rated.forEach((r, i) => { r.rank = i > 0 && r.score === rated[i - 1].score ? rated[i - 1].rank : i + 1; });
  const list = rated.slice(0, state.out.count || rated.length);
  $('#preview').classList.add('busy');
  const imgs = [];
  for (let i = 0; i < list.length; i++) {
    st.textContent = `ジャケットを準備中… ${i + 1} / ${list.length}`;
    const url = await getArt(list[i].a);
    if (url && !imgCache.has(url)) imgCache.set(url, await loadImage(url));
    imgs.push(url ? imgCache.get(url) : null);
    if (seq !== genSeq) return;
  }
  await document.fonts?.ready;
  const title = $('#o-title').value || 'BEST ALBUMS';
  const cv = drawRanking(list, rated.length, imgs, { title, sub: $('#o-sub').value, theme: state.out.theme });
  cv.toBlob(blob => {
    if (seq !== genSeq) return;
    lastShare = { blob, title, list };
    $('#share-x').classList.remove('disabled');
    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(blob);
    $('#o-img').src = lastUrl;
    $('#preview').classList.remove('busy');
    dl.href = lastUrl; dl.classList.remove('disabled');
    dl.download = `${title.replace(/[\\/:*?"<>|\s]+/g, '-')}.png`;
    st.textContent = `${list.length} 作品を掲載（評価済み ${rated.length} 作品）`;
    const miss = list.filter((_, i) => !imgs[i]);
    $('#o-missing').innerHTML = miss.length ? `<div class="miss"><b>ジャケット未設定 ・ クリックで設定</b>${miss.map(m =>
      `<button data-key="${esc(m.a.key)}">${artHtml(m.a)}<span>${esc(dispTitle(m.a))}</span></button>`).join('')}</div>` : '';
  }, 'image/png');
}
/* ---------- Xで共有 ---------- */
let lastShare = null;
// X の文字数：全角は2、半角は1として数え、280以内に収める
const xLen = s => [...s].reduce((n, c) => n + (/[\u0000-\u10ff\u2000-\u200d\u2010-\u201f\u2032-\u2037]/.test(c) ? 1 : 2), 0);
function shareText() {
  const { title, list } = lastShare;
  const y = (title.match(/(?:19|20)\d{2}/) || [])[0];
  const tags = `#ベストアルバム${y || ''} #BestAlbums${y || ''}`;
  const head = `${title}`;
  let lines = [];
  for (const it of list.slice(0, 3)) {
    const cand = [...lines, `${it.rank}位 ${it.a.artist}『${dispTitle(it.a)}』`];
    if (xLen([head, ...cand, '', tags].join('\n')) > 270) break;
    lines = cand;
  }
  return [head, ...lines, '', tags].join('\n');
}
async function shareToX() {
  if (!lastShare) return;
  const text = shareText();
  const file = new File([lastShare.blob], 'best-albums.png', { type: 'image/png' });
  // スマホ：共有シートから X を選ぶと画像付きで投稿できる
  const touch = matchMedia('(hover: none)').matches;
  if (touch && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], text }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  // パソコン：画像をクリップボードへコピーしてから、文面入りの投稿画面を開く
  let copied = false;
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': lastShare.blob })]); copied = true; } catch {}
  if (!copied) { const a = document.createElement('a'); a.href = lastUrl; a.download = $('#dl').download; a.click(); }
  // X を開く前に貼り付け方を案内する（X を開くとこのタブは裏に回り、トーストが見えないため）
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  $('#xg-title').textContent = copied ? '画像をコピーしました' : '画像を保存しました';
  $('#xg-key').textContent = mac ? '⌘' : 'Ctrl';
  $('.xg-steps li:nth-child(2)').innerHTML = copied
    ? `本文をクリックして <kbd>${mac ? '⌘' : 'Ctrl'}</kbd> + <kbd>V</kbd> で画像を貼り付け`
    : '画像ボタンから、保存した画像（ダウンロードフォルダ）を添付';
  $('#xg-img').src = lastUrl;
  $('#xg-open').onclick = () => { $('#xguide').hidden = true; window.open(`https://x.com/intent/post?text=${enc(text)}`, '_blank', 'noopener'); };
  $('#xguide').hidden = false;
}
$('#xg-close').onclick = () => { $('#xguide').hidden = true; };
$('#xguide').onclick = e => { if (e.target.id === 'xguide') $('#xguide').hidden = true; };
/* ---------- X に直接投稿（server.py 経由） ---------- */
let xStatus = null;
async function fetchXStatus() {
  try { const r = await fetch('/api/x/status'); xStatus = r.ok ? await r.json() : null; }
  catch { xStatus = null; }   // 静的サーバーで開いている場合など → 連携機能なし
  return xStatus;
}
function updateXCount() {
  const n = xLen($('#xp-text').value);
  $('#xp-count').textContent = `${n} / 280`;
  $('#xp-count').classList.toggle('over', n > 280);
  $('#xp-send').disabled = n > 280 || !xStatus?.connected;
}
function renderXState() {
  const st = xStatus, msg = $('#xp-msg');
  $('#xp-account').textContent = st?.connected ? `@${st.username || '?'} として投稿` : '';
  $('#xp-send').hidden = !st?.connected;
  $('#xp-connect').hidden = !(st?.configured && !st.connected);
  msg.className = 'small';
  msg.textContent = !st ? 'X に直接投稿するには、server.py でアプリを起動してください（X連携の設定.md を参照）。'
    : !st.configured ? 'X 連携の設定（Client ID）がまだです。「X連携の設定.md」の手順で設定してください。'
    : !st.connected ? 'はじめに X と連携してください。連携は一度だけで、以降はボタンひとつで投稿できます。' : '';
  $('#xp-foot').innerHTML = st?.connected ? '<button class="link" id="xp-logout">連携を解除</button>' : '';
  updateXCount();
}
async function openXPost() {
  if (!lastShare) return;
  $('#xp-img').src = lastUrl;
  $('#xp-text').value = shareText();
  $('#xpost').hidden = false;
  renderXState();
  await fetchXStatus();
  renderXState();
}
// 5MB を超える場合は JPEG に変換して小さくする（X の画像上限）
async function imageForUpload(blob) {
  if (blob.size <= 4.8 * 1024 * 1024) return blob;
  const img = await createImageBitmap(blob);
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  c.getContext('2d').drawImage(img, 0, 0);
  for (const q of [0.92, 0.85, 0.75]) {
    const j = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
    if (j.size <= 4.8 * 1024 * 1024) return j;
  }
  throw new Error('画像が大きすぎます');
}
const blobToBase64 = b => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(b); });
async function sendXPost() {
  const btn = $('#xp-send'), msg = $('#xp-msg');
  btn.disabled = true; btn.textContent = '投稿中…'; msg.className = 'small'; msg.textContent = '';
  try {
    const image = await blobToBase64(await imageForUpload(lastShare.blob));
    const r = await fetch('/api/x/post', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: $('#xp-text').value, image }) });
    const j = await r.json();
    if (!r.ok) {
      if (r.status === 401) { await fetchXStatus(); renderXState(); }
      throw new Error(j.error || '投稿に失敗しました');
    }
    $('#xpost').hidden = true;
    toast('X に投稿しました', 4000);
    window.open(j.url, '_blank', 'noopener');
  } catch (e) {
    msg.className = 'small err'; msg.textContent = e.message;
  } finally {
    btn.textContent = '投稿する'; updateXCount();
  }
}
$('#share-x').onclick = () => {
  // X 連携を設定した人（server.py ＋ Client ID）だけ直接投稿画面へ。
  // それ以外のユーザーは、スマホは共有シート・パソコンは画像コピー＋投稿画面の通常の共有へ
  if (!xStatus?.configured) return shareToX();
  if (matchMedia('(hover: none)').matches && !xStatus.connected && navigator.canShare) return shareToX();
  openXPost();
};
$('#xp-text').oninput = updateXCount;
$('#xp-send').onclick = sendXPost;
$('#xp-connect').onclick = () => { location.href = '/api/x/login'; };
$('#xp-fallback').onclick = () => { $('#xpost').hidden = true; shareToX(); };
$('#xp-close').onclick = () => { $('#xpost').hidden = true; };
$('#xpost').onclick = e => { if (e.target.id === 'xpost') $('#xpost').hidden = true; };
$('#xp-foot').onclick = async e => {
  if (e.target.id !== 'xp-logout') return;
  await fetch('/api/x/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  await fetchXStatus(); renderXState(); toast('X との連携を解除しました');
};
// 連携から戻ってきたとき
(() => {
  const p = new URLSearchParams(location.search), x = p.get('x');
  if (!x) return;
  history.replaceState(null, '', location.pathname + location.hash);
  const m = { connected: 'X と連携しました。「Xで共有」から投稿できます', denied: 'X との連携がキャンセルされました',
    not_configured: 'X 連携の設定（Client ID）がまだです', error: '連携に失敗しました: ' + (p.get('msg') || '') }[x];
  if (m) setTimeout(() => toast(m, 6000), 300);
  if (x === 'connected') setTimeout(() => { if (lastShare) openXPost(); }, 2500);
})();
fetchXStatus();
$('#o-missing').onclick = e => { const b = e.target.closest('[data-key]'); if (b) openPicker(state.albums.get(b.dataset.key)); };
$('#o-title').oninput = e => { state.out.title = e.target.value; save('out', state.out); scheduleGen(); };
$('#o-sub').oninput = e => { state.out.sub = e.target.value; save('out', state.out); scheduleGen(); };
document.querySelectorAll('.seg').forEach(seg => seg.onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  if (seg.id === 'o-count') state.out.count = Number(b.dataset.v); else state.out.theme = b.dataset.v;
  save('out', state.out); generate();
});

/* ========== 起動 ========== */
renderLoaded();
runMerge().then(n => { if (n && current === 'pick') renderPick(); if (n) renderLoaded(); });
const startStep = location.hash.slice(1);
show(['import', 'pick', 'rate', 'result'].includes(startStep) ? startStep : (state.albums.size ? 'pick' : 'import'));
