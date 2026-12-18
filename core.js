// 화면과 상관없는 부분: 언어 판별, 보호 표시, 프롬프트 조립, API 호출
import { DIRS, DEFAULT_PROMPTS, formatRules } from './prompts.js';

/** 글의 주 언어: 'ko' | 'zh' | 'en' | '' (글자가 없음) */
export function detectLang(text) {
    const s = String(text ?? '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/⟦\d+⟧/g, ' ');
    const n = (re) => (s.match(re) ?? []).length;
    // 한글·한자 한 글자는 알파벳 여러 글자만큼의 뜻을 가짐
    const ko = n(/[가-힣]/g) * 2.5, zh = n(/[\u3400-\u9fff]/g) * 2.5, en = n(/[A-Za-zÀ-ɏ]/g);
    const top = Math.max(ko, zh, en);
    if (!top) return '';
    return top === ko ? 'ko' : top === zh ? 'zh' : 'en';
}

export function hash(text) {
    let h = 5381;
    const s = String(text ?? '').trim();
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return `${(h >>> 0).toString(36)}.${s.length}`;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function protectRegex(keepTags) {
    const parts = [
        '<!--[\\s\\S]*?-->',
        '<(?:style|script)\\b[^>]*>[\\s\\S]*?<\\/(?:style|script)>',
        '!\\[[^\\]]*\\]\\([^)]*\\)',
    ];
    for (const tag of keepTags) {
        const t = esc(tag);
        parts.push(`<${t}(?=[\\s>])[^>]*>[\\s\\S]*?<\\/${t}>`, `<${t}(?=[\\s/>])[^>]*\\/?>`);
    }
    // 코드 블록은 통째로, 나머지 HTML 태그는 태그만(안의 글은 번역). 모델이 태그를 못 건드리게
    parts.push('```[\\s\\S]*?```', '<\\/?[A-Za-z][\\w:.-]*(?:\\s(?:[^<>"\']|"[^"]*"|\'[^\']*\')*)?\\/?>');
    return new RegExp(parts.join('|'), 'gi');
}

export const parseTags = (str) => String(str ?? '').split(/[,\n]/).map(x => x.trim().replace(/^<|\/?>$/g, '')).filter(Boolean);

/** 번역하면 안 되는 덩어리를 ⟦n⟧ 표시로 바꿔 둠 */
export function protect(text, keepTags) {
    const kept = [];
    const raw = [];
    let out = text.replace(protectRegex(keepTags), (m) => `⟦${raw.push(m) - 1}⟧`);
    // 공백만 사이에 둔 연속 표시는 하나로 합침 (표시가 적을수록 모델이 덜 틀림)
    out = out.replace(/⟦\d+⟧(?:[ \t]*\n?[ \t]*⟦\d+⟧)*/g, (run) => {
        const merged = run.replace(/⟦(\d+)⟧/g, (_, i) => raw[i]);
        return `⟦${kept.push(merged) - 1}⟧`;
    });
    return { text: out, kept };
}

/** 번역문에서 빠진 표시 번호들 */
export function missingMarks(text, kept) {
    const seen = new Set([...text.matchAll(/⟦\s*(\d+)\s*⟧/g)].map((m) => Number(m[1])));
    return kept.map((_, i) => i).filter((i) => !seen.has(i));
}

export function restore(text, kept) {
    const present = new Set();
    for (const m of text.matchAll(/⟦\s*(\d+)\s*⟧/g)) if (Number(m[1]) < kept.length) present.add(Number(m[1]));
    // 빠진 표시는 바로 앞 번호 표시 뒤에 붙여서, 태그 순서가 원문과 같게 (HTML이 안 깨지게)
    const emit = kept.map((k, i) => (present.has(i) ? k : ''));
    let lead = '';
    kept.forEach((k, i) => {
        if (present.has(i)) return;
        let j = i - 1;
        while (j >= 0 && !present.has(j)) j--;
        if (j < 0) lead += k; else emit[j] += k;
    });
    const used = new Set();
    const out = text.replace(/⟦\s*(\d+)\s*⟧/g, (m, i) => {
        i = Number(i);
        if (!(i < kept.length) || used.has(i)) return '';
        used.add(i);
        return emit[i];
    });
    return lead + out;
}

export function cleanReply(text) {
    let s = String(text ?? '');
    s = s.replace(/^\s*<(think|thinking|reasoning)>[\s\S]*?<\/\1>\s*/i, '');
    s = s.replace(/^\s*<(source|translation)>\s*\n?/i, '').replace(/\n?\s*<\/(source|translation)>\s*$/i, '');
    return s.trim();
}

// 모델이 쓴 역주. 내 프리셋이 (역주: …), (… ― 옮긴이)처럼 쓰게 해도 알아봄
const NOTE_WORD = '(?:역주|역자\\s?주|옮긴이\\s?주)';
const NOTE_RE = new RegExp([
    `\\[\\[\\s*${NOTE_WORD}\\s*[:：]\\s*([\\s\\S]*?)\\]\\]`,
    `[(（\\[]\\s*${NOTE_WORD}\\s*[:：]\\s*([^()（）\\[\\]\\n]*(?:\\([^()\\n]*\\)[^()（）\\[\\]\\n]*)*)[)）\\]]`,
    '(?<!tt-fn>)[(（]([^()（）\\n]+?)\\s*[-–—―]+\\s*(?:옮긴이|역자|역주)(?:\\s?주)?\\s*[)）]',
].join('|'), 'g');
const NOTE_HTML = /<small class=tt-fn>\(([\s\S]*?) ― 옮긴이\)<\/small>/g;

const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const toNum = (x) => [...x].map(c => SUP.includes(c) ? SUP.indexOf(c) : c).join('');
const NOTE_HEAD = new RegExp(`^[\\s*_#>\\-–—―※\\[(<【〔]*(?:${NOTE_WORD}|각주|주석)[\\s*_\\])>】〕]*(?:[:：][\\s*_]*(.*)|)$`);
// [1] 설명 / [^1]: 설명 / (1) 설명 / 1) 설명 / ¹ 설명
const DEF = /^[\s*_>\-•]*(?:\[\^?(\d+)\]|\((\d+)\)|(\d+)\)|([⁰¹²³⁴-⁹]+)|<sup>\[?(\d+)[\])]?<\/sup>)[*_]*\s*[:：.]?\s*(\S.*)$/;
const DEF_DOT = /^[\s*_>\-•]*(\d+)\.\s+(\S.*)$/;

