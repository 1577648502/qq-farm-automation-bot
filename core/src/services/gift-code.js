/**
 * 口令码自动兑换 (2026-12-04 抓包 20261204-111557_口令码)
 *
 * ════════ 协议实证 ════════
 * 上行: gamepb.giftcode.GiftCodeService.RedeemGiftCode
 *        body = protobuf #1 string = 口令码 (例: 0a 15 "来农场领金魔方")
 *        抓包里 6 帧逐字节对得上, 无任何其它字段(client_seq / meta 由 network 层封装)
 * 下行: **body 恒空**, 结果只在 GateMessage.meta 里:
 *        error_code = 0        → 兑换成功
 *        error_code = 1048002  → 礼包码无效或不存在(码错/过期)
 *        error_code = 1048004  → 该账号兑换次数已达上限(=该码本账号已兑过)
 *        error_code = 1048006  → 操作过于频繁(限流) —— **不是失败**: 不落盘, 保持 pending
 *        成功帧紧跟一条 gamepb.emailpb.NewEmailNotify → **奖励走游戏邮件**
 *        (email.js 的自动领取会拿到, 本服务不需要处理发奖)
 *
 * ════════ 线上实测 (账号 2, 2026-12-04) ════════
 *   来农场领金魔方        → ec=0      (第一次)
 *   来农场领金魔方(重发)   → ec=1048004
 *   来魔方转一转          → ec=0      ← 说明 1048004 是「这个码本账号兑过」, 不是账号总额度
 *   一起玩才Morefun       → ec=0
 *   乱码 TEST-INVALID-123 → ec=1048002
 *
 * ════════ 只领一次 ════════
 * 成功的码 + 已兑过的码 + 无效的码 全部落盘到 data/gift-codes/<accountId>.json,
 * 之后**永不再发请求**; 只有网络类失败(status=error)才会重试(上限 3 次)。
 * 兑换成功后奖励进邮件, 由 email 服务周期性自动领取。
 */
const path = require('node:path');
const { sendMsgAsync } = require('../utils/network');
const { log } = require('../utils/utils');
const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');

const GIFT_CODE_SERVICE = 'gamepb.giftcode.GiftCodeService';
const REDEEM_METHOD = 'RedeemGiftCode';

// GateMessage.meta.error_code 语义
const EC_OK = 0;
const EC_INVALID = 1048002;      // 礼包码无效或不存在
const EC_ALREADY = 1048004;      // 该账号兑换次数已达上限 (该码已兑过)
// ⭐ 2026-12-04 线上实测(账号 2): 间隔 1.5~2.6s 连兑 → 第 3 个码起全是
//   `code=1048006 操作过于频繁，请稍后再试`。官方客户端这 5 个码的间隔是
//   10s/13s/15s/14s/13s —— 服务端按时间窗限流, 所以这里对齐 9~14s。
const EC_TOO_FREQUENT = 1048006; // 操作过于频繁(限流, 不是失败: 保持 pending 下轮再兑)

/** 单次跑最多处理多少个码(防手滑粘几百行把请求队列打满) */
const MAX_CODES_PER_RUN = 10;
/**
 * 每码间隔: 默认 9~14s(对齐官方客户端 10~15s)。
 * 测试/调试用 FARM_GIFT_CODE_GAP_MS 固定间隔(0 = 不等待)。
 */
const GAP_ENV = process.env.FARM_GIFT_CODE_GAP_MS;
const CODE_GAP_MIN_MS = GAP_ENV !== undefined ? Math.max(0, Number(GAP_ENV) || 0) : 9000;
const CODE_GAP_MAX_MS = GAP_ENV !== undefined ? CODE_GAP_MIN_MS : 14000;
/** status=error 的码最多重试次数 */
const MAX_ERROR_RETRIES = 3;
/** 兑换请求超时(和其它业务接口一致) */
const REDEEM_TIMEOUT_MS = 20000;

/**
 * 内置已知口令码(2026-12-04 抓包实测可用, 魔方 16 周年活动)
 * ⚠ 这些是**全服通用**的码: 每个账号各自可兑一次, 所以内置进来让所有账号都领一遍。
 *   过期/无效的码会被记成 invalid 落盘, 不会反复请求。
 */
const DEFAULT_GIFT_CODES = [
    '来农场领金魔方',
    '来魔方转一转',
    '魔方16周年感恩有你',
    '一起玩才Morefun',
    '魔方1岁生日快乐',
];

const STATUS_OK = 'ok';           // 兑换成功
const STATUS_ALREADY = 'already'; // 服务端说本账号已兑过
const STATUS_INVALID = 'invalid'; // 码无效/过期
const STATUS_ERROR = 'error';     // 网络/未知错误, 可重试
const STATUS_TOO_FREQUENT = 'too_frequent'; // 服务端限流(1048006): 不落盘, 保持 pending

const SETTLED_STATUSES = new Set([STATUS_OK, STATUS_ALREADY, STATUS_INVALID]);

// ============ 基础工具 ============

function currentAccountId() {
    return String(process.env.FARM_ACCOUNT_ID || '').trim() || 'default';
}

