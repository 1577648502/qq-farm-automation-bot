/**
 * 图鉴领奖「回显不算成功」回归测试
 *
 * 线上现象(2026-11-29): 图鉴早已全部领完, 日志仍每轮刷
 *   「图鉴奖励领取成功 2 项(含牧场图鉴 1)」—— 6 小时 1510 条。
 *
 * 实测根因:
 *   ClaimAllRewardsV2 对已领完的图鉴**每次都会回显**奖励:
 *   1/101 两类各回一份 1002×200(共 2 项), 但背包点券 1002 的
 *   数量在 95 秒内 0 增长(线上 API 采样 1494→1494 / 428→428 / 2995→2995)。
 *   旧实现把「回包 items 非空」当成领取成功 → 每轮固定报成功。
 *
 * 修复: 领奖前后各取一次背包快照(按 id 累加多格库存), 只有回包里的物品 id
 *   数量**真的增加**才记日志/统计; 探测频率 60s → 10min(回显场景纯空转)。
 *   图鉴单条目字段是 id, 巨大图鉴重量档奖励字段是 item_id, 两者都要兼容。
 *
 * 本测试用桩网络模拟:
 *   1) 纯回显: 回包 1002×200, 背包数量不变 → 必须 false 且不打日志
 *   2) 同 id 多格: 第二格 +200 也必须能被快照识别(不能只取最后一格)
 *   3) 真实入账: 背包 1000→1200 → true 且日志带 1002x200 / 点券+200
 *   4) 重量档奖励(item_id 字段): 档位 7 → 1002×300 → true 且日志带总奖励档7
 *
 * 运行: node test/test-illustrated-claim-echo.js
 */
const path = require('node:path');
const fs = require('node:fs');

const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
process.env.FARM_ACCOUNT_ID = 'illustrated-echo-test';
isolateDataDir(SB, 'illustrated-echo-test');

const proto = require(path.join(SB, 'src/utils/proto'));
const { types } = proto;
const utils = require(path.join(SB, 'src/utils/utils'));
const network = require(path.join(SB, 'src/utils/network'));

const logs = [];
utils.log = (tag, msg) => { logs.push(`${tag}:${msg}`); };
utils.logWarn = (tag, msg) => { logs.push(`${tag}:${msg}`); };

// ===== 桩网络 =====
// bagCells: 依次消费; 每个元素是「同一物品 1002 的多个格子数量」
let bagCells = [[1494]];
let claimReqTypes = [];
let weightTiers = [];         // GetRanchWeightScoreV2Reply.tiers
let weightClaimReqs = [];     // 记录 ClaimRanchWeightScoreRewardV2 的档位
const unexpected = [];

function nextBagCells() {
    return bagCells.length > 1 ? bagCells.shift() : bagCells[0];
}

function encodeEchoReply() {
    // 对齐线上实测(2026-11-29 手动 API): 两类各回一项 1002×200, 共 2 项
    return types.ClaimAllRewardsV2Reply.encode(types.ClaimAllRewardsV2Reply.create({
        items: [{ id: 1002, count: 200 }],
    })).finish();
}

