/**
 * 牧场图鉴激活计划 —— 普通图鉴(101) + 巨大图鉴(重量分档位)
 *
 * 用户口径(2026-12-08, 与农场图鉴计划同一组规则):
 *   1) 优先处理「图鉴里还没激活」的目标, 排在正常牧场策略前面
 *   2) 一个目标只买 1 只幼崽、只占 1 个栏位
 *   3) 做一次就不要再做 —— 图鉴要**收到手**才激活, 同一个目标反复做是白花钱
 *
 * 两类图鉴(线上实测 2026-12-08):
 *   普通图鉴 = GetIllustratedListV2 list_type=101, 28 条, 条目 id 是**产物 id**
 *     (2060001=鸡蛋 … 2070012=羊驼奶); 经 MCAnimalConfig 的 product_item.id 反查动物:
 *     2060001 → {id:60001, name:鸡, cub_item_id:60001}, 幼崽商品 goodsId=10002(animalId=60001)
 *     → 买 1 只鸡崽、入窝, 养成收获一次, 图鉴的 planted 就变 true = 已激活。
 *   巨大图鉴 = **不是列表**, 而是 GetRanchWeightScoreV2 的重量分档位
 *     (illustratedpb.proto: 「巨大」页签不走列表接口)。
 *     养巨大化动物 → 重量分上涨 → 达到某档 requiredWeight 才能领该档奖励。
 *     所以巨大目标的"做一次"= 把这一档做出来: 下一档没到就继续放巨大幼崽,
 *     到了下一档就停(别再白放)。巨大幼崽只能从变异/活动来, 商店没有, 只能放背包里的。
 *
 * 想让它生效: 设置里 ranchIllustratedPlanMode = normal | huge | both(默认 off)。
 */

const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');
const { getAllAnimalConfigs } = require('../config/gameConfig');
const { toNum, toInt, log, logWarn } = require('../utils/utils');

const MODES = ['off', 'normal', 'huge', 'both'];
const MODE_LABELS = {
    off: '关闭',
    normal: '只做普通图鉴',
    huge: '只做巨大图鉴',
    both: '普通 + 巨大',
};
/** 模式 → 做哪几类 */
const MODE_CATEGORIES = {
    off: { normal: false, huge: false },
    normal: { normal: true, huge: false },
    huge: { normal: false, huge: true },
    both: { normal: true, huge: true },
};
const LIST_TYPE_RANCH = 101;
/** 一轮最多买几只/放几只(用户要求: 别一次性买一堆) */
const DEFAULT_MAX_PER_ROUND = 1;
/** 巨大图鉴: 65xxx = 窝巨大幼崽, 75xxx = 棚巨大幼崽 */
const GIANT_CUB_RANGE = [[65001, 65099], [75001, 75099]];

function normalizeMode(mode) {
    const m = String(mode || 'off').trim().toLowerCase();
    return MODES.includes(m) ? m : 'off';
}

function isGiantCubId(id) {
    const v = toNum(id);
    return GIANT_CUB_RANGE.some(([lo, hi]) => v >= lo && v <= hi);
}

// ===== 索引: 产物 id(图鉴条目) → 动物配置 =====
let animalIndexCache = null;
function buildAnimalIndex() {
    if (animalIndexCache) return animalIndexCache;
    const byProduct = new Map();   // product_item.id → animal config
    const byId = new Map();        // 动物 id(60001/70006) → animal config
    let list = [];
    try { list = getAllAnimalConfigs() || []; } catch { list = []; }
    for (const a of list) {
        if (!a) continue;
        const id = toNum(a.id);
        if (id) byId.set(id, a);
        const productId = toNum(a.product_item && a.product_item.id);
        if (productId) byProduct.set(productId, a);
    }
    animalIndexCache = { byProduct, byId };
    return animalIndexCache;
}

