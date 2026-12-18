// 톡 번역 — 실리태번 번역 확장
import { DIRS, DEFAULT_PROMPTS } from './prompts.js';
import { detectLang, hash, parseTags, protect, restore, missingMarks, cleanReply, formatNotes, unformatNotes, buildMessages, normalizeUrl, callApi, fetchModels } from './core.js';

const VERSION = '1.3.2';
const KEY = 'tok_translate';
const X = 'tokTr'; // message.extra 안에 번역을 두는 자리: { h: 본문 해시, t: 다른 언어판, d: 방향, v: 'o'면 원문 보는 중 }
const FN = 'tokFn'; // 본편 답장의 역주만 바꿔 둔 표시 (본문 해시)
const ctx = () => SillyTavern.getContext();

const DEFAULTS = {
    enabled: true,
    autoIn: true,
    autoOut: false,
    outLang: 'auto',
    view: 'tap',
    notes: true,
    api: { url: '', key: '', model: '', temperature: '', maxTokens: '', stream: true },
    previous: 2,
    keepTags: 'UpdateVariable, StatusPlaceHolderImpl, think, thinking',
    preset: '',
    presets: [],
};
const BASE_PRESET = { id: '', name: '기본 (소설처럼)', prompts: DEFAULT_PROMPTS };

let S;
let editDir = 'enko';
const jobs = new Map(); // message → AbortController
let bulk = null;

const save = () => ctx().saveSettingsDebounced();
const toast = (type, msg, opt) => toastr[type](msg, '톡 번역', { escapeHtml: true, ...opt });
const currentPreset = () => S.presets.find(p => p.id === S.preset) ?? BASE_PRESET;
const ready = () => !!(normalizeUrl(S.api.url) && S.api.model.trim());

function loadSettings() {
    const all = ctx().extensionSettings;
    const old = all[KEY] ?? {};
    S = all[KEY] = { ...structuredClone(DEFAULTS), ...old, api: { ...DEFAULTS.api, ...old.api } };
    if (!Array.isArray(S.presets)) S.presets = [];
}

// ───────── 메시지에 붙은 번역 ─────────

const bodyOf = (m) => ctx().substituteParams(m.mes ?? '', { name2Override: m.name });
const bodyHash = (m, mes = m.mes) => hash(ctx().substituteParams(mes ?? '', { name2Override: m.name }));
const validTr = (m) => (m?.extra?.[X]?.t && m.extra[X].h === bodyHash(m)) ? m.extra[X] : null;

function shownText(m, tr) {
    if (S.view === 'both') return `${m.mes}\n\n---\n\n${tr.t}`;
    if (S.view === 'tap' && tr.v === 'o') return null;
    return tr.t;
}

/** 저장된 번역에 맞춰 보이는 글(display_text)을 정함. 바뀌었으면 true */
function applyView(m) {
    if (!m?.extra) return false;
    const before = m.extra.display_text;
    const tr = validTr(m);
    if (tr) {
        if (!tr.out && DIRS[tr.d]?.target === 'ko') tr.t = formatNotes(tr.t); // 예전에 번역해 둔 것의 역주도 번호로
        const text = shownText(m, tr);
        if (text === null) delete m.extra.display_text; else m.extra.display_text = text;
    } else if (m.extra[X]) { // 본문이 바뀌어 낡은 번역
        delete m.extra[X];
        delete m.extra.display_text;
    }
    syncSwipe(m);
    return before !== m.extra.display_text;
}

/**
 * 이 확장이 번역하지 않은 글(본편 모델이 한국어로 쓴 답장, 다른 번역 확장)에 달린 역주도 번호로 바꿈.
 * 본문은 그대로 두고 보이는 글만 바꿈. 바뀌었으면 true
 */
function foreignNotes(m) {
    if (!S.enabled || !S.notes || !m?.mes || m.is_system || m.extra?.[X]) return false;
    const own = m.extra?.[FN];
    if (own && (own !== bodyHash(m) || !m.extra.display_text)) { // 본문이 바뀜
        delete m.extra[FN];
        delete m.extra.display_text;
        return true;
    }
    const base = m.extra?.display_text ?? m.mes;
    const { text, kept } = protect(base, parseTags(S.keepTags));
    const noted = formatNotes(text);
    if (noted === text || detectLang(text) !== 'ko') return false;
    m.extra ??= {};
    if (!m.extra.display_text) m.extra[FN] = bodyHash(m);
    m.extra.display_text = restore(noted, kept);
    syncSwipe(m);
    return true;
}

function syncSwipe(m) {
    const extra = m.swipe_info?.[m.swipe_id]?.extra;
    if (!extra || typeof extra !== 'object') return;
    for (const k of [X, FN, 'display_text']) {
        if (m.extra[k] === undefined) delete extra[k]; else extra[k] = structuredClone(m.extra[k]);
    }
}

const mesEl = (id) => document.querySelector(`#chat .mes[mesid="${id}"]`);

