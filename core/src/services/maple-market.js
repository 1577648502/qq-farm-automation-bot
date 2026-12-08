/**
 * 以薯换福 (2026-11-25 上线, 2026-11-25 ~ 2026-12-09)
 * 种红薯 → 收蜜薯 → 卖自己摊位得福气币 → 兑换道具
 *
 * 协议来源: wx-code-grabber/captures/20261125-115051_新活动.decoded.jsonl
 *          wx-code-grabber/captures/20261125-115630_新活动.decoded.jsonl
 * 协议规律: 请求字段 = cmd + 100
 *   CMD 91 领种子     req #191 ""          rsp #191 {#1 {#1 seedId, #2 count}}
 *   CMD 92 查状态+摊位 req #192 {#1 gid}    rsp #130 主状态 + #192 我的摊位
 *   CMD 93 卖自己摊位  req #193 {#1 gid, #2 count} rsp #193 {#1 实卖, #2 单价, #3 总收入, #4 剩余额度, #5 福币余额}
 *   CMD 95 开活动页    req #195 ""          rsp #195 "" (空, 疑似开页上报/分享检查)
 *   CMD 96 兑换       req #196 {#1 slot, #2 count} rsp #196 {#1 price, #2 {#1 itemId, #2 count,...}, #3 福币余额, #4 今日已购, #5 累计已购}
 *   CMD 97 兑换列表    req #197 ""          rsp #197 {repeated #1 {#1 slot, #2 price, #3 类型(#3=2), #4 限购, #5 已购, #6/#7}, #2 福币余额}
 *   CMD 98 今日信息    req #198 ""          rsp #198 {#1 {#1 seedId, #2 剩余可领种子}, #2 持有蜜薯, #3 今日单价, #4 分享卡, #5 累计收益}
 *   CMD 99 领取提成    req #199 ""          rsp #199 {#1 提成金额, #3 提成笔数, #4 领取后福币余额}
 *     (2026-11-28 抓包 101021 实证: 好友卖薯到你的摊, 摊主抽 2% 提成挂在 #130#11(待领金额)/
 *      #130#13(待领笔数), 空请求 cmd99 一次性领走, 领后 #130#11/#13 清零, #130#3 涨到回执 #4 值)
 *
 * 2026-11-27 全量抓包复核补充(官方帧里未接的字段, 别人别再重查):
 *   92 摊位 #1#4 owner: {#1 gid, #2 昵称, #3{#13}(头像参数), #4=129/131/132 摊主侧版本号(买方无用)}
 *   98 #4 = 微信分享卡片载荷(我们走 ReportShare 直发, 用不上); #6 偶发=1 无关
 *   96 回执 #2{#3=18446744011573954816} = 未赋值的 .NET DateTime ticks(C# 默认值残留, 无业务意义);
 *       #2{#6=74014,#7=1} 语义未知(不像价格/数量), 不解析
 *   97 官方早期帧槽位只有 #1~#4(#5/#6/#7 是线上实测补的: 今日已购/累计已购/可见)
 *
 * #130 主状态 (reply activity #130):
 *   #1 {#1 done, #2 ?} 种子领取标记(1=已领)
 *   #2 {#1 持有蜜薯, #2 ?, #3 ts, #4 ?}
 *   #3 福气币余额
 *   #4 {#2 1} (?)
 *   #5 今日基础价  #6 持有蜜薯(同#2#1)  #7 累计收益
 *
 * 实测价格关系(北栎, 2026-11-25):
 *   #130 #5=99 基础价, #6=165 持有, 实卖 264/个 = 99+165; 卖30 收入 7920 = 30×264
 *   润出去(#5=142, #6=33): 142+33=175 也吻合 —— 卖价 = 基础价 + 持有量溢价, 服务端算
 *
 * 物品 id: 20307 红薯种子 / 40307 红薯(果实, 背包价 240 金) /
 *         1032 蜜薯(活动结算 80 金, 活动内必须卖摊位) / 1033 福气币 / 80001 化肥(1h)
 *
 * 机制(活动说明原文, 抓包 #5 UI meta):
 *   - 每日领红薯种子 → 种普通地 → 收红薯 + 额外蜜薯(每块地 30 蜜薯, ItemNotify 1032 delta=30/块实证)
 *   - 蜜薯卖自己摊位不限量; 好友卖给你占 8000 接收额度; 每日首分享暴击(0点清零)
 *   - 24:00 自动按最终价结算清仓(基础价 80 金, 不如卖摊位划算 → 应每天卖光)
 */

const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');
const { log } = require('../utils/utils');
const { toNum, toInt } = require('../utils/utils');
const { getItemById } = require('../config/gameConfig');
const { getDataFile } = require('../config/runtime-paths');
const { getUserState, sendMsgAsync } = require('../utils/network');
const { types } = require('../utils/proto');
const { operateRaw, parseTop, findField } = require('./mengchong');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');
const { sleep } = require('../utils/utils');

const ACTIVITY_GROUP = 2026111708;
const FIELD_OFFSET = 100; // 请求字段 = cmd + 100

const CMD_CLAIM_SEED = 91;
const CMD_GET_STATE = 92;
const CMD_SELL = 93;
const CMD_EXCHANGE = 96;
const CMD_EXCHANGE_LIST = 97;
const CMD_TODAY_INFO = 98;
const CMD_CLAIM_COMMISSION = 99;

const ITEM_SEED = 20307;      // 红薯种子
const ITEM_FRUIT = 40307;     // 红薯(果实)
const ITEM_POTATO = 1032;     // 蜜薯
const ITEM_COIN = 1033;       // 福气币

// ItemInfo.json 滞后未收录的物品名 (静态配置只有 80001)
const LOCAL_ITEM_NAMES = {
    [ITEM_SEED]: '红薯种子',
    [ITEM_FRUIT]: '红薯',
    [ITEM_POTATO]: '蜜薯',
    [ITEM_COIN]: '福气币',
};

/**
 * 兑换槽位 → 商品 (客户端静态配置 MapleMarketGoodsConfig, 2026-11-25 解出)。
 * cmd97 兑换列表不带 itemId/名称, 官方客户端从这份配置渲染; 配置内容 XOR
 * NQF_SHANGXIANDAMAI_#2026_SECURE 后藏在 mainscene bundle 的 TextAsset 里(已还原)。
 * item_list "id:count" → 兑换得到的物品; 兑换成功还会动态学习(learnSlotGoods)兜底。
 */
const EXCHANGE_SLOT_GOODS = {
    1: { name: '七彩花弦', itemId: 204013, count: 1 },
    2: { name: '福气金豆礼包', itemId: 101627, count: 1 },
    3: { name: '金币果', itemId: 20522, count: 1 },
    4: { name: '经验蘑菇', itemId: 20523, count: 1 },
    5: { name: '有机化肥(1小时)', itemId: 80011, count: 1 },
    6: { name: '南瓜种子礼包', itemId: 101620, count: 1 },
    7: { name: '荷风种子礼包', itemId: 101621, count: 1 },
    8: { name: '千星种子礼包', itemId: 101622, count: 1 },
    9: { name: '萌宠种子礼包', itemId: 101623, count: 1 },
    10: { name: '化肥(1小时)', itemId: 80001, count: 1 },
};

function itemName(id) {
    const nid = toNum(id);
    if (!nid) return '';
    const cfg = getItemById(nid);
    if (cfg && cfg.name) return String(cfg.name);
    return LOCAL_ITEM_NAMES[nid] || `物品#${nid}`;
}

// ===== 请求队列/节流 (踩过: 并发把游戏消息队列打满 → 掉线, 与 milk-tea 相同模板) =====
let lastCallAt = 0;
async function throttleGap() {
    const gap = 300 - (Date.now() - lastCallAt);
    if (gap > 0) await sleep(gap);
    lastCallAt = Date.now();
}

let reqQueue = Promise.resolve();
function enqueueActivityRequest(task) {
    const run = reqQueue.catch(() => {}).then(async () => {
        await throttleGap();
        return task();
    });
    reqQueue = run.then(() => {}, () => {});
    return run;
}

// 统一 try/catch (network 层遇业务错误是 throw, 直接 await operateRaw 后看 r.errorCode
// **永远不成立**(异常穿透) —— milk-tea 踩过)
async function op(cmd, payloadField, payloadBytes) {
    try {
        const r = await enqueueActivityRequest(() => operateRaw(ACTIVITY_GROUP, cmd, payloadField, payloadBytes));
        const code = toInt(r.errorCode); // ⚠ 必须 toInt: toNum 对字符串原样返回
        return { ...r, errorCode: code, ok: code === 0, reason: code === 0 ? '' : `code=${code}` };
    } catch (e) {
        const m = String((e && e.message) || '');
        const code = toInt((m.match(/code=(\d+)/) || [])[1]) || 0;
        return {
            errorCode: code, resultFieldNo: 0, resultHex: '', activity: null,
            ok: false, reason: m.slice(0, 80), thrown: !code,
        };
    }
}

function resultFields(r) {
    if (!r || !r.resultHex) return [];
    return parseTop(Buffer.from(r.resultHex, 'hex'));
}

// ===== 编码 (请求 #1xx: {#1: a, #2: b} 这类小结构, 手拼足够) =====

function encodeVarint(v) {
    let n = typeof v === 'bigint' ? v : BigInt(Math.max(0, Math.trunc(Number(v) || 0)));
    const out = [];
    do {
        let b = Number(n & 0x7Fn);
        n >>= 7n;
        if (n > 0n) b |= 0x80;
        out.push(b);
    } while (n > 0n);
    return Buffer.from(out);
}

