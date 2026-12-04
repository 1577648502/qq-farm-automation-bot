/**
 * 稀有商店(刷新商店, shop_type=8) —— 自动买 + 看广告刷新
 *
 * ════════ 协议实证 (2026-12-04 抓包 `20261204-210625_新活动`) ════════
 * 查询 gamepb.shoppb.ShopService.RefreshShopInfo
 *   上行: `08 08`                        (只有 shop_type=8, 两个字节)
 *   下行: `08 01` round=1
 *         `12 11 08 01 10 ae a4 01 18 04 20 e9 07 28 c0 b8 02 38 04`
 *              → 格1 {item 21038 香彩雀种子, 数量 4, 金币(1001), 总价 40000, 数量 4}
 *         `1a 04 08 01 18 01`           刷新方式1(广告): 上限 1 次
 *         `1a 0b 08 02 18 01 22 05 08 ec 07 10 1e`
 *                                       刷新方式2(钻石): 上限 1 次, 消耗 1004×30
 *         `22 06 20 80 8d d6 d8 06`     下次重置 = 1796572800 = 2026-12-07(周一) 00:00 CST
 *         `28 01` / `30 92 4e`          ad_ready=1, ad_unit_id=10002
 * 购买 gamepb.shoppb.ShopService.RefreshShopBuy
 *   上行: `08 08 10 <轮> 18 <槽> 20 <数量>` (例 `08 08 10 01 18 01 20 04`), **不带价格**
 *   下行: 1=更新后的本格(售罄则 remain 消失) 2=到手物品 3=本次花费{1001,160000}
 * 刷新: IaaService.RequestAd{10002} → 等 → ReportAd{token,0} → 服务端推
 *   RefreshShopRefreshedNotify{#1:8, #2:2(新轮次), #3:新一轮 4 格}
 *
 * ════════ 广告刷新: 能不能跳过? (2026-12-04 线上实测, 结论: 跳不过)
 *   ① RequestAd 本身**不扣**次数: 回包解析失败那次(4 个账号)之后查 Info, reset.used_refresh
 *      仍是 0, 重新 RequestAd 也照常受理。
 *   ② ReportAd 上报被"接受"(result=1) **也不代表刷新成功**: 实测等 2s(回 1044006)、
 *      等 8s(回 result=1) 都在**没看广告**的情况下被受理了, 但商店**没换货**,
 *      而 reset.used_refresh 已经变成 1 —— 次数白扣。官方客户端是等 34.5s(看完 30s 视频)
 *      才收到 RefreshShopRefreshedNotify(round→2 + 新一轮 4 格)。
 *   ③ 结论: 服务端认的是广告平台侧回调/真实播放, 只靠时间糊不过去。现在的策略是
 *      **等满 34s 再报**(等于机器人自己"看"完), 报完立刻重查 —— 只有轮次真的变了
 *      才把等待时长记下来复用(adWaitMs), 没变就记 adNoRefreshAt 并且本周不再试。
 *   ④ 真想要第二轮还有一条官方路子: 30 钻石刷新(option kind=2)。默认不买钻石, 不做。
 *
 * ════════ 商品/花费 (抓包两轮) ════════
 *   第1轮: 香彩雀×4 160000 / 山丹丹×4 160000 / 月见草×8 160000 / 卡特兰×8 160000 金币
 *   第2轮: 菖蒲×6 240000 / 茱萸×5 200000 / 铃兰×12 240000 / 琉璃宝荷×1 12 钻石(默认不买)
 *   → 每周一 00:00 重置; 每周 = 首轮 + 广告刷新 1 次(+ 30 钻石刷新 1 次, 钻石不买, 不做)
 */
const path = require('node:path');
const { sendMsgAsync } = require('../utils/network');
const { toNum, log, sleep } = require('../utils/utils');
const { types } = require('../utils/proto');
const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');