const MAYBE_NOTE = new RegExp(`${NOTE_WORD}|각주|주석|[\\[［【〔]\\s*\\^?\\d+\\s*\\\\?[\\]］】〕]`);

/** 본문에 [1]을 달고 "역주:" 목록을 따로 쓴 번역을 [[역주: …]] 형식으로 합침 */
export function gatherNotes(original) {
    if (!MAYBE_NOTE.test(original)) return original;
    // 눈에는 같아 보여도 다르게 적힌 것들을 한 가지로 맞춤
    const text = original
        .replace(/\r\n?/g, '\n').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/&nbsp;|\u00a0/g, ' ')
        .replace(/[［【〔]\s*(\^?\d+)\s*[］】〕]/g, '[$1]').replace(/\\\[(\^?\d+)\\\]/g, '[$1]')
        .replace(/<br\s*\/?>\n?/gi, '\n');
    const out = [];
    let inList = false, fence = false;
    // 그 번호가 달린 가장 가까운 앞자리에 설명을 넣음
    const attach = (num, note) => {
        const marks = new RegExp(`\\s?(?:\\[\\^?${num}\\]|<sup>\\[?${num}[\\])]?<\\/sup>|(?<=\\S)\\(${num}\\)|${[...num].map(d => SUP[d]).join('')}(?![${SUP}]))`, 'g');
        for (let i = out.length - 1; i >= 0; i--) {
            const hit = [...out[i].matchAll(marks)].pop();
            if (!hit) continue;
            out[i] = `${out[i].slice(0, hit.index)}[[역주: ${note}]]${out[i].slice(hit.index + hit[0].length)}`;
            return true;
        }
        return false;
    };
    const attachLast = (note) => {
        let i = out.length - 1;
        while (i >= 0 && !out[i].trim()) i--;
        if (i < 0) return false;
        out[i] = `${out[i].trimEnd()}[[역주: ${note}]]`;
        return true;
    };
    const takeDefs = (line) => {
        let any = false;
        for (const piece of line.replace(/^[\s*_>•-]+/, '').split(/\s+(?=\[\^?\d+\]\s*\S)/)) {
            const d = piece.match(DEF) ?? piece.match(DEF_DOT);
            if (!d) return any;
            const num = toNum(d.length > 3 ? d[1] ?? d[2] ?? d[3] ?? d[4] ?? d[5] : d[1]);
            const note = d[d.length - 1].trim();
            if (!attach(num, note) && !attachLast(note)) return any;
            any = true;
        }
        return any;
    };
    for (const raw of text.split('\n')) {
        // 역주 줄을 감싼 <small> 같은 꾸밈 태그는 빼고 봄
        const bare = raw.replace(/<\/?(?:b|i|em|strong|small|p|div|span|sub|font|center|blockquote|details|summary)\b[^>]*>/gi, '');
        const line = inList || NOTE_HEAD.test(bare) ? bare : raw;
        if (/^\s*```/.test(line)) { fence = !fence; inList = false; }
        if (fence) { out.push(line); continue; }
        const head = line.match(NOTE_HEAD);
        if (head) {
            // 목록 앞의 구분선은 같이 지움
            let i = out.length - 1;
            while (i >= 0 && !out[i].trim()) i--;
            if (i >= 0 && /^\s*(?:[-*_]\s*){3,}$/.test(out[i])) out.length = i;
            const rest = (head[1] ?? '').trim();
            if (!rest || takeDefs(rest) || attachLast(rest)) { inList = true; continue; }
        }
        if (inList && !line.trim()) { out.push(line); continue; }
        if (inList && takeDefs(line)) continue;
        inList = false;
        // 제목 없이 [1] 설명만 있는 줄은 앞에 같은 번호가 있을 때만 역주로 봄
        const d = line.match(/^\s*\[\^?(\d+)\][:：]?\s*(\S.*)$/);
        if (d && attach(d[1], d[2].trim())) { inList = true; continue; }
        out.push(raw);
    }
    const joined = out.join('\n');
    return joined === text ? original : joined.replace(/\n{3,}/g, '\n\n').trimEnd();
}

/** 역주를 작은 글씨 태그로 바꿈 (show가 false면 지움) */
export function formatNotes(text, show = true) {
    return gatherNotes(text).replace(NOTE_RE, (_, a, b, c) => {
        const note = String(a ?? b ?? c ?? '').replace(/["“”]/g, "'").replace(/[<>*_`~|]/g, '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
        return show && note ? `<small class=tt-fn>(${note} ― 옮긴이)</small>` : '';
    });
}

