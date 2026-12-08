/**
 * 图鉴激活计划回归测试 (2026-12-08)
 *
 * 用户口径(三条, 改代码别改口径):
 *   1) 空地优先种「图鉴里还没激活」的作物(普通图鉴 list_type=1 / 黄金图鉴 list_type=2)
 *   2) 别一次性买一堆种同一个 —— 一个目标只买 1 颗种子、只占 1 块地
 *   3) 种一次就不要再种 —— 图鉴要收到手才激活, 同一个目标反复种是白花钱
 *
 * 锁住不变量:
 *   1) 已激活(planted=true)的条目不进目标清单; Plant.json 查不到的只报告不动手
 *   2) 黄金条目没种子时 → 退到同名基础作物(kind=mutation), 用基础作物的种子
 *   3) runPlanOnce: 买 1 颗(count 参数必须是 1) → 种 1 块 → 落盘 attempted
 *   4) 同目标第二轮: 不再买、不再种(skipReason=no-target)
 *   5) syncActivated: 图鉴里 planted=true → done(永不再种) 且清掉 attempted
 */
const path = require('node:path');
const fs = require('node:fs');

const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
process.env.FARM_ACCOUNT_ID = 'illustrated-plan-test';
const DATA_DIR = isolateDataDir(SB, 'illustrated-plan-test');

const ill = require(path.join(SB, 'src/services/illustrated'));
const farm = require(path.join(SB, 'src/services/farm'));
const plan = require(path.join(SB, 'src/services/illustrated-plan'));

// ===== 图鉴夹具(真实 id: 40072 榛子 seed=20072 / 40112 风信子 / 1040112 黄金·风信子 无种子) =====
const LISTS = {
    1: [
        { seed_id: 40072, planted: false, planted_count: 0, harvest_count: 0 },  // 有种子 → 直接种
        { seed_id: 40112, planted: true, planted_count: 3, harvest_count: 3 },   // 已激活 → 不进清单
        { seed_id: 999999, planted: false },                                    // Plant.json 没有 → unknown
    ],
    2: [
        { seed_id: 1040112, planted: false },                                   // 黄金·风信子 → 靠风信子变异
    ],
};
const calls = { list: [], shop: 0, bag: 0, buy: [], plant: [] };

ill.getIllustratedList = async ({ listType }) => {
    calls.list.push(Number(listType));
    return { ok: true, items: (LISTS[listType] || []).map(x => ({ ...x })) };
};
farm.getShopInfo = async (shopType) => {
    calls.shop += 1;
    return {
        shop_type: shopType,
        goods_list: [
            // 商店 item_id 是**种子 id**(不是果实 id): 榛子种子 20072
            { id: 9001, item_id: 20072, price: 120, unlocked: true, limit_count: 0, bought_num: 0, conds: [{ type: 1, param: 5 }] },
            { id: 9002, item_id: 20112, price: 300, unlocked: true, limit_count: 0, bought_num: 0, conds: [{ type: 1, param: 30 }] },
            { id: 9003, item_id: 20073, price: 80, unlocked: true, limit_count: 3, bought_num: 3, conds: [] },  // 限购满 → blocked
        ],
    };
};
farm.getBagSeedsForPlan = async () => {
    calls.bag += 1;
    return [];
};
farm.buySeed = async (goodsId, count, price) => {
    calls.buy.push({ goodsId, count, price });
    return { ok: true };
};
farm.plantSeeds = async (seedId, landIds) => {
    calls.plant.push({ seedId, landIds: [...landIds] });
    return { planted: true, occupiedLandIds: [...landIds] };
};

const statePath = () => path.join(DATA_DIR, 'illustrated-plan', 'illustrated-plan-test.json');
const readState = () => JSON.parse(fs.readFileSync(statePath(), 'utf8'));