const SHOP_SERVICE = 'gamepb.shoppb.ShopService';
const SHOP_TYPE_RARE = 8;              // 「稀有」页签(2026-12 更新新增)
const CURRENCY_GOLD = 1001;
const CURRENCY_DIAMOND = 1004;
const EC_TOO_FREQUENT = 1048006;       // 操作过于频繁(限流)
const EC_AD_NOT_FINISHED = 1044006;    // 广告未观看完成(等得不够久)
const EC_SLOT_GONE = 1004017;          // 该格已售出或不存在(本格已被买掉/轮次已变)

/** 一周最多买几单(3 轮 × 4 格 = 12, 买满也就这个数) */
const MAX_BUY_PER_RUN = 12;
/** 一周最多尝试几次 RequestAd(防回包/网络出问题时每 30 分钟重发; 实测 RequestAd 本身不扣次数) */
const MAX_AD_REQUEST_PER_WEEK = 3;
/** 同一格连续买失败几次就放弃(防每 30 分钟白刷失败请求) */
const MAX_SLOT_FAILURES = 3;
/** 买两格之间的间隔(抓包 2~5 秒; 用 env 覆盖成 0 跑测试) */
const GAP_ENV = process.env.FARM_REFRESH_SHOP_GAP_MS;
const BUY_GAP_MIN_MS = GAP_ENV !== undefined ? Math.max(0, Number(GAP_ENV) || 0) : 1200;
const BUY_GAP_MAX_MS = GAP_ENV !== undefined ? BUY_GAP_MIN_MS : 2600;
/**
 * 上报前等多久(秒)。默认只有一档 34s = 官方客户端实测 (33.4~34.5s)。
 *
 * 2026-12-04 线上实测(重要): 阶梯 2s/8s **都不报错, 直接回 result=1**(看起来"过"了),
 *   但商店根本没换货, 而 reset.used_refresh 已经变 1 —— 等于次数白扣。
 *   → 短等待不是"跳过广告", 只是"提前把次数烧掉"。所以默认改成等满官方时长,
 *     并只在轮次真的变了之后才记住这个时长复用。
 *   要再试别的档位: FARM_REFRESH_SHOP_AD_LADDER=20,34 (逗号分隔, 单位秒, 升序重报)
 */
const LADDER_ENV = process.env.FARM_REFRESH_SHOP_AD_LADDER;
const AD_WAIT_LADDER = String(LADDER_ENV || '34')
    .split(',')
    .map((x) => Math.max(0, Number(x) || 0) * 1000)
    // 允许 0: 测试里用 0 做"立刻上报"那一档; 线上默认 34
    .filter((x, i, arr) => x >= 0 && arr.indexOf(x) === i)
    .sort((a, b) => a - b);
/** 金币不够时多久后再试(防止每 30 分钟刷一次失败请求) */
const GOLD_SHORT_RETRY_MS = 2 * 60 * 60 * 1000;
/** 刷新成功后等服务端推新一轮, 再查一次 */
const AFTER_REFRESH_WAIT_MS = 900;

function currentAccountId() {
    return String(process.env.FARM_ACCOUNT_ID || '').trim() || 'default';
}

function stateFile(accountId) {
    return getDataFile(path.join('refresh-shop', `${accountId}.json`));
}

function emptyState() {
    return {
        version: 1,
        weekKey: '',          // 用 next_reset_time 的 CST 日期做周键
        nextResetAt: 0,       // 服务端给的下次重置时间(秒)
        rounds: {},           // { "1": {bought:[1,2], at} }
        adRefreshUsed: false, // 本周广告刷新次数已用(ReportAd 被接受就算; 12-04 实测: 接受即 used_refresh=1)
        adWaitMs: 0,          // **真的换货了**的那次等待时长(下次直接用)
        adReportedAt: 0,
        adRequestCount: 0,    // 本周 RequestAd 次数(防回包坏掉时每 30 分钟重发)
        adNoRefreshAt: 0,     // 上报被接受但商店没换货的时间(说明服务端要真广告)
        weekDone: false,      // 本周该做的都做完了 → 之后零请求
        goldShortAt: 0,
        lastRunAt: 0,
        lastInfo: null,       // 最近一次查询到的商品快照(面板展示用)
    };
}

