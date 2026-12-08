/**
 * 稀有商店(shop_type=8) 回归测试 —— 2026-12-04 抓包 `20261204-210625_新活动`
 *
 * 协议(逐帧核对):
 *   查询 ShopService.RefreshShopInfo  上行 `08 08`
 *   购买 ShopService.RefreshShopBuy   上行 `08 08 10 <轮> 18 <槽> 20 <数量>`
 *   刷新 IaaService.RequestAd{10002} → 等 → ReportAd{token,0}
 *
 * 需求:
 *   1) 只买金币位(钻石位默认跳过), 数量照抓包一次买光
 *   2) 每周一 00:00 重置, 本周买完 → 之后**零请求**
 *   3) 一周只发一次 RequestAd(RequestAd 就把次数扣了), ReportAd 失败只能拿同一 token 重报
 *   4) 1044006(广告未看完) → 继续等同一 token, 通过后把实测等待时长落盘
 *   5) QQ 端没有广告能力 → 不刷新, 也不因为"还能刷新"每轮白查
 *
 * ⚠ stub 必须在 require(services/*) 之前: 这些模块加载时就解构了 sendMsgAsync
 */
const path = require('node:path');
const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
const ACC = 'refresh-shop-test';
process.env.FARM_ACCOUNT_ID = ACC;
process.env.FARM_REFRESH_SHOP_GAP_MS = '0';          // 买格间隔(线上 1.2~2.6s)
process.env.FARM_REFRESH_SHOP_AD_LADDER = '0,1,2';   // 广告阶梯(线上 2/8/18/32s)
const DATA_DIR = isolateDataDir(SB, 'refresh-shop-test');

const net = require(`${SB}/src/utils/network`);
const calls = [];
let handler = () => ({ body: Buffer.alloc(0) });
net.sendMsgAsync = async (service, method, body) => {
    const buf = Buffer.from(body || []);
    calls.push({ service, method, body: buf });
    const r = handler(service, method, buf);
    if (r && r.throw) throw new Error(r.throw);
    return { body: r && r.body ? r.body : Buffer.alloc(0) };
};

const store = require(`${SB}/src/models/store`);
const adGift = require(`${SB}/src/services/ad-gift`);
const rs = require(`${SB}/src/services/refresh-shop`);
const proto = require(`${SB}/src/utils/proto`);
const { types } = proto;

// ⚠ 别再用固定时间戳: 抓包值 1796572800(2026-12-07 00:00 CST) 过期后 computeWeekDone 判成"新一周",
//   整套 week_done 断言会集体挂(2026-12-08 实测 65/71)。这里取「未来 7 天」保证永远在重置窗口内。
const NEXT_RESET = Math.floor(Date.now() / 1000) + 7 * 86400;

function varintHex(v) {
    let n = BigInt(v); const out = [];
    do { let b = Number(n & 0x7Fn); n >>= 7n; if (n > 0n) b |= 0x80; out.push(b); } while (n > 0n);
    return Buffer.from(out).toString('hex');
}

// ============ 抓包金标准 ============
// RefreshShopInfo 回包(第 1 轮, 4 格): 香彩雀×4 / 山丹丹×4 / 月见草×8 / 卡特兰×8, 全金币
const INFO_R1_HEAD = '08011211080110aea401180420e90728c0b80238041211080210d39f01180420e90728c0b8023804'
    + '1211080310b0cb01180820e90728a09c0138081211080410d89d01180820e90728a09c013808'
    + '1a04080118011a0b08021801220508ec07101e';
// 抓包尾巴 220620808dd6d806 = #4{#4 next_reset_time=1796572800(2026-12-07)}。
// 写死会在重置后把整套 week_done 断言拖挂(2026-12-08 实测), 改成动态算「未来 7 天」。
const R1_RESET_BODY = '20' + varintHex(NEXT_RESET);              // #4 next_reset_time
const HEX_INFO_R1 = INFO_R1_HEAD + '22' + varintHex(R1_RESET_BODY.length / 2) + R1_RESET_BODY + '280130924e';
// RefreshShopBuy 回包(买格1): 到手 21038×4, 花费 金币 160000
const HEX_BUY_R1S1 = '0a0f080110aea40120e90728c0b8023804121708aea4011004188092b8c398feffffff0130d2e6043801'
    + '1a0708e9071080e209220620808dd6d806';