function stateFile(accountId) {
    return getDataFile(path.join('gift-codes', `${accountId}.json`));
}

function readState(accountId) {
    const raw = readJsonFile(stateFile(accountId), () => ({}));
    const codes = (raw && raw.codes && typeof raw.codes === 'object') ? raw.codes : {};
    return { version: 1, codes };
}

function writeState(accountId, state) {
    try {
        writeJsonFileAtomic(stateFile(accountId), state);
    } catch (e) {
        log('系统', `口令码状态落盘失败: ${e.message}`, { module: 'system', event: '口令码', result: 'warn' });
    }
}

/** 归一化口令码: 去首尾空白(含全角), 限长 64 */
function normalizeCode(raw) {
    return String(raw == null ? '' : raw)
        .replace(/^[\s　]+|[\s　]+$/g, '')
        .slice(0, 64);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomGapMs() {
    return CODE_GAP_MIN_MS + Math.floor(Math.random() * (CODE_GAP_MAX_MS - CODE_GAP_MIN_MS));
}

/** protobuf varint 编码(只用于长度字段, 值域 < 2^31) */
function encodeVarint(value) {
    let v = Number(value) >>> 0;
    const bytes = [];
    while (v > 0x7f) {
        bytes.push((v & 0x7f) | 0x80);
        v >>>= 7;
    }
    bytes.push(v);
    return Buffer.from(bytes);
}

/**
 * 组 RedeemGiftCode 请求体: #1 string = 口令码
 * 抓包金标准: "来农场领金魔方" → 0a15 e69da5e5869ce59cbae9a286e98791e9ad94e696b9
 */
function encodeRedeemRequest(code) {
    const text = normalizeCode(code);
    if (!text) throw new Error('口令码为空');
    const body = Buffer.from(text, 'utf8');
    return Buffer.concat([Buffer.from([0x0a]), encodeVarint(body.length), body]);
}

/** 从 network 层抛出的 "…错误: code=1048004 xxx" 里取错误码 */
function parseErrorCode(err) {
    const msg = String((err && err.message) || err || '');
    const m = msg.match(/code=(\d+)/);
    return m ? Number(m[1]) : 0;
}

/** 请求队列已满(网络层 pending 硬闸门) —— 本轮直接收手, 剩下的下一轮再兑 */
function isQueueFullError(err) {
    return /请求队列已满/.test(String((err && err.message) || err || ''));
}

// ============ 配置读取 ============

function getGiftCodeConfig() {
    try {
        const store = require('../models/store');
        if (typeof store.getGiftCodeConfig === 'function') return store.getGiftCodeConfig();
    } catch { /* 落到下面的默认值 */ }
    return { enabled: true, codes: [] };
}

// ============ 候选集合 ============

/**
 * 待处理的码 = 内置码 ∪ 设置里用户自己加的码
 * 已经落盘为 ok/already/invalid 的一律不再出现。
 */
function collectCandidates(cfg) {
    const seen = new Set();
    const list = [];
    const push = (raw, source) => {
        const code = normalizeCode(raw);
        if (!code || seen.has(code)) return;
        seen.add(code);
        list.push({ code, source });
    };
    for (const c of DEFAULT_GIFT_CODES) push(c, 'builtin');
    const extra = Array.isArray(cfg && cfg.codes) ? cfg.codes : [];
    for (const c of extra) push(c, 'custom');
    return list;
}

function isPending(entry, force) {
    if (!entry) return true;
    if (SETTLED_STATUSES.has(entry.status)) return false;
    // status=error: 默认最多试 MAX_ERROR_RETRIES 次; 手动点「立即兑换」可以强制再试
    if (force) return true;
    return (Number(entry.attempts) || 0) < MAX_ERROR_RETRIES;
}

// ============ 单码兑换 ============

/**
 * 兑一个码。
 * @returns {Promise<{status:string, errorCode:number, errorMessage:string}>}
 *   不抛业务错误(1048002/1048004 都归一成 status), 只可能抛网络类异常
 */
async function redeemOne(code) {
    const body = encodeRedeemRequest(code);
    try {
        await sendMsgAsync(GIFT_CODE_SERVICE, REDEEM_METHOD, body, REDEEM_TIMEOUT_MS);
        return { status: STATUS_OK, errorCode: EC_OK, errorMessage: '' };
    } catch (e) {
        const errorCode = parseErrorCode(e);
        const errorMessage = String((e && e.message) || e || '');
        if (errorCode === EC_INVALID) return { status: STATUS_INVALID, errorCode, errorMessage };
        if (errorCode === EC_ALREADY) return { status: STATUS_ALREADY, errorCode, errorMessage };
        if (errorCode === EC_TOO_FREQUENT) return { status: STATUS_TOO_FREQUENT, errorCode, errorMessage };
        throw Object.assign(e instanceof Error ? e : new Error(errorMessage), { errorCode, errorMessage });
    }
}

// ============ 主流程 ============

/** 同一进程内只允许一轮兑换在跑(定时器/每日例程/手动按钮可能同时触发) */
let activeRun = null;

/**
 * 兑换所有未领过的口令码(并发调用共享同一轮)。
 * @param {{force?: boolean, reason?: string}} [opts]
 *   force=true: 忽略启用开关 + 允许重试 error 状态(手动按钮用), 但**绝不重发已领过的码**
 * @returns {Promise<object>} 汇总
 */
function runGiftCodes(opts = {}) {
    // 跟跑者拿到结果副本 + sharedRun 标记: 只共享结果, 不再重复打日志/发请求
    if (activeRun) return activeRun.then((r) => ({ ...r, sharedRun: true }));
    activeRun = doRunGiftCodes(opts).finally(() => { activeRun = null; });
    return activeRun;
}

async function doRunGiftCodes(opts = {}) {
    const force = !!opts.force;
    const reason = String(opts.reason || '');
    const cfg = getGiftCodeConfig();
    const accountId = currentAccountId();
    const state = readState(accountId);
    const candidates = collectCandidates(cfg);
    const pending = candidates.filter((c) => isPending(state.codes[c.code], force));

    const out = {
        ok: true,
        enabled: !!cfg.enabled,
        total: candidates.length,
        pending: pending.length,
        redeemed: [],
        already: [],
        invalid: [],
        failed: [],
        rateLimited: [],
        skipped: '',
        stopped: '',
    };

    if (!cfg.enabled && !force) {
        out.skipped = 'disabled';
        return out;
    }
    if (!pending.length) {
        out.skipped = candidates.length ? 'all_done' : 'no_codes';
        return out;
    }

    let alreadyStreak = 0;
    const batch = pending.slice(0, MAX_CODES_PER_RUN);
    for (let bi = 0; bi < batch.length; bi += 1) {
        const item = batch[bi];
        let res;
        try {
            res = await redeemOne(item.code);
        } catch (e) {
            if (isQueueFullError(e)) {
                // 不落盘: 这个码还是 pending, 下一轮继续
                out.stopped = 'queue_full';
                break;
            }
            const prev = state.codes[item.code] || {};
            state.codes[item.code] = {
                status: STATUS_ERROR,
                errorCode: Number(e.errorCode) || 0,
                errorMessage: String(e.errorMessage || e.message || '').slice(0, 160),
                attempts: (Number(prev.attempts) || 0) + 1,
                at: Date.now(),
            };
            out.failed.push({ code: item.code, error: state.codes[item.code].errorMessage });
            continue;
        }

        // 限流: 不算失败、不落盘(不消耗重试次数), 本轮直接收手, 下轮再兑这个码
        if (res.status === STATUS_TOO_FREQUENT) {
            out.rateLimited.push(item.code);
            out.stopped = 'rate_limited';
            break;
        }

        state.codes[item.code] = {
            status: res.status,
            errorCode: res.errorCode,
            errorMessage: String(res.errorMessage || '').slice(0, 160),
            attempts: (Number((state.codes[item.code] || {}).attempts) || 0) + 1,
            at: Date.now(),
        };

        if (res.status === STATUS_OK) {
            alreadyStreak = 0;
            out.redeemed.push(item.code);
        } else if (res.status === STATUS_ALREADY) {
            alreadyStreak += 1;
            out.already.push(item.code);
            // 连续多个「不同」的码都回 1048004 → 可能撞上账号总额度, 收手, 剩下的保持 pending
            if (alreadyStreak >= 3) {
                out.stopped = 'account_limit_suspected';
                break;
            }
        } else if (res.status === STATUS_INVALID) {
            alreadyStreak = 0;
            out.invalid.push(item.code);
        }

        if (bi < batch.length - 1) await sleep(randomGapMs());
    }

    writeState(accountId, state);
    out.pending = candidates.filter((c) => isPending(state.codes[c.code], false)).length;
    return out;
}

/** 设置页展示: 每个码的状态 + 汇总 */
function getGiftCodeStatus() {
    const cfg = getGiftCodeConfig();
    const accountId = currentAccountId();
    const state = readState(accountId);
    const candidates = collectCandidates(cfg);
    const counts = { ok: 0, already: 0, invalid: 0, error: 0, pending: 0 };
    const codes = candidates.map(({ code, source }) => {
        const entry = state.codes[code] || null;
        const status = entry && entry.status ? entry.status : 'pending';
        if (counts[status] === undefined) counts[status] = 0;
        counts[status] += 1;
        return {
            code,
            source,
            status,
            errorCode: entry ? Number(entry.errorCode) || 0 : 0,
            errorMessage: entry ? String(entry.errorMessage || '') : '',
            at: entry ? Number(entry.at) || 0 : 0,
            attempts: entry ? Number(entry.attempts) || 0 : 0,
        };
    });
    return { enabled: !!cfg.enabled, accountId, counts, codes };
}

module.exports = {
    DEFAULT_GIFT_CODES,
    GIFT_CODE_SERVICE,
    REDEEM_METHOD,
    encodeRedeemRequest,
    parseErrorCode,
    runGiftCodes,
    getGiftCodeStatus,
    // 测试用
    __internal: { normalizeCode, isPending, collectCandidates, stateFile, readState, writeState, STATUS_OK, STATUS_ALREADY, STATUS_INVALID, STATUS_ERROR, STATUS_TOO_FREQUENT },
};