function encodeVarintField(field, value) {
    return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

// ===== 解析 =====

/** #130 主状态 */
function parseMainState(activityBuf) {
    const out = {
        ok: false,
        seedClaimed: false,   // #1 {#1: 1} 今天种子已领
        coin: 0,              // #3 福气币余额
        basePrice: 0,         // #5 今日基础价
        holding: 0,           // #6 摊上存量(⚠ 不是背包数量! 2026-11-26 实测 <背包 986~1467)
        totalIncome: 0,       // #7 累计收益
        commissionPending: 0, // #11 待领提成(好友卖薯到你摊, 摊主抽 2%; cmd99 领取)
        commissionCount: 0,   // #13 待领提成笔数
        raw130: '',           // 调试: #130 原始 hex
    };
    if (!activityBuf || !activityBuf.length) return out;
    try {
        // ⚠ 2026-11-26: Operate 的 activity 容器里装的是 **#130** 这个子消息,
        //   旧代码直接在顶层找 #1/#3/#5 所以永远读到 0(线上 1/3/4 号全 0 实证)。
        //   这里先下钻 #130, 找不到再退回顶层(兼容旧结构)。
        let f = parseTop(activityBuf);
        const inner = findField(f, 130);
        if (inner && inner.w === 2) {
            out.raw130 = inner.v.toString('hex');
            f = parseTop(inner.v);
        } else {
            out.raw130 = Buffer.from(activityBuf).toString('hex');
        }
        const claim = findField(f, 1);
        if (claim && claim.w === 2) {
            out.seedClaimed = toInt((findField(parseTop(claim.v), 1) || {}).v) === 1;
        }
        out.coin = toInt((findField(f, 3) || {}).v) || 0;
        out.basePrice = toInt((findField(f, 5) || {}).v) || 0;
        out.holding = toInt((findField(f, 6) || {}).v) || 0;
        out.totalIncome = toInt((findField(f, 7) || {}).v) || 0;
        out.commissionPending = toInt((findField(f, 11) || {}).v) || 0;
        out.commissionCount = toInt((findField(f, 13) || {}).v) || 0;
        out.ok = true;
    } catch { /* 解析失败按"读不到"处理 */ }
    return out;
}

/** #192 我的摊位: {#1 {#1 价格, #2 持有, #3 剩余接收额度, #4 {#1 gid, #2 昵称,...}}, #2 1}
 *  ⚠ resultHex 已经是 #192 的内容(operateRaw 返回顶层第一个 f>100 的字段值), 直接 parseTop, 别再找 192 */
function parseStall(resultHex) {
    const out = { price: 0, holding: 0, quotaLeft: 0, ownerGid: 0, ownerName: '' };
    if (!resultHex) return out;
    const f = parseTop(Buffer.from(resultHex, 'hex'));
    const info = findField(f, 1);
    if (!info || info.w !== 2) return out;
    const s = parseTop(info.v);
    out.price = toInt((findField(s, 1) || {}).v) || 0;
    out.holding = toInt((findField(s, 2) || {}).v) || 0;
    out.quotaLeft = toInt((findField(s, 3) || {}).v) || 0;
    const owner = findField(s, 4);
    if (owner && owner.w === 2) {
        const o = parseTop(owner.v);
        out.ownerGid = toInt((findField(o, 1) || {}).v) || 0;
        const nm = findField(o, 2);
        out.ownerName = nm && nm.w === 2 ? nm.v.toString('utf8') : '';
    }
    return out;
}

/** #197 兑换列表: repeated #1 {#1 slot, #2 price, #3 类型, #4 限购, #5 已购(?), #6 已购(?), #7 可见?}, #2 福币余额 */
function parseExchangeList(resultHex) {
    const out = { slots: [], coin: 0 };
    if (!resultHex) return out;
    const rf = parseTop(Buffer.from(resultHex, 'hex'));
    out.coin = toInt((findField(rf, 2) || {}).v) || 0;
    for (const x of rf) {
        if (x.f !== 1 || x.w !== 2) continue;
        const s = parseTop(x.v);
        const slot = toInt((findField(s, 1) || {}).v) || 0;
        const goods = EXCHANGE_SLOT_GOODS[slot] || null;
        // 2026-11-27 线上实测(count=1 兑换前后对比):
        //   #5 = **今日已购**(0→1, 每天 0 点重置; 11-26 23:34 买 2 → 2, 次日回 0)
        //   #6 = **活动累计已购**(5→6, 不随跨天重置) —— 限购 #4 约束的是累计数
        //   旧实现把 #5 当已购 → 面板永远显示 0/50(用户报障: 买过了还是 0)
        const soldToday = toInt((findField(s, 5) || {}).v) || 0;
        const soldTotal = toInt((findField(s, 6) || {}).v) || soldToday;
        out.slots.push({
            slot,
            price: toInt((findField(s, 2) || {}).v) || 0,
            type: toInt((findField(s, 3) || {}).v) || 0,
            limit: toInt((findField(s, 4) || {}).v) || 0,
            sold: soldTotal,        // 已购(活动累计) = limit 的比较对象
            soldToday,              // 今日已购(每日重置, 仅展示)
            visible: !!(toInt((findField(s, 7) || {}).v)),
            // 商品信息(cmd97 不带, 静态配置 + 兑换回执学习)
            goodsId: goods ? goods.itemId : 0,
            goodsName: goods ? goods.name : '',
            // #7=1 的槽(实测槽5/槽10)是已解锁可兑换; 其余可见但 #7 缺失
        });
    }
    out.slots.sort((a, b) => a.slot - b.slot);
    return out;
}

/** #196 兑换结果: {#1 本次花费, #2 {#1 itemId, #2 count,...}, #3 福币余额, #4 ?, #5 ?} */
function parseExchangeResult(resultHex) {
    const got = [];
    let spend = 0;
    let coin = 0;
    // 2026-11-27 官方抓包(115630)补: 回执还有 #4/#5(当时值都=2) — 与 97 的 #5/#6 对齐,
    //   即 #4=该槽今日已购, #5=该槽累计已购; 用于兑换后即时对账(不依赖 97 重查)
    let boughtToday = 0;
    let boughtTotal = 0;
    const rf = resultFields({ resultHex });
    spend = toInt((findField(rf, 1) || {}).v) || 0;
    coin = toInt((findField(rf, 3) || {}).v) || 0;
    boughtToday = toInt((findField(rf, 4) || {}).v) || 0;
    boughtTotal = toInt((findField(rf, 5) || {}).v) || 0;
    const gotMsg = findField(rf, 2);
    if (gotMsg && gotMsg.w === 2) {
        const g = parseTop(gotMsg.v);
        const itemId = toInt((findField(g, 1) || {}).v) || 0;
        const count = toInt((findField(g, 2) || {}).v) || 0;
        if (itemId) got.push({ id: itemId, count, name: itemName(itemId) });
    }
    return { spend, got, coin, boughtToday, boughtTotal };
}

/** 兑换槽位配置兜底: 静态表缺失时(配置变了), 用兑换回执学到的 itemId 补表 */
function learnSlotGoods(slot, itemId, count) {
    const s = toInt(slot);
    const id = toInt(itemId);
    if (!s || !id) return;
    const cur = EXCHANGE_SLOT_GOODS[s];
    if (!cur) {
        EXCHANGE_SLOT_GOODS[s] = { name: itemName(id), itemId: id, count: toInt(count) || 1 };
    } else if (cur.itemId !== id) {
        // 服务端配置变了: 物品 id 以实际回执为准, 名称尝试从 ItemInfo 拿
        cur.itemId = id;
        cur.count = toInt(count) || 1;
        cur.name = itemName(id) || cur.name;
    }
}

// ===== 摊位分享卡片(2026-12-06 实测解锁跨号卖薯) =====
// 11-27 起 cmd92/93 加了「凭店主分享卡片」校验(1034184), 当时以为伪造不了。
// 2026-12-06 实测: 店主的卡片来自 cmd98 的 #4 子消息, 其中 **#5 = 进摊凭证**:
//   #1 活动组(2026111708) #2 店主 gid #3 uuid 字符串(36B)
// 买家把它塞进请求里就能跨摊:
//   cmd92  #192 { #1 店主gid, #2 凭证 }
//   cmd93  #193 { #1 店主gid, #2 数量, #3 凭证 }
// 实测(账号1 → 账号6 gid 1226530474): 不带 → 1034184; 带 → cmd92 返回店主摊位(#192#1#4#1=1226530474),
//   cmd93 通过(本号 0 蜜薯, 回 1034178 蜜薯不足 = 请求已被受理)。卡片放错字段(3/4/5/单发 key)仍 1034184。
// 凭证有效期未知 → 落盘时带 at, 过期仍可试(失败按 1034184 处理并提示店主重新分享)。
const SHARE_CARD_TTL_MS = 2 * 60 * 60 * 1000;   // 新鲜度窗口(仅用于展示/排序, 不硬拦)

function encodeBytesField(field, buf) {
    return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}

function shareCardDir() {
    return getDataFile('maple-share-cards');
}
function shareCardFile(gid) {
    return getDataFile(path.join('maple-share-cards', `${toNum(gid)}.json`));
}

/** 读自己摊位卡片(cmd98 #4): 返回 {gid, descHex, descLen, shareKey, shareUuid} ; descHex = 进摊凭证 */
async function getOwnShareCard() {
    const r = await op(CMD_TODAY_INFO, CMD_TODAY_INFO + FIELD_OFFSET, Buffer.alloc(0));
    if (!r.ok) return { ok: false, reason: `查今日信息失败 ${r.reason}` };
    const f = parseTop(Buffer.from(r.resultHex, 'hex'));
    const card = findField(f, 4);
    if (!card || card.w !== 2) return { ok: false, reason: '今日信息里没有分享卡片(#198#4)' };
    const cw = parseTop(card.v);
    const gid = toInt((findField(cw, 1) || {}).v) || 0;
    const keyBuf = (findField(cw, 2) || {}).v;
    const uuidBuf = (findField(cw, 3) || {}).v;
    const desc = findField(cw, 5);
    if (!desc || desc.w !== 2) return { ok: false, gid, reason: '分享卡片缺进摊凭证(#198#4#5)' };
    return {
        ok: true,
        gid,
        descHex: desc.v.toString('hex'),
        descLen: desc.v.length,
        shareKey: keyBuf && Buffer.isBuffer(keyBuf) ? keyBuf.toString('utf8') : '',
        shareUuid: uuidBuf && Buffer.isBuffer(uuidBuf) ? uuidBuf.toString('utf8') : '',
    };
}

/** 发布自己的摊位卡片到 data/maple-share-cards/<gid>.json (别的号卖薯时读它) */
async function publishShareCard() {
    const card = await getOwnShareCard();
    if (!card.ok) return card;
    const name = (getUserState() && (getUserState().nick || getUserState().name)) || '';
    const payload = { gid: card.gid, name, descHex: card.descHex, descLen: card.descLen, at: Date.now() };
    try {
        fs.mkdirSync(shareCardDir(), { recursive: true });
        writeJsonFileAtomic(shareCardFile(card.gid), payload);
    } catch (e) {
        return { ok: false, gid: card.gid, reason: `卡片落盘失败: ${e.message}` };
    }
    log('活动', `以薯换福: 已发布我的摊位卡片(gid=${card.gid}, 凭证 ${card.descLen}B) → 其他号可卖到我这`, {
        module: 'activity', event: '以薯换福', result: 'ok', trigger: 'share-card',
    });
    return { ok: true, ...payload };
}

/** 读某账号已发布的卡片(读不到/过期返回 null) */
function readShareCard(gid) {
    const g = toNum(gid);
    if (!g) return null;
    try {
        const j = readJsonFile(shareCardFile(g), () => null);
        if (!j || !j.descHex || String(j.gid) !== String(g)) return null;
        return { ...j, ageMs: Date.now() - (toNum(j.at) || 0), fresh: Date.now() - (toNum(j.at) || 0) < SHARE_CARD_TTL_MS };
    } catch { return null; }
}

/** 列出已发布的卡片(面板用) */
function listShareCards() {
    try {
        const dir = shareCardDir();
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir)
            .filter((f) => /^\d+\.json$/.test(f))
            .map((f) => {
                const j = readShareCard(f.replace(/\.json$/, ''));
                return j ? { gid: j.gid, name: j.name, at: j.at, ageMs: j.ageMs, fresh: j.fresh, descLen: (j.descHex || '').length / 2 } : null;
            })
            .filter(Boolean);
    } catch { return []; }
}