/**
 * 图鉴条目 id(产物 id) → { animalId, name, cubItemId, productId, housing }
 * `housing`: 窝(60xxx 小动物) / 棚(70xxx 大动物), 决定放进哪个栏舍
 */
function resolveAnimalByEntryId(entryId) {
    const { byProduct } = buildAnimalIndex();
    const a = byProduct.get(toNum(entryId));
    if (!a) return null;
    const animalId = toNum(a.id);
    const cubItemId = toNum(a.cub_item_id) || animalId;
    return {
        animalId,
        name: String(a.name || `#${animalId}`),
        cubItemId,
        productId: toNum(entryId),
        housing: animalId >= 70000 ? '棚' : '窝',
        growSec: toNum(a.mature_sec) || 0,
    };
}

// ===== 计划状态落盘 =====
function stateFile(accountId) {
    const acc = String(accountId || process.env.FARM_ACCOUNT_ID || 'default');
    return getDataFile(require('node:path').join('ranch-plan', `${acc}.json`));
}

function loadPlanState(accountId) {
    const j = readJsonFile(stateFile(accountId), () => ({}));
    return {
        done: (j && j.done && typeof j.done === 'object') ? j.done : {},
        attempted: (j && j.attempted && typeof j.attempted === 'object') ? j.attempted : {},
        updatedAt: toNum(j && j.updatedAt) || 0,
    };
}

function savePlanState(accountId, state) {
    const payload = {
        done: state.done || {},
        attempted: state.attempted || {},
        updatedAt: Date.now(),
    };
    try {
        writeJsonFileAtomic(stateFile(accountId), payload);
        return true;
    } catch (e) {
        logWarn('牧场图鉴', `计划状态落盘失败: ${e.message}`, { module: 'ranch', event: '牧场图鉴计划', result: 'error' });
        return false;
    }
}

// ===== 目标收集(普通图鉴) =====
/**
 * 拉牧场图鉴(101) → 未激活条目 → 解析成可执行目标
 * @returns {Promise<{ok:boolean, targets:object[], stats:object, reason?:string}>}
 */
async function collectRanchTargets(opts = {}) {
    const state = loadPlanState(opts.accountId);
    let reply = null;
    try {
        // 懒取(不在模块顶层解构): 测试要能替换 illustrated.getIllustratedList
        reply = await require('./illustrated').getIllustratedList({ listType: LIST_TYPE_RANCH });
    } catch (e) {
        return { ok: false, targets: [], stats: {}, reason: `图鉴查询失败: ${String((e && e.message) || e).slice(0, 80)}` };
    }
    const items = Array.isArray(reply && reply.items) ? reply.items : [];
    const activated = items.filter(it => it.planted).length;
    const targets = [];
    let unknown = 0;
    for (const it of items) {
        if (it.planted) continue;                 // 已激活 → 永不再做
        const entryId = toNum(it.seed_id);
        if (!entryId) continue;
        const key = String(entryId);
        if (state.done[key]) continue;            // 图鉴说已激活 → 也不再做
        const animal = resolveAnimalByEntryId(entryId);
        if (!animal) { unknown += 1; continue; }
        const attempted = state.attempted[key] || null;
        targets.push({
            entryId,
            key,
            animalId: animal.animalId,
            cubItemId: animal.cubItemId,
            name: animal.name,
            housing: animal.housing,
            growSec: animal.growSec,
            attempted: !!attempted,
            attemptedAt: attempted ? toNum(attempted.at) || 0 : 0,
        });
    }
    // 先做没做过的, 同档按成熟快的先来
    targets.sort((a, b) => ((a.attempted ? 1 : 0) - (b.attempted ? 1 : 0)) || (a.growSec - b.growSec) || (a.entryId - b.entryId));
    return {
        ok: true,
        targets,
        stats: { total: items.length, activated, unactivated: items.length - activated, resolved: targets.length, unknown },
        reason: '',
    };
}