network.sendMsgAsync = async (service, method, body) => {
    if (service === 'gamepb.illustratedpb.IllustratedService' && method === 'ClaimAllRewardsV2') {
        const req = types.ClaimAllRewardsV2Request.decode(Buffer.from(body || []));
        claimReqTypes.push(Number(req.list_type));
        return { body: encodeEchoReply() };
    }
    if (service === 'gamepb.illustratedpb.IllustratedService' && method === 'GetRanchWeightScoreV2') {
        return {
            body: types.GetRanchWeightScoreV2Reply.encode(
                types.GetRanchWeightScoreV2Reply.create({ tiers: weightTiers }),
            ).finish(),
        };
    }
    if (service === 'gamepb.illustratedpb.IllustratedService' && method === 'ClaimRanchWeightScoreRewardV2') {
        const req = types.ClaimRanchWeightScoreRewardV2Request.decode(Buffer.from(body || []));
        weightClaimReqs.push(Number(req.tier));
        return {
            body: types.ClaimRanchWeightScoreRewardV2Reply.encode(
                types.ClaimRanchWeightScoreRewardV2Reply.create({
                    rewards: [{ item_id: 1002, count: 300 }],
                    claimed: [Number(req.tier)],
                }),
            ).finish(),
        };
    }
    if (service === 'gamepb.globalscenepb.GlobalSceneService' && method === 'PlayerSceneLogin') {
        return { body: Buffer.alloc(0) };
    }
    if (service === 'gamepb.itempb.ItemService' && method === 'Bag') {
        const cells = nextBagCells();
        return {
            body: types.BagReply.encode(types.BagReply.create({
                item_bag: { items: cells.map(count => ({ id: 1002, count })) },
            })).finish(),
        };
    }
    unexpected.push(`${service}.${method}`);
    throw new Error(`unexpected request ${service}.${method}`);
};

