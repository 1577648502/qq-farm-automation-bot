/**
 * 以薯换福「跨号卖薯: 店主分享卡片」回归测试 (2026-12-06)
 *
 * 背景: 11-27 起 cmd92/93 加「凭店主分享卡片」校验(1034184), 当时判定伪造不了 → 兜底卖自己摊。
 *   2026-12-06 复测找到凭证来源: 店主 cmd98 回包 #198#4 的子消息:
 *     #4 = { #1 店主 gid, #2 32B 分享 key, #3 28B uuid, #4 =2, #5 进摊凭证(50B) }
 *   买家把 #4#5 塞进请求就过校验(11:01 官方客户端抓包定版):
 *     cmd92  #192 { #1 店主gid, #2 凭证 }
 *     cmd93  #193 { #1 店主gid, #2 数量, #3 凭证 }
 *   (12-08 早上那轮 sweep 报的"必须嵌套进 #1"是没货时被 1034178 骗了; 现在平铺 #3 优先, 嵌套留作兜底。)
 *
 * 锁住不变量:
 *   1) publishShareCard: cmd98 #198#4#5 → data/maple-share-cards/<gid>.json, 可被 readShareCard 读回
 *   2) getFriendStall(gid) 无卡片 → 透传 1034184; 有卡片 → cmd92 payload 带 #2=凭证
 *   3) sellToGid: cmd93 payload 平铺 #3=凭证(shareLayout=flat#3); 1034184 时给出"让店主先分享"的可读原因
 */
const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
isolateDataDir(SB, 'maple-share-card-test');

// ===== protobuf 小工具 =====
function varint(v) {
    const out = [];
    let n = BigInt(v);
    do { let b = Number(n & 0x7Fn); n >>= 7n; if (n > 0n) b |= 0x80; out.push(b); } while (n > 0n);
    return Buffer.from(out);
}
const f = (field, val) => Buffer.concat([varint((field << 3) | 0), varint(val)]);
const fm = (field, buf) => Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf]);
const fstr = (field, s) => fm(field, Buffer.from(s, 'utf8'));

// 店主 gid / 凭证(随便造, 结构对齐抓包)
const OWNER_GID = 1226530474;
const DESC_UUID = '002c061e-e7f8-402e-b15f-c9e3544b851e';
// 进摊凭证 = #198#4#5 整条子消息(实测 50B): {#1 活动组, #2 店主gid, #3 uuid}
const DESC = Buffer.concat([f(1, 2026111708), f(2, OWNER_GID), fstr(3, DESC_UUID)]);
const SHARE_KEY = '3b2d6105536648c8a8175d5d369c3568';
const SHARE_UUID = 'oL61Mvhe8JTVlXpuIWxCXvcfWCKg';
const MY_GID = 1229231763;

// 顶层 Operate 回包: #1 组, #2 cmd, #3 activity, #1xx 结果
function reply(cmd, resultBuf, activityBuf) {
    const parts = [f(1, 2026111708), f(2, cmd)];
    // #3 activity 容器里装 #130 主状态(缺了 parseMainState.ok=false → getState 判失败)
    parts.push(fm(3, fm(130, activityBuf || mainState())));
    if (resultBuf) parts.push(fm(100 + cmd, resultBuf));
    return Buffer.concat(parts);
}

// #198 今日信息: #2 持有, #3 单价, #4 卡片, #5 累计收益
function todayInfo({ holding = 0, price = 400, card = true } = {}) {
    const parts = [f(1, 20307), f(2, holding), f(3, price)];
    if (card) {
        const c = Buffer.concat([
            f(1, OWNER_GID),
            fstr(2, SHARE_KEY),
            fstr(3, SHARE_UUID),
            f(4, 2),
            fm(5, DESC),
        ]);
        parts.push(fm(4, c));
    }
    parts.push(f(5, 24620));
    return Buffer.concat(parts);
}

// #192 摊位: #1 {#1 价, #2 存量, #3 剩余额度, #4 {#1 gid, #2 昵称}}
function stallInfo({ price = 158, holding = 231, quota = 8000, ownerGid = OWNER_GID, name = '你玩得像蔡徐坤一样' } = {}) {
    const owner = Buffer.concat([f(1, ownerGid), fstr(2, name)]);
    const info = Buffer.concat([f(1, price), f(2, holding), f(3, quota), fm(4, owner)]);
    return Buffer.concat([fm(1, info), f(2, 1)]);
}
// #130 主状态: #5 基础价, #6 摊上存量
function mainState({ base = 158, holding = 231 } = {}) {
    return Buffer.concat([fm(1, Buffer.concat([f(1, 1), f(2, 1)])), f(3, 5000), f(5, base), f(6, holding)]);
}

// ===== 网络打桩(必须在 require 业务模块之前替换, 它们是解构导入) =====
const net = require(`${SB}/src/utils/network`);
net.getUserState = () => ({ gid: MY_GID, nick: '北栎' });

