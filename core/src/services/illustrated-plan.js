/**
 * 图鉴激活计划 —— 优先把「没激活的图鉴」一个个种出来
 *
 * 用户口径(2026-12-08):
 *   1) 看未激活的图鉴, 优先种它们, 排在正常种植策略前面
 *   2) 别一次性买一堆种同一个 —— 每个目标只买 1 颗种子、只占 1 块地
 *   3) 种一次就不要再种了 —— 图鉴不是"种下就激活", 得**收到手**才激活;
 *      所以同一个目标反复种是白花钱, 见过一次就记进 attempted, 永不再种
 *
 * 图鉴两类(GetIllustratedListV2 的 list_type, 2026-12-08 线上实测):
 *   1 = 普通图鉴(153+ 条, 条目里是**果实 id**, 如 40072 榛子)
 *   2 = 黄金图鉴(90 条, 条目 id 也是果实 id, 如 1040112 = 黄金·风信子)
 *
 * 黄金图鉴的特殊性: 黄金·作物基本没有种子(82 个黄金条目里只有 黄金果 有 seed_id),
 *   只能靠种基础作物时**变异**出来。所以黄金目标分两种:
 *     kind='seed'     有种子, 直接买来种(普通图鉴都是这种)
 *     kind='mutation' 没种子, 改种它的基础作物(去掉「黄金·」前缀同名的那支)赌变异
 *     kind='unknown'  Plant.json 里查不到(客户端配置比服务端旧), 只报告不动手
 *
 * 想让它生效: 设置里 illustratedPlanMode = normal | golden | both(默认 off)。
 */

const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');
const { getPlantGrowTime, getAllSeeds } = require('../config/gameConfig');
const { toNum, toInt, log, logWarn } = require('../utils/utils');
// 懒取(不在模块顶层解构): 测试要能替换 illustrated.getIllustratedList 而不改生产代码
function getIllustratedList(args) {
    return require('./illustrated').getIllustratedList(args);
}

const LIST_TYPE = { NORMAL: 1, GOLDEN: 2 };
const LIST_TYPE_NAME = { 1: '普通图鉴', 2: '黄金图鉴' };
/** 计划模式 → 要处理的图鉴类别 */
const MODE_CATEGORIES = {
    off: [],
    normal: [LIST_TYPE.NORMAL],
    golden: [LIST_TYPE.GOLDEN],
    both: [LIST_TYPE.NORMAL, LIST_TYPE.GOLDEN],
};
const MODE_LABELS = { off: '关闭', normal: '只做普通图鉴', golden: '只做黄金图鉴', both: '普通 + 黄金' };
/** 一轮最多种几个目标(用户要求: 别一次性买一堆) */
const DEFAULT_MAX_PER_ROUND = 1;

function normalizeMode(mode) {
    const m = String(mode || 'off').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(MODE_CATEGORIES, m) ? m : 'off';
}

// ===== 索引: 果实 id / 植物 id / 种子 id → 植物配置 =====
let indexCache = null;
function buildIndex() {
    if (indexCache) return indexCache;
    const byFruit = new Map();
    const byPlant = new Map();
    const bySeed = new Map();
    const byName = new Map();
    let list = [];
    try {
        list = getAllSeeds() || [];
        // getAllSeeds() 返回种子视图(可能不含 fruit), 统一回原始 Plant.json 更稳
    } catch { list = []; }
    try {
        // eslint-disable-next-line global-require
        const plants = require('../gameConfig/Plant.json');
        list = Array.isArray(plants) ? plants : [];
    } catch { /* 用 getAllSeeds 的兜底 */ }
    for (const p of list) {
        if (!p) continue;
        if (p.id) byPlant.set(Number(p.id), p);
        if (p.seed_id) bySeed.set(Number(p.seed_id), p);
        if (p.fruit && p.fruit.id) byFruit.set(Number(p.fruit.id), p);
        if (p.name) byName.set(String(p.name), p);
    }
    indexCache = { byFruit, byPlant, bySeed, byName };
    return indexCache;
}