function readState(accountId) {
    const raw = readJsonFile(stateFile(accountId), () => ({}));
    const st = Object.assign(emptyState(), raw || {});
    st.rounds = (raw && raw.rounds && typeof raw.rounds === 'object') ? raw.rounds : {};
    return st;
}

function writeState(accountId, state) {
    try {
        writeJsonFileAtomic(stateFile(accountId), state);
    } catch (e) {
        log('系统', `稀有商店状态落盘失败: ${e.message}`, { module: 'system', event: '稀有商店', result: 'warn' });
    }
}

/** next_reset_time(秒) → 周键 'YYYY-MM-DD'(CST), 认不出来就空串 */
function weekKeyOf(nextResetSec) {
    const sec = Number(nextResetSec) || 0;
    if (!sec) return '';
    const d = new Date((sec + 8 * 3600) * 1000);   // 服务器按 CST 重置
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function getRefreshShopConfig() {
    try {
        const store = require('../models/store');
        if (typeof store.getRefreshShopConfig === 'function') return store.getRefreshShopConfig();
    } catch { /* 落到默认值 */ }
    return { enabled: true, buyWithDiamond: false, adRefresh: true, maxGoldPerSlot: 0, maxRounds: 2 };
}

/** 金币余额: network 层从 ItemNotify/BasicNotify/登录回包累出来的, 不额外发请求 */
function currentGold() {
    try {
        const { getUserState } = require('../utils/network');
        return Math.max(0, toNum((getUserState() || {}).gold));
    } catch { return 0; }
}

/** 钻石余额(面板用: 30 钻石刷新是广告之外唯一的"过刷新"办法) */
function currentDiamond() {
    try {
        const { getUserState } = require('../utils/network');
        return Math.max(0, toNum((getUserState() || {}).diamond));
    } catch { return 0; }
}

function parseErrorCode(err) {
    const msg = String((err && err.message) || err || '');
    const m = msg.match(/code=(\d+)/);
    return m ? Number(m[1]) : 0;
}

function isQueueFullError(err) {
    return /请求队列已满/.test(String((err && err.message) || err || ''));
}

function itemName(itemId) {
    try {
        const { getItemById } = require('../config/gameConfig');
        const it = getItemById(toNum(itemId));
        return (it && it.name) || `物品#${toNum(itemId)}`;
    } catch { return `物品#${toNum(itemId)}`; }
}

function randomGapMs() {
    if (BUY_GAP_MAX_MS <= BUY_GAP_MIN_MS) return BUY_GAP_MIN_MS;
    return BUY_GAP_MIN_MS + Math.floor(Math.random() * (BUY_GAP_MAX_MS - BUY_GAP_MIN_MS));
}

// ============ 协议 ============

function normalizeGoods(g) {
    // 2026-12-04 线上实测: 本格卖光后服务端**不再下发 #3(remain)**
    //   (抓包买完第1轮后, 买回包 #1 与本格状态都没有 remain; 账号1 第2轮查询里
    //    已买的 3 格 remain 缺失, 未买的钻石格 remain=1)
    //   → 之前"缺 remain 就当没卖光"会去重买已买过的格子, 每格白挨一发
    //     `1004017 该格已售出或不存在`。现在缺 remain 就是售罄。
    const hasRemain = !!g && Object.prototype.hasOwnProperty.call(g, 'remain');
    return {
        slot: toNum(g && g.slot),
        itemId: toNum(g && g.item_id),
        name: itemName(g && g.item_id),
        remain: hasRemain ? toNum(g.remain) : null,
        count: toNum(g && g.count),
        priceId: toNum(g && g.price_id),
        price: toNum(g && g.price),
        discount: String((g && g.discount) || ''),
        soldOut: !hasRemain || toNum(g.remain) <= 0,
    };
}

function normalizeOption(o) {
    return {
        kind: toNum(o && o.kind),
        used: toNum(o && o.used),
        limitCount: toNum(o && o.limit_count),
        costId: toNum(o && o.cost && o.cost.id),
        costCount: toNum(o && o.cost && o.cost.count),
    };
}

/**
 * 广告刷新(方式1)还能不能用 —— 以服务端回包为准。
 * ⚠ 2026-12-04 线上: 广告上报被接受后 reset.used_refresh 变 1, 但 refresh_options[1].used
 *   还是 0 → 光看 option.used 会以为"还能刷", 又去 RequestAd。两个都要看。
 */
function adOptionState(info) {
    const o = (info.options || []).find((x) => x.kind === 1);
    const usedRefresh = toNum(info.usedRefresh);
    if (!o) return { exists: false, used: 0, limitCount: 0, left: false, usedRefresh };
    return {
        exists: true,
        used: o.used,
        limitCount: o.limitCount,
        usedRefresh,
        left: usedRefresh < 1 && (o.limitCount <= 0 || o.used < o.limitCount),
    };
}

/** 日志/状态接口用的商品快照(不带长字段, 一行能打出来) */
function snapshotShop(info) {
    return {
        round: info.round,
        goods: (info.goods || []).map((g) => ({
            slot: g.slot, name: g.name, count: g.count,
            price: g.price, priceId: g.priceId, remain: g.remain, soldOut: !!g.soldOut,
            total: toNum(g.price) * (toNum(g.count) || 1),   // 回包 #5 是单价, 实扣 = 单价×数量
        })),
        adOption: adOptionState(info),
        nextResetAt: info.nextResetAt,
    };
}

/** 查稀有商店当前轮次/商品/刷新方式 */
async function getRefreshShopInfo() {
    const body = types.RefreshShopInfoRequest.encode(types.RefreshShopInfoRequest.create({
        shop_type: SHOP_TYPE_RARE,
    })).finish();
    const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, 'RefreshShopInfo', body);
    const reply = types.RefreshShopInfoReply.decode(replyBody || Buffer.alloc(0));
    const goods = (reply.goods_list || []).map(normalizeGoods).filter((g) => g.slot > 0 && g.itemId > 0);
    const options = (reply.refresh_options || []).map(normalizeOption).filter((o) => o.kind > 0);
    return {
        round: toNum(reply.round),
        goods,
        options,
        nextResetAt: toNum(reply.reset && reply.reset.next_reset_time),
        // 本周刷新次数是否已用掉(权威); option.used 在这件事上不可靠
        usedRefresh: toNum(reply.reset && reply.reset.used_refresh),
        adUnitId: toNum(reply.ad_unit_id),
        adReady: toNum(reply.ad_ready),
    };
}

