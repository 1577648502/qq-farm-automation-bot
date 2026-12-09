/**
 * 活动果实出售回归测试 (2026-11-28 抓包 161222)
 *
 * 需求: 红薯(40307)/森野系列(40021/40525~40529)/青梅(41221)/森野柿子(41435)
 *   在 ItemInfo 表里 price=0 且 desc 含"活动期间不可售卖"(但不含"不售卖"等拦截词),
 *   旧逻辑判"无出售价格"全部不卖 → 背包积压数万个。
 *   ⚠ 2026-12-09 配置同步后红薯 40307 已收录价(240 金币), 这里改用仍是 price=0 的青梅 41221
 *     锁"纯 id 拦住"的旧行为; 红薯改成断言走 ItemInfo。
 *   实际 Bag 回包每格 #100.show.sell 带真实卖价({货币id, 单价}), 活动结束后照样能卖。
 *
 * 锁住不变量:
 *   1) ItemInfo 无价但背包带 show.sell 的果实 → 判定可卖;
 *   2) 背包也没价的道具(萌宠元气糕/幸运星/奶茶券) → 仍拦"无出售价格";
 *   3) desc 真含"不可出售/不售卖"的 → 仍拦(活动期内);
 *   4) sellAllFruits 实际把带 show.sell 的果实发进 Sell 请求。
 */
const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
process.env.FARM_ACCOUNT_ID = 'stale-fruit-test';
isolateDataDir(SB, 'stale-fruit-test');