/** 图鉴条目 id → 植物配置(条目 id 是果实 id, 兼容植物 id / 种子 id) */
function resolvePlantByEntryId(entryId) {
    const { byFruit, byPlant, bySeed } = buildIndex();
    const id = toNum(entryId);
    return byFruit.get(id) || byPlant.get(id) || bySeed.get(id) || null;
}

/** 黄金·xxx → 同名基础作物(黄金果 这种查不到就返回 null) */
function resolveBasePlant(plant) {
    if (!plant || !plant.name) return null;
    const base = String(plant.name).replace(/^黄金[·・]/, '');
    if (!base || base === plant.name) return null;
    const { byName } = buildIndex();
    return byName.get(base) || null;
}

// ===== 计划状态落盘 =====
function stateFile(accountId) {
    const acc = String(accountId || process.env.FARM_ACCOUNT_ID || 'default');
    return getDataFile(require('node:path').join('illustrated-plan', `${acc}.json`));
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
        logWarn('图鉴', `计划状态落盘失败: ${e.message}`, { module: 'farm', event: '图鉴计划', result: 'error' });
        return false;
    }
}

// ===== 目标收集 =====
/**
 * 拉图鉴 → 未激活条目 → 解析成可执行目标
 *
 * @param {number[]} listTypes
 * @param {{accountId?:string}} [opts]
 * @returns {Promise<{ok:boolean, targets:object[], stats:object, reason?:string}>}
 */
async function collectTargets(listTypes, opts = {}) {
    const accountId = opts.accountId;
    const state = loadPlanState(accountId);
    const targets = [];
    const stats = {};
    let anyOk = false;
    for (const listType of listTypes) {
        let reply = null;
        try {
            reply = await getIllustratedList({ listType });
        } catch (e) {
            stats[listType] = { ok: false, reason: String((e && e.message) || e).slice(0, 80) };
            continue;
        }
        anyOk = true;
        const items = Array.isArray(reply && reply.items) ? reply.items : [];
        const unactivated = items.filter(it => !it.planted);
        const rows = [];
        for (const it of unactivated) {
            const entryId = toNum(it.seed_id);
            if (!entryId) continue;
            const key = String(entryId);
            if (state.done[key]) continue;                    // 已激活过 → 永不再种
            const plant = resolvePlantByEntryId(entryId);
            let kind = 'unknown';
            let seedId = 0;
            let name = plant && plant.name ? String(plant.name) : `#${entryId}`;
            let viaBase = null;
            if (plant) {
                if (plant.seed_id) {
                    kind = 'seed';
                    seedId = toNum(plant.seed_id);
                } else {
                    const base = resolveBasePlant(plant);
                    if (base && base.seed_id) {
                        kind = 'mutation';
                        seedId = toNum(base.seed_id);
                        viaBase = String(base.name);
                        name = `${plant.name}(靠 ${base.name} 变异)`;
                    }
                }
            }
            const attempted = state.attempted[key] || null;
            rows.push({
                listType,
                listTypeName: LIST_TYPE_NAME[listType] || `类别${listType}`,
                entryId,
                name,
                kind,
                seedId,
                viaBase,
                plantId: plant ? toNum(plant.id) : 0,
                growSec: plant ? (toNum(getPlantGrowTime(toNum(plant.id), null)) || 0) : 0,
                // 占几块地(2x2/4x4 作物): Plant.json 的 size, 缺省 1
                size: plant ? Math.max(1, toNum(plant.size) || 1) : 1,
                attempted: !!attempted,
                attemptedAt: attempted ? toNum(attempted.at) || 0 : 0,
                attemptedLandId: attempted ? toNum(attempted.landId) || 0 : 0,
            });
        }
        targets.push(...rows);
        stats[listType] = {
            ok: true,
            listTypeName: LIST_TYPE_NAME[listType] || '',
            total: items.length,
            activated: items.length - unactivated.length,
            unactivated: unactivated.length,
            plantable: rows.filter(r => r.kind === 'seed').length,
            mutation: rows.filter(r => r.kind === 'mutation').length,
            unknown: rows.filter(r => r.kind === 'unknown').length,
            pending: rows.filter(r => !r.attempted).length,
            attempted: rows.filter(r => r.attempted).length,
        };
    }
    return { ok: anyOk, targets, stats, reason: anyOk ? '' : '图鉴查询失败' };
}