/**
 * 买一格。数量照抓包一次买光(服务端按 shop_type/round/slot/count 自己算价)。
 * @returns {Promise<{itemId:number, count:number, priceId:number, cost:number, name:string}>}
 */
async function buySlot(round, slot, count) {
    const body = types.RefreshShopBuyRequest.encode(types.RefreshShopBuyRequest.create({
        shop_type: SHOP_TYPE_RARE,
        round: Number(round) || 0,
        slot: Number(slot) || 0,
        count: Math.max(1, Number(count) || 1),
    })).finish();
    const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, 'RefreshShopBuy', body);
    const reply = types.RefreshShopBuyReply.decode(replyBody || Buffer.alloc(0));
    const got = reply.get_item || {};
    const cost = reply.cost_item || {};
    return {
        itemId: toNum(got.id) || toNum(reply.goods && reply.goods.item_id),
        count: toNum(got.count) || toNum(reply.goods && reply.goods.count),
        priceId: toNum(cost.id) || CURRENCY_GOLD,
        cost: toNum(cost.count),
        name: itemName(toNum(got.id) || toNum(reply.goods && reply.goods.item_id)),
    };
}

/**
 * 上报"广告看完", 阶梯等待: 先短后长, 撞 1044006(未看完)继续等同一 token。
 * @returns {Promise<{ok:boolean, waitedMs:number, error:string, errorCode:number}>}
 */