function render(id) {
    const el = mesEl(id);
    const m = ctx().chat[id];
    if (!el || !m) return;
    if (el.querySelector('.tt-pop')) closeNote();
    if (!el.querySelector('#curEditTextarea')) ctx().updateMessageBlock(id, m);
    wrapNoteWords(el);
    paint(id);
}

/** 버튼 색과 진행 표시만 갱신 */
function paint(id) {
    const el = mesEl(id);
    const m = ctx().chat[id];
    if (!el || !m) return;
    const tr = validTr(m);
    el.classList.toggle('tt-has', !!tr);
    el.classList.toggle('tt-orig', !!tr && S.view === 'tap' && tr.v === 'o');
    el.classList.toggle('tt-busy', jobs.has(m));
}

const paintAll = () => document.querySelectorAll('#chat .mes[mesid]').forEach(el => paint(Number(el.getAttribute('mesid'))));

function refreshAll({ reset = false } = {}) {
    ctx().chat.forEach((m, id) => {
        if (!m?.extra?.[X]) return;
        if (reset) delete m.extra[X].v;
        if (applyView(m)) render(id);
    });
    paintAll();
}

async function saveChat() {
    if (document.body.dataset.generating) return; // 답장이 끝나면 실리가 저장함
    await ctx().saveChat();
}

// ───────── 번역 ─────────

function outLang() {
    if (S.outLang !== 'auto') return S.outLang;
    const { chat } = ctx();
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m.is_user || m.is_system) continue;
        const lang = detectLang(protect(m.mes, parseTags(S.keepTags)).text);
        if (lang) return lang;
    }
    return 'en';
}

const toKoDir = (lang) => lang === 'zh' ? 'zhko' : 'enko';
const fromKoDir = (lang) => lang === 'zh' ? 'kozh' : 'koen';

function previousLines(before, target) {
    const n = Math.max(0, Math.min(20, Number(S.previous) || 0));
    const lines = [];
    const { chat } = ctx();
    for (let i = before - 1; i >= 0 && lines.length < n; i--) {
        const m = chat[i];
        if (!m?.mes || m.is_system) continue;
        const tr = validTr(m);
        let text = target === 'ko' && tr && detectLang(tr.t) === 'ko' ? unformatNotes(tr.t) : bodyOf(m);
        text = protect(text, parseTags(S.keepTags)).text.replace(/⟦\d+⟧/g, '').trim();
        if (text) lines.unshift(`${m.name}: ${text.length > 1500 ? `…${text.slice(-1500)}` : text}`);
    }
    return lines;
}

async function translateText(text, dir, { before = ctx().chat.length, speaker = '', signal, notes = false } = {}) {
    const { text: src, kept } = protect(text, parseTags(S.keepTags));
    if (!detectLang(src)) return text;
    const c = ctx();
    const messages = buildMessages({
        text: src.trim(), dir, speaker, preset: currentPreset(), hasMarks: kept.length > 0, notes: notes && S.notes,
        previous: previousLines(before, DIRS[dir].target),
        subst: (s) => c.substituteParams(s),
    });
    let { text: reply, finish } = await callApi({ api: S.api, messages, headers: c.getRequestHeaders(), signal });
    let out = cleanReply(reply);
    // 서식 표시를 빠뜨렸으면 한 번 다시 부탁함
    const lost = out ? missingMarks(out, kept) : [];
    if (lost.length) {
        const again = await callApi({
            api: S.api, headers: c.getRequestHeaders(), signal,
            messages: [...messages, { role: 'assistant', content: reply },
                { role: 'user', content: `${lost.map((i) => `⟦${i}⟧`).join(' ')} 표시가 빠졌다. 원문의 ⟦0⟧부터 ⟦${kept.length - 1}⟧까지 모든 표시를 원문과 같은 순서로 넣어서, 번역문 전체를 다시 출력한다. 번역문만 출력한다.` }],
        }).catch(() => null);
        const out2 = cleanReply(again?.text);
        if (out2 && missingMarks(out2, kept).length < lost.length) { out = out2; finish = again.finish; }
    }
    if (!out) throw new Error(/content_filter|safety/i.test(finish) ? 'API가 내용 때문에 답을 막았어요' : finish === 'length' ? '최대 토큰이 모자라 답이 비었어요. 숫자를 올리거나 비워 주세요' : 'API가 빈 답을 보냈어요');
    if (finish === 'length') toast('warning', '번역이 중간에 잘렸어요. 설정에서 최대 토큰을 올려 주세요.');
    return restore(formatNotes(out, notes), kept);
}

function needApi() {
    if (ready()) return false;
    toast('warning', '확장 설정에서 API 주소와 모델을 먼저 넣어 주세요.');
    return true;
}

function report(err) {
    if (err?.name === 'AbortError') return;
    console.error('[톡 번역]', err);
    toast('error', `번역 실패: ${err?.message ?? err}`, { timeOut: 8000 });
}