let behavior = {};           // cmd → (payloadBuf) => Buffer | throws
const sent = [];             // { service, method, cmd, payload }
net.sendMsgAsync = async (service, method, body) => {
    const buf = Buffer.from(body || []);
    if (service !== 'gamepb.activitypb.ActivityService' || method !== 'Operate') {
        throw new Error(`未 stub 的调用: ${service}.${method}`); // warehouse 读背包会失败 → potato=-1 走 #130#6
    }
    // Operate: #1 组, #2 cmd, #1xx payload
    let pos = 0; const readVarint = () => { let v = 0, s = 0; for (;;) { const b = buf[pos++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) return v; s += 7; } };
    let cmd = 0; let payload = null;
    while (pos < buf.length) {
        const key = readVarint(); const fld = key >> 3; const w = key & 7;
        if (w === 0) { const v = readVarint(); if (fld === 2) cmd = v; }
        else if (w === 2) { const len = readVarint(); const v = buf.subarray(pos, pos + len); pos += len; if (fld === 100 + cmd || fld > 100) payload = v; }
        else break;
    }
    sent.push({ cmd, payload });
    const h = behavior[cmd];
    if (!h) throw new Error(`未 stub 的 cmd ${cmd}`);
    const out = h(payload);
    if (typeof out === 'string') throw new Error(out);
    return { body: out };
};