/** 참고용으로 다시 보낼 때는 모델이 쓰는 형식으로 되돌림 */
export const unformatNotes = (text) => text.replace(NOTE_HTML, '[[역주: $1]]');

/** 프리셋에 그 방향 칸이 비어 있으면 기본 프롬프트를 씀 */
export function presetPrompt(preset, dir) {
    return String(preset?.prompts?.[dir] ?? '').trim() || DEFAULT_PROMPTS[dir];
}

export function buildMessages({ text, dir, preset, previous, speaker, hasMarks, notes, subst }) {
    const system = `${subst(presetPrompt(preset, dir))}\n\n${formatRules(DIRS[dir].to, hasMarks, notes)}`;
    let user = '';
    if (previous?.length) {
        user += `<previous>\n${previous.join('\n\n')}\n</previous>\n(위는 말투·호칭·이름 표기를 맞추기 위한 앞 장면이다. 번역하지 않는다.)\n\n`;
    }
    if (speaker) user += `글쓴이: ${speaker}\n\n`;
    user += `<source>\n${text}\n</source>\n\n<source> 안의 글을 ${DIRS[dir].to}로 번역하고 번역문만 출력한다.`;
    return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

export function normalizeUrl(url) {
    let u = String(url ?? '').trim().replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/i, '').replace(/\/+$/, '');
    if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
    return u;
}