/** 商店幼崽: animalId → { goodsId, price, unlocked, remaining, requiredLevel, housing } */
async function getCubGoodsMap() {
    const map = new Map();
    let shop = [];
    try { shop = await require('./ranch').getCubShop(); } catch (e) {
        return { ok: false, map, reason: `查幼崽商店失败: ${String((e && e.message) || e).slice(0, 60)}` };
    }
    for (const g of (Array.isArray(shop) ? shop : [])) {
        const animalId = toNum(g.animalId);
        if (!animalId) continue;
        map.set(animalId, {
            goodsId: toNum(g.goodsId),
            price: toNum(g.price),
            unlocked: !!g.unlocked,
            requiredLevel: toNum(g.requiredLevel),
            remaining: g.remaining === undefined ? null : g.remaining,
            housing: g.housing || (animalId >= 70000 ? '棚' : '窝'),
        });
    }
    return { ok: true, map, reason: '' };
}

// ===== 巨大图鉴: 重量分档位 =====
/**
 * 巨大图鉴状态: 当前重量分 / 下一档还差多少 / 已可领档位数
 * 档位语义见 ranch.getRanchWeightScore(GetRanchWeightScoreV2)。
 */
// 重量分查询节流: 面板/巡检/计划三处都会问, 60s 内复用(档位变化以重量分涨为准, 不差这一分钟)
let hugeCache = { at: 0, accountId: '', value: null };
async function getHugeStatus(opts = {}) {
    const acc = String(opts.accountId || process.env.FARM_ACCOUNT_ID || '');
    if (hugeCache.value && hugeCache.accountId === acc && Date.now() - hugeCache.at < 60 * 1000) {
        return hugeCache.value;
    }
    let w = null;
    try { w = await require('./ranch').getRanchWeightScore(); } catch (e) {
        return { ok: false, reason: `查重量分失败: ${String((e && e.message) || e).slice(0, 60)}`, tiers: [] };
    }
    const tiers = (w && Array.isArray(w.tiers)) ? w.tiers : [];
    const score = toNum(w && w.score) || 0;
    const next = tiers.find(t => toNum(t.requiredWeight) > score) || null;
    const claimable = tiers.filter(t => !!t.claimable).length;
    const value = {
        ok: true,
        score,
        next: next ? { level: toNum(next.level), requiredWeight: toNum(next.requiredWeight), remaining: Math.max(0, toNum(next.requiredWeight) - score) } : null,
        claimable,
        tiers: tiers.map(t => ({ level: toNum(t.level), requiredWeight: toNum(t.requiredWeight), claimable: !!t.claimable })),
        reason: '',
    };
    hugeCache = { at: Date.now(), accountId: acc, value };
    return value;
}

/** 背包里的巨大幼崽(65xxx/75xxx), 按 id 升序 */
async function getBagGiantCubs() {
    let bag = [];
    try { bag = await require('./warehouse').getRanchBagItems(); } catch { return []; }
    let getItemById = null;
    try { getItemById = require('../config/gameConfig').getItemById; } catch { /* 没配置只按 id 段判断 */ }
    const out = [];
    for (const it of (Array.isArray(bag) ? bag : [])) {
        const id = toNum(it.id);
        if (!isGiantCubId(id)) continue;
        const cnt = toNum(it.count);
        if (cnt <= 0) continue;
        const info = getItemById ? getItemById(id) : null;
        out.push({ id, count: cnt, name: (info && info.name) || `#${id}` });
    }
    out.sort((a, b) => a.id - b.id);
    return out;
}

/** 牧场空栏位(窝/棚分开) */
async function getFreeSlots() {
    try {
        const view = await require('./ranch').getRanchOverview();
        const animals = (view && view.animals) || [];
        const countIn = ht => animals.filter(a => toNum(a.husbandryType) === ht).length;
        const coopFree = Math.max(0, (toNum(view && view.coopCount) || 0) - countIn(1));
        const penFree = Math.max(0, (toNum(view && view.penCount) || 0) - countIn(2));
        return { ok: true, coopFree, penFree, total: coopFree + penFree };
    } catch (e) {
        return { ok: false, coopFree: 0, penFree: 0, total: 0, reason: String((e && e.message) || e).slice(0, 60) };
    }
}