async function reportAdWithLadder(token, ladder) {
    const adGift = require('./ad-gift');
    const started = Date.now();
    let lastErr = '';
    let lastCode = 0;
    const attempts = [];   // 每档的实测结果, 日志里能看到"几秒被拒、几秒过"
    for (const targetMs of ladder) {
        const elapsed = Date.now() - started;
        if (targetMs > elapsed) await sleep(targetMs - elapsed);
        const waited = Date.now() - started;
        try {
            const r = await adGift.reportAd(token, 0);
            if (r && r.ok) {
                attempts.push({ waitedMs: waited, ok: true, errorCode: 0 });
                return { ok: true, waitedMs: waited, error: '', errorCode: 0, attempts };
            }
            lastErr = `ReportAd 返回 result=${r && r.result}`;
            lastCode = 0;
            attempts.push({ waitedMs: waited, ok: false, errorCode: 0, error: lastErr });
        } catch (e) {
            lastCode = parseErrorCode(e);
            lastErr = String((e && e.message) || e || '');
            attempts.push({ waitedMs: waited, ok: false, errorCode: lastCode, error: lastErr.slice(0, 120) });
            // 只对"未看完"继续阶梯等待; 其它错误(排队满/超时)直接收手
            if (lastCode !== EC_AD_NOT_FINISHED && !/广告未观看完成/.test(lastErr)) break;
        }
    }
    return { ok: false, waitedMs: Date.now() - started, error: lastErr, errorCode: lastCode, attempts };
}

// ============ 主流程 ============

let activeRun = null;

/**
 * 跑一轮: 买当前轮金币位 → (可选)看广告刷新 → 再买新一轮。
 * 并发调用共享同一轮结果(跟跑者带 sharedRun 标记)。
 * @param {{force?: boolean, reason?: string}} [opts]
 */
function runRefreshShop(opts = {}) {
    if (activeRun) return activeRun.then((r) => ({ ...r, sharedRun: true }));
    activeRun = doRunRefreshShop(opts).finally(() => { activeRun = null; });
    return activeRun;
}

