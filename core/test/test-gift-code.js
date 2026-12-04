/**
 * 口令码自动兑换 回归测试 (2026-12-04 抓包 20261204-111557_口令码)
 *
 * 协议(逐帧核对):
 *   上行 gamepb.giftcode.GiftCodeService.RedeemGiftCode, body = #1 string 口令码
 *   下行 body 恒空, 结果只在 GateMessage.meta.error_code:
 *     0       成功(奖励进游戏邮件)
 *     1048002 礼包码无效或不存在
 *     1048004 该账号兑换次数已达上限(该码本账号已兑过)
 *
 * 需求: 「只领一次, 领过就别再领了」——
 *   1) 成功的码落盘, 重跑/重启后不再发请求;
 *   2) 1048004(已兑过) / 1048002(无效) 同样落盘, 不再重试;
 *   3) 网络类失败(status=error) 才允许重试(上限 3 次);
 *   4) 请求队列满 → 本轮收手, 码保持 pending;
 *   5) 设置里自加的码与内置码取并集, 去重;
 *   6) 关闭开关时不发任何请求(手动强制除外)。
 *
 * ⚠ stub 必须在 require(services/gift-code) 之前: 模块加载时就解构了 sendMsgAsync
 */
const path = require('node:path');
const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
const ACC = 'gift-code-test';
process.env.FARM_ACCOUNT_ID = ACC;
// 线上码间隔 9~14s(对齐官方客户端), 测试里关掉等待
process.env.FARM_GIFT_CODE_GAP_MS = '0';
const DATA_DIR = isolateDataDir(SB, 'gift-code-test');

const net = require(`${SB}/src/utils/network`);
const calls = [];
let nextResponder = () => ({ ok: true });
net.sendMsgAsync = async (service, method, body) => {
    calls.push({ service, method, body: Buffer.from(body || []) });
    const r = nextResponder(service, method, body);
    if (r && r.throw) throw new Error(r.throw);
    return { body: Buffer.alloc(0) };   // 成功回包 body 恒空
};

const gc = require(`${SB}/src/services/gift-code`);
const store = require(`${SB}/src/models/store`);
const internal = gc.__internal;

function resetState() {
    // 每个用例前清空状态文件
    try { require('node:fs').rmSync(path.join(DATA_DIR, 'gift-codes'), { recursive: true, force: true }); }
    catch { /* ignore */ }
    calls.length = 0;
}
const statusOf = (code) => (internal.readState(ACC).codes[code] || {}).status;
const setCodes = (codes) => store.applyConfigSnapshot({ giftCodes: codes }, { accountId: ACC, persist: false });

