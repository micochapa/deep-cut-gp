/* Deep Cut GP — gate prototype. Fully static: no server, no external calls.
   All puzzle content ships as static JSON in ./days/. State lives in localStorage. */
'use strict';

/* ================= Config ================= */
const CONFIG = {
  LAUNCH_DATE: '2026-12-27',   // <-- Phase 3: set to the actual go-live date (America/Chicago) at deploy. Prepared Dec 27, 2026 — if the push lands on a later date, update this value to that date BEFORE pushing (see PHASE3-STATUS.md).
                               //     Day 1 serves on this date; the set advances daily,
                               //     cycling through the 30 banked days.
  PROMPT_SECONDS: 25,
  TOTAL_DAYS: 30,
  SITE_NAME: 'Deep Cut GP',
};

/* Dev/testing hooks (discreet; used by the footer day-picker and QA):
   ?day=N    practice-load day N        ?secs=N   shorten the per-prompt timer
   ?date=YYYY-MM-DD   simulate "today"                                        */
const QS = new URLSearchParams(location.search);
const DEV_DAY = QS.has('day') ? Math.max(1, Math.min(CONFIG.TOTAL_DAYS, parseInt(QS.get('day'), 10) || 1)) : null;
const PROMPT_SECONDS = QS.has('secs') ? Math.max(1, parseInt(QS.get('secs'), 10) || CONFIG.PROMPT_SECONDS) : CONFIG.PROMPT_SECONDS;

/* ================= Analytics placeholder =================
   TODO Phase 3 — measurement wiring (gate-definition §3.6). At submission, point
   track() at a privacy-respecting counter (GoatCounter free tier or Cloudflare Web
   Analytics) and the Alldle SDK. Events the gate needs:
     play_start {puzzle, mode} · prompt_answer {puzzle, promptId, tier|null}
     set_complete {puzzle, mode, score} · share_click {puzzle}
     return_visit (anonymous localStorage id, distinct-day count -> return rate)
   No third-party trackers are wired in this prototype. */
const track = (/* event, data */) => {};

/* ================= Tiers ================= */
const TIERS = {
  5: { points: 100, label: 'Deep Cut',  emoji: '🟪' },
  4: { points: 85,  label: 'Rare',      emoji: '🟦' },
  3: { points: 60,  label: 'Uncommon',  emoji: '🟩' },
  2: { points: 30,  label: 'Known',     emoji: '🟨' },
  1: { points: 10,  label: 'Obvious',   emoji: '⬜' },
};
const MISS_EMOJI = '⬛';

/* ================= Dates ================= */
function localDateStr(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function todayStr() {
  if (QS.has('date') && /^\d{4}-\d{2}-\d{2}$/.test(QS.get('date'))) return QS.get('date');
  return localDateStr(new Date());
}
function daysBetween(aStr, bStr) { // whole days from a to b, local-time safe
  const a = new Date(aStr + 'T12:00:00'), b = new Date(bStr + 'T12:00:00');
  return Math.round((b - a) / 86400000);
}
const TODAY = todayStr();
const DAYS_SINCE = Math.max(0, daysBetween(CONFIG.LAUNCH_DATE, TODAY));
const TODAY_INDEX = DAYS_SINCE % CONFIG.TOTAL_DAYS;        // 0-based into days/
const TODAY_PUZZLE = DAYS_SINCE + 1;                        // public puzzle number

/* ================= Storage ================= */
const LS_OFFICIAL = 'deepcutgp.official.v1';
const LS_STREAK = 'deepcutgp.streak.v1';
const LS_BEST = 'deepcutgp.best.v1';
const loadJSON = (k, fb) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? fb; } catch { return fb; } };
const saveJSON = (k, v) => localStorage.setItem(k, JSON.stringify(v));