async function doRunRefreshShop(opts = {}) {
    const force = !!opts.force;
    const cfg = getRefreshShopConfig();
    const accountId = currentAccountId();
    const now = Date.now();
    let state = readState(accountId);

    const out = {
        ok: true,
        enabled: !!cfg.enabled,
        round: 0,
        nextResetAt: 0,
        weekKey: state.weekKey,
        bought: [],
        skippedSlots: [],
        refreshed: null,
        rounds: [],
        goldBefore: currentGold(),
        goldAfter: 0,
        stopped: '',
        skipped: '',
        weekDone: !!state.weekDone,
    };

    if (!cfg.enabled && !force) { out.skipped = 'disabled'; return out; }
    // 零请求短路: 本周已做完 → 等下次重置
    if (!force && state.weekDone && state.nextResetAt && (now / 1000) < state.nextResetAt) {
        out.skipped = 'week_done';
        return out;
    }
    if (!force && state.goldShortAt && (now - state.goldShortAt) < GOLD_SHORT_RETRY_MS) {
        out.skipped = 'gold_short';
        return out;
    }

    let info = await getRefreshShopInfo();
    if (!info.round || !info.goods.length) {
        out.skipped = 'no_goods';
        out.round = info.round;
        out.nextResetAt = info.nextResetAt;
        return out;
    }

    // 跨周(服务端重置了) → 状态清零
    const weekKey = weekKeyOf(info.nextResetAt) || state.weekKey || '';
    if (weekKey && state.weekKey && weekKey !== state.weekKey) {
        state = emptyState();
    }
    state.weekKey = weekKey;
    state.nextResetAt = info.nextResetAt || state.nextResetAt;
    out.weekKey = state.weekKey;
    out.round = info.round;
    out.nextResetAt = state.nextResetAt;
    // 面板展示用的最近一次商品快照(不发额外请求就靠它)
    state.lastInfo = {
        round: info.round,
        goods: info.goods,
        options: info.options,
        adUnitId: info.adUnitId,
        usedRefresh: info.usedRefresh,
        at: Date.now(),
    };
    out.shop = snapshotShop(info);
    writeState(accountId, state);

    const maxRounds = Math.max(1, Math.min(3, Number(cfg.maxRounds) || 2));
    let roundsEntered = 0;

    while (roundsEntered < maxRounds) {
        roundsEntered += 1;
        out.rounds.push(info.round);

        // ① 买当前轮的金币位
        const buyRes = await buyRoundGoods(info, state, cfg, out, accountId);
        if (buyRes.stopped) { out.stopped = buyRes.stopped; break; }

        // ② 能不能看广告刷新
        const adLeft = adOptionState(info).left;
        const canAd = !!cfg.adRefresh
            && !state.adRefreshUsed
            && adLeft
            && roundsEntered < maxRounds
            && (Number(state.adRequestCount) || 0) < MAX_AD_REQUEST_PER_WEEK
            && !isQQPlatform();
        if (!canAd) break;

        out.refreshed = await doAdRefresh(info, state, accountId, out);
        if (!out.refreshed.ok) { out.stopped = out.stopped || 'ad_failed'; break; }

        await sleep(AFTER_REFRESH_WAIT_MS);
        const next = await getRefreshShopInfo();
        // 不管刷没刷成, 都把最新看到的商店带上(否则日志/面板还挂着上一轮的旧快照)
        const adopt = () => {
            info = next;
            out.round = next.round;
            state.lastInfo = {
                round: next.round, goods: next.goods, options: next.options,
                adUnitId: next.adUnitId, usedRefresh: next.usedRefresh, at: Date.now(),
            };
            out.shop = snapshotShop(next);
        };
        if (!next.round || !next.goods.length) { out.stopped = out.stopped || 'no_goods'; break; }
        if (next.round === info.round) {
            // 2026-12-04 线上实测: ReportAd 8s 就回 result=1(接受), reset.used_refresh 变 1,
            //   但商店**没换货** —— 次数白扣。真刷新要官方客户端看完广告(平台侧回调)。
            //   → 只有轮次真的变了才记 adWaitMs; 这种情况落盘记一笔, 不再当"成功"。
            out.stopped = out.stopped || 'refresh_not_applied';
            out.refreshed.rotated = false;
            state.adNoRefreshAt = Date.now();
            adopt();
            writeState(accountId, state);
            break;
        }
        // 真刷了 → 这个等待时长才是"服务端认的", 下次直接用它
        out.refreshed.rotated = true;
        state.adWaitMs = out.refreshed.waitedMs;
        state.adReportedAt = Date.now();
        adopt();
        writeState(accountId, state);
      }

    // ③ 收口: 本周该做的都做了吗
    state.lastRunAt = Date.now();
    state.weekDone = computeWeekDone(info, state, cfg);
    out.weekDone = state.weekDone;
    out.goldAfter = currentGold();
    writeState(accountId, state);
    return out;
}