// ===== 计划总览(面板) =====
async function getRanchPlanStatus(opts = {}) {
    const mode = normalizeMode(opts.mode);
    const cats = MODE_CATEGORIES[mode];
    const state = loadPlanState(opts.accountId);
    if (!cats.normal && !cats.huge) {
        return { ok: true, mode, modeLabel: MODE_LABELS[mode], enabled: false, normal: null, huge: null, state };
    }
    const out = { ok: true, mode, modeLabel: MODE_LABELS[mode], enabled: true, normal: null, huge: null, state };
    if (cats.normal) {
        const collected = await collectRanchTargets({ accountId: opts.accountId });
        const shop = await getCubGoodsMap();
        const targets = collected.targets.map((t) => {
            const goods = shop.map.get(t.animalId) || null;
            let blocked = '';
            if (!goods) blocked = '幼崽商店里没有这只动物';
            else if (!goods.unlocked) blocked = goods.requiredLevel > 0 ? `需要牧场 ${goods.requiredLevel} 级` : '幼崽商店里还没解锁';
            else if (goods.remaining !== null && goods.remaining <= 0) blocked = '今日限购已满';
            return {
                ...t,
                goodsId: goods ? goods.goodsId : 0,
                price: goods ? goods.price : 0,
                buyable: !!goods && goods.unlocked && (goods.remaining === null || goods.remaining > 0),
                blocked,
                ready: !blocked && !t.attempted,
            };
        });
        targets.sort((a, b) => ((a.ready ? 0 : 1) - (b.ready ? 0 : 1)) || (a.growSec - b.growSec) || (a.entryId - b.entryId));
        out.normal = {
            ok: collected.ok,
            reason: collected.reason || '',
            stats: collected.stats,
            shopOk: shop.ok,
            targets,
            remaining: targets.filter(t => !t.attempted).length,
            ready: targets.filter(t => t.ready).length,
            blocked: targets.filter(t => t.blocked).length,
            attempted: targets.filter(t => t.attempted).length,
            done: Object.keys(state.done || {}).length,
        };
    }
    if (cats.huge) {
        const huge = await getHugeStatus();
        const bagGiants = await getBagGiantCubs();
        out.huge = {
            ok: huge.ok,
            reason: huge.reason || '',
            score: huge.score || 0,
            next: huge.next || null,
            claimable: huge.claimable || 0,
            tiers: huge.tiers || [],
            bagGiantCount: bagGiants.reduce((n, c) => n + c.count, 0),
            bagGiants: bagGiants.slice(0, 8),
            // 下一档还没到 → 还要放巨大幼崽; 到了最大档 → 收手
            shouldRaise: !!huge.ok && !!huge.next,
        };
    }
    return out;
}

// ===== 普通图鉴: 给 autoBuyCubs 用的选目标 =====
/**
 * 从商店可买幼崽里挑「未激活图鉴」里的目标, 只挑 1 个。
 * @param {object[]} shopUsable getCubShop() 里已按 unlocked/price 过滤过的列表
 * @returns {Promise<null|{entryId, animalId, goodsId, name, housing}>}
 */
async function pickTargetForBuy(shopUsable, opts = {}) {
    const mode = normalizeMode(opts.mode);
    if (!MODE_CATEGORIES[mode].normal) return null;
    const shopGoods = Array.isArray(shopUsable) ? shopUsable : [];
    if (!shopGoods.length) return null;
    const usableByAnimal = new Map(shopGoods.map(g => [toNum(g.animalId), g]));
    const collected = await collectRanchTargets({ accountId: opts.accountId });
    if (!collected.ok) return null;
    for (const t of collected.targets) {
        if (t.attempted) continue;
        const g = usableByAnimal.get(t.animalId);
        if (!g) continue;
        return {
            entryId: t.entryId,
            animalId: t.animalId,
            goodsId: toNum(g.goodsId),
            name: t.name,
            housing: t.housing,
            price: toNum(g.price),
        };
    }
    return null;
}