function effectiveStreak() {
  const s = loadJSON(LS_STREAK, { count: 0, lastDate: null });
  if (!s.lastDate) return 0;
  const gap = daysBetween(s.lastDate, TODAY);
  return gap <= 1 ? s.count : 0; // streak survives only if played today or yesterday
}
function recordOfficialCompletion() {
  const s = loadJSON(LS_STREAK, { count: 0, lastDate: null });
  if (s.lastDate === TODAY) return s.count;
  s.count = (s.lastDate && daysBetween(s.lastDate, TODAY) === 1) ? s.count + 1 : 1;
  s.lastDate = TODAY;
  saveJSON(LS_STREAK, s);
  return s.count;
}

/* ================= Answer matching =================
   Normalization: lowercase, diacritics stripped, punctuation -> space.
   A typed answer matches a prompt answer if its normalized form equals any of
   that answer's normalized aliases (full name, surname, initial form, ...).
   Ambiguity (Phase 1: 89 shared normalized forms, e.g. "schumacher",
   "m schumacher"): if one typed form matches several answers in the set, the
   MOST PROMINENT entity wins — lowest tier number (tier 1 = most famous);
   ties break to the answer listed first in the set. The UI notes the choice. */
function norm(s) {
  return (s || '').toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim().replace(/\s+/g, ' ');
}
function buildMatcher(prompt) {
  const map = new Map();
  prompt.answers.forEach((ans, idx) => {
    ans._idx = idx;
    for (const al of ans.aliases) {
      const k = norm(al);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(ans);
    }
  });
  return map;
}
function judge(prompt, matcher, rawInput) {
  const key = norm(rawInput);
  if (!key) return null;
  const cands = matcher.get(key);
  if (!cands || !cands.length) return { hit: false };
  const best = cands.slice().sort((a, b) => (a.tier - b.tier) || (a._idx - b._idx))[0];
  return { hit: true, answer: best, ambiguous: cands.length > 1 };
}
/* Share of the answer set that is MORE COMMON than the given tier,
   i.e. "rarer than X% of correct answers". */
function rarerThanPct(prompt, tier) {
  const total = prompt.answers.length;
  const moreCommon = prompt.answers.filter(a => a.tier < tier).length;
  return Math.round(100 * moreCommon / total);
}
function rarestAnswer(prompt) {
  return prompt.answers.slice().sort((a, b) => (b.tier - a.tier) || (b.points - a.points))[0];
}

/* ================= Data loading ================= */
const dayCache = {};
async function loadDay(index0) { // 0-based
  if (dayCache[index0]) return dayCache[index0];
  const n = String(index0 + 1).padStart(2, '0');
  const res = await fetch(`days/day-${n}.json`);
  if (!res.ok) throw new Error('day load failed: ' + res.status);
  const data = await res.json();
  dayCache[index0] = data;
  return data;
}

/* ================= DOM ================= */
const $ = id => document.getElementById(id);
const screens = { home: $('screen-home'), game: $('screen-game'), summary: $('screen-summary') };
function show(name) {
  for (const k in screens) screens[k].classList.toggle('hidden', k !== name);
  window.scrollTo(0, 0);
}

/* ================= Game state ================= */
let G = null; // {dayData, puzzle, mode:'official'|'practice', i, results[], score, matcher, timerId, deadline, locked}
let todayData = null;

function startGame(dayData, puzzleNumber, mode) {
  G = {
    dayData, puzzle: puzzleNumber, mode,
    i: 0, results: [], score: 0, matcher: null,
    timerId: null, deadline: 0, locked: false,
  };
  $('game-mode').classList.toggle('hidden', mode !== 'practice');
  track('play_start', { puzzle: puzzleNumber, mode });
  show('game');
  nextPrompt();
}

function nextPrompt() {
  if (G.i >= G.dayData.prompts.length) return finishGame();
  const p = G.dayData.prompts[G.i];
  G.matcher = buildMatcher(p);
  G.locked = false;
  $('game-progress').textContent = `Prompt ${G.i + 1} of ${G.dayData.prompts.length}`;
  $('game-score').textContent = `Score ${G.score}`;
  $('prompt-text').textContent = p.text;
  $('prompt-meta').textContent = `${p.answerCount} correct answers · rarer = more points`;
  const inp = $('answer-input');
  inp.value = '';
  inp.disabled = false;
  $('feedback').classList.add('hidden');
  startTimer();
  setTimeout(() => inp.focus({ preventScroll: true }), 50);
}

