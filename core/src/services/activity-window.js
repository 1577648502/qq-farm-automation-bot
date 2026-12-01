/**
 * 活动时间窗闸门 —— 按服务端下发的活动起止时间自动开关自动化
 *
 * 需求(2026-11-28): 「每个活动不是都有时间吗, 你根据时间自动开关, 活动结束了就下线」。
 *
 * 数据来源: ActivityService.List 回包的 `all_activities`(全量活动目录, 含已结束的),
 *   每条 ActivitySummary = { id, name, start_time, end_time }, unix 秒。
 *   实测要点(20261128-161222_蜜薯 idx51, 共 72 条):
 *     - 同名活动会有多个子条目(牧歌初启 1700/1702/1703/1704/1705), 时间窗一致;
 *     - 同一个名字也可能有多轮(故友重逢/以薯换福 有不同起止), 按「任一轮进行中→开放」处理;
 *     - 未配置时间的活动 start/end 为负数(0001-01-01)或空, 视为未知;
 *     - 活动结束后条目仍留在列表里, 所以不能只看"存在"。
 *
 * 判定规则(聚合同一名字的所有条目):
 *   任一条目 now ∈ [start, end]        → active      → 开放
 *   全部已结束(还有未开始的其他轮)      → not_started → 关闭(等下一轮)
 *   全部已结束                          → ended       → 关闭(下线)
 *   全部未开始                          → not_started → 关闭
 *   列表里找不到 / 时间未知 / 请求失败    → unknown     → **fail-open 开放**
 *     (协议或活动改名时宁可继续跑, 也不能把自动化全停掉)
 *
 * 缓存: 10 分钟 TTL + 单飞(同一 worker 进程内所有闸门共用一次 List)。
 *   请求失败时保留上一份结果(时间窗是绝对时间, 旧数据仍可判定), 10 分钟后重试。
 *
 * 日志: 状态变化打一条(已结束/未开始/恢复进行中), 每个进程每活动只打一次转变,
 *   方便线上确认"活动结束了就下线"确实生效。
 *
 * ⚠ 本模块只做"是否允许自动化跑"的判断, 不修改用户的开关配置;
 *   手动操作(面板命令)不经过这里。
 */

const { sendMsgAsync } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, log } = require('../utils/utils');

const SERVICE = 'gamepb.activitypb.ActivityService';
const LIST_TTL_MS = 10 * 60 * 1000;

/**
 * 自动化 → 活动名匹配表
 * match 用「活动名包含关键词」, 以兼容「S3 萌宠」这类带前缀的命名。
 */
const GATES = {
    autumnWish: { label: '秋祈良愿', match: ['秋祈良愿'] },
    happyShare: { label: '快乐不独享', match: ['快乐不独享'] },
    milkTea: { label: '奶茶热销中', match: ['奶茶热销中'] },
    maple: { label: '以薯换福', match: ['以薯换福'] },
    muge: { label: '牧歌初启', match: ['牧歌初启'] },
    star: { label: '千星同明', match: ['千星同明'] },
    charity: { label: '公益小红花', match: ['公益小红花'] },
    mengchong: { label: '萌宠', match: ['萌宠'] },
    weather: { label: '雨落成诗', match: ['雨落成诗'] },
};

// 秒级时间戳合理上限: 超过视为"未设置/无穷"(如 2114351999 是 2097 年, 仍算有效)
const MAX_VALID_SEC = 1e12;

let cache = { at: 0, entries: [], error: null };
let inflight = null;
const lastState = new Map();

/** unix 秒 → 有效秒数; 负数(0001-01-01)/0/超大值视为未配置, 返回 0 */
function toSec(v) {
    const n = toNum(v);
    if (!Number.isFinite(n) || n <= 0 || n >= MAX_VALID_SEC) return 0;
    return Math.floor(n);
}

/** ActivityListReply.all_activities → 精简条目(去掉空名字) */
function normalizeEntries(list) {
    const out = [];
    for (const a of Array.isArray(list) ? list : []) {
        const name = String((a && a.name) || '').trim();
        if (!name) continue;
        out.push({
            id: toNum(a.id),
            name,
            startTime: toSec(a.start_time),
            endTime: toSec(a.end_time),
        });
    }
    return out;
}