/** 商店里的种子: seedId → {goodsId, price, requiredLevel, buyable, reason} */
async function getShopSeedMap() {
    // 懒加载, 避免 farm ↔ illustrated-plan 循环依赖在模块初始化期炸掉
    const farm = require('./farm');
    const map = new Map();
    let reply = null;
    try {
        reply = await farm.getShopInfo(2);
    } catch (e) {
        return { ok: false, map, reason: `查种子商店失败: ${String((e && e.message) || e).slice(0, 60)}` };
    }
    const list = Array.isArray(reply && reply.goods_list) ? reply.goods_list : [];
    for (const g of list) {
        const seedId = toNum(g.item_id);
        if (!seedId) continue;
        const limitCount = toNum(g.limit_count);
        const bought = toNum(g.bought_num);
        let reason = '';
        if (!g.unlocked) reason = '未解锁';
        else if (limitCount > 0 && bought >= limitCount) reason = '今日限购已满';
        map.set(seedId, {
            goodsId: toNum(g.id),
            price: toNum(g.price),
            requiredLevel: (Array.isArray(g.conds) ? g.conds : [])
                .filter(c => toNum(c.type) === 1)
                .reduce((m, c) => Math.max(m, toNum(c.param) || 0), 0),
            buyable: !reason,
            reason,
        });
    }
    return { ok: true, map, reason: '' };
}

/**
 * 计划总览(面板用): 未激活清单 + 每条的可行性
 *
 * @param {{mode?:string, accountId?:string, level?:number}} [opts]
 */
async function getPlanStatus(opts = {}) {
    const mode = normalizeMode(opts.mode);
    const listTypes = MODE_CATEGORIES[mode];
    const state = loadPlanState(opts.accountId);
    if (!listTypes.length) {
        return { ok: true, mode, modeLabel: MODE_LABELS[mode], enabled: false, stats: {}, targets: [], state };
    }
    const collected = await collectTargets(listTypes, { accountId: opts.accountId });
    if (!collected.ok) {
        return { ok: false, mode, modeLabel: MODE_LABELS[mode], enabled: true, reason: collected.reason, stats: collected.stats, targets: [], state };
    }
    const shop = await getShopSeedMap();
    const level = toNum(opts.level) || 0;
    const bagSeeds = new Map();
    try {
        const farm = require('./farm');
        const seeds = await farm.getBagSeedsForPlan();
        for (const s of (Array.isArray(seeds) ? seeds : [])) bagSeeds.set(toNum(s.seedId), toNum(s.count));
    } catch { /* 背包读不到就只看商店 */ }

    const targets = collected.targets.map((t) => {
        const shopInfo = t.seedId ? shop.map.get(t.seedId) : null;
        const inBag = t.seedId ? (bagSeeds.get(t.seedId) || 0) : 0;
        let blocked = '';
        if (t.kind === 'unknown') blocked = 'Plant.json 里没有这支作物(客户端配置旧)';
        else if (!t.seedId) blocked = '既没种子也找不到基础作物';
        else if (inBag <= 0 && !shopInfo) blocked = '商店没有这个种子';
        else if (inBag <= 0 && shopInfo && !shopInfo.buyable) blocked = shopInfo.reason;
        else if (inBag <= 0 && shopInfo && shopInfo.requiredLevel > level && level > 0) blocked = `需要 ${shopInfo.requiredLevel} 级`;
        return {
            ...t,
            inBag,
            price: shopInfo ? shopInfo.price : 0,
            buyable: !!shopInfo && shopInfo.buyable,
            blocked,
            ready: !blocked && !t.attempted,
        };
    });
    // 能立刻种 > 只能赌变异 > 其它; 同档按生长时间短的先来
    const rank = t => (t.ready ? 0 : 1) * 10 + (t.kind === 'seed' ? 0 : t.kind === 'mutation' ? 1 : 2);
    targets.sort((a, b) => (rank(a) - rank(b)) || (a.growSec - b.growSec) || (a.price - b.price));
    return {
        ok: true,
        mode,
        modeLabel: MODE_LABELS[mode],
        enabled: true,
        shopOk: shop.ok,
        stats: collected.stats,
        remaining: targets.filter(t => !t.attempted).length,
        ready: targets.filter(t => t.ready && t.kind === 'seed').length,
        mutation: targets.filter(t => t.ready && t.kind === 'mutation').length,
        blocked: targets.filter(t => t.blocked).length,
        attempted: targets.filter(t => t.attempted).length,
        done: Object.keys(state.done || {}).length,
        targets,
        state,
    };
}