function buyReply(itemId, count, costId, cost) {
    return types.RefreshShopBuyReply.encode(types.RefreshShopBuyReply.create({
        get_item: { id: itemId, count },
        cost_item: { id: costId, count: cost },
    })).finish();
}


function infoReply(round, goods, options, nextReset = NEXT_RESET, adUnit = 10002, usedRefresh = 0) {
    return types.RefreshShopInfoReply.encode(types.RefreshShopInfoReply.create({
        round,
        goods_list: goods,
        refresh_options: options,
        reset: { next_reset_time: nextReset, used_refresh: usedRefresh },
        ad_unit_id: adUnit,
    })).finish();
}

const GOLD = 1001;
const DIAMOND = 1004;
const OPT_AD_FRESH = [{ kind: 1, limit_count: 1 }];
const OPT_AD_USED = [{ kind: 1, used: 1, limit_count: 1 }, { kind: 2, limit_count: 1, cost: { id: DIAMOND, count: 30 } }];

function resetState() {
    try { require('node:fs').rmSync(path.join(DATA_DIR, 'refresh-shop'), { recursive: true, force: true }); }
    catch { /* ignore */ }
    calls.length = 0;
}

function stubAd({ token = 'TESTTOKEN0000000000000000000000aa', reportResults = ['ok'] } = {}) {
    let reportIdx = 0;
    return (service, method) => {
        if (service !== 'gamepb.iaapb.IaaService') return null;
        if (method === 'RequestAd') {
            return {
                body: types.RequestAdReply.encode(types.RequestAdReply.create({
                    token: Buffer.from(token, 'utf8'), ad_payload: Buffer.alloc(116), field4: 1,
                })).finish(),
            };
        }
        if (method === 'ReportAd') {
            const mode = reportResults[Math.min(reportIdx, reportResults.length - 1)];
            reportIdx += 1;
            if (mode === '1044006') return { throw: 'gamepb.iaapb.IaaService.ReportAd 错误: code=1044006 广告未观看完成，无法获得奖励' };
            return { body: types.ReportAdReply.encode(types.ReportAdReply.create({ result: 1 })).finish() };
        }
        return null;
    };
}

const countCalls = (method) => calls.filter((c) => c.method === method).length;
const buyHexes = () => calls.filter((c) => c.method === 'RefreshShopBuy').map((c) => c.body.toString('hex'));