// ===== 只读 =====

/**
 * 查状态(92): 传自己 gid = 查自己; 传好友 gid + 店主卡片凭证 = 探测好友摊位价。
 * @param {number} [gidOverride]
 * @param {Buffer|string} [shareDesc] 店主卡片凭证(#198#4#5), Buffer 或 hex
 */
async function getState(gidOverride = 0, shareDesc = null) {
    const gid = gidOverride ? toNum(gidOverride) : toNum(getUserState().gid);
    if (!gid) return { ok: false, reason: '未登录, 拿不到 gid' };
    let payload = encodeVarintField(1, gid);
    const descBuf = shareDesc ? (Buffer.isBuffer(shareDesc) ? shareDesc : Buffer.from(String(shareDesc), 'hex')) : null;
    if (descBuf && descBuf.length) payload = Buffer.concat([payload, encodeBytesField(2, descBuf)]);
    const r = await op(CMD_GET_STATE, CMD_GET_STATE + FIELD_OFFSET, payload);
    if (!r.ok) return { ok: false, reason: `查状态失败 ${r.reason}`, gid };
    const state = parseMainState(r.activity);
    const stall = parseStall(r.resultHex);
    // 摊位 owner(#192#1#4#1) 服务端回显: 若 != 请求的 gid 说明查询被重定向(比如永远查自己)
    return { ok: state.ok, gid, state, stall, stallOwnerGid: stall.ownerGid || 0 };
}

/** 兑换列表(97) */
async function getExchangeList() {
    const r = await op(CMD_EXCHANGE_LIST, CMD_EXCHANGE_LIST + FIELD_OFFSET, Buffer.alloc(0));
    if (!r.ok) return { ok: false, reason: `兑换列表失败 ${r.reason}` };
    return { ok: true, ...parseExchangeList(r.resultHex) };
}

/** 今日信息(98): 剩余种子/持有/今日单价 */
async function getTodayInfo() {
    const r = await op(CMD_TODAY_INFO, CMD_TODAY_INFO + FIELD_OFFSET, Buffer.alloc(0));
    if (!r.ok) return { ok: false, reason: `今日信息失败 ${r.reason}` };
    const f = parseTop(Buffer.from(r.resultHex, 'hex'));
    const seedInfo = findField(f, 1);
    let seedId = ITEM_SEED;
    let seedLeft = 0;
    if (seedInfo && seedInfo.w === 2) {
        const s = parseTop(seedInfo.v);
        seedId = toInt((findField(s, 1) || {}).v) || ITEM_SEED;
        seedLeft = toInt((findField(s, 2) || {}).v) || 0;
    }
    // 2026-11-26 线上实测(1/3/4 号): #2=摊上存量(与 #192#1#2 一致), #3=**实卖单价**(=基础价+存量),
    //   #5=累计收益。例: 北栎 基础167+存量33=200 / 南桉 114+66=180 / 哈哈 90+33=123。
    return {
        ok: true,
        seedId,
        seedLeft,
        stallHolding: toInt((findField(f, 2) || {}).v) || 0,
        todayPrice: toInt((findField(f, 3) || {}).v) || 0,
        totalIncome: toInt((findField(f, 5) || {}).v) || 0,
        holding: toInt((findField(f, 2) || {}).v) || 0,
    };
}

// ===== 价格档位 (客户端静态配置 MapleMarketPriceTierConfig, 2026-11-27 解出) =====
// 收购价字样全宇宙只有 3 种: 普通 / 高价 / 超高价(全部活动资产逐个 XOR 搜过, 没有第 4 种)。
// 10-tier 数值表(当前生效版)随仓库发布在 gameConfig/MapleMarketPriceTier.json;
// 3-tier FinalPrice 表(80-235/236-395/396-550)是 UI 的「今日最终价」分档 —— 字样跟它走(见 priceTierOf)。
// 10-tier 表保留在仓库做档位数值参考, 不再参与字样判定(2026-11-30)。

/**
 * 收购价 → 档位字样 (普通/高价/超高价)。
 * ⭐ 2026-11-30 修正(用户对照游戏 UI 抓出): 档位字样跟的是**官方 UI 的 3 档
 *   FinalPrice 分位**(80-235 普通 / 236-395 高价 / 396-550 超高价), 不是 10-tier
 *   数值表 —— 10-tier 表把 100~400 全标"普通", 但游戏 UI 在实卖价 358 时显示
 *   「高价」(账号 3 实测: 基础160+存量198=358, 面板按 10-tier 显示"普通"与游戏不符)。
 *   旧 ground truth「普通 167」在两套表下都判普通, 所以当时没暴露。
 *   兜底才用 10-tier 表(表内 400+ 的"高价"段与 3 档映射在高价/超高价方向一致)。
 */
function priceTierOf(price) {
    const p = Math.max(0, toInt(price) || 0);
    if (!p) return { tierName: '', tierId: 0 };
    // 官方 UI「今日最终价」3 档分位(MapleMarketFinalPriceTierConfig) —— 与游戏字样对齐
    if (p <= 235) return { tierName: '普通', tierId: 1 };
    if (p <= 395) return { tierName: '高价', tierId: 2 };
    return { tierName: '超高价', tierId: 3 };
}

// ===== 分享暴击 (ShareService.ReportShare) =====
// 2026-11-26 从抓包 20261125-105437 / 20261125-115051「新活动」定案:
//   分享收购价 → ReportShare { #1 share_type=28, #4 scene=2017 }
//   回包 result: { code=28, reward{#1=2} } + { code=1, reward{#1=8,#2=1} } + { code=102, reward{} }
//   每日首次成功分享触发一次暴击涨价(0 点清零), 服务端直接改当日收购价, 无需领奖。
//   参考其它活动 scene: 每日分享任务 42 / 微信礼包 0 / 奶茶 2009 / 快乐不独享 2004 / 牧场 2101、2201。
const SHARE_TYPE_MAPLE = 28;
const SHARE_SCENE_MAPLE = 2017;

function dayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// 每日分享状态落盘(2026-11-26 用户要"分享暴击每日自动一次"):
// 进程内存一重启就没了, 重启后又会重发一次 → 改成 data/maple-share-state/<账号id>.json 按天记。
let shareStateCache = null;
function shareStateFile() {
    const accountId = String(process.env.FARM_ACCOUNT_ID || 'default').replace(/[^\w-]/g, '_');
    return getDataFile(path.join('maple-share-state', `${accountId}.json`));
}
function loadShareState() {
    if (shareStateCache) return shareStateCache;
    try {
        const j = readJsonFile(shareStateFile(), () => ({}));
        shareStateCache = (j && typeof j === 'object') ? j : {};
    } catch {
        shareStateCache = {};
    }
    return shareStateCache;
}
function saveShareState(patch) {
    shareStateCache = { ...loadShareState(), ...patch, updatedAt: Date.now() };
    try { writeJsonFileAtomic(shareStateFile(), shareStateCache); } catch { /* 落盘失败不挡流程 */ }
    return shareStateCache;
}
/** 只给测试用: 丢掉内存缓存, 模拟进程重启后从磁盘重读 */
function resetShareStateCache() {
    shareStateCache = null;
}
/**
 * 今天是否已经分享过(自动流程据此每天只发一次)。
 * 成功 → 当天不再发; 失败(网络/服务端没回本活动码)最多重试 MAX_SHARE_ATTEMPTS 次就收手, 免得每 20 分钟刷一次。
 */
const MAX_SHARE_ATTEMPTS = 3;
function hasSharedToday() {
    const st = loadShareState();
    if (!st.day || st.day !== dayKey()) return false;
    if (st.ok === true) return true;
    return toInt(st.attempts) >= MAX_SHARE_ATTEMPTS;
}

/**
 * 上报「分享收购价」→ 触发当日分享暴击。
 * 幂等: 当天重复调用服务端只累加分享次数, 不会重复加价(实测 f1 1→2 价格不变),
 * 所以**按天去重并且落盘**(重启也不会重复发), 自动流程每天自动发一次; 手动按钮传 force=true 强制重发。
 *
 * 回包 code=28 的 reward#1 是**今日分享次数**(不是暴击值), 所以暴击效果只能靠
 * 分享前后 #130#5(今日基础价) 的差值来判定 —— 2026-11-26 线上首分享实测 167→167 也没变,
 * 即暴击不加在基础价/卖价上, 面板文案不要承诺涨价。
 * @param {{force?:boolean}} [opt] force=true 忽略当天去重
 * @returns {object} {ok, crit, shareCount, basePriceBefore, basePriceAfter, skipped?, results?, reason?}
 */