/** 답장 등: 본문은 두고 보이는 글만 번역 */
async function translateShown(id, dir) {
    const m = ctx().chat[id];
    if (!m || jobs.has(m)) return false;
    const ac = new AbortController();
    jobs.set(m, ac);
    paint(id);
    const body = bodyOf(m), h = hash(body), swipe = m.swipe_id;
    try {
        const t = await translateText(body, dir, { before: id, speaker: m.name, signal: ac.signal, notes: DIRS[dir].target === 'ko' });
        if (ac.signal.aborted) return false;
        const tr = { h, t, d: dir };
        if (bodyHash(m) === h) {
            m.extra ??= {};
            delete m.extra[FN];
            m.extra[X] = tr;
            applyView(m);
            const now = ctx().chat.indexOf(m);
            if (now >= 0) render(now);
        } else { // 번역하는 사이 다른 스와이프로 넘어갔으면 원래 스와이프에 넣어 둠
            const info = m.swipe_info?.[swipe];
            if (!info || bodyHash(m, m.swipes?.[swipe]) !== h) return false;
            info.extra ??= {};
            info.extra[X] = tr;
            info.extra.display_text = shownText({ mes: body }, tr);
        }
        await saveChat();
        return true;
    } catch (err) {
        report(err);
        return false;
    } finally {
        if (jobs.get(m) === ac) jobs.delete(m);
        paint(ctx().chat.indexOf(m));
    }
}

/** 내 메시지: AI에게 갈 본문을 외국어로 바꾸고 한국어는 화면용으로 둠 */
async function translateOutgoing(id, korean, dir) {
    const m = ctx().chat[id];
    if (!m || jobs.has(m)) return false;
    const ac = new AbortController();
    jobs.set(m, ac);
    paint(id);
    const was = m.mes;
    try {
        const t = await translateText(korean, dir, { before: id, speaker: m.name, signal: ac.signal });
        if (ac.signal.aborted || m.mes !== was) return false;
        m.mes = t;
        if (Array.isArray(m.swipes) && typeof m.swipes[m.swipe_id] === 'string') m.swipes[m.swipe_id] = t;
        m.extra ??= {};
        m.extra[X] = { h: bodyHash(m), t: korean, d: dir, out: 1 };
        applyView(m);
        render(ctx().chat.indexOf(m));
        return true;
    } catch (err) {
        report(err);
        return false;
    } finally {
        if (jobs.get(m) === ac) jobs.delete(m);
        paint(ctx().chat.indexOf(m));
    }
}

const langOf = (m) => detectLang(protect(bodyOf(m), parseTags(S.keepTags)).text);

/** 자동 번역: 외국어 글을 한국어로 */
function autoShown(id) {
    const m = ctx().chat[id];
    if (!S.enabled || !S.autoIn || !m || m.is_system || m.is_user || validTr(m)) return;
    const lang = langOf(m);
    if (!lang || lang === 'ko' || needApi()) return;
    translateShown(id, toKoDir(lang)); // 기다리지 않음: 번역 중에도 실리를 쓸 수 있게
}

async function autoOutgoing(id) {
    const m = ctx().chat[id];
    if (!S.enabled || !S.autoOut || !m?.is_user || validTr(m) || langOf(m) !== 'ko') return;
    const lang = outLang();
    if (lang === 'ko' || needApi()) return;
    await translateOutgoing(id, bodyOf(m), fromKoDir(lang));
}

/** 메시지의 번역 버튼 */
async function onButton(id) {
    const m = ctx().chat[id];
    if (!m) return;
    if (jobs.has(m)) { jobs.get(m).abort(); return; }
    if (needApi()) return;
    const tr = validTr(m);
    if (tr) {
        const { callGenericPopup, POPUP_TYPE } = ctx();
        if (!await callGenericPopup('이 메시지를 다시 번역할까요?', POPUP_TYPE.CONFIRM, '', { okButton: '다시 번역', cancelButton: '취소' })) return;
        if (ctx().chat[id] !== m) return;
        if (tr.out) { if (await translateOutgoing(id, tr.t, tr.d)) await saveChat(); return; }
        await translateShown(id, tr.d);
        return;
    }
    const lang = langOf(m);
    if (!lang) return toast('info', '번역할 글자가 없어요.');
    if (lang !== 'ko') { await translateShown(id, toKoDir(lang)); return; }
    let to = outLang();
    if (to === 'ko') to = 'en';
    if (m.is_user) { if (await translateOutgoing(id, bodyOf(m), fromKoDir(to))) await saveChat(); } else await translateShown(id, fromKoDir(to));
}

