/**
 * 任务系统 - 自动领取任务奖励
 */

const { isAutomationOn } = require('../models/store');
const { sendMsgAsync, networkEvents } = require('../utils/network');
const { types } = require('../utils/proto');
const { toLong, toNum, log, logWarn, sleep } = require('../utils/utils');
const { createScheduler } = require('./scheduler');
const { recordOperation } = require('./stats');
const { getItemById } = require('../config/gameConfig');

let checking = false;
let taskClaimDoneDateKey = '';
let taskClaimLastAt = 0;
const taskScheduler = createScheduler('task');

function getDateKey() {
    const { getServerTimeSec } = require('../utils/utils');
    const nowSec = getServerTimeSec();
    const nowMs = nowSec > 0 ? nowSec * 1000 : Date.now();
    const bjOffset = 8 * 3600 * 1000;
    const bjDate = new Date(nowMs + bjOffset);
    const y = bjDate.getUTCFullYear();
    const m = String(bjDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(bjDate.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// ============ 任务 API ============

/**
 * 拉任务列表。
 * @param {{sceneId?: number}} opts  sceneId=2 拉牧场任务(GLOBAL_SCENE_ID_BIG_FARM), 省略=农场
 */
async function getTaskInfo(opts = {}) {
    const sceneId = toNum(opts && opts.sceneId) || 0;
    const body = types.TaskInfoRequest.encode(types.TaskInfoRequest.create({
        scene_id: toLong(sceneId),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.taskpb.TaskService', 'TaskInfo', body);
    return types.TaskInfoReply.decode(replyBody);
}

async function claimTaskReward(taskId, doShared = false) {
    const body = types.ClaimTaskRewardRequest.encode(types.ClaimTaskRewardRequest.create({
        id: toLong(taskId),
        do_shared: doShared,
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.taskpb.TaskService', 'ClaimTaskReward', body);
    return types.ClaimTaskRewardReply.decode(replyBody);
}

/**
 * 客户端上报任务进度(2026-11-26 抓包 20261117-144729_牧场流程验证 定案):
 *   C->S {#1: task_id, #2: progress} → 服务端直接把任务进度置到该值并判完成。
 * 用于"UI 行为类"任务(如 cond_type=20「打开好友面板」): 服务端无法从别的 RPC 推断
 * 玩家打开过面板, 官方客户端就是在面板打开时上报 {task_id, 1}。
 */
async function clientReportProgress(taskId, progress) {
    const body = types.ClientReportProgressRequest.encode(types.ClientReportProgressRequest.create({
        task_id: toLong(taskId),
        progress: toLong(progress),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.taskpb.TaskService', 'ClientReportProgress', body);
    return types.ClientReportProgressReply.decode(replyBody);
}

async function claimDailyReward(type, pointIds) {
    if (!types.ClaimDailyRewardRequest || !types.ClaimDailyRewardReply) {
        return { items: [] };
    }
    const body = types.ClaimDailyRewardRequest.encode(types.ClaimDailyRewardRequest.create({
        type: Number(type) || 0,
        point_ids: (pointIds || []).map(id => toLong(id)),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.taskpb.TaskService', 'ClaimDailyReward', body);
    return types.ClaimDailyRewardReply.decode(replyBody);
}

// ============ 任务分析 ============

function formatTask(t, category = 'main') {
    return {
        id: toNum(t.id),
        desc: t.desc || `任务#${toNum(t.id)}`,
        category,
        progress: toNum(t.progress),
        totalProgress: toNum(t.total_progress),
        isClaimed: t.is_claimed,
        isUnlocked: t.is_unlocked,
        shareMultiple: toNum(t.share_multiple),
        rewards: (t.rewards || []).map(r => ({ id: toNum(r.id), count: toNum(r.count) })),
        canClaim: t.is_unlocked && !t.is_claimed && toNum(t.progress) >= toNum(t.total_progress) && toNum(t.total_progress) > 0
    };
}

/**
 * 分析任务列表，找出可领取的任务
 */
function analyzeTaskList(tasks, category = 'main') {
    const claimable = [];
    for (const task of tasks) {
        const t = formatTask(task, category);
        if (t.canClaim) {
            claimable.push(t);
        }
    }
    return claimable;
}

/**
 * 计算奖励摘要
 */
function getRewardSummary(items) {
    const summary = [];
    for (const item of items) {
        const id = toNum(item.id);
        const count = toNum(item.count);
        // 货币用固定叫法, 其余从游戏配置查名字(原来只会显示"物品#80031x30")
        let name = '';
        if (id === 1 || id === 1001) name = '金币';
        else if (id === 2 || id === 1101) name = '经验';
        else if (id === 1002) name = '点券';
        else if (id === 1007) name = '金券';
        else if (id === 1008) name = '松果';
        if (!name) {
            try {
                const info = getItemById(id);
                if (info && info.name) name = String(info.name);
            } catch { /* 配置没加载就退回 id */ }
        }
        summary.push(name ? `${name}x${count}` : `物品#${id}x${count}`);
    }
    return summary.join('/');
}

function buildDailyTasksForDebug(taskInfo) {
    const ti = taskInfo && typeof taskInfo === 'object' ? taskInfo : {};
    const dailyList = Array.isArray(ti.daily_tasks) ? ti.daily_tasks : [];
    if (dailyList.length > 0) return dailyList;
    const merged = [
        ...(Array.isArray(ti.tasks) ? ti.tasks : []),
        ...(Array.isArray(ti.growth_tasks) ? ti.growth_tasks : []),
    ];
    return merged.filter((t) => toNum(t && t.task_type) === 2);
}

async function checkAndClaimActives(actives) {
    const list = Array.isArray(actives) ? actives : [];
    let scanned = 0;
    let claimed = 0;
    let errors = 0;
    for (const active of list) {
        const activeType = toNum(active.type);
        const rewards = active.rewards || [];
        const claimable = rewards.filter(r => toNum(r.status) === 2);
        if (!claimable.length) continue;
        scanned += claimable.length;
        const pointIds = claimable.map(r => toNum(r.point_id)).filter(n => n > 0);
        if (!pointIds.length) continue;
        const typeName = activeType === 1 ? '日活跃' : (activeType === 2 ? '周活跃' : `活跃${activeType}`);
        try {
            log('活跃', `${typeName} 发现 ${pointIds.length} 个可领取奖励`, {
                module: 'task', event: '扫描活跃奖励', result: 'ok', activeType, count: pointIds.length
            });
            const reply = await claimDailyReward(activeType, pointIds);
            const items = reply.items || [];
            if (items.length > 0) {
                log('活跃', `${typeName} 领取: ${getRewardSummary(items)}`, {
                    module: 'task', event: '领取活跃奖励', result: 'ok', activeType, count: items.length
                });
            }
            claimed += pointIds.length;
            await sleep(300);
        } catch (e) {
            errors += 1;
            log('活跃', `${typeName} 领取失败: ${e.message}`, {
                module: 'task', event: '领取活跃奖励', result: 'error', activeType
            });
        }
    }
    return { scanned, claimed, errors };
}

// ⭐ 2026-11-22 性能: 图鉴探测原先跟着 farm tick 每 20~25 秒打一遍且几乎永远空手
//   (≈800 探测 RPC/h)。领奖是进度事件驱动的, 60s 节流足够及时 —— 漏领一次下一分钟也能捡回来。
// ⭐ 2026-11-29 再降频: 服务端对已领完的图鉴每次都回显同样的奖励(见下方注释),
//   每轮实际是 2×getBag + 2×ClaimAllRewardsV2 + 重量分查询(含牧场场景切换),
//   60s 一轮纯属空转 → 改为 10 分钟; 真有新奖励晚 10 分钟领到不影响任何收益。
const ILLUSTRATED_PROBE_INTERVAL_MS = 10 * 60 * 1000;
let lastIllustratedProbeAt = 0;

async function checkAndClaimIllustratedRewards(force = false) {
    const nowMs = Date.now();
    if (!force && nowMs - lastIllustratedProbeAt < ILLUSTRATED_PROBE_INTERVAL_MS) return false;
    const { claimAllRewards, tryBeginIllustratedClaim, endIllustratedClaim } = require('./illustrated');
    // 与牧场巡检的 claimIllustratedRewards 互斥: 后到者跳过, 避免重复领/重复记
    if (!tryBeginIllustratedClaim()) return false;
    lastIllustratedProbeAt = nowMs;
    try {
        // 领取前后背包快照: 用于判定回包奖励是否真的入账
        const { getBagCountMap, diffRewardGains } = require('./warehouse');
        let prevSnapshot = await getBagCountMap();
        // ⭐ 两类图鉴都要领(抓包: 领奖请求 #1 = 类别, 1=植物 / 101=牧场普通动物图鉴)
        //
        // ⚠ 2026-11-28 修正: 不能拿「单条目可领」当闸门!
        //   抓包 20261117-162604_牧场1 idx127: 101 的 28 条条目全部 has_reward=1
        //   (单条目早已领完), 官方客户端仍然发 ClaimAllRewardsV2 {1:101},
        //   回包 items=1002×200 —— 这是**普通图鉴的总进度奖励**, 与单条目状态无关,
        //   列表接口也没有任何字段能表示它可领(只能靠服务端回包)。
        //   旧实现 "arr.some(可领) → 否则 continue" 因此把总奖励永久跳过。
        //   现在每轮直接对两类各发一次(无可领时服务端照样回显, 见下), 原实现每轮的
        //   2 次列表查询正好省掉; 且是串行 await, 不会抬高瞬时并发。
        const gotByType = { 1: [], 101: [] };
        const gainsByType = { 1: [], 101: [] };
        for (const listType of [1, 101]) {
            try {
                const reply = await claimAllRewards(listType);
                gotByType[listType] = [
                    ...(Array.isArray(reply && reply.items) ? reply.items : []),
                    ...(Array.isArray(reply && reply.bonus_items) ? reply.bonus_items : []),
                ];
            } catch { /* 单类失败不影响另一类 */ }
            // 每类领完立刻取快照: 窗口只跨一次请求, 增量归因到具体类别也更准
            if (gotByType[listType].length) {
                const snap = await getBagCountMap();
                gainsByType[listType] = diffRewardGains(prevSnapshot, snap, gotByType[listType]);
                if (snap) prevSnapshot = snap;
            }
        }
        // ⭐ 总奖励档位(巨大图鉴「重量分」分档奖励, 2026-11-22 抓包定案) ——
        //   与上面的单条目奖励完全独立: 每档一份(点券+物品), score 达标且未领时
        //   GetRanchWeightScoreV2 返回 claimable=1。查询是空 body 请求, 每轮都查不亏。
        let weightClaimedTiers = [];
        let weightGains = [];
        try {
            const { claimAllRanchWeightScoreRewards } = require('./illustrated');
            const wr = await claimAllRanchWeightScoreRewards();
            weightClaimedTiers = wr.claimedTiers || [];
            // 只有真的领了档位才再取一次快照(平时零档可领, 省一次 Bag 请求)
            if (weightClaimedTiers.length) {
                const snap = await getBagCountMap();
                // ⚠ 档位奖励字段是 item_id(RanchWeightReward), diffRewardGains 已兼容
                weightGains = diffRewardGains(prevSnapshot, snap, wr.items || []);
            }
        } catch { /* 总奖励失败不影响单条目 */ }

        // ⭐ 2026-11-29 修正(线上: 图鉴早领完了, 日志仍每轮报"领取成功 2 项"):
        //   服务端对已领完的图鉴**每次都会回显**奖励 —— 实测 ClaimAllRewardsV2 回包
        //   恒为 2×1002×200(1/101 两类各一份总奖励), 而背包点券 95 秒内 0 增长。
        //   回包非空 ≠ 领取成功: 只有背包里对应物品数量真的增加才算入账。
        const gainMap = new Map();
        for (const g of [...gainsByType[1], ...gainsByType[101], ...weightGains]) {
            gainMap.set(g.id, (gainMap.get(g.id) || 0) + g.count);
        }
        const gains = [...gainMap].map(([id, count]) => ({ id, count }));
        if (!gains.length) {
            // 全是服务端回显(或无背包快照无法确认): 不写"领取成功"、不记统计
            return false;
        }

        const gainTicket = toNum((gains.find(g => g.id === 1002) || {}).count);
        const gainText = gains.map(g => `${g.id}x${g.count}`).join('、');
        const ranchGained = gainsByType[101].length > 0;
        const weightNote = weightClaimedTiers.length ? `, 总奖励档${weightClaimedTiers.join('/')}` : '';
        log('任务', `图鉴奖励领取成功 ${gains.length} 项(${gainText})${gainTicket > 0 ? `, 点券+${gainTicket}` : ''}${ranchGained ? `(含牧场图鉴 ${gotByType[101].length})` : ''}${weightNote}`, {
            module: 'task',
            event: '图鉴奖励',
            result: 'ok',
            scope: 'illustrated',
            count: gains.length,
        });
        taskClaimDoneDateKey = getDateKey();
        taskClaimLastAt = Date.now();
        recordOperation('taskClaim', 1);
        // 牧场普通图鉴单独计数, 便于观察 101 类的领取情况
        if (ranchGained) recordOperation('ranchIllustrated', gotByType[101].length);
        // 总奖励档位单独计数
        if (weightClaimedTiers.length) recordOperation('ranchWeightReward', weightClaimedTiers.length);
        return true;
    } catch {
        return false;
    } finally {
        endIllustratedClaim();
    }
}

// 牧场(大农场)场景 ID —— 见 docs/mc-ranch/牧场任务系统功能文档.md
const RANCH_SCENE_ID = 2;

// ============ 自动领取 ============

async function checkAndClaimTasks() {
    if (checking) return;
    if (!isAutomationOn('task')) return;
    checking = true;
    try {
        const reply = await getTaskInfo();
        if (!reply.task_info) { checking = false; return; }

        const taskInfo = reply.task_info;
        const dailyAll = buildDailyTasksForDebug(taskInfo);

        const dailyClaimable = analyzeTaskList(dailyAll, 'daily');
        const growthClaimable = analyzeTaskList(taskInfo.growth_tasks || [], 'growth');
        const mainClaimable = analyzeTaskList(taskInfo.tasks || [], 'main');
        const claimable = [...dailyClaimable, ...growthClaimable, ...mainClaimable];
        if (claimable.length > 0) {
            log('任务', `发现 ${claimable.length} 个可领取任务`, {
                module: 'task', event: '扫描任务', result: 'ok', count: claimable.length
            });
            if (dailyClaimable.length > 0) {
                log('任务', `每日任务可领取: ${dailyClaimable.map(t => t.desc).join('，')}`, {
                    module: 'task', event: '扫描任务', result: 'ok', count: dailyClaimable.length, scope: 'daily'
                });
            }
            let dailyClaimSuccess = 0;
            for (const task of claimable) {
                const ok = await doClaim(task);
                if (task.category === 'daily' && ok) dailyClaimSuccess += 1;
            }
            if (dailyClaimable.length > 0 && dailyClaimSuccess === 0) {
                log('任务', '每日任务本次未领取成功', {
                    module: 'task', event: '领取任务', result: 'none', scope: 'daily'
                });
            }
        }
        await checkAndClaimActives(taskInfo.actives || []);
        await checkAndClaimIllustratedRewards();
    } catch (e) {
        logWarn('任务', `检查任务失败: ${e.message}`, {
            module: 'task', event: '扫描任务', result: 'error'
        });
    } finally {
        checking = false;
    }
}

/**
 * 「牧场任务」自动领取(2026-11-17, 见 docs/mc-ranch/牧场任务系统功能文档.md)。
 *
 * 牧场任务与农场任务**完全独立**, 共用 TaskService 但列表按 scene_id=2 拉取;
 * 牧场任务只保留 task_type 4(成长)/5(日常)/6(支线), 农场的是 1/2/3。
 * 日常活跃宝箱牧场侧不领取(actives 被客户端过滤)。
 *
 * @returns {{claimable:number, claimed:number, tasks:string[]}}
 */
async function checkAndClaimRanchTasks() {
    const result = { claimable: 0, claimed: 0, tasks: [] };
    if (!isAutomationOn('task')) return result;
    try {
        const reply = await getTaskInfo({ sceneId: RANCH_SCENE_ID });
        const ti = (reply && reply.task_info) || null;
        if (!ti) return result;

        // 只保留牧场任务类型(4/5/6), 兼容分组列表与扁平列表
        const MC_TYPES = new Set([4, 5, 6]);
        const groups = [
            ...(Array.isArray(ti.growth_tasks) ? ti.growth_tasks : []),
            ...(Array.isArray(ti.daily_tasks) ? ti.daily_tasks : []),
            ...(Array.isArray(ti.side_tasks) ? ti.side_tasks : []),
            ...(Array.isArray(ti.tasks) ? ti.tasks : []),
        ];
        const mcTasks = groups.filter(t => MC_TYPES.has(toNum(t && t.task_type)));

        const claimable = analyzeTaskList(mcTasks, 'daily')
            .filter(t => t.progress >= t.totalProgress && !t.isClaimed);

        // UI 行为类任务自动完成(2026-11-26 抓包定案): cond_type=20 的任务(如「打开好友面板」,
        // 官方客户端在打开面板时发 ClientReportProgress {task_id, 1}), 服务端无法从其他 RPC
        // 推断, 不上报就永远卡在 0/1 领不了奖。这里替玩家补上报 → 变可领 → 下面的领取循环收走。
        const reportable = mcTasks.filter(t => {
            const cond = toNum(t && t.cond_type);
            const done = toNum(t && t.progress) >= toNum(t && t.total_progress);
            return cond === 20 && !done && !(t && t.is_claimed);
        });
        for (const raw of reportable) {
            try {
                await clientReportProgress(toNum(raw.id), toNum(raw.total_progress) || 1);
                result.tasks.push(`上报:${formatTask(raw, 'daily').desc}`);
                await sleep(300);
            } catch (e) {
                logWarn('牧场', `上报任务进度失败(#${toNum(raw.id)}): ${e.message}`, {
                    module: 'ranch', event: '牧场任务', result: 'error', taskId: toNum(raw.id),
                });
            }
        }
        // 上报后重新拉一次列表, 让刚完成的任务进入可领集合
        if (reportable.length > 0) {
            const fresh = await getTaskInfo({ sceneId: RANCH_SCENE_ID });
            const ti2 = (fresh && fresh.task_info) || null;
            if (ti2) {
                const groups2 = [
                    ...(Array.isArray(ti2.growth_tasks) ? ti2.growth_tasks : []),
                    ...(Array.isArray(ti2.daily_tasks) ? ti2.daily_tasks : []),
                    ...(Array.isArray(ti2.side_tasks) ? ti2.side_tasks : []),
                    ...(Array.isArray(ti2.tasks) ? ti2.tasks : []),
                ];
                const mc2 = groups2.filter(t => MC_TYPES.has(toNum(t && t.task_type)));
                const extra = analyzeTaskList(mc2, 'daily')
                    .filter(t => t.progress >= t.totalProgress && !t.isClaimed);
                const seen = new Set(claimable.map(t => t.id));
                for (const t of extra) if (!seen.has(t.id)) claimable.push(t);
            }
        }

        result.claimable = claimable.length;
        if (claimable.length === 0) return result;

        log('牧场', `发现 ${claimable.length} 个可领取牧场任务`, {
            module: 'ranch', event: '牧场任务', result: 'ok', count: claimable.length,
        });
        for (const task of claimable) {
            const ok = await doClaim(task);
            if (ok) {
                result.claimed += 1;
                result.tasks.push(task.desc);
            }
        }
        if (result.claimed > 0) {
            log('牧场', `领取牧场任务 x${result.claimed}: ${result.tasks.slice(0, 6).join('，')}`, {
                module: 'ranch', event: '牧场任务', result: 'ok', count: result.claimed,
            });
        }
    } catch (e) {
        logWarn('牧场', `牧场任务领取失败: ${e.message}`, {
            module: 'ranch', event: '牧场任务', result: 'error',
        });
    }
    return result;
}

/**
 * 牧场任务只读视图(面板用)。
 *
 * 与 checkAndClaimRanchTasks 的区别: 那个是自动领, 这个是"给人看" ——
 * 返回每条任务的进度/是否已领/奖励, 页面据此渲染列表并允许单条手动领取。
 *
 * @returns {Promise<{tasks:Array<object>, claimable:number, claimed:number}>}
 */
async function getRanchTaskView() {
    const reply = await getTaskInfo({ sceneId: RANCH_SCENE_ID });
    const ti = (reply && reply.task_info) || null;
    if (!ti) return { tasks: [], claimable: 0, claimed: 0 };

    const MC_TYPES = new Set([4, 5, 6]);
    const groups = [
        ...(Array.isArray(ti.growth_tasks) ? ti.growth_tasks : []),
        ...(Array.isArray(ti.daily_tasks) ? ti.daily_tasks : []),
        ...(Array.isArray(ti.side_tasks) ? ti.side_tasks : []),
        ...(Array.isArray(ti.tasks) ? ti.tasks : []),
    ];
    const mcTasks = groups.filter(t => MC_TYPES.has(toNum(t && t.task_type)));

    const TYPE_LABEL = { 4: '成长', 5: '日常', 6: '支线' };
    // ⚠ analyzeTaskList 只返回"可领"的; 面板要展示**全部**任务(含未完成/已领),
    //   所以这里直接遍历原始任务用 formatTask 归一, 再补上 task_type。
    const tasks = mcTasks.map((raw) => {
        const t = formatTask(raw, 'daily');
        const taskType = toNum(raw && raw.task_type);
        return {
            ...t,
            taskType,
            typeLabel: TYPE_LABEL[taskType] || '任务',
            rewardText: getRewardSummary(t.rewards || []),
        };
    });

    return {
        tasks,
        claimable: tasks.filter(t => t.canClaim).length,
        claimed: tasks.filter(t => t.isClaimed).length,
        total: tasks.length,
    };
}

async function doClaim(task) {
    try {
        const useShare = task.shareMultiple > 1;
        const multipleStr = useShare ? ` (${task.shareMultiple}倍)` : '';

        const claimReply = await claimTaskReward(task.id, useShare);
        const items = claimReply.items || [];
        const rewardStr = items.length > 0 ? getRewardSummary(items) : '无';

        const categoryName = task.category === 'daily' ? '每日任务' : (task.category === 'growth' ? '成长任务' : '任务');
        log('任务', `领取(${categoryName}): ${task.desc}${multipleStr} → ${rewardStr}`, {
            module: 'task', event: '领取任务', result: 'ok', taskId: task.id, shared: useShare
        });
        taskClaimDoneDateKey = getDateKey();
        taskClaimLastAt = Date.now();
        recordOperation('taskClaim', 1);
        await sleep(300);
        return true;
    } catch {
        // 领取失败静默处理
        return false;
    }
}

function onTaskInfoNotify(taskInfo) {
    if (!taskInfo) return;
    if (!isAutomationOn('task')) return;

    const claimable = [
        ...analyzeTaskList(taskInfo.daily_tasks || [], 'daily'),
        ...analyzeTaskList(taskInfo.growth_tasks || [], 'growth'),
        ...analyzeTaskList(taskInfo.tasks || [], 'main'),
    ];
    const actives = taskInfo.actives || [];
    const hasClaimable = claimable.length > 0;
    if (!hasClaimable && actives.length === 0) return;
    if (hasClaimable) log('任务', `有 ${claimable.length} 个任务可领取，准备自动领取...`, {
        module: 'task', event: '领取任务', result: 'plan', count: claimable.length
    });
    taskScheduler.setTimeoutTask('task_claim_debounce', 1000, async () => {
        if (hasClaimable) await claimTasksFromList(claimable);
        await checkAndClaimActives(actives);
        await checkAndClaimIllustratedRewards();
    });
}

async function claimTasksFromList(claimable) {
    if (!isAutomationOn('task')) return;
    for (const task of claimable) {
        await doClaim(task);
    }
}

// ============ 初始化 ============

function initTaskSystem() {
    cleanupTaskSystem();
    networkEvents.on('taskInfoNotify', onTaskInfoNotify);
    taskScheduler.setTimeoutTask('task_init_bootstrap', 4000, () => {
        checkAndClaimTasks();
    });
}

function cleanupTaskSystem() {
    networkEvents.off('taskInfoNotify', onTaskInfoNotify);
    taskScheduler.clearAll();
    checking = false;
}

module.exports = {
    getTaskInfo,
    checkAndClaimTasks,
    checkAndClaimRanchTasks,
    checkAndClaimIllustratedRewards,
    getRanchTaskView,
    initTaskSystem,
    cleanupTaskSystem,
    claimTaskReward,
    clientReportProgress,
    doClaim, // 供手动领取使用
    getTaskClaimDailyState: () => ({
        key: 'task_claim',
        doneToday: taskClaimDoneDateKey === getDateKey(),
        lastClaimAt: taskClaimLastAt,
    }),
    getTaskDailyStateLikeApp: async () => {
        try {
            const reply = await getTaskInfo();
            const ti = reply && reply.task_info ? reply.task_info : {};
            const dailyAll = buildDailyTasksForDebug(ti);
            const completedDaily = dailyAll.filter((t) => {
                const progress = toNum(t && t.progress);
                const totalProgress = toNum(t && t.total_progress);
                return totalProgress > 0 && progress >= totalProgress;
            });
            const completedCount = Math.min(3, completedDaily.length);
            const pendingDaily = dailyAll.filter((t) => {
                const isUnlocked = !!(t && t.is_unlocked);
                const isClaimed = !!(t && t.is_claimed);
                const totalProgress = toNum(t && t.total_progress);
                return isUnlocked && !isClaimed && totalProgress > 0;
            });
            const dailyClaimable = analyzeTaskList(dailyAll, 'daily');
            return {
                key: 'task_claim',
                // 每日任务总数按 3 计算，完成口径为 progress >= total_progress
                doneToday: completedCount >= 3,
                lastClaimAt: taskClaimLastAt,
                claimableCount: dailyClaimable.length,
                pendingCount: pendingDaily.length,
                completedCount,
                totalCount: 3,
            };
        } catch {
            return {
                key: 'task_claim',
                doneToday: false,
                lastClaimAt: taskClaimLastAt,
                claimableCount: 0,
                pendingCount: 0,
                completedCount: 0,
                totalCount: 3,
            };
        }
    },
    getGrowthTaskStateLikeApp: async () => {
        try {
            const reply = await getTaskInfo();
            const ti = reply && reply.task_info ? reply.task_info : {};
            let growthList = Array.isArray(ti.growth_tasks) ? ti.growth_tasks : [];
            if (growthList.length === 0) {
                // fallback: 从 tasks 中按 task_type=1（成长任务）筛选
                const allTasks = Array.isArray(ti.tasks) ? ti.tasks : [];
                growthList = allTasks.filter((t) => toNum(t && t.task_type) === 1);
            }
            const tasks = growthList.map((t) => {
                const progress = Math.max(0, toNum(t && t.progress));
                const totalProgress = Math.max(0, toNum(t && t.total_progress));
                const isClaimed = !!(t && t.is_claimed);
                const isUnlocked = !!(t && t.is_unlocked);
                const isCompleted = totalProgress > 0 && progress >= totalProgress;
                return {
                    id: toNum(t && t.id),
                    desc: (t && t.desc) || `成长任务#${toNum(t && t.id)}`,
                    progress,
                    totalProgress,
                    isClaimed,
                    isUnlocked,
                    isCompleted,
                };
            });
            const totalCount = tasks.length;
            const completedCount = tasks.filter((t) => t.isCompleted).length;
            return {
                key: 'growth_task',
                doneToday: totalCount > 0 && completedCount >= totalCount,
                completedCount,
                totalCount,
                tasks,
            };
        } catch {
            return {
                key: 'growth_task',
                doneToday: false,
                completedCount: 0,
                totalCount: 0,
                tasks: [],
            };
        }
    },
};