(async () => {
    const protoMod = require(`${SB}/src/utils/proto`);
    const { types } = protoMod;
    await protoMod.loadProto();
    const protobuf = require('protobufjs');
    const Item = protoMod.getRoot().lookupType('corepb.Item');
    const mkItem = (o) => Item.decode(Item.encode(Item.create(o)).finish());

    // ⚠ stub 必须在 require(warehouse) 之前: warehouse 模块加载时解构 sendMsgAsync,
    //   后 stub 拿不到引用(本文件此前 4 条端到端断言因此空转)
    const net = require(`${SB}/src/utils/network`);
    net.sendMsgAsync = async (service, method, body) => {
        const key = `${service}.${method}`;
        if (key === 'gamepb.itempb.ItemService.Bag') {
            return { body: types.BagReply.encode(types.BagReply.create({ item_bag: { items: CURRENT_BAG } })).finish() };
        }
        if (key === 'gamepb.itempb.ItemService.Sell') {
            const req = types.SellRequest.decode(Buffer.from(body));
            soldBatches.push((req.items || []).map(x => ({ id: Number(x.id), count: Number(x.count), uid: Number(x.uid || 0) })));
            return { body: types.SellReply.encode(types.SellReply.create({
                get_items: [{ id: 1005, count: 9999 }],
            })).finish() };
        }
        throw new Error(`未 stub 的接口: ${key}`);
    };

    let CURRENT_BAG = [];
    const soldBatches = [];

    const wh = require(`${SB}/src/services/warehouse`);
    section('getSellBlockReason: 背包 show.sell 兜底');
    {
        // 红薯: ItemInfo 无价, 背包带 {1001, 240}
        const potato = mkItem({
            id: 40307, count: 195, uid: 74193,
            show: { sell: { currency_id: 1001, price: 240 } },
        });
        check(`红薯(show.sell 240) 判可卖 (实际 ${wh.getSellBlockReason(potato)})`, wh.getSellBlockReason(potato) === '');
        check('isSellableItem 同步放行', wh.isSellableItem(potato));

        // 森野芭乐: 10000 金
        const guava = mkItem({
            id: 40529, count: 44,
            show: { sell: { currency_id: 1001, price: 10000 } },
        });
        check('森野芭乐(show.sell 10000) 判可卖', wh.getSellBlockReason(guava) === '');

        // 萌宠元气糕(1028): ItemInfo type=19 非果实, 背包再带价也不卖
        const cake = mkItem({
            id: 1028, count: 767,
            show: { sell: { currency_id: 1001, price: 2000 } },
        });
        check(`非果实仍拦 (实际 ${wh.getSellBlockReason(cake)})`, wh.getSellBlockReason(cake) === '不是果实');
    }

    section('getSellBlockReason: 无 show 兜底时维持旧行为');
    {
        // 2026-12-09 配置同步后红薯 40307 已收录价(240), 拿仍是 price=0 的青梅 41221 锁旧行为:
        // ItemInfo 无价 + 背包不带 show → 拦住(纯 id 判定场景)
        check('纯 id(无 show) 仍拦"无出售价格"(青梅 41221)', wh.getSellBlockReason(41221) === '无出售价格');

        // 普通果实白萝卜: ItemInfo 有价, 不带 show 也可卖
        check('普通果实(ItemInfo 有价)不受影响', wh.getSellBlockReason(40002) === '');
    }

    section('getBagItemPrice: ItemInfo 优先, show 兜底');
    {
        const p1 = wh.getBagItemPrice(mkItem({ id: 40002, count: 1 }));
        // ⚠ ItemInfo 里普通果实 234/236 都是 price_id=0(price>0) — 币种由 type=6 隐含,
        //   服务端结算金币, 不该断言 priceId>0 (此前这条反向暴露了测试假通过)
        check(`普通果实走 ItemInfo (price=${p1.price}, priceId=${p1.priceId})`, p1.price > 0);
        // 2026-12-09 配置同步: 红薯 40307 的 ItemInfo 已收录 240 金币 → 走 ItemInfo(priceId=0 = 金币)
        const pPotato = wh.getBagItemPrice(mkItem({
            id: 40307, count: 1,
            show: { sell: { currency_id: 1001, price: 240 } },
        }));
        check(`红薯 ItemInfo 已收录价 (${pPotato.priceId}×${pPotato.price})`, pPotato.price === 240);
        // 仍无价的活动果实(青梅 41221) → 走 show 兜底
        const p2 = wh.getBagItemPrice(mkItem({
            id: 41221, count: 1,
            show: { sell: { currency_id: 1001, price: 240 } },
        }));
        check(`青梅走 show 兜底 (${p2.priceId}×${p2.price})`, p2.price === 240 && p2.priceId === 1001);
    }

    // ===== 4) sellAllFruits 端到端 =====
    section('sellAllFruits: 带 show 的积压果实真的被卖');
    {
        CURRENT_BAG = [
            mkItem({ id: 40307, count: 195, uid: 74193, show: { sell: { currency_id: 1001, price: 240 } } }),
            mkItem({ id: 41221, count: 42, uid: 74201, show: { sell: { currency_id: 1001, price: 240 } } }),
            mkItem({ id: 40529, count: 44, uid: 74210, show: { sell: { currency_id: 1001, price: 10000 } } }),
            mkItem({ id: 7001, count: 99999 }),  // 牧草: 永不卖
        ];
        soldBatches.length = 0;
        const store = require(`${SB}/src/models/store`);
        store.applyConfigSnapshot({
            automation: { sell: true },
            sellGoldenFruit: false,
        }, { persist: false, accountId: process.env.FARM_ACCOUNT_ID });

        await wh.sellAllFruits();
        const soldIds = soldBatches.flat().map(x => x.id).sort((a, b) => a - b);
        check(`三个积压果实全进 Sell 请求 (实际 ${soldIds.join(',')})`,
            JSON.stringify(soldIds) === JSON.stringify([40307, 40529, 41221]));
        check('牧草 7001 仍被排除', !soldIds.includes(7001));
    }

    // ===== 5) 无价无 show 的活动果实(2026-12-02 线上实锤) =====
    // 青梅/森野格子连 #100.show.sell 都没有(priceId=0) → 旧判定拦「无出售价格」。
    // 官方客户端不做价格预判直接卖(抓包 161222: 全带 uid, 服务端按类型结算金币/金豆豆)。
    section('sellAllFruits: 无价无 show 的活动果实(带 uid)直接放行');
    {
        const BAG = [
            // 青梅 9723 个(3 格, 模拟线上 3 号), 无 show.sell
            mkItem({ id: 41221, count: 6670, uid: 2982 }),
            mkItem({ id: 41221, count: 2213, uid: 2992, mutant_types: [1] }),
            mkItem({ id: 41221, count: 840, uid: 3012, mutant_types: [3, 4] }),
            // 森野芭乐无 show
            mkItem({ id: 40529, count: 424, uid: 3100 }),
            // 对照样例: 萌宠元气糕(type=19)没进白名单, 仍拦
            mkItem({ id: 1028, count: 10, uid: 3200 }),
        ];
        CURRENT_BAG = BAG;
        soldBatches.length = 0;
        const store = require(`${SB}/src/models/store`);
        store.applyConfigSnapshot({ automation: { sell: true }, sellGoldenFruit: false }, { persist: false, accountId: process.env.FARM_ACCOUNT_ID });

        await wh.sellAllFruits();
        const sold = soldBatches.flat();
        const byId = new Map();
        for (const s of sold) byId.set(s.id, (byId.get(s.id) || 0) + s.count);
        check(`青梅 3 格全卖 (实际 ${byId.get(41221)})`, byId.get(41221) === 6670 + 2213 + 840);
        check(`森野芭乐无 show 也卖 (实际 ${byId.get(40529)})`, byId.get(40529) === 424);
        check('非白名单的无价道具(1028)仍不卖', !byId.has(1028));
        check('Sell 请求全部带 uid (官方客户端行为)', sold.every(s => s.uid > 0));
    }

    finish();
})().catch((e) => { console.error(e); process.exit(1); });