(async () => {
    section('模式归一化');
    check('normalizeMode 认大小写', plan.normalizeMode('NORMAL') === 'normal', plan.normalizeMode('NORMAL'));
    check('normalizeMode 未知值 → off', plan.normalizeMode('xxx') === 'off');
    check('normalizeMode 空 → off', plan.normalizeMode('') === 'off');
    check('both 同时含两类', plan.MODE_CATEGORIES.both.length === 2);

    section('目标收集: 已激活不进清单 / 查不到只报告 / 黄金退基础作物');
    const collected = await plan.collectTargets([1], { accountId: 'illustrated-plan-test' });
    const normalRows = collected.targets;
    check('普通图鉴收到 2 条未激活', normalRows.length === 2, normalRows.map(r => r.entryId));
    check('已激活的 40112 被排除', !normalRows.some(r => r.entryId === 40112));
    const hazel = normalRows.find(r => r.entryId === 40072);
    check('40072 榛子 → kind=seed, seedId=20072', !!hazel && hazel.kind === 'seed' && hazel.seedId === 20072, hazel);
    const ghost = normalRows.find(r => r.entryId === 999999);
    check('999999 → kind=unknown 且没有种子', !!ghost && ghost.kind === 'unknown' && ghost.seedId === 0, ghost);

    const goldCollected = await plan.collectTargets([2], { accountId: 'illustrated-plan-test' });
    const gold = goldCollected.targets.find(r => r.entryId === 1040112);
    check('黄金·风信子 → kind=mutation', !!gold && gold.kind === 'mutation', gold);
    check('变异走基础作物风信子的种子 20112', !!gold && gold.seedId === 20112, gold && gold.seedId);
    check('变异记录 viaBase', !!gold && gold.viaBase === '风信子', gold && gold.viaBase);

    section('计划总览: 能种的排前面 / 卡住的给原因');
    const status = await plan.getPlanStatus({ mode: 'normal', accountId: 'illustrated-plan-test', level: 200 });
    check('stats 普通图鉴 plantable=1 unknown=1', status.stats[1].plantable === 1 && status.stats[1].unknown === 1, status.stats[1]);
    check('ready=1 blocked=1', status.ready === 1 && status.blocked === 1, { ready: status.ready, blocked: status.blocked });
    check('能种的排在第一个', status.targets[0].entryId === 40072, status.targets.map(t => t.entryId));
    check('unknown 条目给出 blocked 原因', !!status.targets.find(t => t.entryId === 999999).blocked);

    section('跑一轮: 只买 1 颗 / 只种 1 块');
    const run1 = await plan.runPlanOnce({
        mode: 'normal', accountId: 'illustrated-plan-test', emptyLandIds: [11, 12, 13], level: 200,
    });
    check('种下 1 个目标', run1.planted.length === 1, run1.planted);
    check('种的是榛子(40072/种子20072)', run1.planted[0].entryId === 40072 && run1.planted[0].seedId === 20072, run1.planted[0]);
    check('只买 1 次, count 必须是 1(不许一次买一堆)', calls.buy.length === 1 && calls.buy[0].count === 1, calls.buy);
    check('买的是榛子商品 9001, 价 120', calls.buy[0].goodsId === 9001 && calls.buy[0].price === 120, calls.buy[0]);
    check('只种 1 块地 #11', calls.plant.length === 1 && calls.plant[0].landIds.length === 1 && calls.plant[0].landIds[0] === 11, calls.plant);
    check('剩余空地 12/13 交回调用方', JSON.stringify(run1.remainingLandIds) === JSON.stringify([12, 13]), run1.remainingLandIds);

    const st1 = readState();
    check('attempted 落盘 40072', !!st1.attempted['40072'], st1.attempted);
    check('attempted 记了地号和种子', st1.attempted['40072'].landId === 11 && st1.attempted['40072'].seedId === 20072, st1.attempted['40072']);

    section('种过的目标第二轮不再种(白花钱)');
    const run2 = await plan.runPlanOnce({
        mode: 'normal', accountId: 'illustrated-plan-test', emptyLandIds: [12, 13], level: 200,
    });
    check('第二轮 skipReason=no-target', run2.skipReason === 'no-target', run2.skipReason);
    check('第二轮没再买种子', calls.buy.length === 1, calls.buy.length);
    check('第二轮没再种', calls.plant.length === 1, calls.plant.length);

    const status2 = await plan.getPlanStatus({ mode: 'normal', accountId: 'illustrated-plan-test', level: 200 });
    check('总览里 40072 标成已种过', status2.attempted === 1, status2.attempted);
    check('总览剩余目标只剩 unknown 那条', status2.remaining === 1, status2.remaining);

    section('关闭时绝不动手');
    const runOff = await plan.runPlanOnce({ mode: 'off', accountId: 'illustrated-plan-test', emptyLandIds: [12], level: 200 });
    check('off → skipReason=off', runOff.skipReason === 'off', runOff.skipReason);
    check('off 不买不种', calls.buy.length === 1 && calls.plant.length === 1);

    section('同步已激活: 图鉴说激活了就永不再种');
    LISTS[1][0].planted = true;   // 服务端: 榛子图鉴已激活
    const synced = await plan.syncActivated({ mode: 'normal', accountId: 'illustrated-plan-test' });
    // 2 个: 刚激活的 40072 + 一开始就激活但没记过的 40112
    check('同步记下 2 个新激活', synced.synced === 2, synced);
    const st2 = readState();
    check('done 里有 40072', !!st2.done['40072'], st2.done);
    check('attempted 被清掉(已激活不用再赌)', !st2.attempted['40072'], st2.attempted);

    finish();
})().catch((e) => {
    console.error('测试异常:', e && e.stack ? e.stack : e);
    process.exit(1);
});