async function reportShareCrit(opt = {}) {
    if (!opt.force && hasSharedToday()) {
        const st = loadShareState();
        return {
            ok: true, skipped: true, crit: 0, shareCount: toInt(st.shareCount), basePriceBefore: toInt(st.basePriceAfter),
            basePriceAfter: toInt(st.basePriceAfter),
            reason: st.ok === true ? '今天已分享过' : `今天已尝试 ${toInt(st.attempts)} 次未成功, 今天不再发`,
        };
    }
    let before = null;
    try {
        before = await getState();
    } catch { /* 打点失败不影响上报 */ }
    const basePriceBefore = before && before.ok ? toInt(before.state.basePrice) : 0;

    const req = types.ReportShareRequest.create({
        share_type: SHARE_TYPE_MAPLE,
        scene: SHARE_SCENE_MAPLE,
    });
    const body = types.ReportShareRequest.encode(req).finish();
    let reply;
    try {
        const r = await sendMsgAsync('gamepb.sharepb.ShareService', 'ReportShare', body);
        reply = types.ReportShareReply.decode(r.body);
    } catch (e) {
        const prev = loadShareState();
        const prevAttempts = prev.day === dayKey() ? toInt(prev.attempts) : 0;
        saveShareState({ day: dayKey(), ok: false, attempts: prevAttempts + 1, at: Date.now(), basePriceBefore, basePriceAfter: basePriceBefore });
        return { ok: false, crit: 0, shareCount: 0, basePriceBefore, basePriceAfter: basePriceBefore, reason: `分享上报失败: ${String((e && e.message) || e).slice(0, 80)}` };
    }
    const results = (reply.result || []).map((x) => ({
        code: Number(x.code) || 0,
        reward: x.reward ? { f1: Number(x.reward.field1) || 0, f2: Number(x.reward.field2) || 0 } : null,
    }));
    // 本活动的 result code=28; reward#1 = 今日分享次数
    const mine = results.find((x) => x.code === SHARE_TYPE_MAPLE) || null;
    const shareCount = mine && mine.reward ? mine.reward.f1 : 0;

    // 分享后重读基础价: 暴击生效 → #130#5 上涨, 差值就是暴击量
    let basePriceAfter = basePriceBefore;
    try {
        const after = await getState();
        if (after && after.ok) basePriceAfter = toInt(after.state.basePrice) || 0;
    } catch { /* 忽略 */ }
    const crit = basePriceAfter > basePriceBefore ? basePriceAfter - basePriceBefore : 0;
    // 落盘今天的分享状态: 成功即当天不再发; 没拿到本活动码则计一次尝试, 最多 3 次
    const prev = loadShareState();
    const prevAttempts = prev.day === dayKey() ? toInt(prev.attempts) : 0;
    saveShareState({
        day: dayKey(), ok: !!mine, attempts: prevAttempts + 1, at: Date.now(),
        shareCount, crit, basePriceBefore, basePriceAfter,
    });

    log('活动', `以薯换福: 分享收购价上报 → 今日第${shareCount}次, 基础价 ${basePriceBefore}→${basePriceAfter}${crit > 0 ? ` (暴击+${crit})` : ''}`, {
        module: 'activity', event: '以薯换福', result: mine ? 'ok' : 'skip',
    });
    return { ok: !!mine, crit, shareCount, basePriceBefore, basePriceAfter, results };
}

/** 背包蜜薯(1032)/红薯种子(20307)数量 —— 游戏 UI「拥有蜜薯」同源; 读不到时 potato=-1 */
async function getBagCounts() {
    try {
        const wh = require('./warehouse');
        const bag = await wh.getBag();
        const items = wh.getBagItems(bag) || [];
        let potato = 0;
        let seed = 0;
        for (const it of items) {
            const id = toInt(it && it.id);
            const n = toInt(it && it.count) || 0;
            if (id === ITEM_POTATO) potato += n;
            else if (id === ITEM_SEED) seed += n;
        }
        return { potato, seed };
    } catch {
        return { potato: -1, seed: -1 };
    }
}

// ===== 操作 =====

/** 领种子(91): 幂等 — #130#1 {#1:1}=已领则跳过 */
async function claimSeeds() {
    const before = await getState();
    if (!before.ok) return { ok: false, reason: before.reason || '查状态失败' };
    if (before.state.seedClaimed) return { ok: true, skipped: true, reason: '今天已领过种子' };

    const r = await op(CMD_CLAIM_SEED, CMD_CLAIM_SEED + FIELD_OFFSET, Buffer.alloc(0));
    if (!r.ok) {
        // code=1034177 "今日种子已领取" — 领取幂等: #130#1 标记滞后时以此兜底(实测 2026-11-25)
        if (r.errorCode === 1034177 || /今日种子已领取/.test(r.reason || '')) {
            return { ok: true, skipped: true, reason: '今天已领过种子' };
        }
        return { ok: false, reason: `领种子失败 ${r.reason}` };
    }
    // 结果 #191 = {#1 {#1: 20307, #2: 28}}
    let seedCount = 0;
    const f = findField(resultFields(r), 191);
    if (f && f.w === 2) {
        const inner = findField(parseTop(f.v), 1);
        if (inner && inner.w === 2) {
            seedCount = toInt((findField(parseTop(inner.v), 2) || {}).v) || 0;
        }
    }
    log('活动', `以薯换福: 领到红薯种子 ×${seedCount}`, {
        module: 'activity', event: '以薯换福', result: 'ok',
    });
    return { ok: true, seedCount };
}

/**
 * 领取摊位提成(99, 2026-11-28 抓包 101021 定案):
 * 好友卖蜜薯到你的摊, 摊主抽 2% 提成, 挂在 #130#11(金额)/#130#13(笔数)。
 * 空请求 cmd99 一次性领走 → 回执 #199 {#1 提成金额, #3 笔数, #4 领取后福币余额}。
 * 先查状态, 无待领(#11=0)直接跳过不发请求。
 */
async function claimCommission() {
    const st = await getState();
    if (!st.ok) return { ok: false, reason: st.reason || '查状态失败' };
    const pending = toInt(st.state.commissionPending) || 0;
    const count = toInt(st.state.commissionCount) || 0;
    if (pending <= 0) return { ok: true, skipped: true, reason: '没有待领提成' };
    const r = await op(CMD_CLAIM_COMMISSION, CMD_CLAIM_COMMISSION + FIELD_OFFSET, Buffer.alloc(0));
    if (!r.ok) return { ok: false, reason: `领提成失败 ${r.reason}` };
    const f = findField(resultFields(r), 199);
    let amount = pending;
    let after = 0;
    let n = count;
    if (f && f.w === 2) {
        const s = parseTop(f.v);
        amount = toInt((findField(s, 1) || {}).v) || pending;
        n = toInt((findField(s, 3) || {}).v) || count;
        after = toInt((findField(s, 4) || {}).v) || 0;
    }
    log('活动', `以薯换福: 领到摊位提成 ${amount} 福气币(${n}笔, 余额${after})`, {
        module: 'activity', event: '以薯换福', result: 'ok',
    });
    return { ok: true, amount, count: n, coinAfter: after };
}

// ===== 出售记录 (2026-11-26: 卖了多少钱 / 单价多少 / 卖给谁) =====
// 持久化: data/maple-sell-records/<账号id>.json —— worker 一账号一进程(FARM_ACCOUNT_ID 区分),
// 只记**真卖出去**的批次(soldCount>0); 失败/空仓/跳过不落盘, 免得刷屏。
const SELL_RECORD_LIMIT = 500;
/** 一次卖薯最多补几刀(服务端单次上限未知, 回执 #1 是实卖数, 按差额续卖) */
const MAX_SELL_ROUNDS = 8;
let sellRecordsCache = null;

function sellRecordsFile() {
    const accountId = String(process.env.FARM_ACCOUNT_ID || 'default').replace(/[^\w-]/g, '_');
    return getDataFile(path.join('maple-sell-records', `${accountId}.json`));
}

function loadSellRecords() {
    if (sellRecordsCache) return sellRecordsCache;
    sellRecordsCache = [];
    try {
        const file = sellRecordsFile();
        if (fs.existsSync(file)) {
            const j = readJsonFile(file, () => ({ records: [] }));
            if (j && Array.isArray(j.records)) sellRecordsCache = j.records;
        }
    } catch {
        sellRecordsCache = [];
    }
    return sellRecordsCache;
}

function saveSellRecords() {
    try {
        writeJsonFileAtomic(sellRecordsFile(), {
            records: loadSellRecords().slice(-SELL_RECORD_LIMIT),
            updatedAt: Date.now(),
        });
    } catch (e) {
        log('活动', `以薯换福: 保存出售记录失败: ${e.message}`, { module: 'activity', event: '以薯换福', result: 'error' });
    }
}

/** gid → 昵称: 自己的号用登录昵称, 其余查固定目标表, 都没有就留 gid */
function nameOfGid(gid, myGid) {
    const g = toNum(gid);
    if (!g) return '未知';
    if (g === toNum(myGid)) return getUserState().name || '自己';
    const hit = SELL_TARGET_GIDS.find((t) => t.gid === g);
    return hit ? hit.name : `gid:${g}`;
}

/**
 * 追加一条出售记录。
 * @param {object} entry soldCount/unitPrice/income/targetGid/stallBasePrice/stallHolding/quotaLeft/coin/source
 * @returns {object} 落盘的记录
 */
function addSellRecord(entry = {}) {
    const myGid = toNum(getUserState().gid);
    const list = loadSellRecords();
    const rec = {
        at: Date.now(),
        soldCount: toInt(entry.soldCount) || 0,
        unitPrice: toInt(entry.unitPrice) || 0,
        income: toInt(entry.income) || 0,
        targetGid: toNum(entry.targetGid) || 0,
        targetName: '',
        selfStall: false,
        // 结算单价的真实来源: **卖家自己摊**的 摊位价 + 摊上存量(2026-12-08 五条记录, 含 4 条跨摊单)
        sellerBasePrice: entry.sellerBasePrice == null ? null : toInt(entry.sellerBasePrice),
        sellerStallHolding: entry.sellerStallHolding == null ? null : toInt(entry.sellerStallHolding),
        // 卖到的那家摊当时的构成 —— 只记录去向, 不参与计价
        stallBasePrice: entry.stallBasePrice == null ? null : toInt(entry.stallBasePrice),
        stallHolding: entry.stallHolding == null ? null : toInt(entry.stallHolding),
        priceBasis: 'ownStall',
        // 跨摊卖用到的 cmd93 布局: flat#3 官方现役 / nested / flat#4 / flat#5 / self
        shareLayout: entry.shareLayout || '',
        quotaLeft: toInt(entry.quotaLeft) || 0,
        coinAfter: toInt(entry.coin) || 0,
        source: entry.source === 'auto' ? 'auto' : 'manual',
    };
    rec.selfStall = !rec.targetGid || rec.targetGid === myGid;
    rec.targetName = entry.targetName || nameOfGid(rec.targetGid || myGid, myGid);
    list.push(rec);
    if (list.length > SELL_RECORD_LIMIT) list.splice(0, list.length - SELL_RECORD_LIMIT);
    saveSellRecords();
    return rec;
}