/** 买成后记账: 这个目标做过一次, 不再重复买(图鉴激活要收到手才生效) */
function recordBought(accountId, target) {
    if (!target || !target.entryId) return false;
    const state = loadPlanState(accountId);
    state.attempted[String(target.entryId)] = {
        at: Date.now(),
        animalId: toNum(target.animalId),
        goodsId: toNum(target.goodsId),
        name: target.name || '',
        kind: 'normal',
    };
    return savePlanState(accountId, state);
}

/**
 * 跑一轮普通图鉴: 买 1 只未激活的幼崽并立即入栏
 * (面板"手动做一次" / worker 定时用; 自动巡检走 autoBuyCubs 的钩子)
 */
async function runNormalOnce(opts = {}) {
    const mode = normalizeMode(opts.mode);
    if (!MODE_CATEGORIES[mode].normal) return { ok: true, skipReason: 'off', reason: '普通图鉴未开启', bought: 0 };
    const slots = await getFreeSlots();
    if (!slots.ok || slots.total <= 0) return { ok: true, skipReason: 'no-slot', reason: '牧场没有空栏位', bought: 0 };
    const shop = await getCubGoodsMap();
    if (!shop.ok) return { ok: false, reason: shop.reason, bought: 0 };
    const usable = [...shop.map.entries()]
        .map(([animalId, g]) => ({ animalId, ...g }))
        .filter(g => g.unlocked && g.price > 0 && (g.remaining === null || g.remaining > 0));
    const target = await pickTargetForBuy(usable, { mode, accountId: opts.accountId });
    if (!target) return { ok: true, skipReason: 'no-target', reason: '没有可做的普通图鉴目标', bought: 0 };
    let bought = null;
    try {
        bought = await require('./ranch').buyCubByGoods(target.goodsId, 1, { price: target.price });
    } catch (e) {
        return { ok: false, reason: `买幼崽失败: ${String((e && e.message) || e).slice(0, 60)}`, bought: 0 };
    }
    if (!bought || !bought.bought) {
        return { ok: true, skipReason: 'buy-failed', reason: (bought && bought.error) || '服务端没买到', bought: 0 };
    }
    recordBought(opts.accountId, target);
    let placed = null;
    try { placed = await require('./ranch').placeAnimal(target.animalId); } catch { /* 入栏失败不阻断购买 */ }
    log('牧场图鉴', `普通图鉴计划: 买下 ${target.name} 幼崽 ×1 (图鉴条目 ${target.entryId}, goods ${target.goodsId})`, {
        module: 'ranch', event: '牧场图鉴计划', result: 'ok', entryId: target.entryId, animalId: target.animalId,
    });
    return { ok: true, mode, bought: bought.bought, target, placed: !!(placed && placed.ok), spent: toNum(bought.spent) };
}

/**
 * 跑一轮巨大图鉴: 下一档没到 → 从背包放 1 只巨大幼崽(累计重量分)
 * 到了最大档 / 背包没巨大幼崽 / 没空栏 → 如实返回, 不乱放。
 */