async function translateInput() {
    const box = document.getElementById('send_textarea');
    const text = box.value.trim();
    if (!text) return toast('info', '입력창이 비어 있어요.');
    if (needApi()) return;
    const lang = detectLang(text);
    if (!lang) return;
    let to = outLang();
    if (to === 'ko') to = 'en';
    const wait = toast('info', '입력창 글을 번역하는 중…', { timeOut: 0, extendedTimeOut: 0 });
    try {
        const out = await translateText(text, lang === 'ko' ? fromKoDir(to) : toKoDir(lang), { speaker: ctx().name1 });
        if (box.value.trim() !== text) return toast('warning', '번역하는 사이 입력창이 바뀌어서 넣지 않았어요.');
        box.value = out;
        box.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (err) { report(err); } finally { toastr.clear(wait); }
}

async function translateAll() {
    if (bulk) { bulk.stop = true; return; }
    if (needApi()) return;
    const c = ctx();
    const list = c.chat.filter(m => !m.is_system && !validTr(m) && !['', 'ko'].includes(langOf(m)));
    if (!list.length) return toast('info', '번역할 메시지가 없어요.');
    if (!await c.callGenericPopup(`아직 번역 안 된 메시지 ${list.length}개를 번역할까요? API를 ${list.length}번 불러요.`, c.POPUP_TYPE.CONFIRM, '', { okButton: '번역', cancelButton: '취소' })) return;
    const me = bulk = { stop: false };
    const btn = $('#tt_all');
    let done = 0;
    for (const m of list) {
        const id = ctx().chat.indexOf(m);
        if (me.stop || id < 0) break;
        btn.text(`멈추기 (${done}/${list.length})`);
        if (!await translateShown(id, toKoDir(langOf(m)))) break;
        done++;
    }
    bulk = null;
    btn.text('이 채팅 전체 번역');
    toast(done === list.length ? 'success' : 'info', `${list.length}개 중 ${done}개 번역했어요.`);
}

async function clearAll() {
    const c = ctx();
    const list = c.chat.filter(m => m.extra?.[X] && !m.extra[X].out);
    if (!list.length) return toast('info', '지울 번역이 없어요.');
    if (!await c.callGenericPopup(`이 채팅의 번역 ${list.length}개를 지울까요? 원문은 그대로 남아요.`, c.POPUP_TYPE.CONFIRM, '', { okButton: '지우기', cancelButton: '취소' })) return;
    for (const m of list) {
        delete m.extra[X];
        delete m.extra.display_text;
        syncSwipe(m);
        render(ctx().chat.indexOf(m));
    }
    await saveChat();
}

// ───────── 터치해서 원문 ↔ 번역 ─────────

const NO_TAP = 'a,button,input,textarea,select,option,label,summary,video,audio,img,iframe,canvas,[onclick],[role="button"],[contenteditable="true"],.menu_button,.interactable,.code-copy';
let down = null;

function closeNote() {
    const pop = document.querySelector('.tt-pop');
    document.querySelectorAll('.tt-on-note').forEach(el => el.classList.remove('tt-on-note'));
    pop?.parentElement.classList.remove('tt-host');
    pop?.remove();
    return !!pop;
}

/** 본문 글줄의 위쪽 위치들 (위에서 아래로) */
function lineTops(textEl) {
    const range = document.createRange();
    const tops = [];
    const walk = document.createTreeWalker(textEl, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
        const node = walk.currentNode;
        if (!node.data.trim() || node.parentElement.closest('.custom-tt-fn')) continue;
        const lh = parseFloat(getComputedStyle(node.parentElement).lineHeight) || 0;
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) if (r.width) tops.push(r.top - Math.max(0, lh - r.height) / 2);
    }
    return tops.sort((a, b) => a - b).filter((t, i, a) => !i || t - a[i - 1] > 4);
}

/** 테마 색에서 투명도를 뺀 역주 창 색. 옛 안드로이드 웹뷰에서도 되게 CSS 대신 여기서 계산 */
function paintNote(pop) {
    const read = (el, prop) => (getComputedStyle(el)[prop].match(/[\d.]+/g) ?? []).map(Number);
    const [r, g, b] = read(pop, 'color');
    const light = (r * 3 + g * 6 + b) / 10 < 128; // 글자가 어두우면 밝은 테마
    pop.style.backgroundColor = 'var(--SmartThemeBlurTintColor)';
    const bg = read(pop, 'backgroundColor');
    const ok = bg.length >= 3 && (bg[3] ?? 1) > 0.1 && ((bg[0] * 3 + bg[1] * 6 + bg[2]) / 10 > 128) === light;
    pop.style.backgroundColor = ok ? `rgb(${bg.slice(0, 3).join(', ')})` : light ? '#f7f5f0' : '#1b1b1b';
    pop.style.borderBottomColor = `rgba(${r}, ${g}, ${b}, 0.35)`;
}