/** 单条目在 nowSec 时刻的状态 */
function entryState(entry, nowSec) {
    const s = entry.startTime;
    const e = entry.endTime;
    if (!s && !e) return 'unknown';
    if (e && nowSec > e) return 'ended';
    if (s && nowSec < s) return 'not_started';
    return 'active';
}

/** 北京时间展示(固定 +8, 不依赖机器时区) */
function fmtTime(sec) {
    if (!sec) return '未定';
    const d = new Date((sec + 8 * 3600) * 1000);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * 解析某个自动化闸门的状态(纯函数, 便于测试)
 * @param {string} key GATES 的键
 * @param {Array} entries normalizeEntries() 的结果
 * @param {number} nowSec 当前 unix 秒
 * @returns {{key:string, open:boolean, state:string, reason?:string, startTime?:number, endTime?:number}} 是否开放及判定依据
 */
function resolveGate(key, entries, nowSec) {
    const def = GATES[key];
    if (!def) return { key, open: true, state: 'unknown', reason: '未配置时间窗' };

    const matched = (Array.isArray(entries) ? entries : [])
        .filter(e => def.match.some(k => e.name.includes(k)));
    if (matched.length === 0) {
        // fail-open: 活动改名/协议变化时不能把自动化全停掉
        return { key, open: true, state: 'unknown', reason: `活动列表中无「${def.label}」` };
    }

    const items = matched.map(e => ({ ...e, state: entryState(e, nowSec) }));

    const active = items.filter(e => e.state === 'active');
    if (active.length > 0) {
        // 多个子条目/多轮同时进行中时, 取最晚结束的作为展示
        const endTime = Math.max(0, ...active.map(e => e.endTime));
        return { key, open: true, state: 'active', endTime };
    }

    const notStarted = items.filter(e => e.state === 'not_started');
    if (notStarted.length > 0) {
        // 有下一轮未开始(含"上一轮已结束 + 下一轮未开始"的轮空间隙) → 关闭等下一轮
        const starts = notStarted.map(e => e.startTime).filter(Boolean);
        const startTime = starts.length ? Math.min(...starts) : 0;
        return {
            key,
            open: false,
            state: 'not_started',
            startTime,
            reason: `活动「${def.label}」未开始${startTime ? `(${fmtTime(startTime)} 开始)` : ''}`,
        };
    }

    const ended = items.filter(e => e.state === 'ended');
    if (ended.length > 0) {
        const endTime = Math.max(0, ...ended.map(e => e.endTime));
        return {
            key,
            open: false,
            state: 'ended',
            endTime,
            reason: `活动「${def.label}」已结束${endTime ? `(${fmtTime(endTime)})` : ''}`,
        };
    }

    // 条目都在但全无时间 → 未知, fail-open
    return { key, open: true, state: 'unknown', reason: `「${def.label}」时间窗未知` };
}

async function fetchEntries() {
    const body = types.ActivityListRequest.encode(types.ActivityListRequest.create({})).finish();
    const { body: replyBody } = await sendMsgAsync(SERVICE, 'List', body);
    const reply = types.ActivityListReply.decode(replyBody);
    return normalizeEntries(reply && reply.all_activities);
}

/** 刷新活动列表(TTL + 单飞); 失败保留上一份结果, 不抛给调用方 */
async function refresh(force = false) {
    const now = Date.now();
    if (!force && cache.at && now - cache.at < LIST_TTL_MS) return cache;
    if (inflight) return inflight;

    inflight = (async () => {
        try {
            const entries = await fetchEntries();
            cache = { at: Date.now(), entries, error: null };
        } catch (e) {
            // 时间窗是绝对时间, 旧数据仍可判定; 保留 entries, 只记录错误
            cache = { at: Date.now(), entries: cache.entries, error: (e && e.message) || String(e) };
        } finally {
            inflight = null;
        }
        return cache;
    })();
    return inflight;
}

/** 已提示过「已结束/未开始」的活动(跨重启持久化, 否则每次重启 5 账号 × N 活动各刷一遍) */
let announcedPath = null;
function loadAnnounced() {
    if (announcedPath !== null) return lastState;
    announcedPath = null;
    try {
        const { getDataFile } = require('../config/runtime-paths');
        announcedPath = getDataFile('activity-window-announced.json');
        const saved = JSON.parse(require('node:fs').readFileSync(announcedPath, 'utf8'));
        if (saved && typeof saved === 'object') {
            for (const [k, v] of Object.entries(saved)) lastState.set(k, String(v));
        }
    } catch { /* 无文件/坏文件 → 从空开始 */ }
    return lastState;
}
function saveAnnounced() {
    if (!announcedPath) return;
    try {
        require('node:fs').writeFileSync(announcedPath, JSON.stringify(Object.fromEntries(lastState)), 'utf8');
    } catch { /* 落盘失败不影响判定 */ }
}

function logTransition(key, def, r) {
    loadAnnounced();
    const prev = lastState.get(key);
    if (prev === r.state) return;
    lastState.set(key, r.state);
    if (r.state === 'ended' || r.state === 'not_started') {
        // 终态(已结束/未开始)提示一次就够, 落盘记住 —— 重启/重登不再刷屏(2026-12-01 用户要求静默)
        saveAnnounced();
    }

    if (r.state === 'active') {
        // 首次就是进行中不刷日志(默认就在跑); 只在"从关闭恢复"时提示上线
        if (!prev || prev === 'active') return;
        log('活动', `活动「${def.label}」进行中${r.endTime ? `(${fmtTime(r.endTime)} 结束)` : ''}, 自动上线`, {
            module: 'activity', event: '活动时间窗', result: 'online', activity: key,
        });
        return;
    }
    if (r.state === 'ended') {
        log('活动', `活动「${def.label}」已结束${r.endTime ? `(${fmtTime(r.endTime)})` : ''}, 自动下线`, {
            module: 'activity', event: '活动时间窗', result: 'offline', activity: key,
        });
    } else if (r.state === 'not_started') {
        log('活动', `活动「${def.label}」未开始${r.startTime ? `(${fmtTime(r.startTime)} 开始)` : ''}, 暂不上线`, {
            module: 'activity', event: '活动时间窗', result: 'waiting', activity: key,
        });
    }
    // unknown: fail-open, 不刷日志
}

/**
 * 查询某个自动化当前是否允许运行
 * @param {string} key GATES 的键: autumnWish/happyShare/milkTea/maple/muge/star/charity/mengchong/weather
 * @returns {Promise<{key:string, open:boolean, state:string, reason?:string, endTime?:number}>} 是否允许该自动化运行
 */
async function checkWindow(key) {
    const def = GATES[key];
    if (!def) return { key, open: true, state: 'unknown', reason: '未配置时间窗' };

    const c = await refresh(false);
    const nowSec = Math.floor(Date.now() / 1000);
    const r = resolveGate(key, c.entries, nowSec);
    r.updatedAt = c.at;
    if (c.error) r.listError = c.error;
    logTransition(key, def, r);
    return r;
}

/** 诊断/面板用: 一次返回所有闸门状态 + 原始条目 */
async function getActivityWindows(force = false) {
    const c = await refresh(force);
    const nowSec = Math.floor(Date.now() / 1000);
    const gates = {};
    for (const key of Object.keys(GATES)) gates[key] = resolveGate(key, c.entries, nowSec);
    return { updatedAt: c.at, error: c.error, now: nowSec, gates, activities: c.entries };
}

module.exports = {
    GATES,
    checkWindow,
    getActivityWindows,
    // 供回归测试使用的纯函数/缓存注入
    __testing: {
        normalizeEntries,
        entryState,
        resolveGate,
        fmtTime,
        setCache(entries, at = Date.now()) {
            cache = { at, entries: Array.isArray(entries) ? entries : [], error: null };
            inflight = null;
            lastState.clear();
        },
    },
};