function dayKeyOf(ts) {
    const d = new Date(ts || Date.now());
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * 出售记录列表(最新在前) + 汇总
 * @param {{limit?:number, offset?:number}} [options]
 * @returns {object} {records, total, summary:{todayCount,todayIncome,todayBatches,count,income,targets}}
 */
function listSellRecords(options = {}) {
    const limit = Math.min(Math.max(toInt(options.limit) || 50, 1), SELL_RECORD_LIMIT);
    const offset = Math.max(toInt(options.offset) || 0, 0);
    const all = loadSellRecords()
        .map((r, i) => ({ r, i }))
        .sort((a, b) => ((b.r.at || 0) - (a.r.at || 0)) || (b.i - a.i))
        .map((x) => x.r);
    const today = dayKeyOf();
    const todayRows = all.filter((r) => dayKeyOf(r.at) === today);
    const sum = (rows, key) => rows.reduce((n, r) => n + (toInt(r[key]) || 0), 0);
    // 按摊位汇总(卖给谁的分布)
    const targets = {};
    for (const r of all) {
        const k = r.targetName || `gid:${r.targetGid}`;
        if (!targets[k]) targets[k] = { name: k, count: 0, income: 0 };
        targets[k].count += toInt(r.soldCount) || 0;
        targets[k].income += toInt(r.income) || 0;
    }
    return {
        records: all.slice(offset, offset + limit),
        total: all.length,
        summary: {
            todayCount: sum(todayRows, 'soldCount'),
            todayIncome: sum(todayRows, 'income'),
            todayBatches: todayRows.length,
            count: sum(all, 'soldCount'),
            income: sum(all, 'income'),
            targets: Object.values(targets).sort((a, b) => b.income - a.income),
        },
    };
}

function clearSellRecords() {
    sellRecordsCache = [];
    saveSellRecords();
    return { ok: true };
}

/**
 * 卖蜜薯(93): count<=0 卖全部; targetGid 缺省=卖自己摊位, 传好友 gid = 卖到好友摊位
 * (2026-11-25 实测: cmd92 传好友 gid 可查好友摊位, cmd93 同理待实测)
 * 卖价 = 摊位基础价 + 卖家当前持有量(服务端算), 整批同价(抓包 30×264=7920 实证)
 * 响应 #193: {#1 实卖数, #2 单价, #3 总收入, #4 剩余接收额度, #5 福币余额}
 *
 * ⚠ 2026-11-26 修: 可卖数量必须取**背包 1032 总数**, 不能用 `#130#6` ——
 *   #6 是**摊上存量**(实测四个号 33/66), 而背包有 986~1467 个, 旧代码每次只卖 33 个,
 *   账号1 1290 个卖完只剩 1257(=1290-33) 就是铁证。服务端若一次卖不完(回执 #1 < 请求数),
 *   本函数按剩余量继续补刀, 最多 MAX_SELL_ROUNDS 轮, 每轮单独记一条出售记录(单价会随存量涨)。
 *
 * @param {number} [count] 数量, <=0 卖全部
 * @param {number} [targetGid] 卖到哪个摊, 0=自己摊
 * @param {{source?:string, targetName?:string, stallBasePrice?:number, stallHolding?:number}} [ctx]
 *        source = auto/manual; 摊位快照由调用方(比价探测)带进来, 缺省用自己摊的 #130 值
 * @returns {Promise<object>} {ok, soldCount, unitPrice, income, quotaLeft, coin, targetGid, selfStall, records}
 */
async function sellPotato(count = 0, targetGid = 0, ctx = {}) {
    const myGid = toNum(getUserState().gid);
    if (!myGid) return { ok: false, reason: '未登录, 拿不到 gid' };
    const gid = targetGid ? toNum(targetGid) : myGid;
    if (!gid) return { ok: false, reason: '目标 gid 无效' };
    const cur = await getState();
    if (!cur.ok) return { ok: false, reason: cur.reason || '查状态失败' };
    // 背包蜜薯(1032) = 游戏 UI「拥有蜜薯」同源; 读不到背包时退回 #130#6(至少别不动)
    // ⭐ 2026-12-01 修: `> 0` 会把「读到了但为 0」也当读不到, 退回摊上存量(非 0)去卖
    //   → 1034178 蜜薯不足, 每 20min 刷一遍 error(02:02 清仓后线上实锤)。
    //   背包读到了(>=0)就以背包为准, 0 就是没有; 只有真读不到(-1)才退 #130#6。
    const bag = await getBagCounts();
    const available = bag.potato >= 0 ? bag.potato : cur.state.holding;
    if (available <= 0) return { ok: true, skipped: true, reason: '没有蜜薯可卖' };
    const want = toInt(count) > 0 ? Math.min(toInt(count), available) : available;

    const selfStall = gid === myGid;
    // 卖到别人摊: 必须带店主的分享卡片凭证(1034184「分享链接已失效」= 没带/凭证过期)。
    // 凭证优先用调用方给的, 否则读店主发布在 data/maple-share-cards/<gid>.json 的卡片。
    let shareDesc = ctx.shareDesc ? (Buffer.isBuffer(ctx.shareDesc) ? ctx.shareDesc : Buffer.from(String(ctx.shareDesc), 'hex')) : null;
    if (!selfStall && (!shareDesc || !shareDesc.length)) {
        const card = readShareCard(gid);
        if (card && card.descHex) shareDesc = Buffer.from(card.descHex, 'hex');
    }
    // 卖到别人摊且调用方没带摊位快照(手动卖): 补一次探测, 记录里才有基础价/存量和摊主昵称
    if (!selfStall && ctx.stallBasePrice == null) {
        try {
            const fs2 = await getFriendStall(gid, shareDesc);
            if (fs2.ok && fs2.stall && !fs2.redirected) {
                ctx.stallBasePrice = ctx.stallBasePrice != null ? ctx.stallBasePrice : fs2.stall.price;
                ctx.stallHolding = ctx.stallHolding != null ? ctx.stallHolding : fs2.stall.holding;
                if (!ctx.targetName && fs2.stall.ownerName) ctx.targetName = fs2.stall.ownerName;
            }
        } catch { /* 探测失败不影响卖 */ }
    }
    const targetName = ctx.targetName || nameOfGid(gid, myGid);
    const records = [];
    let remaining = want;
    let rounds = 0;
    let soldTotal = 0;
    let incomeTotal = 0;
    let unitPrice = 0;
    let quotaLeft = 0;
    let coin = 0;

    // ⭐ 2026-12-08 11:01 官方客户端抓包(「蜜薯卖好友」)实证 cmd93 跨摊卖布局:
    //   #193 = { #1 = 店主 gid(变长), #2 = 数量, #3 = 进摊凭证(50B = cmd98 #198#4#5) }
    //   原始帧: 08 b1aad5d504 | 10 1e | 1a 32 08dc8590c607...  → #1 gid 1253397809, #2 数量 30, #3 凭证
    //   回包 #193 = { #1 实卖数, #2 单价, #3 收入, #4 剩余额度, #5 福币 } → 30 / 315 / 9450 / 7970 / 65036
    //   ⭐ 定价来源: **卖家自己摊的(#192#1 价 + #192#2 摊上存量)**, 跟卖到谁家无关。
    //      5 条线上记录全对得上(跨摊单是关键反证):
    //        南桉 自己 196+99=295 → 卖给蔡徐坤(389) 结算 295
    //        哈哈 自己 117+198=315 → 卖给蔡徐坤(389) 结算 315
    //        蔡徐坤 自己 158+231=389 → 卖给哈哈(315) 结算 389  ← 目标更便宜也照自己的价给钱
    //        润出去 自己 131+165=296 → 卖给蔡徐坤(389) 结算 296
    //        哈哈 11:01 官方客户端自售 → 结算 315 = 自己摊 117+198
    //      ⚠ 自己摊的价必须取 #192 摊位快照, 别用 #130#5/#6:
    //        11:01 抓包里哈哈 #130=109/33 而摊位是 117/198, 服务端按摊位给钱(315)。
    //   布局兜底顺序: 平铺#3(官方现役) → 平铺#4/#5 → 嵌套#1(12-08 早先扫出来的写法, 服务端也收)
    //   ⚠ 蜜薯=0 时服务端先报 1034178「蜜薯不足」, 凭证校验在其后 → 没货时试不出布局, 别被这坑骗第二次。
    const payloadBuilders = [];
    const layoutLabels = [];
    if (!selfStall && shareDesc && shareDesc.length) {
        for (const fld of [3, 4, 5]) {
            payloadBuilders.push((cnt, useFld) => Buffer.concat([
                encodeVarintField(1, gid), encodeVarintField(2, cnt),
                encodeBytesField(useFld || fld, shareDesc),
            ]));
            layoutLabels.push(`flat#${fld}`);
        }
        // 兜底: 嵌套卡片消息 { #1 店主gid, #2 凭证 } 塞进 #1
        payloadBuilders.push((cnt) => Buffer.concat([
            encodeBytesField(1, Buffer.concat([encodeVarintField(1, gid), encodeBytesField(2, shareDesc)])),
            encodeVarintField(2, cnt),
        ]));
        layoutLabels.push('nested');
    }
    if (!payloadBuilders.length) {
        payloadBuilders.push((cnt) => Buffer.concat([encodeVarintField(1, gid), encodeVarintField(2, cnt)]));
        layoutLabels.push('self');
    }
    let layoutUsed = 'self';
    // 自己摊的计价构成: 服务端按 #192 摊位快照(价 + 摊上存量)给钱, 读不到才退 #130#5/#6
    const ownStallPrice = toInt(cur.stall && cur.stall.price) || 0;
    const ownBasePrice = ownStallPrice || (toInt(cur.state.basePrice) || 0);
    const ownHoldAmt = ownStallPrice ? (toInt(cur.stall && cur.stall.holding) || 0) : (toInt(cur.state.holding) || 0);

    while (remaining > 0 && rounds < MAX_SELL_ROUNDS) {
        rounds += 1;
        let r = null;
        for (let i = 0; i < payloadBuilders.length; i += 1) {
            r = await op(CMD_SELL, CMD_SELL + FIELD_OFFSET, payloadBuilders[i](remaining));
            if (r.ok || r.errorCode !== 1034184) {
                layoutUsed = layoutLabels[i] || (selfStall ? 'self' : `try#${i}`);
                break;
            }
        }
        if (!r.ok) {
            // 1034178 蜜薯不足: 背包数与摊上存量读了旧值/服务端库存对不上时可能撞上,
            // 不是持续性故障 —— 按「这批没得卖」收尾, 已卖掉的部分照常入账。
            // 1034184 分享链接已失效: 跨摊卖没带/带了过期凭证 → 让店主先发一次卡片
            if (r.errorCode === 1034184) {
                return {
                    ok: false, targetGid: gid, code: 1034184, shareLayout: layoutUsed,
                    reason: `跨摊卖被拒(1034184 分享链接已失效): 需要目标摊位账号先发布分享卡片${shareDesc ? '(当前卡片已过期: 嵌套卡片消息、平铺 #3/#4/#5 全试过了)' : '(还没有卡片)'} — 可在该账号面板点「分享我的摊位」`,
                };
            }
            if (r.errorCode === 1034178 || /蜜薯不足/.test(r.reason || '')) {
                if (soldTotal > 0) break;
                return { ok: true, skipped: true, reason: '蜜薯不足(1034178), 无库存可卖', targetGid: gid };
            }
            if (soldTotal > 0) break; // 已卖掉一部分, 剩下的下轮再说
            return { ok: false, reason: `卖蜜薯失败 ${r.reason}`, targetGid: gid };
        }
        const f = parseTop(Buffer.from(r.resultHex, 'hex'));
        const soldCount = toInt((findField(f, 1) || {}).v) || 0;
        unitPrice = toInt((findField(f, 2) || {}).v) || 0;
        const income = toInt((findField(f, 3) || {}).v) || 0;
        quotaLeft = toInt((findField(f, 4) || {}).v) || 0;
        coin = toInt((findField(f, 5) || {}).v) || 0;
        if (soldCount <= 0) break; // 服务端不给卖了(额度满/没货), 别死循环

        soldTotal += soldCount;
        incomeTotal += income;
        remaining -= soldCount;
        // 出售记录: 数量/单价/收入/卖给谁 + 当时的摊位价构成(基础价+存量)
        records.push(addSellRecord({
            soldCount,
            unitPrice,
            income,
            targetGid: gid,
            targetName,
            // 结算单价 = 回包 #193#2, 它恒等于**卖家自己摊**的(摊位价 + 摊上存量); 目标摊只影响薯往哪去
            sellerBasePrice: ownBasePrice,
            sellerStallHolding: ownHoldAmt,
            // 卖到的那家摊的构成(仅作去向记录, 不参与计价)
            stallBasePrice: ctx.stallBasePrice != null ? ctx.stallBasePrice : null,
            stallHolding: ctx.stallHolding != null ? ctx.stallHolding : null,
            priceBasis: 'ownStall',
            shareLayout: layoutUsed,
            quotaLeft,
            coin,
            source: ctx.source,
        }));
        log('活动', `以薯换福: 卖出蜜薯 ×${soldCount} @${unitPrice} = +${income} 福气币 (余额 ${coin}, 卖给=${targetName}${selfStall ? '(自己摊)' : ''}${remaining > 0 ? `, 还剩 ${remaining}` : ''})`, {
            module: 'activity', event: '以薯换福', result: 'ok', income,
        });
    }

    return {
        ok: true,
        soldCount: soldTotal,
        unitPrice,
        income: incomeTotal,
        quotaLeft,
        coin,
        targetGid: gid,
        targetName,
        selfStall,
        shareLayout: layoutUsed,   // 'flat#3'(官方现役) / 'flat#4'/'flat#5'/'nested'(兜底) / 'self'
        remaining,
        records,
        record: records[0] || null,
    };
}

/** 兑换(96): slot 来自 97 的 #1 slot (1..10); count 多数槽实测为 1 次 */
/** 兑换请求 payload: {#1 slot, #2 count} —— 服务端一次就认 count(2026-11-26 count=2 实测扣 2 份) */
function encodeExchangePayload(slot, count) {
    return Buffer.concat([
        encodeVarintField(1, toInt(slot)),
        encodeVarintField(2, Math.max(1, toInt(count) || 1)),
    ]);
}
async function exchange(slot, count = 1) {
    const payloadBytes = encodeExchangePayload(slot, count);
    const r = await op(CMD_EXCHANGE, CMD_EXCHANGE + FIELD_OFFSET, payloadBytes);
    if (!r.ok) return { ok: false, reason: `兑换失败 ${r.reason}` };
    const { spend, got, coin, boughtToday, boughtTotal } = parseExchangeResult(r.resultHex);
    // 静态商品表兜底: 回执里的 itemId 与表不一致(或表缺槽位)时动态修正
    if (got[0]) learnSlotGoods(slot, got[0].id, got[0].count);
    const gotText = got.map((g) => `${g.name}×${g.count}`).join('、') || '空';
    log('活动', `以薯换福: 兑换成功 -${spend} 福气币 → ${gotText} (余额 ${coin}${boughtTotal ? `, 已购 ${boughtTotal}${boughtToday ? `, 今日 ${boughtToday}` : ''}` : ''})`, {
        module: 'activity', event: '以薯换福', result: 'ok',
    });
    return { ok: true, spend, got, coin, boughtToday, boughtTotal };
}

/**
 * 卖蜜薯到指定账号的摊位(手动/跨号用): 自动读它的分享卡片过 1034184 校验。
 * @param {number} gid 目标摊位账号 gid (0=自己摊)
 * @param {number} [count] 0=全部
 */
async function sellToGid(gid, count = 0, ctx = {}) {
    const target = toNum(gid);
    if (!target) return { ok: false, reason: '目标 gid 无效' };
    const card = readShareCard(target);
    const r = await sellPotato(count, target, {
        ...ctx,
        source: ctx.source || 'manual',
        shareDesc: card && card.descHex ? Buffer.from(card.descHex, 'hex') : null,
        targetName: ctx.targetName || (card && card.name) || '',
    });
    return { ...r, cardUsed: !!(card && card.descHex), cardFresh: !!(card && card.fresh) };
}

// ===== 组合: 总览(页面) + 自动流程(interval) =====

/** 总览: 主状态 + 摊位 + 兑换列表 */
async function getOverview() {
    const st = await getState();
    if (!st.ok) return { ok: false, reason: st.reason || '查状态失败' };
    const list = await getExchangeList().catch(() => ({ ok: false, slots: [], coin: 0 }));
    const today = await getTodayInfo().catch(() => ({ ok: false }));
    const bag = await getBagCounts();

    // ⭐ 2026-11-26 线上校准(#130 三个字段全 0, 面板数据全错):
    //   持有蜜薯 = 背包 1032 总量(游戏 UI「拥有蜜薯」同源, 实测北栎 1290)
    //   今日基础价 = #192#1#1 摊位基础价(游戏 UI「今日蜜薯收购价 普通 167」)
    //   实卖单价 = cmd98#3(= 基础价 + 摊上存量, 实测 167+33=200)
    //   累计收益 = cmd98#5(实测 11976/15789/13666)
    const state = { ...st.state };
    const stallPrice = Number(st.stall && st.stall.price) || 0;
    const stallHolding = Number(st.stall && st.stall.holding) || 0;
    if (bag.potato >= 0) state.holding = bag.potato;
    state.bagSeedCount = bag.seed >= 0 ? bag.seed : null;
    state.stallHolding = today.ok && today.stallHolding ? today.stallHolding : stallHolding;
    if (stallPrice > 0) state.basePrice = stallPrice;
    state.sellPrice = (today.ok && today.todayPrice) || (state.basePrice + state.stallHolding) || 0;
    // 价格档位字样(普通/高价/超高价): 按实卖单价定档, 游戏内「今日蜜薯收购价 普通 167」同源
    const tier = priceTierOf(state.sellPrice);
    state.priceTier = tier.tierName;
    state.priceTierId = tier.tierId;
    if (today.ok && today.totalIncome) state.totalIncome = today.totalIncome;
    if (today.ok) {
        state.seedLeft = today.seedLeft;
        state.seedId = today.seedId;
    }
    return {
        ok: true,
        state,
        stall: st.stall,
        exchangeSlots: list.slots || [],
        coin: (list.coin || 0) || (st.state.coin || 0),
        // 本账号出售记录汇总(今日/累计), 来自 data/maple-sell-records/<id>.json
        sellSummary: listSellRecords({ limit: 1 }).summary,
        // 每日分享状态(落盘): {day, ok, attempts, shareCount, basePriceBefore/After}
        shareState: { ...loadShareState(), todayDone: hasSharedToday() },
        // 跨号卖薯: 已发布的摊位卡片(data/maple-share-cards) + 我的 gid
        shareCards: listShareCards(),
        myGid: toNum(getUserState().gid),
    };
}

/**
 * 自动流程(worker interval 调用):
 *   1. 领种子(幂等) — 领到后本轮直接结束, 种地交给下一轮 farm/手动
 *   2. 全卖蜜薯
 *   3. (可选)按 exchangeRules [{slot, count}] 兑换
 * 返回 { ok, claimed, soldCount, income, exchanged }
 */
async function runAuto(cfg = {}, breaker = null) {
    const out = { claimed: 0, planted: 0, soldCount: 0, income: 0, exchanged: [], shareCrit: 0, commission: 0, commissionCount: 0 };
    try {
        if (cfg.claimSeed !== false) {
            const r = await claimSeeds();
            if (!r.ok) {
                if (breaker) breaker.failure();
                return { ok: false, reason: r.reason };
            }
            if (!r.skipped) {
                out.claimed = r.seedCount || 0;
            }
        }
        // 领摊位提成(2026-11-28): 好友卖薯到你摊抽的 2%, 攒在 #130#11; 领种子之后顺带领走
        if (cfg.claimCommission !== false) {
            try {
                const r = await claimCommission();
                if (r.ok && !r.skipped) {
                    out.commission = r.amount || 0;
                    out.commissionCount = r.count || 0;
                }
            } catch { /* 提成失败不挡卖 */ }
        }
        // 种红薯: 每轮都尝试(内部幂等: 背包没 20307 或没空地直接 skip),
        // 存货+空地释放后下一轮自动补种
        if (cfg.plant !== false) {
            const r = await plantMapleSeeds();
            if (r.ok && !r.skipped) out.planted = r.planted || 0;
        }
        // 分享暴击(2026-11-26): 每日首次上报即涨价, 幂等; 放在卖之前, 当轮就吃到暴击价
        if (cfg.share !== false) {
            try {
                const r = await reportShareCrit();
                if (r.ok) out.shareCrit = r.crit || 0;
            } catch { /* 分享失败不挡卖 */ }
        }
        // 发布自己的摊位卡片(2026-12-06): 别的号卖到我这需要它(1034184 凭证)。1 次请求。
        if (cfg.publishCard !== false) {
            try {
                const c = await publishShareCard();
                if (c.ok) out.shareCard = { gid: c.gid, descLen: c.descLen };
            } catch { /* 发卡片失败不挡卖 */ }
        }
        if (cfg.sell !== false) {
            // 找最高价的卖(2026-11-25): 探测自己几个号的摊位, 谁价高卖谁;
            // 没有比价结果(全离线/额度0)兜底卖自己摊。
            // ⭐ 2026-11-27 价格档位门槛(用户要求): 字样只有 普通/高价/超高价 3 种。
            //   cfg.sellMinTier = 普通时不卖, 高价时卖高价, 超高价时只卖超高价(刷到最高的卖);
            //   档位按**目标摊实卖价**(基础+存量)定, 不按自己摊 —— 卖到谁就按谁的价算。
            //   所有候选都不到门槛 → 本轮不卖(蜜薯留着, 下轮再刷), 不兜底卖自己摊。
            const minTierId = toInt(cfg.sellMinTier) || 0;
            let targetGid = 0;
            let targetNote = '';
            let targetTier = null;
            const sellCtx = { source: 'auto' };
            // ⭐ 2026-12-06 用户指定「其他号都卖给账号6」: cfg.sellTargetGid 直接锁定目标摊,
            //   不再比价、不受档位门槛限制(指定目标就是要卖给它), 用它的分享卡片过 1034184 校验。
            const fixedGid = toInt(cfg.sellTargetGid) || 0;
            const myGidNow = toNum(getUserState().gid);
            if (fixedGid && fixedGid !== myGidNow) {
                try {
                    const card = readShareCard(fixedGid);
                    const fs2 = await getFriendStall(fixedGid, card ? Buffer.from(card.descHex, 'hex') : null);
                    if (fs2.ok && !fs2.redirected) {
                        const eff = (fs2.stall.price || 0) + (fs2.stall.holding || 0);
                        targetGid = fixedGid;
                        targetTier = priceTierOf(eff);
                        targetNote = `→${fs2.stall.ownerName || fs2.name || fixedGid}(现价${eff}=${fs2.stall.price}基础+${fs2.stall.holding}存量,${targetTier.tierName},指定目标)`;
                        sellCtx.targetName = fs2.stall.ownerName || nameOfGid(fixedGid, myGidNow);
                        sellCtx.stallBasePrice = fs2.stall.price || 0;
                        sellCtx.stallHolding = fs2.stall.holding || 0;
                        if (card && card.descHex) sellCtx.shareDesc = Buffer.from(card.descHex, 'hex');
                    } else {
                        out.sellTargetNote = `指定目标 ${fixedGid} 不可达: ${fs2.reason || '探测失败'}`;
                    }
                } catch { /* 探测失败则走下面的比价/自摊兜底 */ }
            }
            // ⭐ 2026-12-08 用户指出: 自己摊价更高时不该卖别人家(账号6 自己 389, 却跑去卖 315 的哈哈)。
            //   自己摊也进比价 —— 自己最高就卖自己(App 允许, 不需要分享凭证, 也不会把 2% 提成送人)。
            //   ⚠ 自己摊的价必须取 #192 摊位快照(price+holding), 别用 #130#5/#6:
            //     11:01 抓包里哈哈 #130=109/33 而摊位是 117/198, 服务端按摊位给钱(315)。
            //   📌 计价规则(5 条线上记录定版): **单价恒等于卖家自己摊的价, 卖到谁家都一样**。
            //     所以"卖给最高价的号"不多赚一分钱, 它的真实作用是把薯堆进那个摊,
            //     推高那个摊的摊上存量 → 推高那个号自己以后卖薯的单价(账号6 从 108 涨到 389 就是这么来的)。
            //     集中喂一个号(账号6)是刻意的: 让它的价越堆越高。
            let ownEff = 0;
            let ownBase = 0;
            let ownHold = 0;
            let ownState = null;
            if (!targetGid) {
                try {
                    const st = await getState();
                    if (st.ok && st.state) {
                        ownState = st.state;
                        const sBase = toInt(st.stall && st.stall.price) || 0;
                        const sHold = toInt(st.stall && st.stall.holding) || 0;
                        ownBase = sBase > 0 ? sBase : (toInt(st.state.basePrice) || 0);
                        ownHold = sBase > 0 ? sHold : (toInt(st.state.holding) || 0);
                        ownEff = ownBase + ownHold;
                    }
                } catch { /* 读不到自己摊就算了, 不影响卖别人家 */ }
            }
            try {
                const p = targetGid ? { best: null, rows: [], fixed: true } : await probeSellTargets();
                if (!targetGid && ownEff > 0 && ownEff >= ((p.best && p.best.effPrice) || 0)) {
                    // 自己摊就是最高价: 卖自己, 不折腾凭证
                    targetGid = myGidNow;
                    targetTier = priceTierOf(ownEff);
                    targetNote = `→自己摊(现价${ownEff}=${ownBase}基础+${ownHold}存量,${targetTier.tierName},自己家最高价)`;
                    sellCtx.targetName = nameOfGid(myGidNow, myGidNow);
                    sellCtx.stallBasePrice = ownBase;
                    sellCtx.stallHolding = ownHold;
                } else if (p.best) {
                    // 候选列表也带上档位, 页面/日志用
                    for (const row of p.rows) row.priceTier = priceTierOf(row.effPrice).tierName;
                    const bestTier = priceTierOf(p.best.effPrice);
                    // ⭐ 2026-12-08 用户要求改语义: 自动卖 = 卖到「自己所有号里出价最高的那个摊」,
                    //   不再是"不到门槛就不卖"。理由: 服务端 24:00 会按基础价强制清仓,
                    //   留着不卖纯亏 —— 有高价就卖高价, 只有普通就卖最高的普通。
                    //   cfg.sellMinTier 退化成"期望档位", 只在降档时打一条日志, 不再拦截。
                    if (minTierId > 0 && bestTier.tierId < minTierId) {
                        out.sellTierNote = `降档卖: 期望${minTierId === 3 ? '超高价' : minTierId === 2 ? '高价' : `tier${minTierId}`}, 全号最高只有 ${p.best.effPrice}(${bestTier.tierName})`;
                    }
                    targetGid = p.best.gid;
                    // 到手单价是自己摊的 ownEff, 档位按它标(目标摊的价只影响薯往哪去)
                    targetTier = ownEff > 0 ? priceTierOf(ownEff) : bestTier;
                    targetNote = `→${p.best.name}(现价${p.best.effPrice}=${p.best.basePrice}基础+${p.best.holding}存量,${bestTier.tierName})`;
                    sellCtx.targetName = p.best.name;
                    sellCtx.stallBasePrice = p.best.basePrice;
                    sellCtx.stallHolding = p.best.holding;
                } else if (!targetGid) {
                    // ⭐ 2026-12-01: 好友摊探测全挂(best=null)。11-27 深夜官方给 cmd92/93 加了
                    //   「凭店主分享卡片」校验(code=1034184 分享链接已失效)，bot 之间 20 条跨号
                    //   探测全被拦 —— 旧日志语义「没有可卖的候选(全离线/额度0)」已不再成立，
                    //   实际是**凭证断链**。此时若继续 hold 着不卖，蜜薯会在 24:00 被系统按
                    //   基础价 80 金强制清仓，比按自己摊当日价卖亏得多。
                    //   → 兜底改回卖自己摊(官方规则: 卖自己铺子不限量)，档位门槛只对
                    //     「真实探测到的候选价」生效。日志写明兜底原因，恢复可探测后自动回到比价。
                    out.sellSkipped = undefined;
                    out.sellTarget = '好友摊不可达(1034184 分享凭证校验), 兜底卖自己摊';
                    log('活动', `以薯换福: 好友摊探测全被拒(分享凭证校验), 本轮兜底卖自己摊`, {
                        module: 'activity', event: '以薯换福', result: 'ok', trigger: 'interval',
                    });
                }
            } catch { /* 探测失败不挡卖, 走自己摊 */ }
            const r = await sellPotato(0, targetGid, sellCtx);
            if (!r.ok) {
                if (breaker) breaker.failure();
                // 诊断字段照带(兜底标记/探测结论), 别在失败分支丢掉
                return { ok: false, reason: r.reason, ...out, sellTarget: out.sellTarget || targetNote || `自己摊(${r.targetName || ''})` };
            }
            if (!r.skipped) {
                out.soldCount = r.soldCount || 0;
                out.income = r.income || 0;
                out.sellTarget = targetNote || `自己摊(${r.targetName || ''})`;
                out.unitPrice = r.unitPrice || 0;
                if (targetTier) out.sellTier = targetTier.tierName;
            } else {
                // 没蜜薯可卖/额度满 也要回显"这轮瞄的是谁", 否则面板看不出指定目标有没有生效
                out.sellTarget = targetNote || `自己摊(${r.targetName || ''})`;
                out.sellSkippedReason = r.reason || '跳过';
                if (targetTier) out.sellTier = targetTier.tierName;
            }
        }
        if (cfg.autoExchange && Array.isArray(cfg.exchangeRules) && cfg.exchangeRules.length > 0) {
            const list = await getExchangeList();
            if (list.ok) {
                for (const rule of cfg.exchangeRules) {
                    const slot = toInt(rule && rule.slot);
                    let remaining = toInt(rule && rule.count) || 1;
                    if (!slot || remaining <= 0) continue;
                    const s = list.slots.find((x) => x.slot === slot);
                    if (!s) continue;
                    // 剩余可兑按**活动累计已购**(#6)算, 不是今日已购(#5)
                    const room = s.limit > 0 ? Math.max(0, s.limit - (toInt(s.sold) || 0)) : 99;
                    if (room <= 0) continue;
                    if (remaining > room) remaining = room;
                    while (remaining > 0) {
                        const r = await exchange(slot, 1);
                        if (!r.ok) {
                            out.exchanged.push({ slot, error: r.reason });
                            break;
                        }
                        out.exchanged.push({ slot, spend: r.spend, got: r.got });
                        remaining -= 1;
                    }
                }
            }
        }
        return { ok: true, ...out };
    } catch (e) {
        if (breaker) breaker.failure();
        return { ok: false, reason: e.message };
    }
}

// ===== 好友摊位探测(2026-11-25 加: 多账号互卖分析) =====

/**
 * 自动卖目标 = 自己登录的几个号(2026-11-25 定案基础价):
 *   哈哈200 / 润出去142 / 南桕110 / 北栕99 / 你玩得像蔡徐坤一样88
 * QQ/微信好友列表不互通, 但 cmd92/93 传任意 gid 都通(跨平台实测), 不需要好友关系。
 */
const SELL_TARGET_GIDS = [
    { gid: 1253397809, name: '哈哈' },
    { gid: 1097422979, name: '润出去' },
    { gid: 1244632861, name: '南桕' },
    { gid: 1229231763, name: '北栕' },
    { gid: 1226530474, name: '你玩得像蔡徐坤一样' },
];

/**
 * 探测固定目标摊位(SELL_TARGET_GIDS, 排除自己) → 最高价可卖目标。
 * 实卖单价 = 摊主基础价 + 摊上当前总量(effPrice), 2026-11-25 定案; 只比基础价会选错目标
 * (例: 北栕 99+165=264 > 哈哈 200)。
 * best null = 别的摊都不可卖(离线/额度0/重定向), 兜底卖自己摊。
 */
let probeSellTargetsImpl = null; // 测试可注入(2026-12-01 兜底卖自己摊回归)
async function probeSellTargets() {
    if (probeSellTargetsImpl) return probeSellTargetsImpl();
    return probeSellTargetsReal();
}

async function probeSellTargetsReal() {
    const myGid = toNum(getUserState().gid);
    const rows = [];
    for (const t of SELL_TARGET_GIDS) {
        if (t.gid === myGid) continue; // 自己摊在 runAuto 里单独算(#192 快照), 这里只探别人家
        // 2026-12-06: 带店主的分享卡片凭证(1034184 校验); 没卡片的目标照探(会回 1034184)
        const card = readShareCard(t.gid);
        const r = await getFriendStall(t.gid, card ? Buffer.from(card.descHex, 'hex') : null);
        const base = r.ok ? ((r.stall && r.stall.price) || 0) : 0;
        const hold = r.ok ? ((r.stall && r.stall.holding) || 0) : 0;
        rows.push({
            gid: t.gid,
            name: t.name,
            ok: r.ok,
            basePrice: base,
            holding: hold,
            effPrice: base + hold,
            quotaLeft: r.ok ? ((r.stall && r.stall.quotaLeft) || 0) : 0,
            redirected: !!r.redirected,
            hasCard: !!card,
            cardFresh: !!(card && card.fresh),
            reason: r.ok ? '' : (r.reason || ''),
        });
    }
    const sellable = rows.filter((x) => x.ok && !x.redirected && x.quotaLeft > 0);
    sellable.sort((a, b) => b.effPrice - a.effPrice);
    return { ok: true, rows, best: sellable[0] || null };
}

/**
 * cmd92 传好友 gid 探测好友摊位。
 * 假设: 请求 {#1: 好友gid} → #192 回好友的摊位(价格/持有/额度/owner回显)。
 * 失败可能性: 服务端强制按登录者处理(owner==自己) 或 errorCode 非零 → 按"不能查"处理。
 */
async function getFriendStall(friendGid, shareDesc = null) {
    const fg = toNum(friendGid);
    if (!fg) return { ok: false, reason: '好友 gid 无效' };
    let desc = shareDesc;
    if (!desc) {
        const card = readShareCard(fg);
        if (card && card.descHex) desc = Buffer.from(card.descHex, 'hex');
    }
    const r = await getState(fg, desc);
    if (!r.ok) return { ok: false, gid: fg, reason: r.reason, code: r.errorCode || 0 };
    // #130 是请求 gid 对应的玩家状态(含摊位); owner 回显用于判断服务端是否照查
    return {
        ok: true,
        gid: fg,
        queryGid: r.gid,
        stallOwnerGid: r.stallOwnerGid,
        redirected: r.stallOwnerGid > 0 && r.stallOwnerGid !== fg, // true = 服务端无视了好友gid
        state: r.state,
        stall: r.stall,
    };
}

/**
 * 批量探测好友摊位价 → {best, rows}。
 * rows: [{gid, name, ok, basePrice, holding, effPrice, quotaLeft, redirected, reason}]
 * best: 实卖价(基础+摊上总量)最高的可卖目标(不重定向 + 额度>0), null = 没人能卖。
 */
async function probeFriendStalls(friends, { maxProbe = 50 } = {}) {
    const list = (Array.isArray(friends) ? friends : [])
        .map((f) => ({ gid: toNum(f && f.gid), name: String((f && f.name) || (f && f.nick) || '') }))
        .filter((f) => f.gid > 0)
        .slice(0, maxProbe);
    const rows = [];
    for (const f of list) {
        const r = await getFriendStall(f.gid);
        const base = r.ok ? (r.stall.price || 0) : 0;
        const hold = r.ok ? (r.stall.holding || 0) : 0;
        rows.push({
            gid: f.gid,
            name: f.name,
            ok: r.ok,
            basePrice: base,
            holding: hold,
            effPrice: base + hold,
            quotaLeft: r.ok ? (r.stall.quotaLeft || 0) : 0,
            redirected: !!r.redirected,
            reason: r.ok ? '' : (r.reason || ''),
        });
    }
    const sellable = rows.filter((x) => x.ok && !x.redirected && x.quotaLeft > 0);
    sellable.sort((a, b) => b.effPrice - a.effPrice);
    return { rows, best: sellable[0] || null };
}

// ===== 红薯种植(2026-11-25 加: 20307 不进通用种植优先级, 活动流程自己种) =====

/**
 * 把背包里的红薯种子(20307)种到空地。
 * 复用 farm 的 plantSeeds/analyzeLands; 只种 status=empty 的地, 不动牧草/其它策略的排程。
 * 空地不够时剩余种子留给下一轮(地块释放后再种)。
 */
async function plantMapleSeeds() {
    const farm = require('./farm');
    const { getBagSeeds } = require('./warehouse');
    let seeds;
    try {
        seeds = await getBagSeeds();
    } catch (e) {
        return { ok: false, reason: `读背包种子失败: ${e.message}` };
    }
    const potatoSeed = (seeds || []).find((s) => Number(s.seedId) === ITEM_SEED);
    const have = potatoSeed ? toInt(potatoSeed.count) : 0;
    if (have <= 0) return { ok: true, skipped: true, reason: '背包没有红薯种子' };

    const landsReply = await farm.getAllLands();
    const status = farm.analyzeLands ? farm.analyzeLands(landsReply.lands || []) : null;
    const emptyIds = status && Array.isArray(status.empty) ? status.empty : [];
    if (emptyIds.length === 0) return { ok: true, skipped: true, reason: `没有空地(种子 ${have} 个待种)` };

    const plantCount = Math.min(have, emptyIds.length);
    const r = await farm.plantSeeds(ITEM_SEED, emptyIds.slice(0, plantCount));
    if (r.planted > 0) {
        log('活动', `以薯换福: 种下红薯种子 ×${r.planted} (背包余 ${have - r.planted})`, {
            module: 'activity', event: '以薯换福', result: 'ok',
        });
    }
    return {
        ok: true,
        planted: r.planted || 0,
        remaining: Math.max(0, have - (r.planted || 0)),
        hadRealError: !!r.hadRealError,
    };
}

/**
 * 探测任意活动组的 Operate(cmd+100), 只读用途: 找回兑换商品 itemId 等静态配置外的东西。
 * 返回 [{cmd, errorCode, len, fieldsDump}]; 失败的 cmd 带原因。
 */
async function probeShopGroup(group, cmds = [1, 2, 3, 96, 97, 98], payload = null) {
    const { operateRaw, parseTop: pt } = require('./mengchong');
    // 可选 payload: {slot, count} → {#1 slot, #2 count}(兑换类 cmd 的请求结构)
    let payloadBytes = Buffer.alloc(0);
    if (payload && toNum(payload.slot) > 0) {
        payloadBytes = Buffer.concat([
            encodeVarintField(1, toNum(payload.slot)),
            encodeVarintField(2, Math.max(1, toNum(payload.count) || 1)),
        ]);
    }
    const out = [];
    for (const cmd of cmds) {
        try {
            const r = await enqueueActivityRequest(() => operateRaw(toNum(group), cmd, cmd + FIELD_OFFSET, payloadBytes));
            const hex = r.resultHex || '';
            let dump = '';
            try {
                const top = pt(Buffer.from(hex, 'hex'));
                dump = JSON.stringify(top.slice(0, 30).map((x) => ({
                    f: x.f,
                    w: x.w,
                    v: x.w === 0 ? toInt(x.v) : (x.v.length <= 64 ? x.v.toString('utf8').slice(0, 64) : `<${x.v.length}B>`),
                })));
            } catch { dump = ''; }
            out.push({ cmd, errorCode: toInt(r.errorCode), len: hex.length / 2, dump, activityHex: r.activity ? r.activity.toString('hex') : '' });
        } catch (e) {
            out.push({ cmd, error: String(e.message).slice(0, 80) });
        }
    }
    return { ok: true, group, results: out };
}

module.exports = {
    ACTIVITY_GROUP,
    FIELD_OFFSET,
    CMD_CLAIM_SEED,
    CMD_GET_STATE,
    CMD_SELL,
    CMD_EXCHANGE,
    CMD_EXCHANGE_LIST,
    CMD_TODAY_INFO,
    CMD_CLAIM_COMMISSION,
    ITEM_SEED,
    ITEM_FRUIT,
    ITEM_POTATO,
    ITEM_COIN,
    LOCAL_ITEM_NAMES,
    itemName,
    getState,
    getFriendStall,
    probeFriendStalls,
    probeSellTargets,
    plantMapleSeeds,
    getExchangeList,
    getTodayInfo,
    reportShareCrit,
    SHARE_TYPE_MAPLE,
    SHARE_SCENE_MAPLE,
    claimSeeds,
    claimCommission,
    sellPotato,
    sellToGid,
    getOwnShareCard,
    publishShareCard,
    readShareCard,
    listShareCards,
    exchange,
    getOverview,
    runAuto,
    probeShopGroup,
    listSellRecords,
    clearSellRecords,
    hasSharedToday,
    loadShareState,
    __testing: {
        parseMainState, parseStall, parseExchangeList, parseExchangeResult, op,
        addSellRecord, loadSellRecords, sellRecordsFile, nameOfGid,
        // 分享状态(每日自动一次)落盘 → 便于测试重启/跨天/尝试上限
        dayKey, shareStateFile, loadShareState, saveShareState, resetShareStateCache,
        encodeExchangePayload,
        // 价格档位(2026-11-27): 普通/高价/超高价
        priceTierOf,
        // 探测注入(2026-12-01 兜底卖自己摊回归)
        setProbeSellTargetsImpl(fn) { probeSellTargetsImpl = fn; },
    },
};