/** 번호를 누르면 역주를 본문 폭에 맞춰 그 줄 바로 위에 띄움 */
function openNote(mark) {
    const textEl = mark.closest('.mes_text');
    const host = textEl.closest('.mes_block') ?? textEl.parentElement;
    const num = [...textEl.querySelectorAll('.custom-tt-fn')].indexOf(mark) + 1;
    const pop = document.createElement('div');
    pop.className = 'tt-pop';
    pop.append(Object.assign(document.createElement('span'), { textContent: `${num})` }),
        Object.assign(document.createElement('span'), { textContent: mark.textContent.replace(/^\(/, '').replace(/ ― 옮긴이\)$/, '') }));
    host.classList.add('tt-host');
    host.append(pop);
    paintNote(pop);
    mark.classList.add('tt-on-note');

    const box = host.getBoundingClientRect(), text = textEl.getBoundingClientRect(), cs = getComputedStyle(textEl);
    const left = text.left + parseFloat(cs.paddingLeft);
    pop.style.fontFamily = getComputedStyle(textEl.querySelector('p') ?? textEl).fontFamily;
    pop.style.left = `${left - box.left - host.clientLeft}px`;
    pop.style.width = `${text.right - parseFloat(cs.paddingRight) - left}px`;

    // 번호가 있는 줄의 위쪽에 붙이고, 가리는 줄은 반쪽이 아니라 통째로 가림
    const at = mark.getBoundingClientRect();
    const tops = lineTops(textEl);
    const name = host.querySelector('.ch_name')?.getBoundingClientRect();
    if (name?.height) tops.unshift(name.top); // 이름 줄도 한 줄로 침
    const line = tops.filter(t => t <= at.top + 4).pop() ?? at.top;
    const need = pop.offsetHeight;
    const snap = tops.filter(t => t <= line - need).pop();
    let top = snap ?? line - need;
    let height = line - top;
    if (top < Math.max(0, document.getElementById('chat').getBoundingClientRect().top)) { // 화면 위로 넘치면 그 줄 바로 아래로
        top = tops.find(t => t > line + 4) ?? at.bottom + 6;
        height = (tops.find(t => t >= top + need) ?? top + need) - top;
    }
    pop.style.top = `${top - box.top - host.clientTop}px`;
    // 문단 사이 빈칸까지 덮어 지나치게 커지지 않게
    if (height <= need * 1.9) pop.style.height = `${height}px`;
    else pop.style.top = `${line - need - box.top - host.clientTop}px`;
}

function onTap(e) {
    const word = e.target.closest?.('#chat .mes_text .tt-fw');
    const mark = e.target.closest?.('#chat .mes_text .custom-tt-fn') ?? (word?.nextElementSibling?.classList.contains('custom-tt-fn') ? word.nextElementSibling : null);
    const wasOpen = mark?.classList.contains('tt-on-note');
    const closed = closeNote();
    if (mark) { if (!wasOpen) openNote(mark); return; }
    if (closed) return; // 열린 역주를 닫기만 함
    if (!S.enabled || S.view !== 'tap' || e.defaultPrevented || ctx().powerUserSettings?.click_to_edit) return;
    const textEl = e.target.closest?.('#chat .mes_text');
    if (!textEl || e.target.closest(NO_TAP) || textEl.querySelector('#curEditTextarea')) return;
    if (getComputedStyle(e.target).cursor === 'pointer' && getComputedStyle(textEl).cursor !== 'pointer') return; // 카드가 만든 버튼류
    if (down && Date.now() - down.at > 450) return; // 길게 누르기
    if (String(getSelection() ?? '').trim()) return; // 글자 선택 중
    const el = textEl.closest('.mes');
    const id = Number(el.getAttribute('mesid'));
    const m = ctx().chat[id];
    const tr = validTr(m);
    if (!tr) return;

    // 누른 문단이 손가락 아래에 그대로 있게 스크롤을 맞춤
    const top = e.target;
    let block = top;
    while (block.parentElement && block.parentElement !== textEl && block !== textEl) block = block.parentElement;
    const idx = block === textEl ? -1 : [...textEl.children].indexOf(block);
    const count = textEl.children.length;
    const was = (idx >= 0 ? block : textEl).getBoundingClientRect();
    const ratio = was.height ? (e.clientY - was.top) / was.height : 0;

    if (tr.v === 'o') delete tr.v; else tr.v = 'o';
    applyView(m);
    render(id);

    const now = (idx >= 0 && textEl.children.length === count ? textEl.children[idx] : textEl).getBoundingClientRect();
    if (idx >= 0 && textEl.children.length !== count) return;
    document.getElementById('chat').scrollTop += now.top + now.height * ratio - e.clientY;
}

// ───────── 실리 이벤트 ─────────

const pendingSwipe = (id) => {
    const m = ctx().chat[id];
    return !m || (Array.isArray(m.swipes) && m.swipe_id >= m.swipes.length) || mesEl(id)?.querySelector('.mes_text')?.textContent === '...';
};

/** 화면에 역주 글이 그대로 보이면 바꿈. 다른 확장이 나중에 넣은 번역도 잡으려고 화면을 지켜봄 */
/** 역주가 달린 단어(번호 바로 앞 낱말)도 누를 수 있게 감쌈 */
function wrapNoteWords(root = document) {
    root.querySelectorAll('#chat .mes_text .custom-tt-fn').forEach((mark) => {
        if (mark.previousSibling?.nodeType === 1 && mark.previousSibling.classList.contains('tt-fw')) return;
        const prev = mark.previousSibling;
        if (prev?.nodeType !== 3) return;
        const m = prev.data.match(/[\p{L}\p{N}]+$/u);
        if (!m) return;
        const tail = prev.splitText(prev.data.length - m[0].length);
        const span = document.createElement('span');
        span.className = 'tt-fw';
        mark.before(span);
        span.append(tail);
    });
}

