/**
 * 牧场图鉴激活计划回归测试 (2026-12-08)
 *
 * 用户口径(与农场图鉴同一组规则):
 *   1) 优先处理「图鉴里还没激活」的动物(普通图鉴 101) / 重量档位(巨大图鉴)
 *   2) 一个目标只买 1 只幼崽、只占 1 个栏位; 巨大图鉴下一档没到才放 1 只巨大幼崽
 *   3) 做过的目标不再做 —— 图鉴要收到手才激活, 反复做是白花钱
 *
 * 锁住不变量:
 *   1) 图鉴条目(产物 id 2060001) → 动物配置(60001 鸡) → 幼崽商品(goods 10002)
 *   2) 已激活(planted=true)的条目不进清单; 查不到的只报告不动手
 *   3) autoBuyCubs 用的 pickTargetForBuy: 只在可买列表里挑, 挑不到回 null(不挡正常购买)
 *   4) runNormalOnce: 买 1 只(count=1) → 立即入栏 → 落盘 attempted
 *   5) 同目标第二轮不再买(白花钱)
 *   6) 巨大图鉴: 重量分档位 → 下一档没到才放; 到最大档就不放
 *   7) syncRanchActivated: 图鉴 planted=true → done(永不再做) 且清 attempted
 */
const path = require('node:path');
const fs = require('node:fs');

const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
process.env.FARM_ACCOUNT_ID = 'ranch-plan-test';
const DATA_DIR = isolateDataDir(SB, 'ranch-plan-test');

const ill = require(path.join(SB, 'src/services/illustrated'));
const ranch = require(path.join(SB, 'src/services/ranch'));
const warehouse = require(path.join(SB, 'src/services/warehouse'));
const ranchPlan = require(path.join(SB, 'src/services/ranch-plan'));

// ===== 图鉴夹具(真实 id: 2060001=鸡蛋 对应动物 60001 鸡; 2070012=羊驼毛 已激活) =====
const LISTS = {
    101: [
        { seed_id: 2060001, planted: false },   // 鸡 → 未激活 → 该买鸡崽
        { seed_id: 2070012, planted: true },    // 已激活 → 不进清单
        { seed_id: 999999, planted: false },    // MCAnimalConfig 没有 → 只报告
    ],
};
const calls = { list: 0, shop: 0, buy: [], place: [], weight: 0, bag: 0, overview: 0 };

ill.getIllustratedList = async ({ listType }) => {
    calls.list += 1;
    return { ok: true, items: (LISTS[listType] || []).map(x => ({ ...x })) };
};
ranch.getCubShop = async () => {
    calls.shop += 1;
    return [
        { goodsId: 10002, animalId: 60001, name: '鸡', price: 2, unlocked: true, requiredLevel: 1, remaining: null, housing: '窝' },
        { goodsId: 10012, animalId: 60011, name: '火鸡', price: 30, unlocked: true, requiredLevel: 2, remaining: null, housing: '窝' },
    ];
};
ranch.buyCubByGoods = async (goodsId, count) => {
    calls.buy.push({ goodsId, count });
    return { ok: true, bought: count, spent: 2, name: '鸡', price: 2 };
};
ranch.placeAnimal = async (cubItemId) => {
    calls.place.push(toNum(cubItemId));
    return { ok: true };
};
ranch.getRanchOverview = async () => {
    calls.overview += 1;
    return { coopCount: 2, penCount: 0, animals: [] };
};
ranch.getRanchWeightScore = async () => {
    calls.weight += 1;
    return {
        score: 25,
        tiers: [
            { level: 1, requiredWeight: 20, claimable: true, rewards: [] },
            { level: 2, requiredWeight: 40, claimable: false, rewards: [] },
        ],
    };
};
warehouse.getRanchBagItems = async () => {
    calls.bag += 1;
    return [{ id: 65001, count: 2 }];   // 背包里的窝巨大幼崽
};

function toNum(v) { return Number(v) || 0; }

const statePath = () => path.join(DATA_DIR, 'ranch-plan', 'ranch-plan-test.json');
const readState = () => JSON.parse(fs.readFileSync(statePath(), 'utf8'));