function startTimer() {
  clearInterval(G.timerId);
  const total = PROMPT_SECONDS * 1000;
  G.deadline = Date.now() + total;
  const fill = $('timer-fill'), num = $('timer-num');
  fill.classList.remove('low');
  fill.style.width = '100%';
  num.textContent = PROMPT_SECONDS;
  G.timerId = setInterval(() => {
    const left = G.deadline - Date.now();
    if (left <= 0) {
      clearInterval(G.timerId);
      fill.style.width = '0%';
      num.textContent = '0';
      return submitAnswer(null, 'timeout');
    }
    fill.style.width = (100 * left / total) + '%';
    fill.classList.toggle('low', left < 6000);
    num.textContent = Math.ceil(left / 1000);
  }, 100);
}

function submitAnswer(raw, reason) {
  if (!G || G.locked) return;
  G.locked = true;
  clearInterval(G.timerId);
  const p = G.dayData.prompts[G.i];
  const given = raw == null ? '' : raw.trim();
  let res;
  if (reason === 'timeout' || reason === 'skip' || !given) {
    res = { promptId: p.id, status: reason === 'timeout' ? 'timeout' : 'skip', given, points: 0, tier: null, name: null, ambiguous: false };
  } else {
    const j = judge(p, G.matcher, given);
    if (j && j.hit) {
      res = { promptId: p.id, status: 'correct', given, points: j.answer.points, tier: j.answer.tier, name: j.answer.name, ambiguous: j.ambiguous };
      G.score += j.answer.points;
    } else {
      res = { promptId: p.id, status: 'wrong', given, points: 0, tier: null, name: null, ambiguous: false };
    }
  }
  G.results.push(res);
  track('prompt_answer', { puzzle: G.puzzle, promptId: p.id, tier: res.tier });
  showFeedback(p, res);
  $('game-score').textContent = `Score ${G.score}`;
  setTimeout(() => { G.i += 1; nextPrompt(); }, 1700);
}