function sweepNotes() {
    wrapNoteWords();
    const { chat } = ctx();
    const busy = !!document.body.dataset.generating;
    document.querySelectorAll('#chat .mes[mesid]').forEach((el) => {
        const id = Number(el.getAttribute('mesid'));
        const text = el.querySelector('.mes_text');
        if (!chat[id] || !text || (busy && id === chat.length - 1) || text.querySelector('#curEditTextarea')) return;
        if (!/역주|역자\s?주|옮긴이|각주|주석|[[［【〔]\s*\d+\s*[\]］】〕]/.test(text.textContent)) return;
        if (foreignNotes(chat[id])) render(id);
    });
}

function watchChat() {
    let timer = 0;
    const later = () => { clearTimeout(timer); timer = setTimeout(sweepNotes, 400); };
    new MutationObserver((list) => {
        if (list.some(r => r.addedNodes.length && !r.target.closest?.('.tt-pop'))) later();
    }).observe(document.getElementById('chat'), { childList: true, subtree: true });
    const { eventSource: es, eventTypes: ev } = ctx();
    for (const name of [ev.GENERATION_ENDED, ev.GENERATION_STOPPED, ev.CHAT_CHANGED]) if (name) es.on(name, later);
    later();
}

function bindEvents() {
    const { eventSource: es, eventTypes: ev } = ctx();
    es.on(ev.CHARACTER_MESSAGE_RENDERED, (id) => {
        id = Number(id);
        const m = ctx().chat[id];
        if (!m) return;
        if (m.extra?.[X] && applyView(m)) render(id);
        paint(id);
        autoShown(id);
    });
    es.on(ev.USER_MESSAGE_RENDERED, async (id) => { // 실리가 이걸 기다렸다가 답장을 만듦
        await autoOutgoing(Number(id));
        paint(Number(id));
    });
    es.on(ev.MESSAGE_SWIPED, (id) => {
        id = Number(id);
        if (pendingSwipe(id)) { paint(id); return; }
        const m = ctx().chat[id];
        if (m.extra?.[X]) { delete m.extra[X].v; if (applyView(m)) render(id); }
        paint(id);
        autoShown(id);
    });
    es.on(ev.MESSAGE_UPDATED, async (id) => { // 편집 끝 또는 취소
        id = Number(id);
        const m = ctx().chat[id];
        if (!m) return;
        const had = m.extra?.[X];
        if (!had) return;
        const still = !!validTr(m);
        applyView(m);
        render(id);
        if (still) return;
        if (had.out && langOf(m) === 'ko') await autoOutgoing(id); // 내 메시지를 한국어로 다시 씀
        else if (had.out && S.enabled && ready() && langOf(m)) await translateShown(id, toKoDir(langOf(m)));
        else autoShown(id);
    });
    es.on(ev.CHAT_CHANGED, () => {
        closeNote();
        jobs.forEach(ac => ac.abort());
        jobs.clear();
        if (bulk) bulk.stop = true;
        refreshAll({ reset: true });
        showViewNote();
    });
    watchChat();
    if (ev.MORE_MESSAGES_LOADED) es.on(ev.MORE_MESSAGES_LOADED, paintAll);
}

// ───────── 설정 화면 ─────────