(async () => {
    section('1. 请求编码与抓包逐字节一致');
    {
        // 抓包金标准(20261204-111557_口令码, C->S 第 2 帧)
        const hex = gc.encodeRedeemRequest('来农场领金魔方').toString('hex');
        check('来农场领金魔方 → 0a15e69da5…96b9', hex === '0a15e69da5e5869ce59cbae9a286e98791e9ad94e696b9', hex);
        const hex2 = gc.encodeRedeemRequest('一起玩才Morefun').toString('hex');
        check('一起玩才Morefun → 0a13e4b880…756e', hex2 === '0a13e4b880e8b5b7e78ea9e6898d4d6f726566756e', hex2);
        check('首尾空白被裁掉', gc.encodeRedeemRequest('  来魔方转一转 ').toString('hex') === '0a12e69da5e9ad94e696b9e8bdace4b880e8bdac');
        let threw = null;
        try { gc.encodeRedeemRequest('   '); } catch (e) { threw = e; }
        check('空码抛错', !!threw);
    }

    section('2. 成功的码落盘, 重跑不再发请求(只领一次)');
    {
        resetState();
        setCodes([]);
        store.applyConfigSnapshot({ giftCodeEnabled: true }, { accountId: ACC, persist: false });
        nextResponder = () => ({ ok: true });   // 全部成功

        const r1 = await gc.runGiftCodes({ reason: 'test' });
        check(`首跑把 5 个内置码都兑了 (实际 ${r1.redeemed.length})`, r1.redeemed.length === gc.DEFAULT_GIFT_CODES.length, r1.redeemed);
        check('首跑请求数 = 内置码数', calls.length === gc.DEFAULT_GIFT_CODES.length, calls.length);
        check('请求 service/method 正确',
            calls.every(c => c.service === 'gamepb.giftcode.GiftCodeService' && c.method === 'RedeemGiftCode'),
            calls[0]);
        check('5 个码状态都是 ok', gc.DEFAULT_GIFT_CODES.every(c => statusOf(c) === 'ok'),
            gc.DEFAULT_GIFT_CODES.map(c => [c, statusOf(c)]));

        calls.length = 0;
        const r2 = await gc.runGiftCodes({ reason: 'test' });
        check('重跑: 零请求', calls.length === 0, calls.length);
        check('重跑: skipped=all_done', r2.skipped === 'all_done', r2);
        check('重跑: pending=0', r2.pending === 0, r2.pending);

        // 模拟进程重启(重新 require 拿到的还是同一个模块, 但状态必须来自磁盘)
        const reread = JSON.parse(require('node:fs').readFileSync(internal.stateFile(ACC), 'utf8'));
        check('状态已落盘', Object.keys(reread.codes || {}).length === gc.DEFAULT_GIFT_CODES.length);
    }

    section('3. 1048004(已兑过) / 1048002(无效) 都落盘, 不再重试');
    {
        resetState();
        setCodes([]);
        nextResponder = (svc, method, body) => {
            const text = body.slice(2).toString('utf8');
            if (text === gc.DEFAULT_GIFT_CODES[0]) return { throw: 'gamepb.giftcode.GiftCodeService.RedeemGiftCode 错误: code=1048004 该账号兑换次数已达上限' };
            if (text === gc.DEFAULT_GIFT_CODES[1]) return { throw: 'gamepb.giftcode.GiftCodeService.RedeemGiftCode 错误: code=1048002 礼包码无效或不存在' };
            return { ok: true };
        };
        const r = await gc.runGiftCodes({ reason: 'test' });
        check('第一个码记 already', statusOf(gc.DEFAULT_GIFT_CODES[0]) === 'already', statusOf(gc.DEFAULT_GIFT_CODES[0]));
        check('第二个码记 invalid', statusOf(gc.DEFAULT_GIFT_CODES[1]) === 'invalid', statusOf(gc.DEFAULT_GIFT_CODES[1]));
        check('汇总 already/invalid 各 1', r.already.length === 1 && r.invalid.length === 1, r);
        check('其余码仍然兑成功', r.redeemed.length === gc.DEFAULT_GIFT_CODES.length - 2, r.redeemed);

        calls.length = 0;
        const r2 = await gc.runGiftCodes({ reason: 'test' });
        check('再次运行: 零请求(already/invalid 不再试)', calls.length === 0, calls.length);
        check('再跑 skipped=all_done', r2.skipped === 'all_done', r2.skipped);
    }

    section('4. 网络类失败可重试, 3 次后不再自动试');
    {
        resetState();
        setCodes([]);
        nextResponder = () => ({ throw: '连接未打开: RedeemGiftCode' });
        const r = await gc.runGiftCodes({ reason: 'test' });
        check('失败全部记 error', r.failed.length === gc.DEFAULT_GIFT_CODES.length, r.failed.length);
        check('状态为 error', statusOf(gc.DEFAULT_GIFT_CODES[0]) === 'error');

        // 再跑两次(总 attempts 到 3)
        await gc.runGiftCodes({ reason: 'test' });
        await gc.runGiftCodes({ reason: 'test' });
        calls.length = 0;
        await gc.runGiftCodes({ reason: 'test' });
        check('attempts=3 后自动跑不再请求', calls.length === 0, calls.length);

        // 手动强制允许再试一次
        nextResponder = () => ({ ok: true });
        const rf = await gc.runGiftCodes({ reason: 'manual', force: true });
        check('force 可重试 error 状态', rf.redeemed.length === gc.DEFAULT_GIFT_CODES.length, rf.redeemed.length);
    }

    section('5. 请求队列满 → 收手并保持 pending');
    {
        resetState();
        setCodes([]);
        let n = 0;
        nextResponder = () => {
            n += 1;
            if (n === 2) return { throw: '请求队列已满: RedeemGiftCode (pending=5)' };
            return { ok: true };
        };
        const r = await gc.runGiftCodes({ reason: 'test' });
        check('第一个成功', r.redeemed.length === 1, r.redeemed);
        check('stopped=queue_full', r.stopped === 'queue_full', r.stopped);
        check('队列满的码没落盘(仍 pending)', statusOf(gc.DEFAULT_GIFT_CODES[1]) === undefined, statusOf(gc.DEFAULT_GIFT_CODES[1]));
        check('pending 计数包含未兑的', r.pending === gc.DEFAULT_GIFT_CODES.length - 1, r.pending);
    }

    section('6. 用户自加码与内置码取并集/去重');
    {
        resetState();
        setCodes([gc.DEFAULT_GIFT_CODES[0], '  我的自定义码  ', '我的自定义码', '']);
        const list = internal.collectCandidates({ enabled: true, codes: store.getGiftCodeConfig(ACC).codes });
        const custom = list.filter(x => x.source === 'custom');
        check('自加码去重且去空白', custom.length === 1 && custom[0].code === '我的自定义码', custom);
        check('内置码在前', list[0].source === 'builtin' && list[0].code === gc.DEFAULT_GIFT_CODES[0]);

        nextResponder = () => ({ ok: true });
        const r = await gc.runGiftCodes({ reason: 'test' });
        check('自加码也被兑换', r.redeemed.includes('我的自定义码'), r.redeemed);
        check('总请求数 = 内置 + 1', calls.length === gc.DEFAULT_GIFT_CODES.length + 1, calls.length);
    }

    section('7. 1048006 限流: 不落盘、保持 pending、本轮收手');
    {
        resetState();
        setCodes([]);
        let n = 0;
        nextResponder = () => {
            n += 1;
            if (n >= 2) return { throw: 'gamepb.giftcode.GiftCodeService.RedeemGiftCode 错误: code=1048006 操作过于频繁，请稍后再试' };
            return { ok: true };
        };
        const r = await gc.runGiftCodes({ reason: 'test' });
        check('第一个成功', r.redeemed.length === 1, r.redeemed);
        check('stopped=rate_limited', r.stopped === 'rate_limited', r.stopped);
        check('限流的码不算失败', r.failed.length === 0, r.failed);
        check('限流的码没落盘(保持 pending)', statusOf(gc.DEFAULT_GIFT_CODES[1]) === undefined, statusOf(gc.DEFAULT_GIFT_CODES[1]));
        check('限流不消耗重试次数', r.pending === gc.DEFAULT_GIFT_CODES.length - 1, r.pending);

        // 下一轮(不限流)能接着兑
        nextResponder = () => ({ ok: true });
        const r2 = await gc.runGiftCodes({ reason: 'test' });
        check('下一轮把剩下的兑完',
            r2.redeemed.length === gc.DEFAULT_GIFT_CODES.length - 1, r2.redeemed.length);
    }

    section('8. 关闭开关时不发请求; force 不影响已领过的码');
    {
        resetState();
        setCodes([]);
        store.applyConfigSnapshot({ giftCodeEnabled: false }, { accountId: ACC, persist: false });
        const r = await gc.runGiftCodes({ reason: 'test' });
        check('disabled 跳过', r.skipped === 'disabled', r.skipped);
        check('disabled 零请求', calls.length === 0, calls.length);

        nextResponder = () => ({ ok: true });
        await gc.runGiftCodes({ reason: 'manual', force: true });   // force 越过开关
        const first = calls.length;
        check('force 越过开关会兑', first === gc.DEFAULT_GIFT_CODES.length, first);
        calls.length = 0;
        await gc.runGiftCodes({ reason: 'manual', force: true });
        check('force 也不会重发已领过的码', calls.length === 0, calls.length);
        store.applyConfigSnapshot({ giftCodeEnabled: true }, { accountId: ACC, persist: false });
    }

    section('9. 并发触发: 只发一轮请求, 跟跑者共享结果');
    {
        resetState();
        setCodes([]);
        let sent = 0;
        nextResponder = () => { sent += 1; return { ok: true }; };
        const [a, b] = await Promise.all([
            gc.runGiftCodes({ reason: 'daily_routine' }),
            gc.runGiftCodes({ reason: 'config_changed' }),
        ]);
        check('两路并发只发一轮请求', sent === gc.DEFAULT_GIFT_CODES.length, sent);
        check('跟跑者带 sharedRun 标记', (a.sharedRun === true) !== (b.sharedRun === true), { a: a.sharedRun, b: b.sharedRun });
        check('两路结果一致', (a.redeemed || []).length === (b.redeemed || []).length, [a.redeemed.length, b.redeemed.length]);
    }

    section('10. 状态接口: 每个码都有状态与来源');
    {
        const st = gc.getGiftCodeStatus();
        check('包含 5 个内置码', st.codes.filter(c => c.source === 'builtin').length === gc.DEFAULT_GIFT_CODES.length);
        check('已兑的码 status=ok', st.codes.every(c => c.status === 'ok' || c.status === 'pending'),
            st.codes.map(c => [c.code, c.status]));
        check('counts.ok 与内置码数一致', st.counts.ok === gc.DEFAULT_GIFT_CODES.length, st.counts);
    }

    finish();
})().catch((e) => { console.error(e); process.exit(1); });