async function runHugeOnce(opts = {}) {
    const mode = normalizeMode(opts.mode);
    if (!MODE_CATEGORIES[mode].huge) return { ok: true, skipReason: 'off', reason: '巨大图鉴未开启', placed: 0 };
    const huge = await getHugeStatus({ accountId: opts.accountId });
    if (!huge.ok) return { ok: false, reason: huge.reason, placed: 0 };
    if (!huge.next) return { ok: true, skipReason: 'max-tier', reason: `重量分 ${huge.score} 已到最大档`, placed: 0 };
    const giants = await getBagGiantCubs();
    if (!giants.length) return { ok: true, skipReason: 'no-giant', reason: `下一档还差 ${huge.next.remaining} 分, 但背包里没有巨大幼崽(只能靠变异)`, placed: 0 };
    const slots = await getFreeSlots();
    if (!slots.ok || slots.total <= 0) return { ok: true, skipReason: 'no-slot', reason: '牧场没有空栏位', placed: 0 };
    const cub = giants[0];
    let placed = null;
    try { placed = await require('./ranch').placeAnimal(cub.id); } catch (e) {
        return { ok: false, reason: `放巨大幼崽失败: ${String((e && e.message) || e).slice(0, 60)}`, placed: 0 };
    }
    const okPlaced = !!(placed && placed.ok);
    if (okPlaced) {
        const state = loadPlanState(opts.accountId);
        state.attempted.huge = { at: Date.now(), tier: huge.next.level, cubId: cub.id, kind: 'huge' };
        savePlanState(opts.accountId, state);
        log('牧场图鉴', `巨大图鉴计划: 放下 ${cub.name} ×1 (下一档 #${huge.next.level} 还差 ${huge.next.remaining} 分)`, {
            module: 'ranch', event: '牧场图鉴计划', result: 'ok', tier: huge.next.level, cubId: cub.id,
        });
    }
    return { ok: true, mode, placed: okPlaced ? 1 : 0, cub, next: huge.next };
}

/** 手动跑一轮: 普通优先(按用户规则一路只做一类), 普通做完再看巨大 */
async function runPlanOnce(opts = {}) {
    const mode = normalizeMode(opts.mode);
    const cats = MODE_CATEGORIES[mode];
    if (!cats.normal && !cats.huge) return { ok: true, skipReason: 'off', reason: '牧场图鉴计划未开启', done: [] };
    const done = [];
    if (cats.normal) {
        const r = await runNormalOnce(opts);
        if (r.ok && r.bought) done.push(r);
        else if (done.length === 0 && !cats.huge) return { ok: r.ok, skipReason: r.skipReason, reason: r.reason, done };
        else done.push(r);
    }
    if (cats.huge) {
        const r = await runHugeOnce(opts);
        done.push(r);
    }
    return { ok: true, mode, done };
}

/**
 * 收获/回填: 图鉴里 planted=true 的记进 done(永不再做)并清掉 attempted。
 */
async function syncRanchActivated(opts = {}) {
    const mode = normalizeMode(opts.mode);
    if (!MODE_CATEGORIES[mode].normal) return { ok: true, synced: 0 };
    const state = loadPlanState(opts.accountId);
    let reply = null;
    try { reply = await require('./illustrated').getIllustratedList({ listType: LIST_TYPE_RANCH }); } catch { return { ok: false, synced: 0 }; }
    let synced = 0;
    for (const it of (Array.isArray(reply && reply.items) ? reply.items : [])) {
        if (!it.planted) continue;
        const key = String(toNum(it.seed_id));
        if (!state.done[key]) { state.done[key] = Date.now(); synced += 1; }
        if (state.attempted[key]) delete state.attempted[key];
    }
    if (synced > 0) savePlanState(opts.accountId, state);
    return { ok: true, synced, doneCount: Object.keys(state.done).length, attemptedCount: Object.keys(state.attempted).length };
}

module.exports = {
    MODES,
    MODE_LABELS,
    MODE_CATEGORIES,
    LIST_TYPE_RANCH,
    normalizeMode,
    isGiantCubId,
    resolveAnimalByEntryId,
    collectRanchTargets,
    getHugeStatus,
    getRanchPlanStatus,
    pickTargetForBuy,
    recordBought,
    runNormalOnce,
    runHugeOnce,
    runPlanOnce,
    syncRanchActivated,
    loadPlanState,
    savePlanState,
};