const PANEL = `
<div id="tok_translate" class="extension_container">
 <div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b>톡 번역 <small class="tt-ver">${VERSION}</small></b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">
   <label class="checkbox_label"><input type="checkbox" data-k="enabled"><span>사용하기</span></label>
   <label class="checkbox_label"><input type="checkbox" data-k="autoIn"><span>답장이 오면 한국어로 자동 번역</span></label>
   <label class="checkbox_label"><input type="checkbox" data-k="autoOut"><span>내가 한국어로 쓰면 번역해서 보내기</span></label>
   <div class="tt-row"><span class="tt-l">보낼 언어</span>
    <select class="text_pole" data-k="outLang"><option value="auto">답장 언어에 맞춤</option><option value="en">영어</option><option value="zh">중국어</option></select></div>
   <div class="tt-row"><span class="tt-l">보기</span>
    <select class="text_pole" data-k="view"><option value="tap">터치해서 원문 ↔ 번역</option><option value="only">번역본만</option><option value="both">원문과 번역 같이</option></select></div>
   <div class="tt-note" id="tt_view_note"></div>
   <label class="checkbox_label"><input type="checkbox" data-k="notes"><span>한국어 번역에 역주 달기</span></label>

   <div class="tt-h">API (OpenAI 호환)</div>
   <div class="tt-row"><span class="tt-l">주소</span><input class="text_pole" type="url" data-a="url" placeholder="https://.../v1" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
   <div class="tt-row"><span class="tt-l">키</span><input class="text_pole" type="password" data-a="key" autocomplete="new-password"><div class="menu_button tt-i fa-solid fa-eye" id="tt_eye" title="키 보기"></div></div>
   <div class="tt-row"><span class="tt-l">모델</span><input class="text_pole" type="text" data-a="model" autocomplete="off" autocapitalize="off" spellcheck="false"><div class="menu_button tt-i fa-solid fa-rotate" id="tt_models" title="모델 목록 불러오기"></div></div>
   <div class="tt-row tt-hide" id="tt_model_row"><span class="tt-l"></span><select class="text_pole" id="tt_model_list"></select></div>
   <div class="tt-row"><span class="tt-l">온도</span><input class="text_pole" type="number" step="0.1" min="0" max="2" data-a="temperature" placeholder="비움"><span class="tt-l tt-l2">최대 토큰</span><input class="text_pole" type="number" min="0" step="1" data-a="maxTokens" placeholder="비움"></div>
   <label class="checkbox_label"><input type="checkbox" data-a="stream"><span>스트리밍으로 받기</span></label>
   <div class="tt-btns"><div class="menu_button" id="tt_test">연결 테스트</div></div>
   <div class="tt-note" id="tt_test_out"></div>

   <div class="tt-h">프롬프트 프리셋</div>
   <div class="tt-row"><select class="text_pole" id="tt_preset"></select>
    <div class="menu_button tt-i fa-solid fa-plus" id="tt_add" title="지금 프리셋을 복사해 새로 만들기"></div>
    <div class="menu_button tt-i fa-solid fa-pencil" id="tt_ren" title="이름 바꾸기"></div>
    <div class="menu_button tt-i fa-solid fa-trash-can" id="tt_del" title="지우기"></div></div>
   <div class="tt-dirs">${Object.entries(DIRS).map(([k, d]) => `<div class="menu_button" data-dir="${k}">${d.label}</div>`).join('')}</div>
   <textarea class="text_pole" id="tt_prompt" rows="10"></textarea>
   <div class="tt-btns"><div class="menu_button" id="tt_big">큰 창에서 고치기</div></div>
   <div class="tt-note" id="tt_prompt_note"></div>

   <div class="tt-h">세부</div>
   <div class="tt-row"><span class="tt-l tt-l3">참고할 앞 메시지 수</span><input class="text_pole tt-num" type="number" min="0" max="20" data-k="previous"></div>
   <div class="tt-note">말투와 이름 표기를 맞추려고 같이 보내요. 0이면 안 보내요.</div>
   <div class="tt-row"><span class="tt-l tt-l3">번역 안 할 태그</span><input class="text_pole" type="text" data-k="keepTags" autocapitalize="off" spellcheck="false"></div>
   <div class="tt-btns"><div class="menu_button" id="tt_all">이 채팅 전체 번역</div><div class="menu_button" id="tt_clear">번역 지우기</div></div>
  </div>
 </div>
</div>`;

function showViewNote() {
    $('#tt_view_note').text(S.view === 'tap' && ctx().powerUserSettings?.click_to_edit
        ? '실리 설정의 「Click to Edit」이 켜져 있어서 터치 전환이 안 돼요. 끄면 돼요.' : '');
}

/** text를 빼고 부르면 프롬프트 칸은 건드리지 않음 (한글 입력 중에 값을 다시 넣으면 글자가 깨짐) */
function showPreset({ text = true } = {}) {
    const sel = $('#tt_preset').empty();
    for (const p of [BASE_PRESET, ...S.presets]) sel.append($('<option>').val(p.id).text(p.name));
    const p = currentPreset();
    sel.val(p.id);
    const base = p === BASE_PRESET;
    $('#tt_ren, #tt_del').toggleClass('disabled', base);
    $('#tok_translate [data-dir]').each((_, el) => el.classList.toggle('tt-on', el.dataset.dir === editDir));
    if (text) $('#tt_prompt').val(p.prompts[editDir] ?? '');
    $('#tt_prompt_note').text(base
        ? '여기서 바로 고치면 「내 프리셋」으로 따로 저장돼요. 기본 프롬프트는 그대로 남아요.'
        : '고치면 바로 저장돼요. 비워 두면 그 방향은 기본 프롬프트를 써요. {{char}}, {{user}}도 쓸 수 있어요.');
}

function freeName(name) {
    let out = name;
    for (let i = 2; S.presets.some(p => p.name === out); i++) out = `${name} ${i}`;
    return out;
}

function addPreset(name, from) {
    const p = { id: ctx().uuidv4(), name, prompts: { ...from.prompts } };
    S.presets.push(p);
    S.preset = p.id;
    return p;
}