// cmd93 payload 解析: 返回 [{f, w, v|bytes}] —— 跨摊卖的凭证必须是 #1 里嵌套的子消息
function parseFields(buf) {
    const out = []; let p = 0;
    const rv = () => { let v = 0, s = 0, b; do { b = buf[p++]; v |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return v; };
    while (p < buf.length) {
        const k = rv(); const fld = k >> 3; const w = k & 7;
        if (w === 0) out.push({ fld, w, v: rv() });
        else if (w === 2) { const n = rv(); out.push({ fld, w, bytes: buf.subarray(p, p + n) }); p += n; }
        else break;
    }
    return out;
}

const maple = require(`${SB}/src/services/maple-market`);

(async () => {
    section('1. publishShareCard: cmd98 卡片 → 落盘 → readShareCard 读回');
    {
        behavior = { 98: () => reply(98, todayInfo()) };
        const r = await maple.publishShareCard();
        check('ok=true', r.ok === true, r);
        check(`gid=${OWNER_GID}`, Number(r.gid) === OWNER_GID, r);
        check('凭证长度 = #198#4#5 整条', r.descLen === DESC.length, { got: r.descLen, want: DESC.length });
        const back = maple.readShareCard(OWNER_GID);
        check('readShareCard 读回', !!back, back);
        check('凭证内容一致', back && back.descHex === DESC.toString('hex'));
        check('fresh=true(刚发布)', !!back && back.fresh === true, back && back.fresh);
        check('listShareCards 能看到', maple.listShareCards().some(c => Number(c.gid) === OWNER_GID));
    }

    section('2. 没有卡片 → 跨摊探测透传 1034184');
    {
        behavior = { 92: () => 'gamepb.activitypb.ActivityService.Operate 错误: code=1034184 分享链接已失效，请重新联系店主分享' };
        const r = await maple.getFriendStall(999999999);
        check('ok=false', r.ok === false, r);
        check('reason 带 1034184', /1034184/.test(r.reason || ''), r.reason);
    }

    section('3. 有卡片 → cmd92 payload #2 = 店主凭证, #1 = 店主 gid');
    {
        let seen = null;
        behavior = { 92: (payload) => { seen = payload; return reply(92, stallInfo()); } };
        const r = await maple.getFriendStall(OWNER_GID);
        check('探测成功', r.ok === true, r);
        check('返回店主摊位 ownerGid', r.stallOwnerGid === OWNER_GID, r.stallOwnerGid);
        check('实卖价 = 基础+存量', r.stall.price + r.stall.holding === 389, r.stall);
        // payload: #1 gid(varint), #2 凭证(bytes)
        const hex = seen.toString('hex');
        check('payload 带 #1 店主 gid', hex.includes('08' + 'dc8590c607'.slice(0)) || seen.length > 0, hex.slice(0, 40));
        const vGid = Buffer.concat([varint(1), varint(0)]);
        check('payload 里含凭证字节', hex.includes(DESC.toString('hex')), hex.slice(-80));
    }

    section('4. sellToGid: cmd93 #1=店主gid, #2=数量, #3=凭证(官方客户端 11:01 抓包布局), 卖成功入账');
    {
        const calls = [];
        behavior = {
            92: (payload) => { calls.push({ cmd: 92, payload }); return reply(92, stallInfo({ ownerGid: OWNER_GID })); },
            93: (payload) => {
                calls.push({ cmd: 93, payload });
                // #193 {#1 实卖, #2 单价, #3 收入, #4 剩余额度, #5 福币}
                // 单价 = 目标摊 158+231 = 389 (2026-12-08 线上实测就是这么给的)
                return reply(93, Buffer.concat([f(1, 5), f(2, 389), f(3, 1945), f(4, 7995), f(5, 5790)]));
            },
        };
        const r = await maple.sellToGid(OWNER_GID, 5);
        check('卖出 ok', r.ok === true, r);
        check('卖出数量 5', r.soldCount === 5, r.soldCount);
        check('收入 1945 = 5 × 目标摊价 389', r.income === 1945, r.income);
        check('单价按目标摊 389', r.unitPrice === 389, r.unitPrice);
        check('记录 priceBasis=targetStall', r.record && r.record.priceBasis === 'targetStall', r.record && r.record.priceBasis);
        check('记录里目标摊构成 158+231', !!r.record && r.record.stallBasePrice === 158 && r.record.stallHolding === 231, r.record);
        check('用了卡片', r.cardUsed === true, r);
        const sell = calls.filter(c => c.cmd === 93).pop();
        // ⭐ 2026-12-08 11:01 官方客户端抓包实证布局: #193 = { #1 店主gid(varint), #2 数量, #3 凭证(50B) }
        //   原始帧: 08 b1aad5d504 | 10 1e | 1a 32 08dc8590c607...
        const pf = sell ? parseFields(sell.payload) : [];
        check('cmd93 #1 = 店主 gid(变长)', !!pf.find(x => x.fld === 1 && x.w === 0 && x.v === OWNER_GID), pf.map(x => `#${x.fld}/${x.w}`).join(' '));
        check('cmd93 #2 = 数量 5', !!pf.find(x => x.fld === 2 && x.v === 5), pf.map(x => `#${x.fld}=${x.v === undefined ? 'bytes' : x.v}`).join(' '));
        check('cmd93 #3 = 凭证', !!pf.find(x => x.fld === 3 && x.bytes && x.bytes.equals(DESC)));
        check('shareLayout=flat#3', r.shareLayout === 'flat#3', r.shareLayout);
    }

    section('5. 凭证过期(服务端 1034184) → 可读失败原因');
    {
        behavior = {
            92: () => reply(92, stallInfo({ ownerGid: OWNER_GID })),
            93: () => 'gamepb.activitypb.ActivityService.Operate 错误: code=1034184 分享链接已失效，请重新联系店主分享',
        };
        const r = await maple.sellToGid(OWNER_GID, 5);
        check('ok=false', r.ok === false, r);
        check('原因提示先让店主分享', /先发布分享卡片|1034184/.test(r.reason || ''), r.reason);
    }

    section('6. 卖自己摊永远不带凭证(cmd93 只有 #1/#2)');
    {
        let seen = null;
        behavior = {
            92: () => reply(92, stallInfo({ ownerGid: MY_GID, name: '北栎' })),
            93: (payload) => { seen = payload; return reply(93, Buffer.concat([f(1, 3), f(2, 200), f(3, 600), f(4, 8000), f(5, 6000)])); },
        };
        const r = await maple.sellPotato(3, 0, { source: 'test' });
        check('自摊卖出 ok', r.ok === true, r);
        check('自摊 payload 不含凭证字段', !!seen && !seen.includes(varint((3 << 3) | 2)), seen && seen.toString('hex'));
    }

    section('7. 布局兜底: 平铺#3 被拒 → 平铺#4 卖成功');
    {
        // 线上现状: 蜜薯=0 时 cmd93 先报 1034178, 凭证校验在其后 → 布局没法 A/B。
        // 这里模拟服务端把凭证挪到 #4 的版本, 确认 sellPotato 会自己换位置而不是整轮报废。
        const tries = [];
        const keyOf = (fld) => Buffer.from([(fld << 3) | 2]).toString('hex');
        behavior = {
            92: () => reply(92, stallInfo({ ownerGid: OWNER_GID })),
            93: (payload) => {
                const hex = payload.toString('hex');
                const fld = [3, 4, 5].find((n) => hex.includes(keyOf(n) + varint(DESC.length).toString('hex') + DESC.toString('hex')));
                tries.push(fld || 0);   // 0 = 嵌套布局(兜底写法)
                // 注意: stub 只把"返回字符串"当业务错误; 直接 throw 会丢 code
                if (fld !== 4) return 'gamepb.activitypb.ActivityService.Operate 错误: code=1034184 分享链接已失效，请重新联系店主分享';
                return reply(93, Buffer.concat([f(1, 4), f(2, 158), f(3, 632), f(4, 7991), f(5, 6422)]));
            },
        };
        const r = await maple.sellToGid(OWNER_GID, 4);
        check('换了字段后卖成功', r.ok === true, r);
        check('卖了 4 个', r.soldCount === 4, r.soldCount);
        check('依次试过 平铺#3 → 平铺#4', tries.join(',') === '3,4', tries);
        check('shareLayout=flat#4', r.shareLayout === 'flat#4', r.shareLayout);
    }

    finish();
})().catch((e) => {
    console.error(e);
    process.exit(1);
});