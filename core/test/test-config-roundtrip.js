/**
 * 设置保存往返测试 (2026-12-08)
 *
 * 为什么要有这个: 设置链路有四道独立白名单, 任何一道漏了都表现为
 * 「保存成功 → 回显变回默认值」或「保存了但 worker 不生效」:
 *   ① 前端 settingsPayload(web/src/stores/setting.ts)
 *   ② data-provider.js saveSettings 的 snapshot 对象
 *   ③ store.applyConfigSnapshot 的 ACCOUNT_CONFIG_NORMALIZERS 规格表
 *   ④ store.normalizeAccountConfig 的**逐字段搬运**(从 cloneAccountConfig(fallback) 起步)
 *   ⑤ runtime-state.js buildConfigSnapshotForAccount(config_sync 下发 worker)
 *
 * 线上 2026-12-08 就是 ④ 漏了 illustratedPlanMode: 设置里选「普通图鉴」保存成功,
 * 回显立刻变回「关闭」—— 因为每次 getAccountConfigSnapshot 都会重新 normalize,
 * 而 normalizeAccountConfig 从 fallback 起步再只搬它认识的字段。
 *
 * 本测试锁死 ③+④: applyConfigSnapshot 写进去的每个字段, 读回来必须还是那个值,
 * 而且再被别的保存动作 normalize 一次也不能掉。
 */
const path = require('node:path');

const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
isolateDataDir(SB, 'config-roundtrip-test');

const store = require(path.join(SB, 'src/models/store'));

const ACC = 'config-roundtrip-test';