/**
 * 挑一个目标种下去: 买 1 颗种子 → 种 1 块地 → 记账
 *
 * 用户要求: 一次只买一颗、只占一块地; 同一个目标只种一次(见过就记 attempted)。
 *
 * @param {{accountId?:string, mode?:string, emptyLandIds:number[], maxTargets?:number, level?:number}} opts
 */
async function runPlanOnce(opts = {}) {
    const mode = normalizeMode(opts.mode);
    const listTypes = MODE_CATEGORIES[mode];
    if (!listTypes.length) return { ok: true, skipReason: 'off', reason: '图鉴计划未开启', planted: [], skipped: [] };
    const emptyLandIds = (Array.isArray(opts.emptyLandIds) ? opts.emptyLandIds : []).map(toNum).filter(Boolean);
    if (!emptyLandIds.length) return { ok: true, skipReason: 'no-land', reason: '没有空地', planted: [], skipped: [] };

    const collected = await collectTargets(listTypes, { accountId: opts.accountId });
    if (!collected.ok) return { ok: false, reason: collected.reason, planted: [], skipped: [] };
    const candidates = collected.targets.filter(t => !t.attempted && t.seedId);
    if (!candidates.length) {
        return { ok: true, skipReason: 'no-target', reason: '没有待种目标(都种过了)', planted: [], skipped: [] };
    }

    const shop = await getShopSeedMap();
    const farm = require('./farm');
    const state = loadPlanState(opts.accountId);
    const maxTargets = Math.max(1, Math.min(3, toInt(opts.maxTargets) || DEFAULT_MAX_PER_ROUND));
    const planted = [];
    const skippedList = [];
    let landPool = [...emptyLandIds];

    // 背包里已有的种子优先(不花钱), 然后按生长时间短的先来
    let bagSeeds = [];
    try { bagSeeds = await farm.getBagSeedsForPlan(); } catch { bagSeeds = []; }
    const bagCount = new Map((Array.isArray(bagSeeds) ? bagSeeds : []).map(s => [toNum(s.seedId), toNum(s.count)]));
    candidates.sort((a, b) => {
        const ab = (bagCount.get(a.seedId) || 0) > 0 ? 0 : 1;
        const bb = (bagCount.get(b.seedId) || 0) > 0 ? 0 : 1;
        return (ab - bb) || (a.growSec - b.growSec) || (a.entryId - b.entryId);
    });

    for (const t of candidates) {
        if (planted.length >= maxTargets) break;
        if (!landPool.length) { skippedList.push({ entryId: t.entryId, name: t.name, reason: '没有空地了' }); break; }

        const size = Math.max(1, toNum(t.size) || 1);
        const footprint = size * size;
        if (landPool.length < footprint) {
            skippedList.push({ entryId: t.entryId, name: t.name, reason: `需要 ${footprint} 块相邻空地, 当前 ${landPool.length}` });
            continue;
        }

        // 1) 种子: 背包有就用背包的, 否则买 1 颗
        const have = bagCount.get(t.seedId) || 0;
        if (have <= 0) {
            const shopInfo = shop.map.get(t.seedId);
            if (!shopInfo || !shopInfo.buyable) {
                skippedList.push({ entryId: t.entryId, name: t.name, reason: shopInfo ? shopInfo.reason || '商店不可买' : '商店没有这个种子' });
                continue;
            }
            const level = toNum(opts.level) || 0;
            if (level > 0 && shopInfo.requiredLevel > level) {
                skippedList.push({ entryId: t.entryId, name: t.name, reason: `需要 ${shopInfo.requiredLevel} 级` });
                continue;
            }
            try {
                await farm.buySeed(shopInfo.goodsId, 1, shopInfo.price);
            } catch (e) {
                skippedList.push({ entryId: t.entryId, name: t.name, reason: `买种子失败: ${String((e && e.message) || e).slice(0, 60)}` });
                continue;
            }
        }

        // 2) 种 1 块地(2x2 作物由服务端自动选副地块)
        const landId = landPool[0];
        let result = null;
        try {
            result = await farm.plantSeeds(t.seedId, [landId]);
        } catch (e) {
            skippedList.push({ entryId: t.entryId, name: t.name, reason: `种植失败: ${String((e && e.message) || e).slice(0, 60)}` });
            continue;
        }
        if (!result || !result.planted) {
            skippedList.push({ entryId: t.entryId, name: t.name, reason: '服务端没种上' });
            continue;
        }

        // 3) 记账: 种过就不再种(图鉴要收到手才激活, 反复种是白花钱)
        const key = String(t.entryId);
        state.attempted[key] = {
            at: Date.now(),
            landId,
            seedId: t.seedId,
            listType: t.listType,
            entryId: t.entryId,
            name: t.name,
            kind: t.kind,
        };
        savePlanState(opts.accountId, state);

        const occupied = Array.isArray(result.occupiedLandIds) && result.occupiedLandIds.length
            ? result.occupiedLandIds
            : [landId];
        landPool = landPool.filter(id => !occupied.includes(id));
        // landIds 带上整组占用(2x2 的主+副), 调用方(farm.autoPlantEmptyLands)要按它扣空地
        planted.push({ entryId: t.entryId, listType: t.listType, name: t.name, kind: t.kind, seedId: t.seedId, landId, landIds: occupied, count: 1 });
        log('图鉴', `图鉴计划: 种下 ${t.name} ×1 (种子${t.seedId}, 地#${landId}${t.kind === 'mutation' ? ', 等变异' : ''})`, {
            module: 'farm', event: '图鉴计划', result: 'ok', entryId: t.entryId, seedId: t.seedId, landId,
        });
    }

    return {
        ok: true,
        mode,
        modeLabel: MODE_LABELS[mode],
        planted,
        skipped: skippedList,
        remainingLandIds: landPool,
        attemptedCount: Object.keys(state.attempted).length,
    };
}