/** 买当前轮所有能买的金币格; 返回 {stopped} */
async function buyRoundGoods(info, state, cfg, out, accountId) {
    const roundKey = String(info.round);
    const rec = state.rounds[roundKey] || { bought: [], at: 0 };
    rec.failed = rec.failed || {};
    state.rounds[roundKey] = rec;
    const boughtSlots = new Set(rec.bought.map((x) => Number(x)));
    let buysThisRun = 0;

    for (const g of info.goods) {
        if (buysThisRun >= MAX_BUY_PER_RUN) break;
        if (boughtSlots.has(g.slot)) continue;
        if (rec.gone && rec.gone[g.slot]) continue;
        if (g.soldOut) continue;
        // 同一格连续失败 3 次就放弃(否则每 30 分钟白刷一次失败请求)
        if ((Number(rec.failed[g.slot]) || 0) >= MAX_SLOT_FAILURES) {
            out.skippedSlots.push({ slot: g.slot, itemId: g.itemId, name: g.name, reason: 'failed_too_many' });
            continue;
        }
        if (g.priceId !== CURRENCY_GOLD && !(cfg.buyWithDiamond && g.priceId === CURRENCY_DIAMOND)) {
            out.skippedSlots.push({ slot: g.slot, itemId: g.itemId, name: g.name, reason: 'not_gold' });
            continue;
        }
        // 回包 #5 是单价 → 单格实扣 = 单价 × 数量(抓包 40000×4 = 160000, 线上 40000×3 = 120000)
        const slotTotal = toNum(g.price) * (toNum(g.count) || 1);
        if (cfg.maxGoldPerSlot > 0 && g.priceId === CURRENCY_GOLD && slotTotal > cfg.maxGoldPerSlot) {
            out.skippedSlots.push({ slot: g.slot, itemId: g.itemId, name: g.name, reason: 'over_budget', price: slotTotal });
            continue;
        }
        const gold = currentGold();
        if (gold > 0 && g.priceId === CURRENCY_GOLD && gold < slotTotal) {
            state.goldShortAt = Date.now();
            out.skippedSlots.push({ slot: g.slot, itemId: g.itemId, name: g.name, reason: 'gold_short', price: slotTotal, gold });
            return { stopped: 'gold_short' };
        }

        let res;
        try {
            res = await buySlot(info.round, g.slot, g.count || 1);
        } catch (e) {
            if (isQueueFullError(e)) return { stopped: 'queue_full' };
            if (parseErrorCode(e) === EC_TOO_FREQUENT) return { stopped: 'rate_limited' };
            // 1004017 = 该格已售出/轮次已变 → 记成"没了", 别再重试(线上一次 3 格白挨 3 发)
            if (parseErrorCode(e) === EC_SLOT_GONE) {
                rec.gone = rec.gone || {};
                rec.gone[g.slot] = 1;
                out.skippedSlots.push({ slot: g.slot, itemId: g.itemId, name: g.name, reason: 'slot_gone' });
                writeState(accountId, state);
                continue;
            }
            rec.failed[g.slot] = (Number(rec.failed[g.slot]) || 0) + 1;
            out.skippedSlots.push({
                slot: g.slot, itemId: g.itemId, name: g.name,
                reason: 'buy_failed', error: String((e && e.message) || e || ''),
                attempts: rec.failed[g.slot],
            });
            continue;
        }

        rec.bought.push(g.slot);
        rec.at = Date.now();
        buysThisRun += 1;
        out.bought.push({
            round: info.round,
            slot: g.slot,
            itemId: res.itemId || g.itemId,
            name: res.name || g.name,
            count: res.count || g.count,
            priceId: res.priceId,
            cost: res.cost || g.price,
            discount: g.discount,
        });
        writeState(accountId, state);      // 每买一单立刻落盘, 崩了也不会重买
        await sleep(randomGapMs());
    }
    return { stopped: '' };
}

/** 看广告刷新(一周只发一次 RequestAd; 失败只重报同一 token) */
async function doAdRefresh(info, state, accountId, out) {
    const adGift = require('./ad-gift');
    let ad;
    try {
        ad = await adGift.requestAd(info.adUnitId || 10002);
    } catch (e) {
        const errorCode = parseErrorCode(e);
        const msg = String((e && e.message) || e || '');
        // 2026-12-04 线上实测: RequestAd 回包解析失败那次 **并没有扣次数**
        //   (之后查 Info 仍 used_refresh=0, 重新 RequestAd 也照样受理), 所以这里不记 used,
        //   只计次数防死循环(上周那次连发, 是因为回包解析坏了还不计数)。
        state.adRequestCount = (Number(state.adRequestCount) || 0) + 1;
        state.adRequestError = { at: Date.now(), errorCode, error: msg.slice(0, 200) };
        writeState(accountId, state);
        return { ok: false, stage: 'request', errorCode, error: msg, waitedMs: 0 };
    }
    // 只有"上报被接受"才把本周刷新算用掉(12-04 实测: 接受即 used_refresh=1, 不管有没有换货)
    state.adRefreshUsed = true;
    state.adRequestCount = (Number(state.adRequestCount) || 0) + 1;
    writeState(accountId, state);

    const ladder = state.adWaitMs > 0
        ? [state.adWaitMs, ...AD_WAIT_LADDER.filter((x) => x > state.adWaitMs)]
        : AD_WAIT_LADDER;
    const r = await reportAdWithLadder(ad.token, ladder);
    return { ok: !!r.ok, stage: 'report', error: r.error, errorCode: r.errorCode, waitedMs: r.waitedMs, ladder, attempts: r.attempts };
}