// 每个字段都给一个**与默认值不同**的样本 —— 否则"没搬"和"搬了"看起来一样
const SAMPLES = {
    // 种子与种植
    plantingStrategy: 'max_profit',
    preferredSeedId: 20072,
    illustratedPlanMode: 'both',          // 2026-12-08 线上踩坑字段
    ranchIllustratedPlanMode: 'huge',     // 牧场图鉴(off/normal/huge/both)
    // bagSeedPriority / bagSeedFallbackStrategy 不在 getConfigSnapshot 里, 由 getter 断言(见下)
    plantSeedExclude: [20003],
    plantOrderRandom: true,
    plantDelaySeconds: 3,
    stealDelaySeconds: 7,
    // 牧场幼崽
    ranchCubStrategy: 'max_level',
    ranchCubFallbackStrategy: 'max_exp',
    ranchCubPriority: [10001],
    ranchCubExclude: [10002],
    // 防封号
    stealthEnabled: true,
    stealthOnlineMaxMinutes: 9,
    stealthWakeForRipe: false,
    // 夺宝 / 挑战书 / 礼包
    robMaxPerRun: 2,
    robDailyLimit: 33,
    buyBookEnabled: false,
    buyBookCount: 5,
    limitedPackEnabled: false,
    collectionEnabled: false,
    // 口令码 / 稀有商店
    giftCodeEnabled: false,
    giftCodes: ['ROUNDTRIP1'],
    refreshShopEnabled: false,
    refreshShopMaxRounds: 3,
    refreshShopMaxGoldPerSlot: 1234,
    // 以薯换福
    mapleSellMinTier: 2,
    mapleSellTargetGid: 1226530474,
    mapleAutoExchange: true,
    // 活动
    happyShareEnabled: false,
    sellGoldenFruit: true,
    adGiftEnabled: false,
    fireworkEnabled: true,
    fireworkMode: 'friend',
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function diffAfter(snapshot, except = []) {
    const bad = [];
    for (const [k, v] of Object.entries(SAMPLES)) {
        if (except.includes(k)) continue;
        if (!same(snapshot[k], v)) bad.push({ key: k, want: v, got: snapshot[k] });
    }
    return bad;
}

section('一次保存: 每个字段都要读得回来(③ 规格表 + ④ normalizeAccountConfig 搬运)');
store.applyConfigSnapshot({ ...SAMPLES, bagSeedFallbackStrategy: 'max_exp', bagSeedPriority: [20001, 20002] }, { accountId: ACC, persist: false });
const snap1 = store.getConfigSnapshot(ACC);
const bad1 = diffAfter(snap1);
check(`保存后 ${Object.keys(SAMPLES).length} 个字段全部回读一致`, bad1.length === 0, bad1.slice(0, 8));

section('再存一次别的字段: 已有值不能被 normalize 冲掉');
store.applyConfigSnapshot({ robMaxPerRun: 3 }, { accountId: ACC, persist: false });
const snap2 = store.getConfigSnapshot(ACC);
const bad2 = diffAfter(snap2, ['robMaxPerRun']);   // 这个字段本轮故意改了
check('无关保存之后其它字段仍在', bad2.length === 0, bad2.slice(0, 8));
check('被改的那个字段是新值', snap2.robMaxPerRun === 3, snap2.robMaxPerRun);

section('getter 走的是同一条 normalize 路径, 必须同值');
check('getIllustratedPlanMode = both', store.getIllustratedPlanMode(ACC) === 'both', store.getIllustratedPlanMode(ACC));
check('getRanchIllustratedPlanMode = huge', store.getRanchIllustratedPlanMode(ACC) === 'huge', store.getRanchIllustratedPlanMode(ACC));
check('getPlantingStrategy = max_profit', store.getPlantingStrategy(ACC) === 'max_profit', store.getPlantingStrategy(ACC));
check('getPreferredSeed = 20072', store.getPreferredSeed(ACC) === 20072, store.getPreferredSeed(ACC));
check('getRanchCubStrategy = max_level', store.getRanchCubStrategy(ACC) === 'max_level', store.getRanchCubStrategy(ACC));
check('getBagSeedFallbackStrategy = max_exp', store.getBagSeedFallbackStrategy(ACC) === 'max_exp', store.getBagSeedFallbackStrategy(ACC));
check('getBagSeedPriority = [20001,20002]', same(store.getBagSeedPriority(ACC), [20001, 20002]), store.getBagSeedPriority(ACC));
check('getGiftCodeConfig.enabled = false', store.getGiftCodeConfig(ACC).enabled === false, store.getGiftCodeConfig(ACC));
check('getRefreshShopConfig.maxRounds = 3', store.getRefreshShopConfig(ACC).maxRounds === 3, store.getRefreshShopConfig(ACC));
check('getMapleConfig.sellMinTier = 2', store.getMapleConfig(ACC).sellMinTier === 2, store.getMapleConfig(ACC));

section('非法值不许污染配置(归一化, 不是直接吞)');
store.applyConfigSnapshot({ illustratedPlanMode: '乱写' }, { accountId: ACC, persist: false });
check('非法 mode 保持原值 both', store.getIllustratedPlanMode(ACC) === 'both', store.getIllustratedPlanMode(ACC));
store.applyConfigSnapshot({ illustratedPlanMode: 'golden' }, { accountId: ACC, persist: false });
check('合法 mode golden 生效', store.getIllustratedPlanMode(ACC) === 'golden', store.getIllustratedPlanMode(ACC));
store.applyConfigSnapshot({ ranchIllustratedPlanMode: '乱写' }, { accountId: ACC, persist: false });
check('牧场非法 mode 保持原值 huge', store.getRanchIllustratedPlanMode(ACC) === 'huge', store.getRanchIllustratedPlanMode(ACC));
store.applyConfigSnapshot({ ranchIllustratedPlanMode: 'normal' }, { accountId: ACC, persist: false });
check('牧场合法 mode normal 生效', store.getRanchIllustratedPlanMode(ACC) === 'normal', store.getRanchIllustratedPlanMode(ACC));

section('config_sync 快照要带上这个字段(否则 worker 永远读 off)');
const fs = require('node:fs');
const runtimeSrc = fs.readFileSync(path.join(SB, 'src/runtime/runtime-state.js'), 'utf8');
check('buildConfigSnapshotForAccount 下发 illustratedPlanMode', /illustratedPlanMode:/.test(runtimeSrc));
check('buildConfigSnapshotForAccount 下发 ranchIllustratedPlanMode', /ranchIllustratedPlanMode:/.test(runtimeSrc));

finish();