function showFeedback(p, res) {
  const fb = $('feedback');
  const rare = rarestAnswer(p);
  let html;
  if (res.status === 'correct') {
    const t = TIERS[res.tier];
    html = `<span class="pts">✓ ${escapeHtml(res.name)} — ${t.label} +${res.points}</span>` +
      `<span class="note">Rarer than ${rarerThanPct(p, res.tier)}% of the ${p.answerCount} correct answers.</span>`;
    if (res.ambiguous) {
      html += `<span class="note">“${escapeHtml(res.given)}” matches more than one driver — counted as ${escapeHtml(res.name)}, the most prominent.</span>`;
    }
    fb.className = 'feedback good';
  } else {
    const why = res.status === 'timeout' ? '⏱ Time!' : res.status === 'skip' ? 'Skipped.' : `✗ “${escapeHtml(res.given)}” isn't a correct answer.`;
    html = `<span class="pts">${why}</span>` +
      `<span class="note">Deepest cut: ${escapeHtml(rare.name)} (${rare.points} pts) · Most obvious: ${escapeHtml(mostCommon(p).name)} (10 pts).</span>`;
    fb.className = 'feedback bad';
  }
  fb.innerHTML = html;
  fb.classList.remove('hidden');
  $('answer-input').disabled = true;
}
function mostCommon(p) {
  return p.answers.slice().sort((a, b) => (a.tier - b.tier) || (a._idx - b._idx))[0];
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ================= Finish / summary ================= */
function finishGame() {
  clearInterval(G && G.timerId);
  const max = G.dayData.prompts.reduce((s, p) => s + Math.max(...p.answers.map(a => a.points)), 0);
  let streak = effectiveStreak();
  if (G.mode === 'official') {
    const all = loadJSON(LS_OFFICIAL, {});
    all[TODAY] = { puzzle: G.puzzle, score: G.score, max, results: G.results, date: TODAY };
    saveJSON(LS_OFFICIAL, all);
    streak = recordOfficialCompletion();
    const best = loadJSON(LS_BEST, 0);
    if (G.score > best) saveJSON(LS_BEST, G.score);
  }
  track('set_complete', { puzzle: G.puzzle, mode: G.mode, score: G.score });
  renderSummary(G.dayData, G.puzzle, G.mode, G.results, G.score, max, streak);
  G = null;
}

function buildShareText(puzzle, results, score, max, streak) {
  const blocks = results.map(r => r.tier ? TIERS[r.tier].emoji : MISS_EMOJI).join('');
  const lines = [
    `${CONFIG.SITE_NAME} #${puzzle} 🏁`,
    `${score}/${max}${streak > 1 ? ` · 🔥 ${streak}-day streak` : ''}`,
    blocks,
    `Play: ${location.origin}${location.pathname}`,
  ];
  return lines.join('\n');
}

let lastSummaryIndex = TODAY_INDEX; // day shown in the current summary (for Practice-again)
function renderSummary(dayData, puzzle, mode, results, score, max, streak) {
  if (mode !== 'practice' && window.alldle && typeof window.alldle.completeMode === 'function') {
    try {
      const src = new URLSearchParams(location.search).get('utm_source') || document.referrer || 'direct';
      window.alldle.completeMode('classic', { won: score > 0, score: score, maxScore: max, source: src });
    } catch (e) {}
  }
  lastSummaryIndex = ((puzzle - 1) % CONFIG.TOTAL_DAYS + CONFIG.TOTAL_DAYS) % CONFIG.TOTAL_DAYS;
  $('summary-title').textContent =
    (mode === 'practice' ? `Practice result — Puzzle #${puzzle}` : `Puzzle #${puzzle} complete`);
  $('summary-score').innerHTML = `${score}<small> / ${max}</small>`;
  $('summary-streak').textContent =
    mode === 'practice' ? 'Practice run — your official score is untouched.' :
    (streak > 1 ? `🔥 ${streak}-day streak` : streak === 1 ? 'Streak started — come back tomorrow to keep it alive.' : '');
  const rows = dayData.prompts.map((p, i) => {
    const r = results[i];
    if (!r) return '';
    if (r.status === 'correct') {
      const t = TIERS[r.tier];
      return `<div class="s-row">
        <p class="s-prompt">${escapeHtml(p.text)}</p>
        <p class="s-answer"><span class="tierdot t${r.tier}"></span>${escapeHtml(r.name)}<span class="pts">+${r.points}</span></p>
        <p class="s-meta">${t.label} · rarer than ${rarerThanPct(p, r.tier)}% of ${p.answerCount} correct answers${r.ambiguous ? ` · “${escapeHtml(r.given)}” was ambiguous — counted as the most prominent match` : ''}</p>
      </div>`;
    }
    const rare = rarestAnswer(p);
    const why = r.status === 'timeout' ? 'No answer in time' : r.status === 'skip' ? 'Skipped' : `You said “${escapeHtml(r.given)}”`;
    return `<div class="s-row">
      <p class="s-prompt">${escapeHtml(p.text)}</p>
      <p class="s-answer"><span class="tierdot miss"></span>${why}<span class="pts">+0</span></p>
      <p class="s-meta">Deepest cut: ${escapeHtml(rare.name)} (${rare.points} pts) · Most obvious: ${escapeHtml(mostCommon(p).name)} (10 pts)</p>
    </div>`;
  }).join('');
  $('summary-rows').innerHTML = rows;
  $('share-text').value = buildShareText(puzzle, results, score, max, mode === 'official' ? streak : 0);
  $('share-note').textContent = '';
  show('summary');
}

/* ================= Home ================= */
async function renderHome() {
  $('home-puzzle').textContent = `Puzzle #${TODAY_PUZZLE}`;
  const st = effectiveStreak();
  $('home-streak').textContent = st > 0 ? `🔥 ${st}` : '';
  const best = loadJSON(LS_BEST, 0);
  $('home-best').textContent = best > 0 ? `Your best official score: ${best}` : '';
  try {
    todayData = await loadDay(TODAY_INDEX);
  } catch (e) {
    $('home-status').textContent = 'Could not load today\'s set. Check your connection and reload.';
    return;
  }
  const official = loadJSON(LS_OFFICIAL, {})[TODAY];
  const playBtn = $('btn-play'), resBtn = $('btn-results'), pracBtn = $('btn-practice');
  if (official) {
    $('home-status').textContent = `You've played today's official set — ${official.score}/${official.max}. Practice is unlimited.`;
    playBtn.classList.add('hidden');
    resBtn.classList.remove('hidden');
    pracBtn.classList.remove('hidden');
  } else {
    $('home-status').textContent = 'Today\'s set is ready. One official run — make it count.';
    playBtn.disabled = false;
    playBtn.classList.remove('hidden');
    resBtn.classList.add('hidden');
    pracBtn.classList.add('hidden');
  }
  renderYesterday();
}

async function renderYesterday() {
  if (DAYS_SINCE < 1) return;
  try {
    const y = await loadDay((TODAY_INDEX + CONFIG.TOTAL_DAYS - 1) % CONFIG.TOTAL_DAYS);
    const rows = y.prompts.map(p => {
      const cuts = p.answers.filter(a => a.tier === 5).map(a => a.name);
      if (!cuts.length) return '';
      return `<div class="y-row"><p class="y-prompt">${escapeHtml(p.text)}</p><p class="y-names">${cuts.map(escapeHtml).join(' · ')}</p></div>`;
    }).join('');
    if (rows) {
      $('yesterday-list').innerHTML = rows;
      $('yesterday-card').classList.remove('hidden');
    }
  } catch { /* yesterday card is optional */ }
}

/* ================= Wiring ================= */
$('btn-play').addEventListener('click', () => { if (todayData) startGame(todayData, TODAY_PUZZLE, 'official'); });
$('btn-practice').addEventListener('click', () => { if (todayData) startGame(todayData, TODAY_PUZZLE, 'practice'); });
$('btn-results').addEventListener('click', () => {
  const official = loadJSON(LS_OFFICIAL, {})[TODAY];
  if (official && todayData) {
    renderSummary(todayData, official.puzzle, 'official', official.results, official.score, official.max, effectiveStreak());
  }
});
$('btn-again').addEventListener('click', async () => {
  // Practice the set currently being viewed: today's set, or the dev-picked day.
  const idx = lastSummaryIndex;
  const data = await loadDay(idx);
  startGame(data, idx + 1, 'practice');
});
$('btn-home').addEventListener('click', () => { renderHome(); show('home'); });
$('btn-skip').addEventListener('click', () => submitAnswer(null, 'skip'));
$('answer-form').addEventListener('submit', e => {
  e.preventDefault();
  submitAnswer($('answer-input').value, 'typed');
});
$('btn-share').addEventListener('click', async () => {
  track('share_click', {});
  const ta = $('share-text');
  try {
    await navigator.clipboard.writeText(ta.value);
    $('share-note').textContent = 'Copied — paste it anywhere. No answers in it, promise.';
  } catch {
    ta.select();
    document.execCommand && document.execCommand('copy');
    $('share-note').textContent = 'Selected — copy it now. No answers in it, promise.';
  }
});

/* Dev day-picker: practice any banked day. */
const picker = $('dev-day-picker');
for (let i = 1; i <= CONFIG.TOTAL_DAYS; i++) {
  const o = document.createElement('option');
  o.value = i; o.textContent = `Day ${i}`;
  picker.appendChild(o);
}
picker.addEventListener('change', async () => {
  const n = parseInt(picker.value, 10);
  const data = await loadDay(n - 1);
  startGame(data, n, 'practice');
});

/* Boot: ?day=N jumps straight into a practice run of that day. */
(async function boot() {
  track('return_visit', { puzzle: TODAY_PUZZLE });
  await renderHome();
  if (DEV_DAY) {
    const data = await loadDay(DEV_DAY - 1);
    startGame(data, DEV_DAY, 'practice');
  }
})();
