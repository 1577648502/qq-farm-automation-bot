/**
 * 牧场设施(棚)自动解锁/升级 回归测试
 *
 * 背景(2026-12-06 线上账号6): AllCells.buildings 里明明有棚
 *   { instId:10003, buildingId:6002001, level:7, status:11 },
 *   但 UpgradeBuilding(10003) 回 1045110「该建筑还未解锁」。
 *   根因: "已放置 = 已解锁" 的判据在个别号上不成立 → autoActivateShed() 跳过激活,
 *         autoUpgradeBuildings() 又把 1045110 当"正常业务错误"静默吞掉。
 *   修法: 升级遇 1045110 且是棚(6002001~6002999) → 现场补一次 ActivateFacility 再重试升级。
 *
 * 运行: node test/test-ranch-facility.js
 */
const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
process.env.FARM_ACCOUNT_ID = 'ranch-facility-test';
isolateDataDir(SB, 'ranch-facility-test');

const SVC = 'gamepb.homesteadpb.HomesteadService';

(async () => {
    const proto = require(`${SB}/src/utils/proto`);
    await proto.loadProto();
    const { types } = proto;

    // ---- 可编程桩 ----
    const calls = [];                 // {method, inst, slot}
    let buildings = [];               // AllCells 的建筑
    let upgradeBehavior = () => ({}); // (instId) => reply | throw
    let completeBehavior = () => { throw err(1045122, '升级尚未完成'); };
    let activateBehavior = () => ({ facility: { slot: 10003, gid: 6002001, level: 7 } });

    function err(code, msg) {
        return new Error(`${SVC} 错误: code=${code} ${msg}`);
    }
    const enc = (T, obj) => Buffer.from(T.encode(T.create(obj)).finish());

    const net = require(`${SB}/src/utils/network`);
    net.sendMsgAsync = async (service, method, body) => {
        if (service !== SVC) throw new Error(`未 stub 的服务: ${service}.${method}`);
        const req = (T) => T.decode(Buffer.from(body || []));
        if (method === 'AllCells') {
            calls.push({ method });
            return { body: enc(types.AllCellsReply, {
                buildings: buildings.map(b => ({
                    inst_id: b.instId, building_id: b.buildingId, level: b.level, status: b.status,
                })),
            }) };
        }
        if (method === 'CompleteBuildingUpgrade') {
            const inst = Number(req(types.CompleteBuildingUpgradeRequest).inst_id);
            calls.push({ method, inst });
            const r = completeBehavior(inst);
            return { body: enc(types.CompleteBuildingUpgradeReply, r) };
        }
        if (method === 'UpgradeBuilding') {
            const inst = Number(req(types.UpgradeBuildingRequest).inst_id);
            calls.push({ method, inst });
            const r = upgradeBehavior(inst);
            return { body: enc(types.UpgradeBuildingReply, { upgrade: r }) };
        }
        if (method === 'ActivateFacility') {
            const slot = Number(req(types.ActivateFacilityRequest).slot);
            calls.push({ method, slot });
            return { body: enc(types.ActivateFacilityReply, activateBehavior(slot)) };
        }
        throw new Error(`未 stub 的接口: ${method}`);
    };

    const facility = require(`${SB}/src/services/ranch-facility`);
    const activateCalls = () => calls.filter(c => c.method === 'ActivateFacility');
    const upgradeCalls = (inst) => calls.filter(c => c.method === 'UpgradeBuilding' && c.inst === inst);

    // =====================================================================
    section('1. autoActivateShed: 已放置的棚不再空打 ActivateFacility');
    {
        buildings = [
            { instId: 10001, buildingId: 6001001, level: 3, status: 9 },
            { instId: 10003, buildingId: 6002001, level: 1, status: 11 },
        ];
        calls.length = 0;
        const r = await facility.autoActivateShed();
        check('alreadyUnlocked=true', r.alreadyUnlocked === true, r);
        check('activated=false', r.activated === false, r);
        check('没有发 ActivateFacility', activateCalls().length === 0, activateCalls());
    }

    // =====================================================================
    section('2. autoUpgradeBuildings: 棚 1045110 → 补激活 → 重试升级成功');
    {
        calls.length = 0;
        upgradeBehavior = (inst) => {
            if (inst === 10003) {
                // 第一次(未补激活)必然被拒; 补激活后再来就成功
                if (!activateCalls().length) throw err(1045110, '该建筑还未解锁');
                return { inst_id: 10003, level: 2, end_time: 1796000000, status: 1 };
            }
            throw err(10441117, '该建筑已是最高等级');
        };
        activateBehavior = () => ({ facility: { slot: 10003, gid: 6002001, level: 7 } });
        const r = await facility.autoUpgradeBuildings({ maxPerRound: 3 });
        check('upgraded=1', r.upgraded === 1, r);
        check('details 里有棚升级', r.details.some(d => d.includes('棚') && d.includes('Lv2')), r.details);
        check('棚升级试了两次(拒绝→补激活→成功)', upgradeCalls(10003).length === 2, upgradeCalls(10003));
        check('补激活恰好一次, slot=10003', activateCalls().length === 1 && activateCalls()[0].slot === 10003, activateCalls());
        // 调用顺序: Upgrade(10003) → Activate(10003) → Upgrade(10003)
        const seq = calls
            .filter(c => (c.method === 'UpgradeBuilding' && c.inst === 10003) || (c.method === 'ActivateFacility' && c.slot === 10003))
            .map(c => c.method);
        check('顺序 = Upgrade→Activate→Upgrade',
            JSON.stringify(seq) === JSON.stringify(['UpgradeBuilding', 'ActivateFacility', 'UpgradeBuilding']), seq);
    }

    // =====================================================================
    section('3. 自愈后本轮不会再被 autoActivateShed 重激活');
    {
        calls.length = 0;
        const r = await facility.autoActivateShed();
        check('alreadyUnlocked=true', r.alreadyUnlocked === true, r);
        check('没有新的 ActivateFacility', activateCalls().length === 0, activateCalls());
    }

    // =====================================================================
    section('4. 非棚建筑遇 1045110 不做补激活(只静默跳过)');
    {
        calls.length = 0;
        buildings = [{ instId: 10001, buildingId: 6001001, level: 3, status: 9 }];
        upgradeBehavior = () => { throw err(1045110, '该建筑还未解锁'); };
        const r = await facility.autoUpgradeBuildings({ maxPerRound: 3 });
        check('upgraded=0', r.upgraded === 0, r);
        check('没有发 ActivateFacility', activateCalls().length === 0, activateCalls());
        check('窝只试了一次', upgradeCalls(10001).length === 1, upgradeCalls(10001));
    }

    // =====================================================================
    section('5. 补激活失败(1045134 等级不足) → 不无限重试, 静默');
    {
        calls.length = 0;
        buildings = [{ instId: 10003, buildingId: 6002001, level: 1, status: 11 }];
        upgradeBehavior = () => { throw err(1045110, '该建筑还未解锁'); };
        activateBehavior = () => { throw err(1045134, '牧场等级不足'); };
        const r = await facility.autoUpgradeBuildings({ maxPerRound: 3 });
        check('upgraded=0', r.upgraded === 0, r);
        check('补激活试了一次', activateCalls().length === 1, activateCalls());
        check('补激活失败后没再重试升级', upgradeCalls(10003).length === 1, upgradeCalls(10003));
    }

    finish();
})().catch((e) => {
    console.error(e);
    process.exit(1);
});