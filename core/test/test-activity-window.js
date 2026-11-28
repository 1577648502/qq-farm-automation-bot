/**
 * 活动时间窗自动开关回归测试
 *
 * 需求(2026-11-28):「每个活动不是都有时间吗, 你根据时间自动开关, 活动结束了就下线」。
 * 实现: services/activity-window.js 读 ActivityService.List 的 all_activities,
 *   按 start_time/end_time 判定 active / not_started / ended / unknown,
 *   只有 active(或 unknown fail-open) 才允许对应自动化运行。
 *
 * 用真实抓包验证(20261128-161222_蜜薯 idx51, 72 条 all_activities):
 *   牧歌初启 11-17→11-30 进行中; 以薯换福 11-25→12-09 进行中;
 *   秋祈良愿/快乐不独享/奶茶热销中/千星同明/公益小红花/S3 萌宠/雨落成诗 均已结束
 *   —— 以前这些结束的活动仍在每 20 分钟空跑, 现在应自动下线。
 *
 * 运行: node test/test-activity-window.js
 */
const path = require('node:path');
const fs = require('node:fs');

const { setupSandbox, isolateDataDir, createChecker } = require('./harness');

const SB = setupSandbox();
const { section, check, finish } = createChecker();
process.env.FARM_ACCOUNT_ID = 'activity-window-test';
isolateDataDir(SB, 'activity-window-test');

const proto = require(path.join(SB, 'src/utils/proto'));
const aw = require(path.join(SB, 'src/services/activity-window'));
const T = aw.__testing;

const CAP = path.join(__dirname, '..', '..', 'wx-code-grabber', 'captures',
    '20261128-161222_蜜薯.decoded.jsonl');