/** 本周是否已无事可做(金币位全买过, 且广告刷新用完/关掉/达到轮次上限) */
function computeWeekDone(info, state, cfg) {
    const roundKey = String(info.round);
    const rec = state.rounds[roundKey] || { bought: [] };
    const boughtSlots = new Set(rec.bought.map((x) => Number(x)));
    const failed = rec.failed || {};
    const gone = rec.gone || {};
    const goldSlots = info.goods.filter((g) => g.priceId === CURRENCY_GOLD && !g.soldOut);
    const goldLeft = goldSlots.some((g) => !boughtSlots.has(g.slot) && !gone[g.slot]
        && (Number(failed[g.slot]) || 0) < MAX_SLOT_FAILURES);
    if (goldLeft) return false;
    const adLeft = adOptionState(info).left;
    const roundsUsed = Object.keys(state.rounds).length;
    const maxRounds = Math.max(1, Math.min(3, Number(cfg.maxRounds) || 2));
    // QQ 端没有广告能力 → 不存在"还能刷新", 别每 30 分钟白查一次
    const adUsable = cfg.adRefresh && !isQQPlatform();
    const adReqLeft = (Number(state.adRequestCount) || 0) < MAX_AD_REQUEST_PER_WEEK;
    if (adUsable && adLeft && adReqLeft && !state.adRefreshUsed && roundsUsed < maxRounds) return false;
    return true;
}

function isQQPlatform() {
    try {
        const adGift = require('./ad-gift');
        return typeof adGift.isQQPlatform === 'function' ? adGift.isQQPlatform() : false;
    } catch { return false; }
}

/** 面板展示用: 当前轮次/商品 + 本周进度(不发请求, 只读缓存状态; 要最新就调 runRefreshShop 前先查) */
function getRefreshShopStatus() {
    const cfg = getRefreshShopConfig();
    const accountId = currentAccountId();
    const state = readState(accountId);
    return {
        enabled: !!cfg.enabled,
        buyWithDiamond: !!cfg.buyWithDiamond,
        adRefresh: !!cfg.adRefresh,
        maxGoldPerSlot: Number(cfg.maxGoldPerSlot) || 0,
        maxRounds: Number(cfg.maxRounds) || 2,
        accountId,
        gold: currentGold(),
        diamond: currentDiamond(),
        state: {
            weekKey: state.weekKey,
            nextResetAt: state.nextResetAt,
            rounds: state.rounds,
            adRefreshUsed: !!state.adRefreshUsed,
            adWaitMs: state.adWaitMs,
            adRequestCount: Number(state.adRequestCount) || 0,
            adNoRefreshAt: state.adNoRefreshAt || 0,
            weekDone: !!state.weekDone,
            lastRunAt: state.lastRunAt,
        },
        shop: state.lastInfo || null,
        shopType: SHOP_TYPE_RARE,
        adUnitId: 10002,
    };
}

module.exports = {
    SHOP_TYPE_RARE,
    AD_WAIT_LADDER,
    CURRENCY_GOLD,
    CURRENCY_DIAMOND,
    getRefreshShopInfo,
    buySlot,
    runRefreshShop,
    getRefreshShopStatus,
    weekKeyOf,
    __internal: {
        readState, writeState, stateFile, emptyState, normalizeGoods, computeWeekDone,
        reportAdWithLadder, snapshotShop, adOptionState,
    },
};