(async () => {
    await proto.loadProto();   // 类型表是异步加载的, 必须先加载再用
    // 金币充足(测试里直接写 network 层的 userState, 线上是 ItemNotify 累出来的)
    net.getUserState().gold = 2000000;
    // 沙箱里 CONFIG.platform 是 qq(QQ 端没有广告能力) —— 测广告流程要先当微信端; 第 8 节再切回 QQ
    adGift.isQQPlatform = () => false;

    section('1. 请求编码与抓包逐字节一致');
    {
        const infoBody = types.RefreshShopInfoRequest.encode(types.RefreshShopInfoRequest.create({ shop_type: 8 })).finish();
        check('查询 = 08 08', infoBody.toString('hex') === '0808', infoBody.toString('hex'));

        const b1 = types.RefreshShopBuyRequest.encode(types.RefreshShopBuyRequest.create({ shop_type: 8, round: 1, slot: 1, count: 4 })).finish();
        check('买第1轮格1 = 0808100118012004', b1.toString('hex') === '0808100118012004', b1.toString('hex'));
        const b2 = types.RefreshShopBuyRequest.encode(types.RefreshShopBuyRequest.create({ shop_type: 8, round: 2, slot: 3, count: 12 })).finish();
        check('买第2轮格3 = 080810021803200c', b2.toString('hex') === '080810021803200c', b2.toString('hex'));
    }

    section('2. 回包解码: 4 格商品/价格倍率/刷新方式/重置时间');
    {
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') return { body: Buffer.from(HEX_INFO_R1, 'hex') };
            return { body: Buffer.alloc(0) };
        };
        const info = await rs.getRefreshShopInfo();
        check('round=1', info.round === 1, info.round);
        check('4 格商品', info.goods.length === 4, info.goods.length);
        check('格1 = 香彩雀种子 ×4 金币 40000', info.goods[0].itemId === 21038 && info.goods[0].count === 4
            && info.goods[0].priceId === GOLD && info.goods[0].price === 40000, info.goods[0]);
        check('物品名解出来', info.goods[0].name === '香彩雀种子', info.goods[0].name);
        check('格3 = 月见草 ×8 20000', info.goods[2].itemId === 26032 && info.goods[2].count === 8 && info.goods[2].price === 20000, info.goods[2]);
        check('刷新方式: 广告 1 次 + 钻石 30', info.options.length === 2
            && info.options[0].kind === 1 && info.options[0].limitCount === 1
            && info.options[1].kind === 2 && info.options[1].costCount === 30, info.options);
        check('下次重置 = 桩里的 nextReset', info.nextResetAt === NEXT_RESET, { got: info.nextResetAt, want: NEXT_RESET });
        check('广告位 10002', info.adUnitId === 10002, info.adUnitId);
        check('周键 = 重置日期', rs.weekKeyOf(info.nextResetAt) === rs.weekKeyOf(NEXT_RESET), rs.weekKeyOf(info.nextResetAt));
        check('查询请求就是 08 08', calls[0].body.toString('hex') === '0808', calls[0].body.toString('hex'));
    }

    section('3. 购买回包解码: 到手物品 + 花费');
    {
        calls.length = 0;
        handler = (service, method) => {
            if (method === 'RefreshShopBuy') return { body: Buffer.from(HEX_BUY_R1S1, 'hex') };
            return { body: Buffer.alloc(0) };
        };
        const r = await rs.buySlot(1, 1, 4);
        check('到手 香彩雀×4', r.itemId === 21038 && r.count === 4, r);
        check('花费 金币 160000', r.priceId === GOLD && r.cost === 160000, r);
        check('请求 = 0808100118012004', calls[0].body.toString('hex') === '0808100118012004', calls[0].body.toString('hex'));
    }

    section('4. 整轮: 买 4 格(逐字节对上抓包) → 广告刷新 → 第2轮只买金币位, 钻石位跳过');
    {
        resetState();
        const adStub = stubAd();
        let infoCount = 0;
        handler = (service, method, body) => {
            const ad = adStub(service, method, body);
            if (ad) return ad;
            if (method === 'RefreshShopInfo') {
                infoCount += 1;
                if (infoCount === 1) return { body: Buffer.from(HEX_INFO_R1, 'hex') };
                // 第 2 轮: 1 格金币(菖蒲×6) + 1 格钻石(琉璃宝荷×1 12 钻)
                return {
                    body: infoReply(2, [
                        { slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 },
                        { slot: 2, item_id: 21032, remain: 1, count: 1, price_id: DIAMOND, price: 12, discount: '7.5' },
                    ], OPT_AD_USED),
                };
            }
            if (method === 'RefreshShopBuy') {
                const req = types.RefreshShopBuyRequest.decode(body);
                const price = req.round === 1 ? 40000 * req.count : 240000;
                return { body: buyReply(21038, req.count, GOLD, price) };
            }
            return { body: Buffer.alloc(0) };
        };

        const r = await rs.runRefreshShop({ reason: 'test' });
        check('买了 5 格(第1轮4 + 第2轮1)', r.bought.length === 5, r.bought.map((x) => `R${x.round}S${x.slot}`));
        check('钻石位被跳过', r.skippedSlots.some((s) => s.reason === 'not_gold' && s.itemId === 21032), r.skippedSlots);
        // 抓包第1轮 4 单: 槽1×4 / 槽2×4 / 槽3×8 / 槽4×8
        check('第1轮 4 单字节与抓包完全一致',
            buyHexes().slice(0, 4).join(',')
            === '0808100118012004,0808100118022004,0808100118032008,0808100118042008',
            buyHexes().slice(0, 4));
        check('第2轮格1 = 0808100218012006', buyHexes()[4] === '0808100218012006', buyHexes()[4]);
        check('RequestAd 只发 1 次', countCalls('RequestAd') === 1, countCalls('RequestAd'));
        check('ReportAd 只发 1 次(第一次就过)', countCalls('ReportAd') === 1, countCalls('ReportAd'));
        check('刷新成功并记下等待时长', r.refreshed && r.refreshed.ok === true && r.refreshed.waitedMs >= 0, r.refreshed);
        check('本周已买完 weekDone=true', r.weekDone === true, r.weekDone);
        check('广告刷新标记落盘', rs.__internal.readState(ACC).adRefreshUsed === true);
    }

    section('5. 本周做完 → 再跑零请求');
    {
        calls.length = 0;
        const r = await rs.runRefreshShop({ reason: 'test' });
        check('零请求', calls.length === 0, calls.map((c) => c.method));
        check('skipped=week_done', r.skipped === 'week_done', r.skipped);
        // force 才允许重新查
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') return { body: Buffer.from(HEX_INFO_R1, 'hex') };
            return { body: buyReply(21038, 4, GOLD, 160000) };
        };
        calls.length = 0;
        await rs.runRefreshShop({ reason: 'manual', force: true });
        check('force 会重新查一次', countCalls('RefreshShopInfo') === 1, countCalls('RefreshShopInfo'));
    }

    section('6. 1044006(广告未看完) → 同一 token 继续等, 通过后记住实测时长');
    {
        resetState();
        calls.length = 0;
        const adStub = stubAd({ reportResults: ['1044006', '1044006', 'ok'] });
        handler = (service, method, body) => {
            const ad = adStub(service, method, body);
            if (ad) return ad;
            if (method === 'RefreshShopInfo') {
                // 第1次查询=第1轮(1格金币), 刷新后=第2轮(1格金币)
                const second = calls.filter((c) => c.method === 'RefreshShopInfo').length > 1;
                return {
                    body: infoReply(second ? 2 : 1, [
                        { slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 },
                    ], second ? OPT_AD_USED : OPT_AD_FRESH),
                };
            }
            if (method === 'RefreshShopBuy') {
                const req = types.RefreshShopBuyRequest.decode(body);
                return { body: buyReply(21134, req.count, GOLD, 240000) };
            }
            return { body: Buffer.alloc(0) };
        };

        const r = await rs.runRefreshShop({ reason: 'test' });
        check('RequestAd 仍然只有 1 次', countCalls('RequestAd') === 1, countCalls('RequestAd'));
        check('ReportAd 重报了 3 次', countCalls('ReportAd') === 3, countCalls('ReportAd'));
        check('刷新最终成功', r.refreshed && r.refreshed.ok === true, r.refreshed);
        const st = rs.__internal.readState(ACC);
        check('实测等待时长已落盘(>=2s)', st.adWaitMs >= 2000, st.adWaitMs);
        check('上报时间已记录(下次直接用这个时长)', st.adReportedAt > 0, st.adReportedAt);
    }

    section('7. 金币不足 → 不买、不刷, 2 小时内不再试');
    {
        resetState();
        calls.length = 0;
        net.getUserState().gold = 1000;
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') return { body: Buffer.from(HEX_INFO_R1, 'hex') };
            return { body: buyReply(21038, 4, GOLD, 160000) };
        };
        const r = await rs.runRefreshShop({ reason: 'test' });
        check('一单没买', r.bought.length === 0, r.bought.length);
        check('stopped=gold_short', r.stopped === 'gold_short', r.stopped);
        check('RequestAd 没发(没买过不该刷新)', countCalls('RequestAd') === 0, countCalls('RequestAd'));
        calls.length = 0;
        const r2 = await rs.runRefreshShop({ reason: 'interval' });
        check('紧接着再跑: 零请求', calls.length === 0, calls.map((c) => c.method));
        check('skipped=gold_short', r2.skipped === 'gold_short', r2.skipped);
        net.getUserState().gold = 2000000;
    }

    section('8. QQ 端没有广告能力 → 不刷新, 也不留"还能刷新"的尾巴');
    {
        resetState();
        calls.length = 0;
        const origin = adGift.isQQPlatform;
        adGift.isQQPlatform = () => true;
        handler = (service, method, body) => {
            if (method === 'RefreshShopInfo') return { body: Buffer.from(HEX_INFO_R1, 'hex') };
            if (method === 'RefreshShopBuy') {
                const req = types.RefreshShopBuyRequest.decode(body);
                return { body: buyReply(21038, req.count || 4, GOLD, 160000) };
            }
            return { body: Buffer.alloc(0) };
        };
        const r = await rs.runRefreshShop({ reason: 'test' });
        adGift.isQQPlatform = origin;
        check('只买了第1轮 4 格', r.bought.length === 4, r.bought.length);
        check('没发 RequestAd', countCalls('RequestAd') === 0, countCalls('RequestAd'));
        check('weekDone=true(不会每 30 分钟白查)', r.weekDone === true, r.weekDone);
    }

    section('9. 并发触发只跑一轮, 跟跑者带 sharedRun');
    {
        resetState();
        calls.length = 0;
        handler = (service, method, body) => {
            if (method === 'RefreshShopInfo') {
                return { body: infoReply(1, [{ slot: 1, item_id: 21134, remain: 1, count: 1, price_id: GOLD, price: 40000 }], []) };
            }
            if (method === 'RefreshShopBuy') {
                const req = types.RefreshShopBuyRequest.decode(body);
                return { body: buyReply(21134, req.count, GOLD, 240000) };
            }
            return { body: Buffer.alloc(0) };
        };
        const [a, b] = await Promise.all([
            rs.runRefreshShop({ reason: 'daily_routine' }),
            rs.runRefreshShop({ reason: 'config_changed' }),
        ]);
        check('只查了一次商店', countCalls('RefreshShopInfo') === 1, countCalls('RefreshShopInfo'));
        check('只买了一单', countCalls('RefreshShopBuy') === 1, countCalls('RefreshShopBuy'));
        check('两路结果一致', (a.bought || []).length === (b.bought || []).length, [a.bought.length, b.bought.length]);
        check('跟跑者有 sharedRun', (a.sharedRun === true) !== (b.sharedRun === true), { a: a.sharedRun, b: b.sharedRun });
    }

    section('10. 开关关闭 + 状态接口');
    {
        resetState();
        calls.length = 0;
        store.applyConfigSnapshot({ refreshShopEnabled: false }, { accountId: ACC, persist: false });
        const r = await rs.runRefreshShop({ reason: 'interval' });
        check('关闭时零请求', calls.length === 0, calls.length);
        check('skipped=disabled', r.skipped === 'disabled', r.skipped);

        store.applyConfigSnapshot({ refreshShopEnabled: true, refreshShopBuyWithDiamond: false, refreshShopMaxGoldPerSlot: 500000 }, { accountId: ACC, persist: false });
        const st = rs.getRefreshShopStatus();
        check('状态带配置', st.enabled === true && st.buyWithDiamond === false && st.maxGoldPerSlot === 500000, st);
        check('状态带 shopType=8 / 广告位 10002', st.shopType === 8 && st.adUnitId === 10002, st);
        check('配置读取正确', JSON.stringify(store.getRefreshShopConfig(ACC)) === JSON.stringify({
            enabled: true, buyWithDiamond: false, adRefresh: true, maxGoldPerSlot: 500000, maxRounds: 2,
        }), store.getRefreshShopConfig(ACC));

        // 单格上限按**总价**算(回包 #5 是单价): 40000×6=240000 应被 100000 拦住
        calls.length = 0;
        store.applyConfigSnapshot({ refreshShopMaxGoldPerSlot: 100000 }, { accountId: ACC, persist: false });
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') {
                return { body: infoReply(1, [{ slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 }], OPT_AD_USED) };
            }
            return { body: Buffer.alloc(0) };
        };
        const bud = await rs.runRefreshShop({ reason: 'test', force: true });
        check('单格总价 240000 超 100000 → over_budget',
            bud.skippedSlots.some((s) => s.reason === 'over_budget' && s.price === 240000), bud.skippedSlots);
        check('一格没买', bud.bought.length === 0, bud.bought.length);
        store.applyConfigSnapshot({ refreshShopMaxGoldPerSlot: 0 }, { accountId: ACC, persist: false });
    }

    section('11. 线上三坑: 缺 remain=售罄 / 1004017 记没了 / RequestAd 解析失败也算次数已扣');
    {
        resetState();
        calls.length = 0;
        // ① 回包里没有 #3(remain) = 该格已买掉(账号1 第2轮实测), 不能再买
        const sold = types.RefreshShopInfoReply.decode(infoReply(2, [
            { slot: 1, item_id: 21134, count: 6, price_id: GOLD, price: 40000 },      // remain 缺失 → 售罄
            { slot: 2, item_id: 21032, remain: 1, count: 1, price_id: DIAMOND, price: 12 },
        ], OPT_AD_USED));
        const norm = sold.goods_list.map(rs.__internal.normalizeGoods);
        check('缺 remain → soldOut=true', norm[0].soldOut === true && norm[0].remain === null, norm[0]);
        check('有 remain → soldOut=false', norm[1].soldOut === false && norm[1].remain === 1, norm[1]);

        // ② 服务端回 1004017 → 记成"没了", 不重试, 也不占 3 次失败额度
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') {
                return { body: infoReply(1, [{ slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 }], OPT_AD_USED) };
            }
            return { throw: 'gamepb.shoppb.ShopService.RefreshShopBuy 错误: code=1004017 该格已售出或不存在' };
        };
        const g1 = await rs.runRefreshShop({ reason: 'test' });
        check('报 slot_gone 而不是 buy_failed', g1.skippedSlots.some((s) => s.reason === 'slot_gone'), g1.skippedSlots);
        check('1004017 后 weekDone=true', g1.weekDone === true, g1.weekDone);
        calls.length = 0;
        const g2 = await rs.runRefreshShop({ reason: 'interval' });
        check('之后零请求(不会再撞 1004017)', calls.length === 0 && g2.skipped === 'week_done', { calls: calls.length, skipped: g2.skipped });

        // ③ RequestAd 回包解析失败(线上: #6 被当 AdUnit 消息解 → index out of range)
        resetState();
        calls.length = 0;
        handler = (service, method, body) => {
            if (service === 'gamepb.iaapb.IaaService' && method === 'RequestAd') return { throw: 'index out of range: 179 + 8 > 179' };
            if (method === 'RefreshShopInfo') {
                return { body: infoReply(1, [{ slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 }], OPT_AD_FRESH) };
            }
            if (method === 'RefreshShopBuy') {
                const req = types.RefreshShopBuyRequest.decode(body);
                return { body: buyReply(21134, req.count, GOLD, 40000) };
            }
            return { body: Buffer.alloc(0) };
        };
        const rq = await rs.runRefreshShop({ reason: 'test' });
        // 12-04 线上: RequestAd 解析失败那次**没扣次数**(之后仍 used_refresh=0, 还能重新请求)
        const stq = rs.__internal.readState(ACC);
        check('解析失败不记 adRefreshUsed', stq.adRefreshUsed === false, stq.adRefreshUsed);
        check('但计次数防死循环(adRequestCount=1)', stq.adRequestCount === 1, stq.adRequestCount);
        check('结果 stage=request', rq.refreshed && rq.refreshed.stage === 'request', rq.refreshed);

        // 服务端已记 used_refresh=1(广告上报被接受) → 就算 option.used 还是 0 也不能再 RequestAd
        calls.length = 0;
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') {
                return { body: infoReply(2, [{ slot: 1, item_id: 20108, remain: 12, count: 12, price_id: GOLD, price: 20000 }], OPT_AD_FRESH, NEXT_RESET, 10002, 1) };
            }
            return { body: buyReply(20108, 12, GOLD, 20000) };
        };
        const g3 = await rs.runRefreshShop({ reason: 'interval', force: true });
        check('used_refresh=1 → 不再发 RequestAd(option.used 还是 0)', countCalls('RequestAd') === 0, calls.map((c) => c.method));
        check('但仍会把新轮金币位买掉', g3.bought.length === 1, g3.bought);

        // ④ 上报被接受(result=1)但商店没换货 —— 12-04 线上真相
        resetState();
        calls.length = 0;
        const adStub2 = stubAd();
        handler = (service, method, body) => {
            const ad = adStub2(service, method, body);
            if (ad) return ad;
            if (method === 'RefreshShopInfo') {
                // 轮次永远是 1(服务端没换货), 但 used_refresh 在报完之后变 1
                const reported = calls.some((c) => c.method === 'ReportAd');
                return {
                    body: infoReply(1, [{ slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 }],
                        OPT_AD_FRESH, NEXT_RESET, 10002, reported ? 1 : 0),
                };
            }
            if (method === 'RefreshShopBuy') {
                const req = types.RefreshShopBuyRequest.decode(body);
                return { body: buyReply(21134, req.count, GOLD, 240000) };
            }
            return { body: Buffer.alloc(0) };
        };
        const nr = await rs.runRefreshShop({ reason: 'test' });
        check('stopped=refresh_not_applied', nr.stopped === 'refresh_not_applied', nr.stopped);
        check('rotated=false', nr.refreshed && nr.refreshed.rotated === false, nr.refreshed);
        const stn = rs.__internal.readState(ACC);
        check('没换货就不记 adWaitMs(短等待不算数)', !stn.adWaitMs, stn.adWaitMs);
        check('记下 adNoRefreshAt', stn.adNoRefreshAt > 0, stn.adNoRefreshAt);
        check('weekDone=true(本周不再折腾)', nr.weekDone === true, nr.weekDone);
        calls.length = 0;
        await rs.runRefreshShop({ reason: 'interval' });
        check('之后零请求', calls.length === 0, calls.map((c) => c.method));
    }

    section('12. 同一格连续买失败 3 次 → 本周不再试(不会每 30 分钟白刷)');
    {
        resetState();
        calls.length = 0;
        store.applyConfigSnapshot({ refreshShopEnabled: true, refreshShopAdRefresh: false }, { accountId: ACC, persist: false });
        handler = (service, method) => {
            if (method === 'RefreshShopInfo') {
                return { body: infoReply(1, [{ slot: 1, item_id: 21134, remain: 6, count: 6, price_id: GOLD, price: 40000 }], []) };
            }
            return { throw: 'gamepb.shoppb.ShopService.RefreshShopBuy 错误: code=1031003 商品已售罄' };
        };
        const r1 = await rs.runRefreshShop({ reason: 'test' });
        check('第1次尝试失败', r1.bought.length === 0 && r1.skippedSlots.some((s) => s.reason === 'buy_failed'), r1.skippedSlots);
        await rs.runRefreshShop({ reason: 'test' });
        await rs.runRefreshShop({ reason: 'test' });
        calls.length = 0;
        const r4 = await rs.runRefreshShop({ reason: 'test' });
        check('第4轮起零请求', calls.length === 0, calls.map((c) => c.method));
        check('skipped=week_done', r4.skipped === 'week_done', r4.skipped);
        store.applyConfigSnapshot({ refreshShopAdRefresh: true }, { accountId: ACC, persist: false });
    }

    finish();
})().catch((e) => { console.error(e); process.exit(1); });