// 실리 본편의 커스텀 키가 번역용 주소로 새어 나가지 않게, 키가 비어 있어도 항상 덮어씀
const authHeader = (key) => JSON.stringify({ Authorization: `Bearer ${String(key ?? '').trim()}` });

function errorText(raw, status) {
    let msg = '';
    try {
        const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const e = Array.isArray(j) ? j[0]?.error : j?.error;
        msg = typeof e === 'string' ? e : e?.message ?? j?.message ?? j?.detail ?? '';
        if (msg && typeof msg !== 'string') msg = JSON.stringify(msg);
    } catch { msg = String(raw ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }
    msg = String(msg || '이유를 알려 주지 않았어요').slice(0, 300);
    return status && status !== 200 ? `${msg} (${status})` : msg;
}

const partText = (c) => Array.isArray(c) ? c.map(p => p?.text ?? '').join('') : (c ?? '');

/** 실리 서버를 거쳐 OpenAI 호환 API를 부름 → { text, finish } */
export async function callApi({ api, messages, headers, signal }) {
    const body = {
        chat_completion_source: 'custom',
        custom_url: normalizeUrl(api.url),
        custom_include_headers: authHeader(api.key),
        model: api.model,
        messages,
        stream: !!api.stream,
    };
    if (api.temperature !== '' && Number.isFinite(Number(api.temperature))) body.temperature = Number(api.temperature);
    if (Number(api.maxTokens) > 0) body.max_tokens = Number(api.maxTokens);

    const res = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST', headers, body: JSON.stringify(body), signal, cache: 'no-cache',
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(errorText(raw, res.status));
    return parseReply(raw);
}

export function parseReply(raw) {
    const trimmed = raw.trim();
    if (/^[[{]/.test(trimmed)) {
        let j;
        try { j = JSON.parse(trimmed); } catch { throw new Error('답을 읽을 수 없어요. API 주소를 확인해 주세요'); }
        if (Array.isArray(j) || j.error) throw new Error(errorText(j));
        const c = j.choices?.[0];
        return { text: partText(c?.message?.content) || c?.text || '', finish: c?.finish_reason ?? '' };
    }
    if (!/^(data|event|id|retry)?:/m.test(trimmed)) throw new Error('답을 읽을 수 없어요. API 주소를 확인해 주세요');
    let text = '', finish = '';
    for (const line of trimmed.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) throw new Error(errorText(j));
        const c = j.choices?.[0];
        if (!c) continue;
        text += partText(c.delta?.content ?? c.message?.content) || c.text || '';
        if (c.finish_reason) finish = c.finish_reason;
    }
    return { text, finish };
}

export async function fetchModels({ api, headers }) {
    const res = await fetch('/api/backends/chat-completions/status', {
        method: 'POST', headers, cache: 'no-cache',
        body: JSON.stringify({ chat_completion_source: 'custom', custom_url: normalizeUrl(api.url), custom_include_headers: authHeader(api.key) }),
    });
    const j = await res.json().catch(() => ({}));
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : [];
    const ids = list.map(m => m?.id ?? m?.name ?? m).filter(x => typeof x === 'string').sort();
    if (!ids.length) throw new Error('모델 목록을 못 받았어요. 주소와 키를 확인하거나 모델 이름을 직접 적어 주세요');
    return ids;
}