(async () => {
    section('模式归一化');
    check('normalizeMode 认大小写', ranchPlan.normalizeMode('HUGE') === 'huge', ranchPlan.normalizeMode('HUGE'));
    check('normalizeMode 未知值 → off', ranchPlan.normalizeMode('xxx') === 'off');
    check('both 同时含两类', ranchPlan.MODE_CATEGORIES.both.normal && ranchPlan.MODE_CATEGORIES.both.huge);

    section('图鉴条目 → 动物 → 幼崽');
    const chicken = ranchPlan.resolveAnimalByEntryId(2060001);
    check('2060001 → 动物 60001 鸡', !!chicken && chicken.animalId === 60001 && chicken.name === '鸡', chicken);
    check('幼崽 id 60001, 栏舍窝', !!chicken && chicken.cubItemId === 60001 && chicken.housing === '窝', chicken);
    check('查不到的条目 → null', ranchPlan.resolveAnimalByEntryId(999999) === null);
    check('65xxx/75xxx 才是巨大幼崽', ranchPlan.isGiantCubId(65001) && ranchPlan.isGiantCubId(75006) && !ranchPlan.isGiantCubId(60001));

    section('目标收集: 已激活不进清单 / 查不到只报告');
    const collected = await ranchPlan.collectRanchTargets({ accountId: 'ranch-plan-test' });
    check('只收到 1 个可做目标(鸡)', collected.targets.length === 1 && collected.targets[0].entryId === 2060001, collected.targets);
    check('已激活 2070012 被排除', !collected.targets.some(t => t.entryId === 2070012));
    check('stats: activated=1 unknown=1', collected.stats.activated === 1 && collected.stats.unknown === 1, collected.stats);

    section('计划总览(普通图鉴)');
    const status = await ranchPlan.getRanchPlanStatus({ mode: 'normal', accountId: 'ranch-plan-test' });
    check('normal.ready=1 blocked=0', status.normal.ready === 1 && status.normal.blocked === 0, { ready: status.normal.ready, blocked: status.normal.blocked });
    check('目标带出 goods 10002 / 价 2', status.normal.targets[0].goodsId === 10002 && status.normal.targets[0].price === 2, status.normal.targets[0]);
    check('huge 关闭时为空', status.huge === null);

    section('autoBuyCubs 用的选目标: 只在可买列表里挑');
    const shopUsable = [{ goodsId: 10012, animalId: 60011, price: 30 }];   // 没有鸡崽
    const none = await ranchPlan.pickTargetForBuy(shopUsable, { mode: 'normal', accountId: 'ranch-plan-test' });
    check('目标不在可买列表 → null(不挡正常购买)', none === null, none);
    const pick = await ranchPlan.pickTargetForBuy(
        [{ goodsId: 10002, animalId: 60001, price: 2 }], { mode: 'normal', accountId: 'ranch-plan-test' });
    check('挑到鸡崽 goods 10002', !!pick && pick.goodsId === 10002 && pick.entryId === 2060001, pick);
    check('off 模式不挑', (await ranchPlan.pickTargetForBuy([{ goodsId: 10002, animalId: 60001 }], { mode: 'off' })) === null);

    section('跑一轮普通图鉴: 只买 1 只 + 立即入栏 + 记账');
    const run1 = await ranchPlan.runNormalOnce({ mode: 'normal', accountId: 'ranch-plan-test' });
    check('买下 1 只', run1.ok && run1.bought === 1, run1);
    check('只买 1 次且 count=1(不许一次买一堆)', calls.buy.length === 1 && calls.buy[0].count === 1, calls.buy);
    check('买的是 goods 10002(鸡崽)', calls.buy[0].goodsId === 10002, calls.buy[0]);
    check('立即入栏 60001', calls.place.length === 1 && calls.place[0] === 60001, calls.place);
    const st1 = readState();
    check('attempted 落盘 2060001', !!st1.attempted['2060001'], st1.attempted);

    section('同目标第二轮不再买');
    const run2 = await ranchPlan.runNormalOnce({ mode: 'normal', accountId: 'ranch-plan-test' });
    check('第二轮 no-target', run2.skipReason === 'no-target', run2.skipReason);
    check('第二轮没再买', calls.buy.length === 1, calls.buy.length);
    check('第二轮没再入栏', calls.place.length === 1, calls.place.length);

    section('巨大图鉴: 重量分档位');
    const huge = await ranchPlan.getHugeStatus({ accountId: 'ranch-plan-test' });
    check('当前重量分 25', huge.score === 25, huge.score);
    check('下一档 #2 还差 15 分', huge.next && huge.next.level === 2 && huge.next.remaining === 15, huge.next);
    check('已可领 1 档', huge.claimable === 1, huge.claimable);
    check('重量分查询有节流(60s 内复用)', calls.weight === 1, calls.weight);

    const hugeRun = await ranchPlan.runHugeOnce({ mode: 'huge', accountId: 'ranch-plan-test' });
    check('下一档没到 → 放 1 只巨大幼崽 65001', hugeRun.ok && hugeRun.placed === 1, hugeRun);
    check('放的是 65001', calls.place[calls.place.length - 1] === 65001, calls.place);

    section('巨大图鉴: 到最大档就不放');
    ranch.getRanchWeightScore = async () => ({
        score: 400,
        tiers: [{ level: 1, requiredWeight: 20, claimable: true }, { level: 2, requiredWeight: 40, claimable: true }],
    });
    const maxRun = await ranchPlan.runHugeOnce({ mode: 'huge', accountId: 'ranch-plan-test-max' });
    check('到最大档 → max-tier, 不放', maxRun.skipReason === 'max-tier' && maxRun.placed === 0, maxRun);

    section('同步已激活: 图鉴说激活了就永不再做');
    LISTS[101][0].planted = true;
    const synced = await ranchPlan.syncRanchActivated({ mode: 'normal', accountId: 'ranch-plan-test' });
    check('同步记下 2 个(2060001 + 2070012)', synced.synced === 2, synced);
    const st2 = readState();
    check('done 里有 2060001', !!st2.done['2060001'], st2.done);
    check('attempted 被清掉', !st2.attempted['2060001'], st2.attempted);

    section('关闭时绝不动手');
    const offRun = await ranchPlan.runPlanOnce({ mode: 'off', accountId: 'ranch-plan-test' });
    check('off → skipReason=off', offRun.skipReason === 'off', offRun.skipReason);
    const buyBefore = calls.buy.length;
    await ranchPlan.runNormalOnce({ mode: 'off', accountId: 'ranch-plan-test' });
    check('off 不买不放置', calls.buy.length === buyBefore);

    finish();
})().catch((e) => {
    console.error('测试异常:', e && e.stack ? e.stack : e);
    process.exit(1);
});