function bindPanel() {
    const root = $('#tok_translate');
    root.find('[data-k], [data-a]').each((_, el) => {
        const box = el.dataset.k ? S : S.api, k = el.dataset.k ?? el.dataset.a;
        if (el.type === 'checkbox') el.checked = !!box[k]; else el.value = box[k];
        $(el).on(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
            box[k] = el.type === 'checkbox' ? el.checked : el.value;
            save();
            if (k === 'view') { refreshAll({ reset: true }); showViewNote(); }
        });
    });

    $('#tt_eye').on('click', () => {
        const el = root.find('[data-a="key"]')[0];
        el.type = el.type === 'password' ? 'text' : 'password';
    });
    $('#tt_models').on('click', async function () {
        if (!normalizeUrl(S.api.url)) return toast('warning', 'API 주소를 먼저 넣어 주세요.');
        $(this).addClass('fa-spin');
        try {
            const ids = await fetchModels({ api: S.api, headers: ctx().getRequestHeaders() });
            const list = $('#tt_model_list').empty().append($('<option>').val('').text(`모델 고르기 (${ids.length}개)`));
            ids.forEach(id => list.append($('<option>').val(id).text(id)));
            if (ids.includes(S.api.model)) list.val(S.api.model);
            $('#tt_model_row').removeClass('tt-hide');
        } catch (err) { toast('error', err.message); } finally { $(this).removeClass('fa-spin'); }
    });
    $('#tt_model_list').on('change', function () {
        if (this.value) root.find('[data-a="model"]').val(this.value).trigger('input');
    });
    $('#tt_test').on('click', async function () {
        if (needApi() || this.classList.contains('disabled')) return;
        this.classList.add('disabled');
        const out = $('#tt_test_out').text('번역해 보는 중…');
        const t0 = Date.now();
        try {
            const r = await translateText('She didn\'t look up. "You\'re late," she said, and turned another page.', 'enko', { before: 0 });
            out.text(`됐어요 (${((Date.now() - t0) / 1000).toFixed(1)}초)\n${r}`);
        } catch (err) { out.text(`안 됐어요: ${err.message}`); } finally { this.classList.remove('disabled'); }
    });

    $('#tt_preset').on('change', function () { S.preset = this.value; save(); showPreset(); });
    root.on('click', '[data-dir]', function () { editDir = this.dataset.dir; showPreset(); });
    const setPrompt = (text) => {
        let p = currentPreset();
        const copied = p === BASE_PRESET;
        if (copied) p = addPreset(freeName('내 프리셋'), BASE_PRESET);
        p.prompts[editDir] = text;
        save();
        if (copied) showPreset({ text: false });
    };
    $('#tt_prompt').on('input', function () { setPrompt(this.value); });
    $('#tt_big').on('click', async () => {
        const { callGenericPopup, POPUP_TYPE } = ctx();
        const before = $('#tt_prompt').val();
        const title = $('<div>').text(`${currentPreset().name} · ${DIRS[editDir].label}`);
        const text = await callGenericPopup(title, POPUP_TYPE.INPUT, before, { rows: 12, wide: true, okButton: '저장', cancelButton: '취소' });
        if (typeof text !== 'string' || text === before) return;
        setPrompt(text);
        showPreset();
    });
    const askName = (title, value) => ctx().callGenericPopup(title, ctx().POPUP_TYPE.INPUT, value, { okButton: '저장', cancelButton: '취소' });
    $('#tt_add').on('click', async () => {
        const from = currentPreset();
        const name = String(await askName('새 프리셋 이름', from === BASE_PRESET ? freeName('내 프리셋') : `${from.name} 복사본`) || '').trim();
        if (!name) return;
        addPreset(name, from);
        save();
        showPreset();
    });
    $('#tt_ren').on('click', async () => {
        const p = currentPreset();
        if (p === BASE_PRESET) return;
        const name = String(await askName('프리셋 이름', p.name) || '').trim();
        if (!name) return;
        p.name = name;
        save();
        showPreset();
    });
    $('#tt_del').on('click', async () => {
        const p = currentPreset();
        if (p === BASE_PRESET) return;
        if (!await ctx().callGenericPopup($('<div>').text(`「${p.name}」 프리셋을 지울까요?`), ctx().POPUP_TYPE.CONFIRM, '', { okButton: '지우기', cancelButton: '취소' })) return;
        S.presets = S.presets.filter(x => x !== p);
        S.preset = '';
        save();
        showPreset();
    });
    $('#tt_all').on('click', translateAll);
    $('#tt_clear').on('click', clearAll);
    showPreset();
    showViewNote();
}

function addButtons() {
    const btn = '<div class="mes_button tt-btn fa-solid fa-language" title="톡 번역"></div>';
    $('#message_template .mes_buttons').prepend(btn);
    $('#chat .mes .mes_buttons').each((_, el) => { if (!el.querySelector('.tt-btn')) $(el).prepend(btn); });
    $(document).on('click', '.tt-btn', function () { onButton(Number($(this).closest('.mes').attr('mesid'))); });

    $('#extensionsMenu').append(`
        <div id="tt_wand" class="extension_container"><div id="tt_input" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
            <div class="fa-solid fa-language extensionsMenuExtensionButton"></div><span>톡 번역: 입력창 글</span></div></div>`);
    $('#tt_input').on('click', translateInput);
}

jQuery(() => {
    loadSettings();
    $('#extensions_settings2').append(PANEL);
    bindPanel();
    addButtons();
    bindEvents();
    document.addEventListener('pointerdown', () => { down = { at: Date.now() }; }, { capture: true, passive: true });
    document.addEventListener('click', onTap);
    refreshAll({ reset: true });
    // zip으로 넣은 것과 링크로 설치한 것이 같이 있으면 옛 화면이 보일 수 있음
    setTimeout(() => {
        if (document.querySelectorAll('[id="tok_translate"]').length > 1) toast('warning', '톡 번역이 두 개 설치돼 있어요. 확장 관리에서 tok-translate를 지워 주세요.', { timeOut: 0, extendedTimeOut: 0 });
    }, 3000);
});