async function main() {
    await proto.loadProto();

    // 桩必须在业务模块 require 之前装好(模块顶层解构了 sendMsgAsync)
    const task = require(path.join(SB, 'src/services/task'));
    const ill = require(path.join(SB, 'src/services/illustrated'));
    const wh = require(path.join(SB, 'src/services/warehouse'));

    section('1. 快照与增量: 同 id 多格累加 + item_id 字段兼容');
    {
        const before = new Map([[1002, 1000]]);
        const after = new Map([[1002, 1300]]);
        const g1 = wh.diffRewardGains(before, after, [{ item_id: 1002, count: 300 }]);
        check('weight 奖励字段 item_id 可识别', g1.length === 1 && g1[0].id === 1002 && g1[0].count === 300, g1);
        const g2 = wh.diffRewardGains(before, after, [{ id: 1002, count: 300 }, { id: 1002, count: 300 }]);
        check('同 id 重复条目按一次算(delta 不翻倍)', g2.length === 1 && g2[0].count === 300, g2);
        check('快照缺失 → 不判定收益', wh.diffRewardGains(null, after, [{ id: 1002 }]).length === 0);
    }

    section('2. 自动领奖: 服务端纯回显 → 不算领取成功、不刷日志');
    {
        logs.length = 0;
        claimReqTypes = [];
        weightTiers = [];
        bagCells = [[1494]];
        const ok = await task.checkAndClaimIllustratedRewards(true);
        check('返回 false(没有真实入账)', ok === false);
        check('两类图鉴各发了一次领奖请求', claimReqTypes.join(',') === '1,101', claimReqTypes);
        check('没有写「领取成功」日志', !logs.some(s => /领取成功/.test(s)), logs);
        check('没有非预期请求', unexpected.length === 0, unexpected);
    }

    section('2b. 领奖互斥: 已有一笔在途 → 自动/手动都跳过, 不重复领');
    {
        logs.length = 0;
        claimReqTypes = [];
        bagCells = [[1494]];
        check('先占住互斥锁', ill.tryBeginIllustratedClaim() === true);
        const ok = await task.checkAndClaimIllustratedRewards(true);
        check('自动探测跳过(不返回成功)', ok === false);
        check('没有发出领奖请求', claimReqTypes.length === 0, claimReqTypes);
        const r = await ill.claimIllustratedRewards();
        check('手动领奖跳过(busy)', r.skipped === 'busy' && r.claimed === 0, r);
        ill.endIllustratedClaim();
        check('释放后互斥锁可用', ill.tryBeginIllustratedClaim() === true);
        ill.endIllustratedClaim();
    }

    section('3. 手动领奖: 服务端纯回显 → claimed=0, 仅返回回显明细');
    {
        logs.length = 0;
        bagCells = [[1494]];
        const r = await ill.claimIllustratedRewards();
        check('claimed = 0', r.claimed === 0, r);
        check('items 仍带回显的 2 项(供展示)', Array.isArray(r.items) && r.items.length === 2, r.items.length);
        check('没有写「领取成功」日志', !logs.some(s => /领取成功/.test(s)), logs);
    }

    section('4. 自动领奖: 同 id 两格, 第二格 +200 → 必须识别为真实入账');
    {
        logs.length = 0;
        weightTiers = [];
        // before: 1000+200(两格) = 1200; after: 1000+400(第二格 +200) = 1400
        bagCells = [[1000, 200], [1000, 400]];
        const ok = await task.checkAndClaimIllustratedRewards(true);
        check('返回 true(多格库存增量被正确累加)', ok === true);
        check('日志带 1002x200 与 点券+200',
            logs.some(s => /图鉴奖励领取成功 1 项\(1002x200\).*点券\+200/.test(s)), logs);
    }

    section('5. 自动领奖: 重量档奖励(item_id) → 记成功并带总奖励档');
    {
        logs.length = 0;
        weightClaimReqs = [];
        weightTiers = [{ tier: 7, required_score: 60, claimable: 1 }];
        bagCells = [[1000], [1000], [1000], [1300]]; // before / 领1后 / 领101后 / 重量档后
        const ok = await task.checkAndClaimIllustratedRewards(true);
        check('返回 true', ok === true);
        check('档位 7 发了领取请求', weightClaimReqs.join(',') === '7', weightClaimReqs);
        check('日志带 1002x300 与 总奖励档7',
            logs.some(s => /图鉴奖励领取成功 1 项\(1002x300\).*总奖励档7/.test(s)), logs);
    }

    section('6. 手动领奖: 背包 1002 真的 +200 → claimed=1');
    {
        logs.length = 0;
        bagCells = [[2000], [2200]];
        const r = await ill.claimIllustratedRewards();
        check('claimed = 1(按物品 id 去重)', r.claimed === 1, r);
        check('gains = [{id:1002,count:200}]',
            r.gains.length === 1 && r.gains[0].id === 1002 && r.gains[0].count === 200, r.gains);
        check('日志带 领取成功 1 项(1002x200)',
            logs.some(s => /图鉴.*领取成功 1 项\(1002x200\)/.test(s)), logs);
    }

    section('7. 静态接线: 背包增量判定 + 探测降频');
    {
        const taskSrc = fs.readFileSync(path.join(SB, 'src/services/task.js'), 'utf8');
        const illSrc = fs.readFileSync(path.join(SB, 'src/services/illustrated.js'), 'utf8');
        const whSrc = fs.readFileSync(path.join(SB, 'src/services/warehouse.js'), 'utf8');
        const statsSrc = fs.readFileSync(path.join(SB, 'src/services/stats.js'), 'utf8');
        check('背包快照按 id 累加多格', /map\.set\(id, \(map\.get\(id\) \|\| 0\) \+ toNum/.test(whSrc));
        check('重量档 item_id 兼容', /item\.id !== undefined \? item\.id : item\.item_id/.test(whSrc));
        check('task.js 探测间隔 = 10 分钟', /ILLUSTRATED_PROBE_INTERVAL_MS = 10 \* 60 \* 1000/.test(taskSrc));
        check('task.js 先判 gains 再打日志',
            /if \(!gains\.length\)/.test(taskSrc)
            && taskSrc.indexOf('if (!gains.length)') < taskSrc.indexOf('图鉴奖励领取成功'),
            null);
        check('illustrated.js 的 claimed 来自 gains', /claimed: gains\.length/.test(illSrc));
        check('领奖互斥: 自动/手动两条路径都过锁',
            /tryBeginIllustratedClaim/.test(taskSrc) && /tryBeginIllustratedClaim/.test(illSrc));
        check('ranchWeightReward 统计键已注册', /ranchWeightReward: 0/.test(statsSrc));
        check('旧 getTicketBalanceFromBag 已移除', !/getTicketBalanceFromBag/.test(taskSrc));
    }

    finish();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