/**
 * 收薯/收获后回填: 图鉴里已经 planted=true 的目标记进 done(永不再种)
 * 由 runPlanOnce 之外的地方(面板/定时)调用, 只读图鉴列表, 不打游戏请求以外的东西。
 */
async function syncActivated(opts = {}) {
    const mode = normalizeMode(opts.mode);
    const listTypes = MODE_CATEGORIES[mode];
    if (!listTypes.length) return { ok: true, synced: 0 };
    const state = loadPlanState(opts.accountId);
    let synced = 0;
    for (const listType of listTypes) {
        let reply = null;
        try { reply = await getIllustratedList({ listType }); } catch { continue; }
        for (const it of (Array.isArray(reply && reply.items) ? reply.items : [])) {
            const key = String(toNum(it.seed_id));
            if (!it.planted) continue;
            if (!state.done[key]) {
                state.done[key] = Date.now();
                synced += 1;
            }
            if (state.attempted[key]) delete state.attempted[key];
        }
    }
    // 已激活但还没记 done 的(比如别的客户端种的)也补上
    if (synced > 0) savePlanState(opts.accountId, state);
    return { ok: true, synced, doneCount: Object.keys(state.done).length, attemptedCount: Object.keys(state.attempted).length };
}

module.exports = {
    LIST_TYPE,
    LIST_TYPE_NAME,
    MODE_CATEGORIES,
    MODE_LABELS,
    normalizeMode,
    resolvePlantByEntryId,
    collectTargets,
    getPlanStatus,
    runPlanOnce,
    syncActivated,
    loadPlanState,
    savePlanState,
};