/** 按 idx 取抓包帧 */
function frame(idx) {
    for (const line of fs.readFileSync(CAP, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const j = JSON.parse(line);
        if (j.idx === idx) return j;
    }
    throw new Error(`抓包里没有 idx=${idx}`);
}

async function main() {
    await proto.loadProto();

    section('1. 条目解析: 负数/未配置时间视为未知, 空名字丢弃');
    {
        const entries = T.normalizeEntries([
            { id: 1, name: '牧歌初启', start_time: 100, end_time: 200 },
            { id: 2, name: '   ', start_time: 1, end_time: 2 },
            { id: 3, name: '无时间活动', start_time: -62135596800, end_time: -62135596800 },
            { id: 4, name: '只有结束', start_time: 0, end_time: 300 },
        ]);
        check('空名字被丢弃', entries.length === 3, entries.length);
        check('负数时间(0001-01-01) → 0(未配置)',
            entries[1].name === '无时间活动' && entries[1].startTime === 0 && entries[1].endTime === 0, entries[1]);
        check('0 结束时间保留为 0', entries[2].endTime === 300 && entries[2].startTime === 0, entries[2]);
    }

    section('2. entryState 四态');
    {
        check('窗口内 → active', T.entryState({ startTime: 100, endTime: 200 }, 150) === 'active');
        check('已过结束 → ended', T.entryState({ startTime: 100, endTime: 200 }, 201) === 'ended');
        check('未到开始 → not_started', T.entryState({ startTime: 100, endTime: 200 }, 99) === 'not_started');
        check('起止都未配置 → unknown', T.entryState({ startTime: 0, endTime: 0 }, 150) === 'unknown');
        check('只配结束: 未到期视为 active', T.entryState({ startTime: 0, endTime: 200 }, 150) === 'active');
        check('只配结束: 过期 → ended', T.entryState({ startTime: 0, endTime: 200 }, 201) === 'ended');
        check('只配开始: 未到 → not_started', T.entryState({ startTime: 100, endTime: 0 }, 99) === 'not_started');
    }

    section('3. resolveGate 聚合: 同名多子条目 / 轮空间隙 / fail-open');
    {
        const sub = T.normalizeEntries([
            { id: 1700, name: '牧歌初启', start_time: 100, end_time: 200 },
            { id: 1702, name: '牧歌初启', start_time: 100, end_time: 200 },
            { id: 1703, name: '牧歌初启', start_time: 100, end_time: 200 },
        ]);
        const r1 = T.resolveGate('muge', sub, 150);
        check('多个子条目同时进行 → 开放', r1.open === true && r1.state === 'active', r1);

        const ended = T.normalizeEntries([
            { id: 1, name: '秋祈良愿', start_time: 100, end_time: 200 },
            { id: 2, name: '秋祈良愿', start_time: 100, end_time: 220 },
        ]);
        const r2 = T.resolveGate('autumnWish', ended, 300);
        check('全部结束 → 关闭, endTime 取最晚', r2.open === false && r2.state === 'ended' && r2.endTime === 220, r2);
        check('reason 带「已结束」', /已结束/.test(r2.reason || ''), r2.reason);

        // 同一个名字有两轮: 上一轮结束 + 下一轮未开始(以薯换福/故友重逢 实测存在)
        const gap = T.normalizeEntries([
            { id: 1, name: '以薯换福', start_time: 100, end_time: 200 },
            { id: 2, name: '以薯换福', start_time: 500, end_time: 600 },
        ]);
        const r3 = T.resolveGate('maple', gap, 300);
        check('轮空间隙 → not_started, 取下一轮开始时间', r3.open === false && r3.state === 'not_started' && r3.startTime === 500, r3);

        const r4 = T.resolveGate('maple', T.normalizeEntries([
            { id: 1, name: '以薯换福', start_time: 100, end_time: 200 },
            { id: 2, name: '以薯换福', start_time: 500, end_time: 600 },
        ]), 550);
        check('下一轮开始后 → 恢复开放', r4.open === true && r4.state === 'active' && r4.endTime === 600, r4);

        const r5 = T.resolveGate('charity', [], 300);
        check('列表里找不到活动 → fail-open 开放(unknown)', r5.open === true && r5.state === 'unknown', r5);

        const r6 = T.resolveGate('charity', T.normalizeEntries([
            { id: 1, name: '公益小红花', start_time: 0, end_time: 0 },
        ]), 300);
        check('条目存在但无时间 → fail-open 开放(unknown)', r6.open === true && r6.state === 'unknown', r6);

        check('未配置的闸门 key → 开放', T.resolveGate('not_a_gate', ended, 300).open === true);
    }

    section('4. 真实抓包(20261128-161222_蜜薯 idx51): 9 个自动化的时间窗判定');
    {
        const f = frame(51);
        const reply = proto.types.ActivityListReply.decode(Buffer.from(f.bodyHex || '', 'hex'));
        const entries = T.normalizeEntries(reply.all_activities);
        const nowSec = Math.floor(f.ts);
        check('all_activities 共 72 条', entries.length === 72, entries.length);
        check('抓包时刻 = 11-28 16:12(北京时间)', T.fmtTime(nowSec) === '11-28 16:12', T.fmtTime(nowSec));

        const expectActive = {
            muge: 1796054399,   // 牧歌初启 11-17→11-30 23:59
            maple: 1796831999,  // 以薯换福 11-25→12-09 23:59
        };
        for (const [key, endTime] of Object.entries(expectActive)) {
            const r = T.resolveGate(key, entries, nowSec);
            check(`${key}(${aw.GATES[key].label}) 进行中, 结束 ${T.fmtTime(endTime)}`,
                r.open === true && r.state === 'active' && r.endTime === endTime, r);
        }

        const expectEnded = {
            autumnWish: 1791388799,  // 秋祈良愿 10-07 23:59
            happyShare: 1791820799,  // 快乐不独享 10-13 23:59
            milkTea: 1794844799,     // 奶茶热销中 11-16 23:59
            star: 1787846399,        // 千星同明 08-28 23:59
            charity: 1788969599,     // 公益小红花 09-09 23:59
            mengchong: 1791820799,   // S3 萌宠 10-13 23:59
            weather: 1788883199,     // 雨落成诗 09-09 23:59
        };
        for (const [key, endTime] of Object.entries(expectEnded)) {
            const r = T.resolveGate(key, entries, nowSec);
            check(`${key}(${aw.GATES[key].label}) 已结束 → 自动下线`,
                r.open === false && r.state === 'ended' && r.endTime === endTime, r);
        }
        check('九个自动化闸门全部配置', Object.keys(aw.GATES).length === 9, Object.keys(aw.GATES));
    }

    section('5. checkWindow: 缓存命中时不发请求, 状态与 fail-open 正确');
    {
        const now = Math.floor(Date.now() / 1000);
        T.setCache([{ id: 1, name: '牧歌初启', startTime: now - 3600, endTime: now + 3600 }]);
        const r1 = await aw.checkWindow('muge');
        check('进行中 → 开放', r1.open === true && r1.state === 'active', r1);

        T.setCache([{ id: 1, name: '牧歌初启', startTime: now - 7200, endTime: now - 3600 }]);
        const r2 = await aw.checkWindow('muge');
        check('已结束 → 关闭 + reason 带已结束', r2.open === false && r2.state === 'ended' && /已结束/.test(r2.reason || ''), r2);

        T.setCache([]);
        const r3 = await aw.checkWindow('muge');
        check('列表里没有该活动 → fail-open 开放', r3.open === true && r3.state === 'unknown', r3);

        T.setCache([{ id: 1, name: '牧歌初启', startTime: now + 1800, endTime: now + 3600 }]);
        const r4 = await aw.checkWindow('muge');
        check('未开始 → 关闭 + reason 带未开始', r4.open === false && r4.state === 'not_started' && /未开始/.test(r4.reason || ''), r4);

        const all = await aw.getActivityWindows();
        check('getActivityWindows 返回全部 9 个闸门', Object.keys(all.gates).length === 9, Object.keys(all.gates));
    }

    section('6. worker.js 接线: 调度路径全部经过时间窗闸门');
    {
        const src = fs.readFileSync(path.join(SB, 'src/core/worker.js'), 'utf8');
        check('worker 引入 activity-window 模块', /require\('\.\.\/services\/activity-window'\)/.test(src));
        check('isActivityOpen 闸门 helper 存在', /async function isActivityOpen\(key\)/.test(src));

        const runnerGates = {
            runAutumnWish: 'autumnWish',
            runMilkTea: 'milkTea',
            runMapleShareDaily: 'maple',
            runMaple: 'maple',
            runHappyShare: 'happyShare',
            runMuge: 'muge',
        };
        for (const [fn, key] of Object.entries(runnerGates)) {
            const re = new RegExp(`async function ${fn}\\([\\s\\S]{0,800}?isActivityOpen\\('${key}'\\)`);
            check(`${fn} 入口带 ${key} 时间窗闸门`, re.test(src));
        }

        check('牧歌初启定时器走 runMuge(不再直连 claimMugeActivity)',
            /setIntervalTask\('muge_interval'[\s\S]{0,300}?runMuge\('interval'\)/.test(src)
            && !/setIntervalTask\('muge_interval'[\s\S]{0,300}?claimMugeActivity/.test(src));
        check('每日任务里 千星/天气/公益/萌宠 都按时间窗开关',
            /isActivityOpen\('star'\)[\s\S]{0,80}?checkAndLightUpStar\(\)/.test(src)
            && /isActivityOpen\('weather'\)[\s\S]{0,200}?checkAndRunWeatherTasks/.test(src)
            && /isActivityOpen\('charity'\)[\s\S]{0,80}?checkAndRunCharityTasks/.test(src)
            && /isActivityOpen\('mengchong'\)[\s\S]{0,80}?checkAndRunMengchongTasks/.test(src));
        check('设置页「关→开」立即执行路径也带闸门',
            /star_light_up_immediate[\s\S]{0,300}?isActivityOpen\('star'\)/.test(src)
            && /charity_task_immediate[\s\S]{0,300}?isActivityOpen\('charity'\)/.test(src)
            && /mengchong_task_immediate[\s\S]{0,300}?isActivityOpen\('mengchong'\)/.test(src));

        // claimMugeActivity 只应剩两处: runMuge(自动) + 面板手动命令分发
        const mugeCalls = src.match(/claimMugeActivity\(/g) || [];
        check('claimMugeActivity 仅 2 处调用(runMuge + 手动命令)', mugeCalls.length === 2, mugeCalls.length);
        const starCalls = src.match(/checkAndLightUpStar\(\)/g) || [];
        check('checkAndLightUpStar 仅 2 处自动调用(每日 + 立即), 都带闸门', starCalls.length === 2, starCalls.length);
    }

    finish();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
