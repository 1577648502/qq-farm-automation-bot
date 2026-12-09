const process = require('node:process');
/**
 * 子进程 Worker - 负责运行单个账号的挂机逻辑
 */
const { parentPort, workerData } = require('node:worker_threads');
const { CONFIG, updateRuntimeConfig } = require('../config/config');
// 线程模式下从 workerData 读取启动模式
if (parentPort && workerData && workerData.startupMode === 'code_refresh') {
    process.env.FARM_STARTUP_MODE = 'code_refresh';
}
const { getLevelExpProgress } = require('../config/gameConfig');
const { getAutomation, getPreferredSeed, getConfigSnapshot, applyConfigSnapshot, getBuyBookConfig, getAutumnWishConfig, getHappyShareEnabled, getMugeEnabled, getMilkTeaConfig, getActivityStatus, getAdGiftEnabled, getLimitedPackConfig, getCollectionEnabled, getMapleConfig, getSystemConfig } = require('../models/store');
// ⚠ 2026-12-08: worker 是独立进程, 不会继承主进程的 CONFIG —— 面板上改 clientVersion
//   只在主进程生效, worker 一直按 config.js 的默认版本号登录, 于是「版本跟进」警告永远刷。
//   启动时以磁盘上的系统配置为准, 运行中由 system_config_sync 消息热更新。
try { updateRuntimeConfig(getSystemConfig() || {}); } catch { /* 读不到就用默认 */ }
const { checkAndClaimEmails } = require('../services/email');
const { getEmailDailyState } = require('../services/email');
const { checkFarm, startFarmCheckLoop, stopFarmCheckLoop, refreshFarmCheckLoop, restartFertilizerBuyCheckTimer, getLandsDetail, getAvailableSeeds, buySeed, buyGrassSeed, runFarmOperation, runFertilizerByConfig, operateSingleLand } = require('../services/farm');
const { checkFriends, startFriendCheckLoop, stopFriendCheckLoop, refreshFriendCheckLoop, runBadOnceOnStartup, isHelpExpLimitReached, getFriendsList, getFriendLandsDetail, doFriendOperation } = require('../services/friend');
const { getInteractRecords } = require('../services/interact');
const { processInviteCodes } = require('../services/invite');
const { autoBuyFertilizer, checkAndBuyFertilizerBoth, buyFreeGifts, getFreeGiftDailyState, checkAndBuyChallengeBooks, checkAndBuyLimitedPacks } = require('../services/mall');
const { getMallCatalog, purchaseCatalogGoods } = require('../services/mall');
const treasureRob = require('../services/treasure-rob');
const autumnWish = require('../services/autumn-wish');
const happyShare = require('../services/happy-share');
const milkTea = require('../services/milk-tea');
const mapleMarket = require('../services/maple-market');
const ranch = require('../services/ranch');
const { startRanchCheckLoop, stopRanchCheckLoop } = ranch;
const adGift = require('../services/ad-gift');
const giftCode = require('../services/gift-code');
const refreshShop = require('../services/refresh-shop');
const { getActivityOverview, drawLottery, drawActivity, claimBattlePassRewards, claimActivityTasks, claimDailySignin, exchangeShopGoods, performQingniangBrew, sellQingniangBrew, shareSellQingniangBrew, getStarActivityOverview, exchangeStarShopGoods, lightUpStarRegister, checkAndLightUpStar } = require('../services/activity');
const activityWindow = require('../services/activity-window');
const { performDailyMonthCardGift, getMonthCardDailyState } = require('../services/monthcard');
const { performDailyVipGift, getVipDailyState } = require('../services/qqvip');
const { performDailyRedPacket, getRedPacketDailyState } = require('../services/redpacket');
const { createScheduler, getSchedulerRegistrySnapshot } = require('../services/scheduler');
const { performDailyShare, getShareDailyState } = require('../services/share');
const { resetSessionGains, recordOperation, initStatsWithPersistence, saveStats } = require('../services/stats');
const { initStatusBar, setStatusPlatform, statusData } = require('../services/status');
const { setRecordGoldExpHook } = require('../services/status');
const { cleanupTaskSystem, checkAndClaimTasks, getTaskClaimDailyState, getTaskDailyStateLikeApp, getGrowthTaskStateLikeApp } = require('../services/task');
const { getActiveMysteryShop, buyMysteryGoods, checkAndBuyMysteryShop } = require('../services/mystery-shop');
const { createFailureBreaker } = require('../utils/failure-breaker');
const { getSolarTerms, claimSolarTerms, checkAndClaimSolarTerms } = require('../services/solarterms');
const { sellAllFruits, getBag, getBagItems, openFertilizerGiftPacksSilently, openGiftPacksSilently, autoUseBagItems } = require('../services/warehouse');
if (parentPort && workerData && workerData.accountId && !process.env.FARM_ACCOUNT_ID) {
    process.env.FARM_ACCOUNT_ID = String(workerData.accountId);
}
const { activateDog, deployDog, withdrawDog, feedDog, getDogStatus, getPetBagInfo, getDogFoodList, getPetList, getGuardLogs, getGuardReward, claimGuardReward, getCapitalMode, setCapitalMode } = require('../services/pet');
const { connect, reconnect, cleanup, getWs, getUserState, networkEvents, isConnected, disableAutoReconnect, getWsErrorState } = require('../utils/network');
const { loadProto } = require('../utils/proto');
const { setLogHook, log, logWarn, toNum } = require('../utils/utils');

function sendToMaster(payload) {
    if (process.send) {
        process.send(payload);
        return;
    }
    if (parentPort) {
        parentPort.postMessage(payload);
    }
}

function onMasterMessage(handler) {
    if (process.send) {
        process.on('message', handler);
    }
    if (parentPort) {
        parentPort.on('message', handler);
    }
}

function exitWorker(code = 0) {
    if (parentPort) {
        try {
            parentPort.close();
        } catch {}
        return;
    }
    process.exit(code);
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatLocalDateTime24(date = new Date()) {
    const d = date instanceof Date ? date : new Date();
    const y = d.getFullYear();
    const m = pad2(d.getMonth() + 1);
    const day = pad2(d.getDate());
    const hh = pad2(d.getHours());
    const mm = pad2(d.getMinutes());
    const ss = pad2(d.getSeconds());
    return `${y}-${m}-${day} ${hh}:${mm}:${ss}`;
}

let loginMode = 'start';
let suppressRefreshLogs = process.env.FARM_STARTUP_MODE === 'code_refresh';

function shouldSuppressRefreshLog(tag, msg, isWarn, meta) {
    if (!suppressRefreshLogs) return false;
    if (isWarn) return false;
    if (meta && meta.result === 'error') return false;
    const text = `${tag || ''} ${msg || ''}`;
    // 刷新期间的日志只允许关键消息通过
    if (text.includes('正在获取新 Code') || text.includes('已获取到 code') || text.includes('已使用新 code') || text.includes('Code 刷新')) return false;
    return true;
}

// 捕获日志发送给主进程
setLogHook((tag, msg, isWarn, meta) => {
    if (shouldSuppressRefreshLog(tag, msg, isWarn, meta || {})) return;
    sendToMaster({
        type: 'log',
        data: {
            time: formatLocalDateTime24(new Date()),
            tag,
            msg,
            isWarn,
            meta: meta || {},
        }
    });
});

// 捕获金币经验变化
setRecordGoldExpHook((gold, exp) => {
    // 更新内部统计
    const { recordGoldExp } = require('../services/stats');
    recordGoldExp(gold, exp);

    // 发送给主进程
    sendToMaster({ type: 'stat_update', data: { gold, exp } });
});

let isRunning = false;
let loginReady = false;

/**
 * 定时任务统一闸门
 *
 * ⚠ 历史 bug: 各处只用 loginReady 判断, 而 loginReady 只在"暂停等 Code / 停账号"时被复位。
 *   WS 被服务端关掉(掉线、心跳超时重连拿到 400 等)时 loginReady 仍是 true, 于是所有定时任务
 *   继续拿一个**已关闭的 socket** 发请求, 每 20s 刷一条"连接未打开: TaskInfo/Bag/...",
 *   而状态栏用的是 ws.readyState → 界面显示"已离线"。两者判据不一致, 就成了
 *   "显示离线 + 一直报错"的僵尸状态。
 *   现在统一用 canRunTasks(): 既要登录过, 也要 socket 真的可用。
 */
function canRunTasks() {
    return !!(loginReady && isConnected());
}

/**
 * 活动时间窗闸门(2026-11-28): 活动未开始/已结束 → 该活动的自动化下线。
 * 依据 ActivityService.List 的 all_activities 时间窗, 见 services/activity-window.js。
 * ⚠ fail-open: 时间窗检查异常(断网/协议变化/活动改名)一律放行, 不能因此停掉挂机。
 */
async function isActivityOpen(key) {
    try {
        const r = await activityWindow.checkWindow(key);
        return !!r.open;
    } catch {
        return true;
    }
}

/**
 * 当前"为什么不在线"的可读原因(推给面板, 免得用户只看到"已离线"却不知道原因)
 * null = 在线
 */
let connectionDownInfo = null;

function setConnectionDown(reason, detail = '') {
    connectionDownInfo = { reason, detail: detail || reason, since: Date.now() };
}

function clearConnectionDown() {
    connectionDownInfo = null;
}
let appliedConfigRevision = 0;
let unifiedSchedulerRunning = false;
let farmTaskRunning = false;
let nextFarmRunAt = 0;
let lastStatusHash = '';
let lastStatusSentAt = 0;
let onSellGain = null;
let onFarmHarvested = null;
let harvestSellRunning = false;
let onWsError = null;
let onDisconnected = null;
let wsErrorHandledAt = 0;
let lastDailyRunDate = '';
let keepRunningOnKickout = false;
const workerScheduler = createScheduler('worker');

function isDailyRoutineEnabled(_auto) {
    // 每日任务默认启用，不再检查开关
    return true;
}

function getLocalDateKey() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

async function runDailyRoutines(force = false) {
    if (!canRunTasks()) return;
    try {
        // 以下功能默认启用，不再检查开关
        await checkAndClaimEmails(force);
        await performDailyShare(force);
        await performDailyMonthCardGift(force);
        await buyFreeGifts(force);
        await performDailyVipGift(force);
        // 红包: 协议早就有了但一直没调用, 等于每天白丢一次。
        // 单独 catch: 红包出问题不该连累后面的每日任务(外层 catch 会把整轮都中断)。
        await performDailyRedPacket(force).catch(() => null);
        await checkAndBuyMysteryShop();
        // 活动类任务按服务端时间窗开关: 活动结束就下线, 不再每天空跑
        if (await isActivityOpen('star')) await checkAndLightUpStar();
        await checkAndClaimSolarTerms();
        if (await isActivityOpen('weather')) {
            await require('../services/weather').checkAndRunWeatherTasks();
            await require('../services/weather').checkAndRunWeatherResearch();
        }
        if (await isActivityOpen('charity')) await require('../services/charity').checkAndRunCharityTasks();
        if (await isActivityOpen('mengchong')) await require('../services/mengchong').checkAndRunMengchongTasks();
        // 每日购买中级挑战书(150 金豆豆/个, 数量可在设置里调)
        await runBuyChallengeBooks('daily_routine');
        // 限时礼包(藏品礼包): 按服务端限购买满 + 买完开包
        await runBuyLimitedPacks('daily_routine');
        // 典藏室: 展示 + 升星(有同名精灵才升) + 领评分奖励
        await runCollection('daily_routine');
        // 秋祈良愿: 每日祈愿领奖 + 可选放烟花
        await runAutumnWish('daily_routine');
        // 以薯换福: 每日分享收购价(落盘去重, 每日只发一次)
        await runMapleShareDaily('daily_routine');
        // 快乐不独享: 每日快乐值 + 档位奖励
        await runHappyShare('daily_routine');
        // 牧歌初启(11-17 新活动): 档位/助力/任务/分享奖励一键领取(活动时间窗内)
        await runMuge('daily_routine');
        // 奶茶热销中: 领收银台收益 + 加工 + 喇叭
        await runMilkTea('daily_routine');
        // 看广告礼包(跳过广告直接领)
        await runAdGift('daily_routine');
        // 口令码(内置码 + 自加码, 每个码每账号只兑一次, 领过的落盘不再请求)
        await runGiftCodes('daily_routine');
        // 稀有商店(每周一重置): 买金币位 + 看广告刷新再买一轮
        await runRefreshShop('daily_routine');
    } catch (e) {
        log('系统', `每日任务调度失败: ${e.message}`, { module: 'system', event: '每日任务', result: 'error' });
    }
}

let lastTreasureRobAt = 0;
let lastBuyBookSkipLog = '';
let lastLimitedPackSkipLog = '';

// 周期自查任务熔断(防未知错误每轮刷失败日志): 连续 3 轮失败 → 静默 30 分钟, 半开试探成功自动恢复
const BUY_BOOK_BREAKER = createFailureBreaker();
const LIMITED_PACK_BREAKER = createFailureBreaker();
const COLLECTION_BREAKER = createFailureBreaker();
const AUTUMN_WISH_BREAKER = createFailureBreaker();
const FIREWORK_BREAKER = createFailureBreaker();
const HAPPY_SHARE_BREAKER = createFailureBreaker();
const AD_GIFT_BREAKER = createFailureBreaker();
const GIFT_CODE_BREAKER = createFailureBreaker();
const REFRESH_SHOP_BREAKER = createFailureBreaker();
const MILK_TEA_BREAKER = createFailureBreaker();
const MAPLE_BREAKER = createFailureBreaker();

function stopDailyRoutineTimer() {
    workerScheduler.clear('daily_routine_interval');
    workerScheduler.clear('mystery_shop_interval');
    workerScheduler.clear('treasure_rob_interval');
    workerScheduler.clear('escort_settle_interval');
    workerScheduler.clear('buy_book_interval');
    workerScheduler.clear('limited_pack_interval');
    workerScheduler.clear('collection_interval');
    workerScheduler.clear('autumn_wish_interval');
    workerScheduler.clear('happy_share_interval');
    workerScheduler.clear('ad_gift_interval');
    workerScheduler.clear('gift_code_interval');
    workerScheduler.clear('refresh_shop_interval');
    workerScheduler.clear('milk_tea_interval');
    workerScheduler.clear('maple_interval');
    workerScheduler.clear('maple_share_interval');
}

/**
 * 秋祈良愿: 每日自动祈愿领奖励 + 可选自动放烟花
 * 协议见 services/autumn-wish.js
 */
async function runAutumnWish(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (AUTUMN_WISH_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    const cfg = getAutumnWishConfig();
    const out = { wish: null, firework: null };
    // 两个子功能都关时直接返回, 不查时间窗(零请求)
    if (!cfg.wishEnabled && !(cfg.fireworkEnabled && cfg.fireworkCount > 0)) return out;
    if (!(await isActivityOpen('autumnWish'))) return { skipped: true, reason: '活动未开放' };

    if (cfg.wishEnabled) {
        try {
            const r = await autumnWish.checkAndClaimAutumnWish(false);
            out.wish = r;
            if (r && r.ok && !r.skipped) {
                log('活动', `秋祈良愿: 已祈愿并领取 ${(r.rewards || []).map(x => x.name).join('、') || '(无回包)'}`, {
                    module: 'activity', event: '秋祈良愿', result: 'ok', trigger: reason,
                });
            }
        } catch (e) {
            const st = AUTUMN_WISH_BREAKER.failure();
            if (st === 'open') log('活动', `秋祈良愿连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'activity', event: '秋祈良愿', result: 'error', trigger: reason });
            else if (!st) log('活动', `秋祈良愿处理失败: ${e.message}`, { module: 'activity', event: '秋祈良愿', result: 'error', trigger: reason });
        }
    }

    if (cfg.fireworkEnabled && cfg.fireworkCount > 0) {
        if (FIREWORK_BREAKER.isOpen()) return out;
        try {
            const have = await autumnWish.getFireworkCount().catch(() => 0);
            if (have > 0) {
                const n = Math.min(cfg.fireworkCount, have);
                for (let i = 0; i < n; i++) {
                    const r = await autumnWish.useFirework({ mode: cfg.fireworkMode });
                    out.firework = r;
                    if (!r.ok) break;
                    if (i < n - 1) await new Promise(res => setTimeout(res, 1500 + Math.random() * 1500));
                }
                if (out.firework && out.firework.ok) {
                    log('活动', `放烟花完成: ${cfg.fireworkMode === 'friend' ? '好友家' : '自己家'} ×${n} (每个 经验+30)`, {
                        module: 'activity', event: '放烟花', result: 'ok', trigger: reason,
                    });
                }
            }
        } catch (e) {
            const st = FIREWORK_BREAKER.failure();
            if (st === 'open') log('活动', `放烟花连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'activity', event: '放烟花', result: 'error', trigger: reason });
            else if (!st) log('活动', `放烟花失败: ${e.message}`, { module: 'activity', event: '放烟花', result: 'error', trigger: reason });
        }
    }
    return out;
}

/**
 * 看广告礼包: 跳过广告直接领(每日 1 次, 化肥×5) 协议见 services/ad-gift.js
 */
async function runAdGift(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (AD_GIFT_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    if (!getAdGiftEnabled()) return { skipped: true, reason: 'disabled' };
    try {
        const r = await adGift.claimDailyAdGift(false);
        if (r.skipped) return r;
        if (r.ok) {
            log('商城', `看广告礼包: 已跳过广告领取 ${r.itemName}${r.gained ? ` +${r.gained}` : ''}`, {
                module: 'mall', event: '看广告礼包', result: 'ok', trigger: reason,
            });
        } else {
            log('商城', `看广告礼包未领取: ${r.reason || '未知原因'}`, { module: 'mall', event: '看广告礼包', result: 'warn', trigger: reason });
        }
        return r;
    } catch (e) {
        const st = AD_GIFT_BREAKER.failure();
        if (st === 'open') log('商城', `看广告礼包连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'mall', event: '看广告礼包', result: 'error', trigger: reason });
        else if (!st) log('商城', `看广告礼包失败: ${e.message}`, { module: 'mall', event: '看广告礼包', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 口令码: 自动兑换内置码 + 用户自加码(每个码每账号只兑一次)
 * 协议见 services/gift-code.js; 奖励走游戏邮件, 由 email 服务自动领取
 */
async function runGiftCodes(reason = 'interval', opts = {}) {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (GIFT_CODE_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    try {
        const r = await giftCode.runGiftCodes({ force: !!opts.force, reason });
        // 并发触发(每日例程 + 保存设置)只有发起者打日志, 跟跑者共享结果
        if (r.skipped || r.sharedRun) return r;
        if (r.redeemed.length) {
            log('系统', `口令码: 兑换成功 ${r.redeemed.length} 个 (${r.redeemed.join(' / ')})，奖励已进游戏邮件`, {
                module: 'system', event: '口令码', result: 'ok', trigger: reason,
                redeemed: r.redeemed, already: r.already, invalid: r.invalid,
            });
        }
        if (r.already.length) {
            log('系统', `口令码: ${r.already.length} 个本账号已兑过，跳过 (${r.already.join(' / ')})`, {
                module: 'system', event: '口令码', result: 'skip', trigger: reason,
            });
        }
        if (r.invalid.length) {
            log('系统', `口令码: ${r.invalid.length} 个无效或已过期 (${r.invalid.join(' / ')})`, {
                module: 'system', event: '口令码', result: 'warn', trigger: reason,
            });
        }
        if (r.failed.length) {
            log('系统', `口令码: ${r.failed.length} 个兑换失败，稍后重试 (${r.failed.map(f => f.code).join(' / ')})`, {
                module: 'system', event: '口令码', result: 'error', trigger: reason,
                detail: r.failed.map(f => f.error).join(' | ').slice(0, 300),
            });
        }
        if (r.rateLimited && r.rateLimited.length) {
            log('系统', `口令码: 服务端限流(操作过于频繁)，本轮收手，剩下的下一轮再兑 (${r.rateLimited[0]} 等 ${r.rateLimited.length} 个)`, {
                module: 'system', event: '口令码', result: 'skip', trigger: reason,
            });
        }
        if (r.stopped === 'queue_full') {
            log('系统', '口令码: 请求队列已满，剩下的下一轮再兑', { module: 'system', event: '口令码', result: 'skip', trigger: reason });
        }
        if (r.stopped === 'account_limit_suspected') {
            log('系统', '口令码: 连续多个码回「兑换次数已达上限」，可能撞到账号额度，本轮收手', { module: 'system', event: '口令码', result: 'warn', trigger: reason });
        }
        // 有网络类失败时让熔断器记一笔(连续 3 轮失败才暂停, 不影响"码无效"这种业务态)
        if (r.failed.length) GIFT_CODE_BREAKER.failure();
        return r;
    } catch (e) {
        const st = GIFT_CODE_BREAKER.failure();
        if (st === 'open') log('系统', `口令码连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'system', event: '口令码', result: 'error', trigger: reason });
        else if (!st) log('系统', `口令码兑换失败: ${e.message}`, { module: 'system', event: '口令码', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 稀有商店(shop_type=8): 买金币位稀有种子 + 看广告刷新再买一轮
 * 协议见 services/refresh-shop.js; 每周一 00:00 重置, 本周买完就不再发请求
 */
async function runRefreshShop(reason = 'interval', opts = {}) {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (REFRESH_SHOP_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    try {
        const r = await refreshShop.runRefreshShop({ force: !!opts.force, reason });
        // 并发触发(每日例程 + 保存设置)只有发起者打日志
        if (r.skipped || r.sharedRun) return r;
        if (r.bought.length) {
            const total = r.bought.reduce((s, x) => s + (Number(x.cost) || 0), 0);
            const list = r.bought.map((x) => `${x.name}×${x.count}(第${x.round}轮)`).join(' / ');
            log('商城', `稀有商店: 买到 ${list}，共花金币 ${total}`, {
                module: 'mall', event: '稀有商店', result: 'ok', trigger: reason,
                bought: r.bought, goldBefore: r.goldBefore, goldAfter: r.goldAfter,
            });
        }
        if (r.shop) {
            // 一行看清这次查到什么(轮次/商品/刷新状态), 以后排错不用去翻状态文件
            // 回包 #5 是单价 → 显示成 "单价×数量=总价"
            const goods = (r.shop.goods || []).map((g) => `${g.name}×${g.count}@${g.price}`
                + `${g.priceId === 1004 ? '钻' : ''}`
                + `${g.count > 1 ? `=共${g.total}` : ''}${g.soldOut ? '(已售)' : ''}`).join(' / ');
            log('商城', `稀有商店: 第${r.shop.round}轮 ${goods || '无商品'}｜看广告刷新 ${r.shop.adOption && r.shop.adOption.left ? '可用' : '已用/无'}` + `${r.shop.adOption && r.shop.adOption.usedRefresh ? '(服务端已记 used_refresh=1)' : ''}`, {
                module: 'mall', event: '稀有商店', result: 'ok', trigger: reason,
                shop: r.shop,
            });
        }
        if (r.refreshed && r.refreshed.ok && r.refreshed.rotated) {
            // 这条日志带着"真的换到货"的等待时长, 下次直接用这一档
            log('商城', `稀有商店: 看广告刷新成功(第${r.shop ? r.shop.round : '?'}轮)，实测等待 ${(r.refreshed.waitedMs / 1000).toFixed(1)}s（之后直接用这个时长）`, {
                module: 'mall', event: '稀有商店', result: 'ok', trigger: reason,
                waitedMs: r.refreshed.waitedMs, ladder: r.refreshed.ladder, attempts: r.refreshed.attempts,
            });
        } else if (r.refreshed && r.refreshed.ok) {
            // 12-04 实测: 上报被接受(result=1) 但商店没换货 → 次数已经扣了, 短等待没用
            log('商城', `稀有商店: 广告上报被接受(${(r.refreshed.waitedMs / 1000).toFixed(1)}s)但商店没换货，本周刷新次数已用掉`
                + '—— 服务端认的是真广告完成, 跳过广告无效; 下次等满 34s 再报', {
                module: 'mall', event: '稀有商店', result: 'warn', trigger: reason,
                waitedMs: r.refreshed.waitedMs, ladder: r.refreshed.ladder, attempts: r.refreshed.attempts,
            });
        } else if (r.refreshed && !r.refreshed.ok) {
            log('商城', `稀有商店: 广告刷新失败${r.refreshed.stage === 'report' ? '(本周次数多半已用掉)' : '(没拿到 token, 次数没扣)'}: ${r.refreshed.error || '未知错误'}`, {
                module: 'mall', event: '稀有商店', result: 'error', trigger: reason,
                stage: r.refreshed.stage, errorCode: r.refreshed.errorCode, waitedMs: r.refreshed.waitedMs,
                ladder: r.refreshed.ladder, attempts: r.refreshed.attempts,
            });
        }
        if (r.stopped === 'gold_short') {
            log('商城', `稀有商店: 金币不足，先不买了(2 小时内不再试)`, {
                module: 'mall', event: '稀有商店', result: 'skip', trigger: reason, gold: r.goldAfter,
            });
        }
        if (r.stopped === 'queue_full') {
            log('商城', '稀有商店: 请求队列已满，剩下的下一轮再买', { module: 'mall', event: '稀有商店', result: 'skip', trigger: reason });
        }
        if (r.stopped === 'rate_limited') {
            log('商城', '稀有商店: 服务端限流，本轮收手', { module: 'mall', event: '稀有商店', result: 'skip', trigger: reason });
        }
        const slotGone = (r.skippedSlots || []).filter((s) => s.reason === 'slot_gone');
        if (slotGone.length) {
            log('商城', `稀有商店: ${slotGone.length} 格已售出/轮次已变，之后跳过: ${slotGone.map((s) => s.name).join(' / ')}`, {
                module: 'mall', event: '稀有商店', result: 'skip', trigger: reason,
            });
        }
        const buyFailed = (r.skippedSlots || []).filter((s) => s.reason === 'buy_failed');
        if (buyFailed.length) {
            log('商城', `稀有商店: ${buyFailed.length} 格购买失败: ${buyFailed.map((s) => s.name).join(' / ')}`, {
                module: 'mall', event: '稀有商店', result: 'error', trigger: reason,
                detail: buyFailed.map((s) => s.error).join(' | ').slice(0, 300),
            });
            REFRESH_SHOP_BREAKER.failure();
        }
        return r;
    } catch (e) {
        const st = REFRESH_SHOP_BREAKER.failure();
        if (st === 'open') log('商城', `稀有商店连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'mall', event: '稀有商店', result: 'error', trigger: reason });
        else if (!st) log('商城', `稀有商店处理失败: ${e.message}`, { module: 'mall', event: '稀有商店', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 奶茶热销中: 自动领收银台收益(核心, 满载会暂停营业且不补发) + 工坊加工 + 宣传喇叭
 * 协议见 services/milk-tea.js
 */
async function runMilkTea(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (MILK_TEA_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    if (!getActivityStatus().milkTeaEnabled) return { skipped: true, reason: 'disabled' };
    const cfg = getMilkTeaConfig();
    if (!cfg.enabled) return { skipped: true, reason: 'disabled' };
    if (!(await isActivityOpen('milkTea'))) return { skipped: true, reason: '活动未开放' };
    try {
        const r = await milkTea.runMilkTea({
            cashier: cfg.cashier,
            storeName: cfg.storeName,
            autoHire: cfg.autoHire,
            hireGids: cfg.hireGids,
            duration: cfg.hireDuration,
            autoInteract: cfg.autoInteract,
            autoWage: cfg.autoWage,
            autoBuySeed: cfg.autoBuySeed,
            autoUpgrade: cfg.autoUpgrade,
            seedBuyCount: cfg.seedBuyCount,
            claimWage: true,   // 兼容旧字段(实际以 autoWage 为准)
            interactType: cfg.interactType,
            // 制作奶茶已确认 = cmd 62(果实→高级奶茶), 由 cfg.craft 开关控制(原来误写成 false 导致自动化不生效)
            craft: cfg.craft,
            speaker: false,
        });
        if (r.ok === false) {
            log('活动', `奶茶热销中: ${r.reason || '处理失败'}`, { module: 'activity', event: '奶茶热销中', result: 'warn', trigger: reason });
            return r;
        }
        return r;
    } catch (e) {
        const st = MILK_TEA_BREAKER.failure();
        if (st === 'open') log('活动', `奶茶热销中连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'activity', event: '奶茶热销中', result: 'error', trigger: reason });
        else if (!st) log('活动', `奶茶热销中处理失败: ${e.message}`, { module: 'activity', event: '奶茶热销中', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 以薯换福「分享收购价」每日自动一次(2026-11-26 用户要求)。
 * 独立于卖薯/领种子: 即使 runAuto 半路失败(比如领种子报错早退), 分享也不会被漏掉。
 * 去重靠 maple-market 落盘的 data/maple-share-state/<账号>.json, 进程重启不会重发。
 */
async function runMapleShareDaily(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (!getActivityStatus().mapleEnabled) return { skipped: true, reason: 'disabled' };
    if (mapleMarket.hasSharedToday()) return { skipped: true, reason: '今天已分享' };
    if (!(await isActivityOpen('maple'))) return { skipped: true, reason: '活动未开放' };
    try {
        const r = await mapleMarket.reportShareCrit();
        if (r && r.ok && !r.skipped) {
            log('活动', `以薯换福: 每日分享收购价 → 今日第${r.shareCount || 1}次, 基础价 ${r.basePriceBefore}→${r.basePriceAfter}`, {
                module: 'activity', event: '以薯换福', result: 'ok', trigger: reason,
            });
        }
        return r;
    } catch (e) {
        return { ok: false, reason: e.message };
    }
}

/**
 * 以薯换福(2026-11-25 新活动): 领种子 + 卖蜜薯 + 可选兑换(协议见 services/maple-market.js)
 * 种地不在这里: 领到的红薯种子(20307)进背包, 由 farm 流程按"背包种子优先"或回退策略处理。
 */
async function runMaple(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (MAPLE_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    if (!getActivityStatus().mapleEnabled) return { skipped: true, reason: 'disabled' };
    const cfg = getMapleConfig();
    if (!cfg.enabled) return { skipped: true, reason: 'disabled' };
    if (!(await isActivityOpen('maple'))) return { skipped: true, reason: '活动未开放' };
    try {
        const r = await mapleMarket.runAuto({
            claimSeed: true,
            plant: true,      // 刚领到种子就直种空地(红薯不进通用优先级)
            sell: cfg.sell,
            sellMinTier: cfg.sellMinTier,   // 价格档位门槛: 0=最高价就卖 / 2=高价 / 3=超高价
            sellTargetGid: cfg.sellTargetGid, // 2026-12-06 指定卖到某个号(其他号都卖给账号6)
            publishCard: true,              // 顺手发布自己的摊位卡片(别的号才能卖到我这)
            autoExchange: cfg.autoExchange,
            exchangeRules: cfg.exchangeRules,
        });
        if (r.ok && (r.claimed || r.planted || r.soldCount || (r.exchanged && r.exchanged.length) || r.commission)) {
            log('活动', `以薯换福: 本轮 领种子×${r.claimed} 种薯×${r.planted} 卖蜜薯×${r.soldCount}${r.sellTier ? `(${r.sellTier})` : ""}${r.sellTarget ? ` ${r.sellTarget}` : ""}(+${r.income}福币) 兑换${(r.exchanged || []).length}笔${r.commission ? ` 提成+${r.commission}(${r.commissionCount}笔)` : ""}`, {
                module: 'activity', event: '以薯换福', result: 'ok', trigger: reason,
            });
        } else if (r.ok && r.sellSkipped) {
            // 档位门槛未到/没有候选摊: 本轮不卖, 蜜薯留着; 20 分钟一轮属常态。
            // ⚠ 2026-11-28: "没有可卖的候选摊位"是静态状态(别的号不在线), 也要节流,
            //   否则每 20 分钟刷一条(实测 6h 71 条)。签名带 reason, 状态变化立刻放行。
            const { shouldLogOnce } = require('../utils/log-throttle');
            if (shouldLogOnce('maple_sell_skip', String(r.sellSkipped.reason || ''), 6 * 60 * 60 * 1000)) {
                log('活动', `以薯换福: 本轮不卖(${r.sellSkipped.reason})`, {
                    module: 'activity', event: '以薯换福', result: 'ok', trigger: reason,
                });
            }
        }
        // ok=false 的业务失败已带 reason
        if (r.ok === false) {
            const st = MAPLE_BREAKER.failure();
            if (st === 'open') log('活动', `以薯换福连续失败, 暂停30分钟后重试: ${r.reason}`, { module: 'activity', event: '以薯换福', result: 'error', trigger: reason });
            else if (!st) log('活动', `以薯换福处理失败: ${r.reason}`, { module: 'activity', event: '以薯换福', result: 'error', trigger: reason });
        }
        return r;
    } catch (e) {
        const st = MAPLE_BREAKER.failure();
        if (st === 'open') log('活动', `以薯换福连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'activity', event: '以薯换福', result: 'error', trigger: reason });
        else if (!st) log('活动', `以薯换福处理失败: ${e.message}`, { module: 'activity', event: '以薯换福', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 快乐不独享: 每日领快乐值 + 领可领的档位奖励(协议见 services/happy-share.js)
 */
async function runHappyShare(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (HAPPY_SHARE_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    if (!getHappyShareEnabled()) return { skipped: true, reason: 'disabled' };
    if (!(await isActivityOpen('happyShare'))) return { skipped: true, reason: '活动未开放' };
    try {
        const r = await happyShare.checkAndRunHappyShare(false);
        if (r.daily && r.daily.ok) {
            log('活动', `快乐不独享: 领取快乐值 +${r.daily.gained} (现有 ${r.daily.happy})`, {
                module: 'activity', event: '快乐不独享', result: 'ok', trigger: reason,
            });
        }
        if (r.tiers && r.tiers.claimed && r.tiers.claimed.length) {
            const names = r.tiers.claimed.map(x => `档位${x.tier}→${(x.reward && x.reward.name) || '已发放'}`).join('、');
            log('活动', `快乐不独享: 领取档位奖励 ${names}`, {
                module: 'activity', event: '快乐不独享', result: 'ok', trigger: reason,
            });
        }
        return r;
    } catch (e) {
        const st = HAPPY_SHARE_BREAKER.failure();
        if (st === 'open') log('活动', `快乐不独享连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'activity', event: '快乐不独享', result: 'error', trigger: reason });
        else if (!st) log('活动', `快乐不独享处理失败: ${e.message}`, { module: 'activity', event: '快乐不独享', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 牧歌初启: 档位/助力/任务/分享奖励一键领取 —— 仅活动时间窗内执行
 * 活动结束后自动下线: 不再每 20 分钟空发 5 条 Operate。
 */
async function runMuge(_reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (!getMugeEnabled()) return { skipped: true, reason: 'disabled' };
    if (!getActivityStatus().mugeEnabled) return { skipped: true, reason: '活动已在后台关闭' };
    if (!(await isActivityOpen('muge'))) return { skipped: true, reason: '活动未开放' };
    return require('../services/activity').claimMugeActivity({ verbose: false }).catch(() => null);
}

/**
 * 每日购买中级挑战书 —— 独立检查(不依赖"每日任务"的触发时机)
 * 之前只挂在 runDailyRoutines 里, 而它只在"登录后 / 跨日"才跑,
 * 于是中途打开开关要等到第二天才生效。现在每 10 分钟自查一次:
 *   已按目标买满当天 → 直接返回(零网络请求), 有缺口才去商城买。
 */
/**
 * 典藏室: 展示 + 升星 + 领评分奖励
 * 协议/规则见 services/collection.js runCollectionTasks()
 * ⚠ 升星消耗同名精灵(开藏品礼包获得), 背包没货时服务层直接跳过, 不会发无效请求
 */
async function runCollection(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (COLLECTION_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    if (!getCollectionEnabled()) return { skipped: true, reason: 'disabled' };
    try {
        const r = await require('../services/collection').runCollectionTasks({});
        if (r.ok === false) {
            log('典藏室', `典藏室处理失败: ${r.reason || '未知'}`, {
                module: 'activity', event: '典藏室', result: 'warn', trigger: reason,
            });
            return r;
        }
        if (r.display) {
            log('典藏室', `已切换展示位 → ${r.display.itemId}`, {
                module: 'activity', event: '典藏室', result: 'ok', trigger: reason,
            });
        }
        if (r.upgraded.length) {
            log('典藏室', `升星 ${r.upgraded.length} 次: ${r.upgraded.map(u => `${u.name}→${u.star}星`).join('、')}`, {
                module: 'activity', event: '典藏室', result: 'ok', trigger: reason,
            });
        }
        if (r.claimed) {
            log('典藏室', `已领取评分奖励 (评分 ${r.claimed.totalScore}, 覆盖到 ${r.claimed.claimedScore})`, {
                module: 'activity', event: '典藏室', result: 'ok', trigger: reason,
            });
        }
        return r;
    } catch (e) {
        const st = COLLECTION_BREAKER.failure();
        if (st === 'open') log('典藏室', `典藏室连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'activity', event: '典藏室', result: 'error', trigger: reason });
        else if (!st) log('典藏室', `典藏室处理失败: ${e.message}`, { module: 'activity', event: '典藏室', result: 'error', trigger: reason });
        return { ok: false, reason: e.message };
    }
}

/**
 * 限时礼包(藏品礼包): 按服务端限购买满, 买完立刻开包
 * 协议/规则见 services/mall.js checkAndBuyLimitedPacks()
 * 用 30 分钟自查: 商品是活动限时上架, 限购买满后接口会返回 remaining=0, 不会重复买。
 */
async function runBuyLimitedPacks(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (LIMITED_PACK_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    const cfg = getLimitedPackConfig();
    if (!cfg.enabled) return { skipped: true, reason: 'disabled' };
    try {
        const r = await checkAndBuyLimitedPacks(false);
        if (r.bought > 0) {
            lastLimitedPackSkipLog = '';
            log('商城', `限时礼包: 本次购买 ${r.bought} 个(开包 ${r.opened}) ${
                 r.goods.map(g => `${g.name}买${g.bought}`).join('、')}`, {
                module: 'mall', event: '限时礼包', result: 'ok', trigger: reason,
            });
        } else if (r.skipped && r.skipped !== lastLimitedPackSkipLog) {
            // 跳过原因变了才记一条, 避免每 30 分钟刷屏
            lastLimitedPackSkipLog = r.skipped;
            log('商城', `限时礼包: 本次未买 — ${r.skipped}`, {
                module: 'mall', event: '限时礼包', result: 'skip', trigger: reason,
            });
        }
        return r;
    } catch (e) {
        const st = LIMITED_PACK_BREAKER.failure();
        if (st === 'open') log('商城', `限时礼包连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'mall', event: '限时礼包', result: 'error', trigger: reason });
        else if (!st) log('商城', `限时礼包购买失败: ${e.message}`, { module: 'mall', event: '限时礼包', result: 'error', trigger: reason });
        return { ok: false, error: e.message };
    }
}

async function runBuyChallengeBooks(reason = 'interval') {
    if (!canRunTasks()) return { skipped: true, reason: 'offline' };
    if (BUY_BOOK_BREAKER.isOpen()) return { skipped: true, reason: '熔断中' };
    const cfg = getBuyBookConfig();
    if (!cfg.enabled || cfg.count <= 0) return { skipped: true, reason: 'disabled' };
    try {
        const r = await checkAndBuyChallengeBooks(false, cfg.count);
        if (r.boughtNow > 0) {
            log('商城', `每日购买中级挑战书: 本次 ${r.boughtNow} 本 (150 金豆豆/个, 本进程累计 ${r.bought}/${r.target}${r.gameDailyLimit ? `, 接口侧已购 ${r.gameBought}/${r.gameDailyLimit}` : ''})`, {
                module: 'mall', event: '购买挑战书', result: 'ok', trigger: reason,
            });
            lastBuyBookSkipLog = '';
        } else if (r.ok === false) {
            log('商城', `每日购买中级挑战书未完成: ${r.skipped || '未知原因'}`, { module: 'mall', event: '购买挑战书', result: 'warn', trigger: reason });
            lastBuyBookSkipLog = '';
        } else if (r.skipped && r.skipped !== lastBuyBookSkipLog) {
            // 跳过原因变了才记一条, 既能看到"定时器在工作、为什么没买", 又不会每 10 分钟刷屏
            lastBuyBookSkipLog = r.skipped;
            log('商城', `每日购买中级挑战书: 本次未买 — ${r.skipped}`, {
                module: 'mall', event: '购买挑战书', result: 'skip', trigger: reason,
                gameBought: r.gameBought, gameLimit: r.gameDailyLimit, botBought: r.todayBoughtByBot,
            });
        }
        return r;
    } catch (e) {
        const st = BUY_BOOK_BREAKER.failure();
        if (st === 'open') log('商城', `购买挑战书连续失败, 暂停30分钟后重试: ${e.message}`, { module: 'mall', event: '购买挑战书', result: 'error', trigger: reason });
        else if (!st) log('商城', `每日购买中级挑战书失败: ${e.message}`, { module: 'mall', event: '购买挑战书', result: 'error', trigger: reason });
        return { ok: false, error: e.message };
    }
}

function startDailyRoutineTimer() {
    stopDailyRoutineTimer();
    lastDailyRunDate = getLocalDateKey();
    // 新账号登录后按当前设置强制执行一次领取
    runDailyRoutines(true).catch(() => null);
    workerScheduler.setIntervalTask('daily_routine_interval', 30 * 1000, () => {
        if (!canRunTasks()) return;
        const today = getLocalDateKey();
        if (today === lastDailyRunDate) return;
        lastDailyRunDate = today;
        runDailyRoutines(true).catch(() => null);
    });
    // 神秘商店: 官方配置 MysteryShopParams.exist_duration = 86400s —— NPC(仓仔/鼠鼠)
    // 每次出摊停留 24 小时, 到点走人换下一轮(出现时刻服务端随机, GetActiveNPC 回 expire_time)。
    // 扫描节奏与农场对齐: **空窗期(无 NPC)30 分钟一查**(不出摊时白查); 查到 NPC 出摊中
    // 10 分钟一查(买了就 sold_out, 高频只为第一时间买 + 接换摊)。
    // 服务层按状态回 nextDelayMs, worker 用 rescheduleTask 动态调周期;
    // 开关关闭时内部直接返回(回 30min, 不发请求)。
    workerScheduler.setIntervalTask('mystery_shop_interval', 10 * 60 * 1000, () => {
        if (!canRunTasks()) return;
        checkAndBuyMysteryShop().then((r) => {
            const d = Number(r && r.nextDelayMs) || 0;
            if (d > 0) workerScheduler.rescheduleTask('mystery_shop_interval', d);
        }).catch(() => null);
    }, { preventOverlap: true });
    // 夺宝: 60s 轮询一次, 内部按"配置的检查间隔"节流(这样改间隔不用重启 worker)
    workerScheduler.setIntervalTask('treasure_rob_interval', 60 * 1000, () => {
        if (!canRunTasks()) return;
        const intervalMs = treasureRob.getAutoRobIntervalMs();
        if (Date.now() - lastTreasureRobAt < intervalMs) return;
        lastTreasureRobAt = Date.now();
        treasureRob.checkAndRobTreasure().catch(() => null);
    }, { preventOverlap: true });
    // 护送结算领取: 护送结束(到期/被夺满/爆仓)后宝藏资金要主动领, 官方客户端打开活动页时自动领;
    // 这里每 5 分钟查一次, 有"已结束未领取"的才发领取请求(领取成功会写进抢夺记录)
    workerScheduler.setIntervalTask('escort_settle_interval', 5 * 60 * 1000, () => {
        if (!canRunTasks()) return;
        treasureRob.checkAndClaimEscortSettlement().catch(() => null);
    }, { preventOverlap: true });
    // 每日购买中级挑战书: 每 10 分钟自查(买满当天就不再发请求)
    workerScheduler.setIntervalTask('buy_book_interval', 10 * 60 * 1000, () => {
        runBuyChallengeBooks('interval').catch(() => null);
    }, { preventOverlap: true });
    // 限时藏品礼包: 每 30 分钟自查(服务端限购买满后不会再买; 上架/补货时能较快跟上)
    workerScheduler.setIntervalTask('limited_pack_interval', 30 * 60 * 1000, () => {
        runBuyLimitedPacks('interval').catch(() => null);
    }, { preventOverlap: true });
    // 典藏室: 每 20 分钟自查(升星只有在背包有同名精灵时才发请求)
    workerScheduler.setIntervalTask('collection_interval', 20 * 60 * 1000, () => {
        runCollection('interval').catch(() => null);
    }, { preventOverlap: true });
    // 秋祈良愿(每日祈愿 + 可选放烟花): 每 20 分钟自查一次
    workerScheduler.setIntervalTask('autumn_wish_interval', 20 * 60 * 1000, () => {
        runAutumnWish('interval').catch(() => null);
    }, { preventOverlap: true });
    // 快乐不独享: 每 20 分钟自查一次(没得领不会发请求)
    workerScheduler.setIntervalTask('happy_share_interval', 20 * 60 * 1000, () => {
        runHappyShare('interval').catch(() => null);
    }, { preventOverlap: true });
    // 看广告礼包: 每 20 分钟自查一次(商城接口说已领就不再请求广告接口)
    workerScheduler.setIntervalTask('ad_gift_interval', 20 * 60 * 1000, () => {
        runAdGift('interval').catch(() => null);
    }, { preventOverlap: true });
    // 口令码: 每 30 分钟自查一次(领过的码全落盘, 都在 pending 之外 → 零请求直接返回;
    // 有新码/新账号时才真正发请求, 所以频率不敏感)
    workerScheduler.setIntervalTask('gift_code_interval', 30 * 60 * 1000, () => {
        runGiftCodes('interval').catch(() => null);
    }, { preventOverlap: true });
    // 稀有商店: 每 30 分钟自查一次。本周买完(weekDone)直接短路, 零请求;
    // 周一 00:00 重置后第一轮自查就会把新一周的种子买掉。
    workerScheduler.setIntervalTask('refresh_shop_interval', 30 * 60 * 1000, () => {
        runRefreshShop('interval').catch(() => null);
    }, { preventOverlap: true });
    // 牧歌初启(11-17 新活动): 每 20 分钟自查一次(档位/任务是进度驱动, 中途达标要及时领)
    // 活动时间窗外 runMuge 直接跳过, 不发请求。
    workerScheduler.setIntervalTask('muge_interval', 20 * 60 * 1000, () => {
        runMuge('interval').catch(() => null);
    }, { preventOverlap: true });
    // 红包: 每 20 分钟自查(可领状态可能中途变化, 领完当天就不再请求)
    workerScheduler.setIntervalTask('red_packet_interval', 20 * 60 * 1000, () => {
        performDailyRedPacket().catch(() => null);
    }, { preventOverlap: true });
    // 奶茶热销中: 每 15 分钟自查一次(收银台满载会停业, 这是最关键的一步)
    workerScheduler.setIntervalTask('milk_tea_interval', 15 * 60 * 1000, () => {
        runMilkTea('interval').catch(() => null);
    }, { preventOverlap: true });
    // 以薯换福: 每 20 分钟自查一次(领种子每天一次幂等 + 卖蜜薯有产出就卖)
    workerScheduler.setIntervalTask('maple_interval', 20 * 60 * 1000, () => {
        runMaple('interval').catch(() => null);
    }, { preventOverlap: true });
    // 以薯换福 分享收购价: 每天自动一次(落盘去重; 和 maple_interval 分开, 卖薯/领种子失败也照发)
    workerScheduler.setIntervalTask('maple_share_interval', 20 * 60 * 1000, () => {
        runMapleShareDaily('interval').catch(() => null);
    }, { preventOverlap: true });
}

function normalizeIntervalRangeSec(minSec, maxSec, fallbackSec) {
    const fallback = Math.max(1, Number.parseInt(fallbackSec, 10) || 1);
    let min = Math.max(1, Number.parseInt(minSec, 10) || fallback);
    let max = Math.max(1, Number.parseInt(maxSec, 10) || fallback);
    if (min > max) [min, max] = [max, min];
    return { min, max };
}

function applyIntervalsToRuntime(intervals) {
    const data = (intervals && typeof intervals === 'object') ? intervals : {};

    const farmLegacy = Math.max(1, Number.parseInt(data.farm, 10) || 2);
    const farmRange = normalizeIntervalRangeSec(data.farmMin, data.farmMax, farmLegacy);
    CONFIG.farmCheckIntervalMin = farmRange.min * 1000;
    CONFIG.farmCheckIntervalMax = farmRange.max * 1000;
    CONFIG.farmCheckInterval = CONFIG.farmCheckIntervalMin;

    // 帮助和偷菜的独立间隔
    const helpRange = normalizeIntervalRangeSec(data.helpMin, data.helpMax, 10);
    CONFIG.helpCheckIntervalMin = helpRange.min * 1000;
    CONFIG.helpCheckIntervalMax = helpRange.max * 1000;

    const stealRange = normalizeIntervalRangeSec(data.stealMin, data.stealMax, 10);
    CONFIG.stealCheckIntervalMin = stealRange.min * 1000;
    CONFIG.stealCheckIntervalMax = stealRange.max * 1000;

    // 牧场三组独立间隔(与农场同构): core / daily / steal
    // ranch.js 的 ranchIntervalRangeSec() 直接读账号配置快照, 这里只做校验兜底,
    // 保证设置里填了非法值时不会把调度打乱。
    const ranchCore = normalizeIntervalRangeSec(data.ranchMin, data.ranchMax, 20);
    CONFIG.ranchCheckIntervalMin = ranchCore.min * 1000;
    CONFIG.ranchCheckIntervalMax = ranchCore.max * 1000;
    const ranchDaily = normalizeIntervalRangeSec(data.ranchDailyMin, data.ranchDailyMax, 600);
    CONFIG.ranchDailyIntervalMin = ranchDaily.min * 1000;
    CONFIG.ranchDailyIntervalMax = ranchDaily.max * 1000;
    const ranchSteal = normalizeIntervalRangeSec(data.ranchStealMin, data.ranchStealMax, 20);
    CONFIG.ranchStealIntervalMin = ranchSteal.min * 1000;
    CONFIG.ranchStealIntervalMax = ranchSteal.max * 1000;
}

function randomIntervalMs(minMs, maxMs) {
    const minSec = Math.max(1, Math.floor(Math.max(1000, Number(minMs) || 1000) / 1000));
    const maxSec = Math.max(minSec, Math.floor(Math.max(1000, Number(maxMs) || minSec * 1000) / 1000));
    if (maxSec === minSec) return minSec * 1000;
    const sec = minSec + Math.floor(Math.random() * (maxSec - minSec + 1));
    return sec * 1000;
}

function resetUnifiedSchedule() {
    const farmMs = randomIntervalMs(
        CONFIG.farmCheckIntervalMin || CONFIG.farmCheckInterval || 2000,
        CONFIG.farmCheckIntervalMax || CONFIG.farmCheckInterval || 2000
    );
    const helpMs = randomIntervalMs(
        CONFIG.helpCheckIntervalMin || 10000,
        CONFIG.helpCheckIntervalMax || 10000
    );
    const stealMs = randomIntervalMs(
        CONFIG.stealCheckIntervalMin || 10000,
        CONFIG.stealCheckIntervalMax || 10000
    );
    const now = Date.now();
    nextFarmRunAt = now + farmMs;
    nextHelpRunAt = now + helpMs;
    nextStealRunAt = now + stealMs;
}

// ============ 牧场调度 ============
// 对照农场的三套独立节奏：牧场拆成 core / daily / steal 三组,
// 每组自己的间隔与下次时刻(ranch.js 内部维护 nextRanchGroupAt)。
// 这里负责在统一调度器里按时调各组的 runRanchTick(group)。
let nextRanchRunAt = 0;

/** 牧场各组是否到点(供 runUnifiedTick / 下次唤醒时间使用) */
function ranchDueGroups(nowMs = Date.now()) {
    const out = [];
    for (const k of Object.keys(ranch.RANCH_GROUPS || {})) {
        if (ranch.isRanchGroupDue(k, nowMs)) out.push(k);
    }
    return out;
}

/** 把 ranch.js 内的下次时刻同步到 worker, 供面板倒计时与唤醒计算 */
function refreshNextRanchRunAt() {
    const at = ranch.getRanchNextRunAt ? ranch.getRanchNextRunAt() : { any: 0 };
    nextRanchRunAt = Number(at.any) || 0;
}

async function runRanchTick(auto) {
    if (!auto.ranch_auto) {
        nextRanchRunAt = Date.now() + 60 * 1000;   // 关着时每分钟看一眼开关
        return;
    }
    const due = ranchDueGroups();
    try {
        // ⭐ 背包自动使用跟农场一样每轮看一眼(2026-11-22 修"背包罐头不会自动用"):
        //   旧版 autoUseRanchBagItems 只挂在 runRanchCare 的 want('feed') 组里,
        //   而 RANCH_GROUPS 只有 core/daily/steal —— want('feed') 永远 false,
        //   罐头自动灌桶在定时巡检里从未执行过(只有手动"一键巡牧场"触发)。
        //   农场 autoUseBagItems 是 farm tick 每轮调(内部节流), 牧场对齐同样节奏:
        //   这里每轮调, ranch.autoUseRanchBagItems 内部自带 60s 节流。
        if (auto.auto_use_items) await ranch.autoUseRanchBagItems().catch(() => 0);
        for (const groupKey of due) {
            await ranch.runRanchTick(groupKey);
        }
    } catch {
        // 各组内部已记日志
    } finally {
        // 每组的下次时刻由 ranch 服务自己续期(含失败退避与"倒计时到点"提前)
        refreshNextRanchRunAt();
    }
}

async function runFarmTick(auto) {
    if (farmTaskRunning) return;
    farmTaskRunning = true;
    const farmMs = randomIntervalMs(
        CONFIG.farmCheckIntervalMin || CONFIG.farmCheckInterval || 2000,
        CONFIG.farmCheckIntervalMax || CONFIG.farmCheckInterval || 2000
    );
    try {
        if (auto.farm) await checkFarm();
        if (auto.task) await checkAndClaimTasks();
        if (auto.email) await checkAndClaimEmails();
        if (auto.fertilizer_gift) await openFertilizerGiftPacksSilently();
        // 背包可打开礼包自动开启(无开关, 内部自带节流)
        await openGiftPacksSilently().catch(() => 0);
        // 其余可盲用的道具(成长宝箱/百宝瓶等), 受开关控制, 内部自带节流
        if (auto.auto_use_items) await autoUseBagItems().catch(() => 0);
    } catch {
        // ignore
    } finally {
        nextFarmRunAt = Date.now() + farmMs;
        farmTaskRunning = false;
    }
}

// ============ 帮助巡查（独立调度） ============
let helpTaskRunning = false;
let nextHelpRunAt = 0;

async function runHelpTick(auto) {
    if (helpTaskRunning) {
        return;
    }
    if (!auto.friend_help) {
        return;
    }
    // 检查是否开启了经验满不帮忙，且经验已达上限
    const stopWhenExpLimit = !!auto.friend_help_exp_limit;
    if (stopWhenExpLimit && isHelpExpLimitReached()) {
        // 计算下次调度时间，但不执行巡查
        const helpMs = randomIntervalMs(
            CONFIG.helpCheckIntervalMin || 10000,
            CONFIG.helpCheckIntervalMax || 10000
        );
        nextHelpRunAt = Date.now() + helpMs;
        return;
    }
    helpTaskRunning = true;
    const helpMs = randomIntervalMs(
        CONFIG.helpCheckIntervalMin || 10000,
        CONFIG.helpCheckIntervalMax || 10000
    );
    //log('系统', `帮助巡查开始执行，下次间隔 ${helpMs}ms`, { module: 'system', event: '帮助巡查', result: 'start', intervalMs: helpMs });
    try {
        await checkFriends({ onlyHelp: true });
    } catch (e) {
        log('系统', `帮助巡查执行失败: ${e.message}`, { module: 'system', event: '帮助巡查', result: 'error' });
    } finally {
        nextHelpRunAt = Date.now() + helpMs;
        helpTaskRunning = false;
       // log('系统', `帮助巡查执行完成，下次执行时间: ${new Date(nextHelpRunAt).toISOString()}`, { module: 'system', event: '帮助巡查', result: 'done', nextRunAt: nextHelpRunAt });
    }
}

// ============ 偷菜巡查（独立调度） ============
let stealTaskRunning = false;
let nextStealRunAt = 0;

async function runStealTick(auto) {
    if (stealTaskRunning) {
        //log('系统', '偷菜巡查跳过：正在执行中', { module: 'system', event: '偷菜巡查', result: 'skipped', reason: 'running' });
        return;
    }
    if (!auto.friend_steal) {
       // log('系统', '偷菜巡查跳过：功能未开启', { module: 'system', event: '偷菜巡查', result: 'skipped', reason: 'disabled' });
        return;
    }
    stealTaskRunning = true;
    const stealMs = randomIntervalMs(
        CONFIG.stealCheckIntervalMin || 10000,
        CONFIG.stealCheckIntervalMax || 10000
    );
    try {
        await checkFriends({ onlySteal: true });
    } catch (e) {
        log('系统', `偷菜巡查执行失败: ${e.message}`, { module: 'system', event: '偷菜巡查', result: 'error' });
    } finally {
        nextStealRunAt = Date.now() + stealMs;
        stealTaskRunning = false;
    }
}

async function runUnifiedTick() {
    if (!unifiedSchedulerRunning || !canRunTasks()) return;
    const now = Date.now();
    const dueFarm = now >= nextFarmRunAt;
    const dueHelp = now >= nextHelpRunAt;
    const dueSteal = now >= nextStealRunAt;
    // 牧场按组判定(三组各自到点各自跑), 而不是一个总时刻
    refreshNextRanchRunAt();
    const dueRanch = ranchDueGroups(now).length > 0;
    if (!dueFarm && !dueHelp && !dueSteal && !dueRanch) return;

    const auto = getAutomation();
    // 串行执行而非并行，避免并发请求过多导致超时
    if (dueFarm) await runFarmTick(auto);
    if (dueHelp) await runHelpTick(auto);
    if (dueSteal) await runStealTick(auto);
    if (dueRanch) await runRanchTick(auto);
}

function scheduleUnifiedNextTick() {
    if (!unifiedSchedulerRunning) return;
    workerScheduler.clear('unified_next_tick');
    if (!canRunTasks()) return;

    const now = Date.now();
    const nextAt = Math.min(
        Number(nextFarmRunAt) || (now + 1000),
        Number(nextHelpRunAt) || (now + 1000),
        Number(nextStealRunAt) || (now + 1000),
        (nextRanchRunAt || (now + 5 * 60 * 1000))
    );
    const delayMs = Math.max(1000, nextAt - now); // 最低 1 秒

    workerScheduler.setTimeoutTask('unified_next_tick', delayMs, async () => {
        try {
            await runUnifiedTick();
        } finally {
            scheduleUnifiedNextTick();
        }
    });
}

function startUnifiedScheduler() {
    if (unifiedSchedulerRunning) return;
    unifiedSchedulerRunning = true;
    resetUnifiedSchedule();
    scheduleUnifiedNextTick();
}

function stopUnifiedScheduler() {
    unifiedSchedulerRunning = false;
    farmTaskRunning = false;
    helpTaskRunning = false;
    stealTaskRunning = false;
    workerScheduler.clear('unified_next_tick');
}

/** 只在本进程第一次登录成功时跑一次的动作(邀请码/化肥礼包/放虫放草) */
let startupOnceDone = false;

function pauseForCodeRefresh() {
    loginReady = false;
    loginMode = 'refresh';
    suppressRefreshLogs = true;
    stopUnifiedScheduler();
    stopFarmCheckLoop();
    stopFriendCheckLoop();
    stopRanchCheckLoop();
    stopDailyRoutineTimer();
    workerScheduler.clear('bad_startup_once');
    workerScheduler.clear('daily_routine_immediate');
    workerScheduler.clear('fertilizer_immediate_after_save');
}

function applyRuntimeConfig(snapshot, syncNow = false) {
    const prevAuto = getAutomation();
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'keepRunningOnKickout')) {
        keepRunningOnKickout = !!snapshot.keepRunningOnKickout;
    }
    applyConfigSnapshot(snapshot || {}, { persist: false, accountId });
    const rev = Number((snapshot || {}).__revision || 0);
    if (rev > 0) appliedConfigRevision = rev;

    // 优先使用本次下发的间隔，避免 worker 内部 store 漂移导致回退默认值
    const incomingIntervals = (snapshot && snapshot.intervals && typeof snapshot.intervals === 'object')
        ? snapshot.intervals
        : null;
    if (incomingIntervals) {
        applyIntervalsToRuntime(incomingIntervals);
    }

    if (loginReady) {
        refreshFarmCheckLoop(200);
        refreshFriendCheckLoop(200);
        resetUnifiedSchedule();
        scheduleUnifiedNextTick();

        // 保存设置后重启 化肥/罐头 购买检测定时器(2026-11-21 修):
        // 旧实现只在 startFarmCheckLoop/startRanchCheckLoop 时挂,
        // 开关 关→开 / 改间隔不生效, 要等重启进程。两个 restart 都幂等。
        try { restartFertilizerBuyCheckTimer(); } catch { /* 旁路 */ }
        try { ranch.restartCanBuyCheckTimer(); } catch { /* 旁路 */ }

        // 保存设置后若“自动处理日常”开启，则立即执行一次
        const hasAutomationPayload = !!(snapshot && snapshot.automation && typeof snapshot.automation === 'object');
        if (hasAutomationPayload) {
            const nextAuto = getAutomation();
            const wasEnabled = isDailyRoutineEnabled(prevAuto);
            const nowEnabled = isDailyRoutineEnabled(nextAuto);
            if (!wasEnabled && nowEnabled) {
                // 保存设置时 /api/automation 可能触发多次 config_sync，这里做防抖且仅关->开触发
                workerScheduler.setTimeoutTask('daily_routine_immediate', 400, () => {
                    runDailyRoutines(true).catch(() => null);
                });
            }

            // 神秘商店自动购买 关->开 时立即检测一次
            if (!(prevAuto && prevAuto.mystery_shop) && (nextAuto && nextAuto.mystery_shop)) {
                workerScheduler.setTimeoutTask('mystery_shop_immediate', 500, () => {
                    if (!canRunTasks()) return;
                    checkAndBuyMysteryShop().catch(() => null);
                });
            }

            // 千星游记自动点亮 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.star_light_up) && (nextAuto && nextAuto.star_light_up)) {
                workerScheduler.setTimeoutTask('star_light_up_immediate', 500, async () => {
                    if (!canRunTasks()) return;
                    if (!(await isActivityOpen('star'))) return;
                    checkAndLightUpStar().catch(() => null);
                });
            }

            // 看广告礼包: 打开后立即试一次
            workerScheduler.setTimeoutTask('ad_gift_immediate', 9000, () => {
                if (canRunTasks()) runAdGift('config_changed').catch(() => null);
            });

            // 快乐不独享: 改设置后也立即试一次
            // 奶茶热销中: 改设置后立即试一次
            workerScheduler.setTimeoutTask('milk_tea_immediate', 9000, () => {
                if (canRunTasks()) runMilkTea('config_changed').catch(() => null);
            });

            workerScheduler.setTimeoutTask('happy_share_immediate', 7000, () => {
                if (canRunTasks()) runHappyShare('config_changed').catch(() => null);
            });

            // 打开秋祈良愿/改设置后立即试一次(不必等到下一轮)
            workerScheduler.setTimeoutTask('autumn_wish_immediate', 5000, () => {
                if (canRunTasks()) runAutumnWish('config_changed').catch(() => null);
            });

            // 打开"每日购买中级挑战书"后立即试一次(不必等到明天)
            workerScheduler.setTimeoutTask('buy_book_immediate', 3000, () => {
                if (!canRunTasks()) return;
                const now = getBuyBookConfig();
                if (now.enabled && now.count > 0) runBuyChallengeBooks('config_changed').catch(() => null);
            });

            // 夺宝自动抢夺 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.rob_treasure) && (nextAuto && nextAuto.rob_treasure)) {
                workerScheduler.setTimeoutTask('treasure_rob_immediate', 600, () => {
                    if (!canRunTasks()) return;
                    lastTreasureRobAt = Date.now();
                    treasureRob.runAutoRobTreasure().catch(() => null);
                });
            }

            // 节令小礼自动领取 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.solar_terms) && (nextAuto && nextAuto.solar_terms)) {
                workerScheduler.setTimeoutTask('solar_terms_immediate', 500, () => {
                    if (!canRunTasks()) return;
                    checkAndClaimSolarTerms().catch(() => null);
                });
            }

            // 雨落成诗每日任务 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.weather_task) && (nextAuto && nextAuto.weather_task)) {
                workerScheduler.setTimeoutTask('weather_task_immediate', 500, async () => {
                    if (!canRunTasks()) return;
                    if (!(await isActivityOpen('weather'))) return;
                    require('../services/weather').checkAndRunWeatherTasks().catch(() => null);
                });
            }

            // 雨落成诗气象研究 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.weather_research) && (nextAuto && nextAuto.weather_research)) {
                workerScheduler.setTimeoutTask('weather_research_immediate', 500, async () => {
                    if (!canRunTasks()) return;
                    if (!(await isActivityOpen('weather'))) return;
                    require('../services/weather').checkAndRunWeatherResearch().catch(() => null);
                });
            }

            // 公益小红花每日任务 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.charity_task) && (nextAuto && nextAuto.charity_task)) {
                workerScheduler.setTimeoutTask('charity_task_immediate', 500, async () => {
                    if (!canRunTasks()) return;
                    if (!(await isActivityOpen('charity'))) return;
                    require('../services/charity').checkAndRunCharityTasks().catch(() => null);
                });
            }

            // 萌宠游记每日任务 关->开 时立即执行一次
            if (!(prevAuto && prevAuto.mengchong_task) && (nextAuto && nextAuto.mengchong_task)) {
                workerScheduler.setTimeoutTask('mengchong_task_immediate', 500, async () => {
                    if (!canRunTasks()) return;
                    if (!(await isActivityOpen('mengchong'))) return;
                    require('../services/mengchong').checkAndRunMengchongTasks().catch(() => null);
                });
            }

            const prevFertilizerMode = String(prevAuto && prevAuto.fertilizer ? prevAuto.fertilizer : '').toLowerCase();
            const nextFertilizerMode = String(nextAuto && nextAuto.fertilizer ? nextAuto.fertilizer : '').toLowerCase();
            const fertilizerChanged = prevFertilizerMode !== nextFertilizerMode;
            // if (fertilizerChanged && (nextFertilizerMode === 'both' || nextFertilizerMode === 'organic')) {
            if (fertilizerChanged && (nextFertilizerMode === 'both' || nextFertilizerMode === 'organic' || nextFertilizerMode === 'smart')) {
                // 保存设置时 /api/automation 可能连续触发多次 config_sync，这里做防抖为一次立即施肥
                workerScheduler.setTimeoutTask('fertilizer_immediate_after_save', 600, async () => {
                    if (!canRunTasks()) return;
                    try {
                        // await runFertilizerByConfig([]);
                        await runFertilizerByConfig([], { skipNormal: true });
                    } catch (e) {
                        log('施肥', `保存配置后立即施肥失败: ${e.message}`, {
                            module: 'farm',
                            event: '施肥',
                            result: 'error',
                        });
                    }
                });
            }
        }
    }

    // 口令码: 保存设置里带了码列表就立即兑一次(只兑没领过的, 已落盘的码零请求)
    // 注意放在 automation 分支之外: /api/settings/save 的 config_sync 不一定带 automation
    if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'giftCodes')) {
        workerScheduler.setTimeoutTask('gift_code_immediate', 1200, () => {
            if (canRunTasks()) runGiftCodes('config_changed').catch(() => null);
        });
    }

    // 稀有商店: 保存设置后立即买一轮(本周已买完则零请求直接返回)
    if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'refreshShopEnabled')) {
        workerScheduler.setTimeoutTask('refresh_shop_immediate', 1600, () => {
            if (canRunTasks()) runRefreshShop('config_changed').catch(() => null);
        });
    }

    if (syncNow) syncStatus();
}

// 接收主进程指令
onMasterMessage(async (msg) => {
    try {
        if (msg.type === 'start') {
            await startBot(msg.config);
        } else if (msg.type === 'stop') {
            await stopBot();
        } else if (msg.type === 'api_call') {
            handleApiCall(msg);
        } else if (msg.type === 'config_sync') {
            applyRuntimeConfig(msg.config || {}, true);
        } else if (msg.type === 'system_config_sync') {
            // 面板改了 serverUrl / clientVersion → 立刻换掉本进程 CONFIG 并重连生效
            try {
                updateRuntimeConfig(msg.config || {});
                log('系统', `客户端配置已更新: 版本 ${CONFIG.clientVersion} / 服务器 ${CONFIG.serverUrl} —— 重连以生效`, {
                    module: 'system', event: '系统配置同步', result: 'ok',
                });
                if (isRunning) reconnect(null);   // null = 复用 savedCode, 不打断退避计时
            } catch (e) {
                log('系统', `系统配置同步失败: ${e && e.message}`, { module: 'system', event: '系统配置同步', result: 'error' });
            }
        }
    } catch (e) {
        sendToMaster({ type: 'error', error: e.message });
    }
});

async function startBot(config) {
    if (isRunning) return;
    isRunning = true;
    loginMode = process.env.FARM_STARTUP_MODE === 'code_refresh' ? 'refresh' : 'start';
    suppressRefreshLogs = loginMode === 'refresh';

    const { code, platform } = config;
    keepRunningOnKickout = !!(config && config.keepRunningOnKickout);

    CONFIG.platform = platform || 'qq';
    // 注意：间隔配置由 applyIntervalsToRuntime 统一处理，不要在这里覆盖

    await loadProto();
    // 协议观察器: 登录握手开始就采集, 才能覆盖登录后立刻拉的活动列表
    require('../utils/protocol-observer').start();

    log('系统', suppressRefreshLogs ? '正在获取新 Code...' : '正在连接服务器...');

    // 加载保存的配置
    applyRuntimeConfig(getConfigSnapshot(), false);

    initStatusBar();
    setStatusPlatform(CONFIG.platform);

    if (onDisconnected) {
        networkEvents.off('disconnected', onDisconnected);
        onDisconnected = null;
    }
    if (onWsError) {
        networkEvents.off('ws_error', onWsError);
        onWsError = null;
    }
    onWsError = (payload) => {
        if ((Number(payload?.code) || 0) !== 400) return;
        const now = Date.now();
        // 同一类 400 每分钟只处理/记一次: 自动重连会反复拿旧 Code 重试, 别把日志刷爆
        if (now - wsErrorHandledAt < 60000) return;
        wsErrorHandledAt = now;
        logWarn('系统', '连接被拒绝(HTTP 400)：Code 已失效，需要更新 Code；任务已暂停，将按退避策略重试');
        setConnectionDown('Code 已失效，请更新 Code', '服务端拒绝连接(HTTP 400)，Code 已失效；任务已暂停，更新 Code 后会自动恢复');
        sendToMaster({
            type: 'ws_error',
            code: 400,
            message: payload?.message || '',
        });
        if (isRunning) {
            workerScheduler.setTimeoutTask('ws_error_cleanup', 1000, () => {
                if (isRunning) cleanup();
            });
        }
    };
    networkEvents.on('ws_error', onWsError);

    // 连接断开: 立刻关掉任务闸门, 避免拿死连接空转发请求刷屏(只打一条日志, 别每 20s 一条)
    onDisconnected = (payload) => {
        const wasOnline = loginReady;
        loginReady = false;                       // 立刻关闸门: 别再拿死连接发请求
        const errState = getWsErrorState();
        const codeInvalid = Number(errState && errState.code) === 400;
        setConnectionDown(
            codeInvalid ? 'Code 已失效，请更新 Code' : '连接已断开，正在自动重连',
            codeInvalid
                ? `服务端拒绝连接(HTTP 400)，Code 已失效；已暂停自动任务，更新 Code 后会自动恢复`
                : `连接已断开${payload && payload.code ? ` (code=${payload.code})` : ''}，已暂停自动任务，正在按退避策略自动重连`,
        );
        // 只在"本来在线"时提示一次; 启动就连不上的情况由 ws_error(400) 那条日志说明
        if (wasOnline) {
            logWarn('系统', `连接已断开${payload && payload.code ? ` (code=${payload.code})` : ''}，已暂停自动任务，正在按退避策略自动重连…`);
        }
        syncStatus();
    };
    networkEvents.on('disconnected', onDisconnected);

    networkEvents.on('kickout', onKickout);

    const onLoginSuccess = async () => {
        const isCodeRefresh = loginMode === 'refresh';
        loginReady = true;
        clearConnectionDown();
        if (onSellGain) {
            networkEvents.off('sell', onSellGain);
        }
        onSellGain = (deltaGold) => {
            const delta = Number(deltaGold || 0);
            if (!Number.isFinite(delta) || delta <= 0) return;
            recordOperation('sell', 1);
        };
        networkEvents.on('sell', onSellGain);

        if (onFarmHarvested) {
            networkEvents.off('farmHarvested', onFarmHarvested);
        }
        onFarmHarvested = async () => {
            if (harvestSellRunning) return;
            if (!getAutomation().sell) return;
            harvestSellRunning = true;
            try {
                await sellAllFruits();
            } catch (e) {
                log('仓库', `收获后自动出售失败: ${e.message}`, { module: 'warehouse', event: '收获后出售', result: 'error' });
            } finally {
                harvestSellRunning = false;
            }
        };
        networkEvents.on('farmHarvested', onFarmHarvested);

        // 登录后主动拉一次背包，初始化点券(ID:1002)数量
        try {
            const bagReply = await getBag();
            const items = getBagItems(bagReply);
            let coupon = 0;
            for (const it of (items || [])) {
                if (toNum(it && it.id) === 1002) {
                    coupon = toNum(it.count);
                    break;
                }
            }
            const state = getUserState();
            state.coupon = Math.max(0, coupon);
        } catch {
            // ignore
        }
        // 登录成功后，以当前金币/经验/点券作为统计基线，并清空会话增量
        const latest = getUserState();
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        initStatsWithPersistence(accountId, Number(latest.gold || 0), Number(latest.exp || 0), Number(latest.coupon || 0));
        resetSessionGains();

        if (!isCodeRefresh) {
            // 登录成功后启动各模块
            // ⚠ 邀请码/化肥礼包/放虫放草只应在"本进程第一次登录"时执行:
            //   掉线自动重连也会走这里, 否则每次重连都会再放一遍虫草、再开一批礼包。
            if (!startupOnceDone) {
                startupOnceDone = true;
                await processInviteCodes();
                if (getAutomation().fertilizer_gift) {
                    await openFertilizerGiftPacksSilently().catch(() => 0);
                }
                // 登录后先开一遍背包可打开礼包(无开关)
                await openGiftPacksSilently().catch(() => 0);
                // 首登也把能直接用掉的道具清一遍(受开关控制)
                if (getAutomation().auto_use_items) {
                    await autoUseBagItems().catch(() => 0);
                }

                // 启动时执行一次放虫放草（只在账号启动时执行）
                workerScheduler.setTimeoutTask('bad_startup_once', 10000, async () => {
                    try {
                        await runBadOnceOnStartup();
                    } catch (e) {
                        log('好友', `启动时放虫放草执行失败: ${e.message}`, { module: 'friend', event: '启动放虫放草失败', error: e.message });
                    }
                });
            }

            startFarmCheckLoop({ externalScheduler: true });
            startFriendCheckLoop({ externalScheduler: true });
            startRanchCheckLoop({ externalScheduler: true });
            startUnifiedScheduler();
            // 每日礼包/任务改为跨日调度，不在农场轮询内执行
            startDailyRoutineTimer();
        } else {
            // 刷新 Code 后，循环已被 pauseForCodeRefresh 完全停止，需要重新启动
            log('系统', `已获取到 code：${code.substring(0, 8)}...`);
            log('系统', '已使用新 code 连接成功');
            startFarmCheckLoop({ externalScheduler: true });
            startFriendCheckLoop({ externalScheduler: true });
            startRanchCheckLoop({ externalScheduler: true });
            startUnifiedScheduler();
            startDailyRoutineTimer();
            // 刷新成功后恢复正常日志输出
            suppressRefreshLogs = false;
            loginMode = 'running';
        }

        // 立即发送一次状态
        syncStatus();
    };

    connect(code, onLoginSuccess);

    // 启动定时状态同步
    workerScheduler.setIntervalTask('status_sync', 3000, syncStatus, { preventOverlap: true });
}

async function stopBot() {
    if (!isRunning) return exitWorker(0);
    saveStats();
    isRunning = false;
    loginReady = false;
    disableAutoReconnect();   // 先停自动重连, 再关 socket
    stopUnifiedScheduler();
    networkEvents.off('kickout', onKickout);
    if (onDisconnected) {
        networkEvents.off('disconnected', onDisconnected);
        onDisconnected = null;
    }
    if (onWsError) {
        networkEvents.off('ws_error', onWsError);
        onWsError = null;
    }
    if (onSellGain) {
        networkEvents.off('sell', onSellGain);
        onSellGain = null;
    }
    if (onFarmHarvested) {
        networkEvents.off('farmHarvested', onFarmHarvested);
        onFarmHarvested = null;
    }
    stopFarmCheckLoop();
    stopFriendCheckLoop();
    stopRanchCheckLoop();
    stopDailyRoutineTimer();
    cleanupTaskSystem();
    workerScheduler.clearAll();
    cleanup();
    const ws = getWs();
    if (ws) ws.close();
    exitWorker(0);
}

function waitForLoginReady(timeoutMs) {
    const startedAt = Date.now();
    return new Promise((resolve) => {
        function check() {
            if (loginReady) return resolve(true);
            if (Date.now() - startedAt >= timeoutMs) return resolve(false);
            workerScheduler.setTimeoutTask('refresh_code_login_wait', 500, check);
        }
        check();
    });
}

async function refreshCode(newCode) {
    const code = String(newCode || '').trim();
    if (!code) {
        throw new Error('missing_code');
    }
    if (!isRunning) {
        throw new Error('账号未运行');
    }
    pauseForCodeRefresh();
    try {
        reconnect(code);
        const ok = await waitForLoginReady(30000);
        if (!ok) {
            throw new Error('code_refresh_login_timeout');
        }
        log('系统', `已使用新 code 连接成功：${code.substring(0, 8)}...`);
        return { ok: true };
    } finally {
        loginMode = 'running';
        suppressRefreshLogs = false;
    }
}

function onKickout(payload) {
    const reason = payload && payload.reason ? payload.reason : '未知';
    if (keepRunningOnKickout) {
        pauseForCodeRefresh();
        log('系统', `检测到踢下线，已保留账号运行等待 Code 刷新。原因: ${reason}`);
        sendToMaster({ type: 'account_kicked', reason });
        return;
    }
    log('系统', `检测到踢下线，准备自动停止账号。原因: ${reason}`);
    sendToMaster({ type: 'account_kicked', reason });
    workerScheduler.setTimeoutTask('kickout_stop', 200, () => {
        stopBot().catch(() => exitWorker(0));
    });
}

// 处理来自 Admin 面板的直接调用请求 (如: 购买种子、开关设置等)
async function handleApiCall(msg) {
    const { id, method, args } = msg;
    let result = null;
    let error = null;

    try {
        switch (method) {
            case 'getLands':
                result = await getLandsDetail();
                break;
            case 'getFriends':
                result = await getFriendsList(args[0] === true);
                break;
            case 'clearFriendsCache':
                require('../services/friend').clearFriendsListCache();
                result = { ok: true };
                break;
            case 'getInteractRecords':
                result = await getInteractRecords();
                break;
            case 'getFriendLands':
                result = await getFriendLandsDetail(args[0]);
                break;
            case 'doFriendOp':
                result = await doFriendOperation(args[0], args[1]);
                break;
            case 'getSeeds': {
                const { getSeedImageBySeedId } = require('../config/gameConfig');
                const seeds = await getAvailableSeeds();
                result = (seeds || []).map(s => ({
                    ...s,
                    image: getSeedImageBySeedId(s.seedId),
                }));
                break;
            }
            case 'buySeed': {
                const [goodsId, num, price] = args;
                result = await buySeed(goodsId, num, price);
                break;
            }
            case 'buyGrassSeed': {
                result = await buyGrassSeed(args[0]);
                break;
            }
            case 'getMysteryShop':
                result = await getActiveMysteryShop();
                break;
            case 'buyMystery':
                result = await buyMysteryGoods(args[0]);
                break;
            case 'getBag':
                result = await require('../services/warehouse').getBagDetail();
                break;
            case 'getWeatherOverview':
                result = await require('../services/weather').getWeatherOverview();
                break;
            case 'buyWeatherBottle':
                result = await require('../services/weather').buyCollectBottle(args[0] || 1);
                break;
            case 'useWeatherBottleOnFriend':
                result = await require('../services/weather').useCollectBottleOnFriend(args[0]);
                break;
            case 'runWeatherTasksNow':
                result = await require('../services/weather').autoRunDailyWeatherTasks();
                break;
            case 'useWeatherThunderBottle':
                result = await require('../services/weather').useThunderBottleSelf();
                break;
            case 'upgradeWeatherResearch':
                result = await require('../services/weather').upgradeResearchTier(args[0]);
                break;
            case 'runWeatherResearchNow':
                result = await require('../services/weather').checkAndRunWeatherResearch();
                break;
            case 'getCharityOverview':
                result = await require('../services/charity').getCharityOverview();
                break;
            case 'claimCharityGift':
                result = await require('../services/charity').claimCharityGift();
                break;
            case 'sendCharityLove':
                result = await require('../services/charity').sendCharityLove();
                break;
            case 'claimCharityTier':
                result = await require('../services/charity').claimCharityTier(args[0]);
                break;
            case 'shareCharity':
                result = await require('../services/charity').shareCharity();
                break;
            case 'runCharityTasksNow':
                result = await require('../services/charity').autoRunCharityTasks();
                break;
            case 'getMengchongOverview':
                result = await require('../services/mengchong').getMengchongOverview();
                break;
            case 'getRanchOverview':
                result = await require('../services/ranch').getRanchOverview(process.env.FARM_ACCOUNT_ID || '');
                break;
            case 'runRanchCare':
                // provider 传 [opts], rest 展开后 args = [[opts]] — 双层数组
                result = await require('../services/ranch').runRanchCare(Array.isArray(args[0]) ? args[0][0] || {} : args[0] || {});
                break;
            case 'operateRanch':
                result = await require('../services/ranch').operateRanch(Array.isArray(args[0]) ? args[0][0] || {} : args[0] || {});
                break;
            case 'checkAndBuyCans': {
                // 罐头自动购买检查(设置页保存后立即检测用); 巡查循环走 runRanchCare 内部
                result = await require('../services/ranch').checkAndBuyCansIfLow(Array.isArray(args[0]) ? args[0][0] || {} : args[0] || {});
                break;
            }
            case 'getCubStrategyPick': {
                // 设置页预览 —— 与实际执行同一条路径(对齐农场):
                //   农场 bag_priority 的预览也是"背包有什么 → 背包用完了按第二策略买"
                //   所以这里先看背包(排外剔除、按优先级排序), 再看商店。
                //
                // ⚠ 2026-11-19: 预览必须能反映**界面上还没保存**的选择。
                //   之前这里不带参数, 只读 store 里已保存的值 → 用户改了下拉框,
                //   预览纹丝不动(直到点保存), 看起来就是"没有预览"。
                //   现在接受 {strategy, fallback, priority, exclude, count} 覆盖,
                //   不传则仍用已保存配置(与自动购买一致)。
                const ranchSvc = require('../services/ranch');
                const fns = ranchSvc.__privateRanchFns;
                const opts = (Array.isArray(args[0]) ? args[0][0] : args[0]) || {};
                // 1) 背包里可入栏的幼崽(排外已剔除, 已按优先级排序)
                let fromBag = null;
                try {
                    const bagItems = await require('../services/warehouse').getRanchBagItems();
                    const getItemById = require('../config/gameConfig').getItemById;
                    const collected = [];
                    for (const it of bagItems) {
                        const info = getItemById(toNum(it.id));
                        if (info && Number(info.type) === 105 && toNum(it.count) > 0) {
                            collected.push({ id: toNum(it.id), count: toNum(it.count), name: info.name || `#${it.id}` });
                        }
                    }
                    const sortedBag = fns.sortBagCubsForPlacing(collected, {
                        priority: Array.isArray(opts.priority) ? opts.priority : undefined,
                        exclude: Array.isArray(opts.exclude) ? opts.exclude : undefined,
                    });
                    if (sortedBag.length) {
                        const first = sortedBag[0];
                        fromBag = {
                            animalId: first.id,
                            name: first.name,
                            level: null,
                            count: sortedBag.reduce((n, c) => n + c.count, 0),
                        };
                    }
                } catch { /* 背包读不到就只看商店 */ }

                // 2) 商店候选(排外剔除, 按策略排序)
                const shop = await ranchSvc.getCubShop();
                const usable = (shop || []).filter(g => g.unlocked && g.price > 0 && g.valueRatio > 0);
                const sorted = fns.applyCubStrategy(usable, {
                    strategy: opts.strategy || undefined,
                    fallback: opts.fallback || undefined,
                    priority: Array.isArray(opts.priority) ? opts.priority : undefined,
                    exclude: Array.isArray(opts.exclude) ? opts.exclude : undefined,
                });
                const best = sorted[0] || null;
                result = {
                    // 与农场一致: 背包有货时"实际会先做的是入栏", 不显示买谁
                    source: fromBag ? 'bag' : 'shop',
                    bag: fromBag,
                    pick: best ? {
                        animalId: best.animalId,
                        name: best.name,
                        level: best.level ?? null,
                        price: best.price,
                        ratio: best.valueRatio ?? null,
                        cycleSec: best.cycleSec ?? null,
                        cycleSource: best.cycleSource ?? null,
                        expPerHour: best.expPerHour ?? null,
                        fertExpPerHour: best.fertExpPerHour ?? null,
                        netProfitPerHour: best.netProfitPerHour ?? null,
                        fertProfitPerHour: best.fertProfitPerHour ?? null,
                    } : null,
                    candidates: sorted.slice(0, 5).map(g => ({
                        animalId: g.animalId, name: g.name, level: g.level ?? null,
                        price: g.price ?? null,
                        expPerHour: g.expPerHour ?? null,
                        netProfitPerHour: g.netProfitPerHour ?? null,
                    })),
                    strategy: opts.strategy || null,
                    count: usable.length,
                };
                break;
            }
            case 'getCubShop':
                result = await require('../services/ranch').getCubShop();
                break;
            case 'getRanchShop':
                result = await require('../services/ranch').getRanchShop(args[0] || 'all');
                break;
            case 'buyGrass':
                result = await require('../services/ranch').buyGrass(args[0] || 10);
                break;
            case 'getVoucherBalance':
                result = await require('../services/ranch').getVoucherBalance();
                break;
            case 'getRotationShop':
                result = await require('../services/ranch').getRotationShop();
                break;
            case 'getRanchWeightScore':
                result = await require('../services/ranch').getRanchWeightScore();
                break;
            case 'claimMengchongFreeGift':
                result = await require('../services/mengchong').claimFreeSeedGift();
                break;
            case 'feedMengchongPet':
                result = await require('../services/mengchong').feedPet();
                break;
            case 'getFarmRipeness':
                result = await require('../services/farm').getNextRipeness();
                break;
            case 'getMengchongShop':
                result = await require('../services/mengchong').getMengchongShop();
                break;
            case 'exchangeMengchongShopGoods':
                result = await require('../services/mengchong').exchangeMengchongShopGoods(args[0], args[1]);
                break;
            case 'autoFeedMengchongPet':
                result = await require('../services/mengchong').autoFeedPet(args[0] || {});
                break;
            case 'claimMengchongBearPet':
                result = await require('../services/mengchong').claimBearPet();
                break;
            case 'refreshMengchongWishBags':
                result = await require('../services/mengchong').refreshWishBags();
                break;
            case 'selectMengchongCharm':
                result = await require('../services/mengchong').selectCharmById(args[0]);
                break;
            case 'selectMengchongWishBag':
                result = await require('../services/mengchong').selectWishBag(args[0]);
                break;
            case 'getMengchongRules':
                result = await require('../services/mengchong').getMengchongRules();
                break;
            case 'mengchongTreasureHunt':
                result = await require('../services/mengchong').treasureHunt();
                break;
            case 'unlockMengchongHandnote':
                result = await require('../services/mengchong').unlockPetHandnote(args[0]);
                break;
            case 'claimMengchongHandnote':
                result = await require('../services/mengchong').claimPetHandnote(args[0]);
                break;
            case 'mengchongOperate':
                result = await require('../services/mengchong').petOperate(args[0] || {});
                break;
            case 'runMengchongTasksNow':
                result = await require('../services/mengchong').autoRunMengchongTasks();
                break;
            case 'getIllustrated': {
                const { getIllustratedOverview } = require('../services/illustrated');
                const { getPlantNameBySeedId, getSeedImageBySeedId, getPlantBySeedId, getPlantByFruitId, getItemById, getItemImageById } = require('../config/gameConfig');
                const overview = await getIllustratedOverview();
                overview.items = (overview.items || []).map((it) => {
                    // 牧场动物图鉴(listType=101)的条目是**产物 id**(2060001=鸡蛋...), 植物配置查不到,
                    // 名字/图片走 ItemInfo 兜底(2060001 name=鸡, 图片经 seedImageMap 的动物产物文件)
                    const plant = getPlantBySeedId(it.seedId) || getPlantByFruitId(it.seedId);
                    const itemInfo = getItemById(it.seedId) || null;
                    return {
                        ...it,
                        name: getPlantNameBySeedId(it.seedId) || (itemInfo && itemInfo.name) || '',
                        image: getSeedImageBySeedId(it.seedId) || getItemImageById(it.seedId) || '',
                        requiredLevel: plant ? (Number(plant.land_level_need) || 0) : 0,
                    };
                }).sort((a, b) => ((a.listType || 0) - (b.listType || 0))
                    || (a.requiredLevel - b.requiredLevel) || (a.seedId - b.seedId));
                result = overview;
                break;
            }
            case 'claimIllustrated':
                result = await require('../services/illustrated').claimIllustratedRewards();
                break;
            // ===== 图鉴激活计划(2026-12-08) =====
            // mode 由 worker 侧 store 现取(config_sync 已下发 illustratedPlanMode);
            // 传 args[0] 可覆盖(面板预览"如果开黄金图鉴会剩多少"用)
            case 'getIllustratedPlan': {
                const planSvc = require('../services/illustrated-plan');
                const storeMod = require('../models/store');
                const mode = planSvc.normalizeMode(args[0]
                    || (typeof storeMod.getIllustratedPlanMode === 'function' ? storeMod.getIllustratedPlanMode() : 'off'));
                const st = getUserState();
                result = await planSvc.getPlanStatus({
                    mode,
                    accountId: process.env.FARM_ACCOUNT_ID || '',
                    level: Number(st && st.level) || 0,
                });
                break;
            }
            // 手动跑一轮: 先问服务端有哪些空地, 再过计划(买 1 颗 → 种 1 块 → 记账)
            case 'runIllustratedPlan': {
                const planSvc = require('../services/illustrated-plan');
                const farmSvc = require('../services/farm');
                const storeMod = require('../models/store');
                const mode = planSvc.normalizeMode(args[0]
                    || (typeof storeMod.getIllustratedPlanMode === 'function' ? storeMod.getIllustratedPlanMode() : 'off'));
                const st = getUserState();
                const landsReply = await farmSvc.getAllLands();
                const status = farmSvc.analyzeLands(landsReply && landsReply.lands ? landsReply.lands : []);
                result = await planSvc.runPlanOnce({
                    mode,
                    accountId: process.env.FARM_ACCOUNT_ID || '',
                    emptyLandIds: status.empty,
                    level: Number(st && st.level) || 0,
                    maxTargets: Number(args[1]) || 1,
                });
                result.emptyLandCount = status.empty.length;
                break;
            }
            // ===== 牧场图鉴激活计划(2026-12-08): 普通图鉴 101 + 巨大图鉴重量档位 =====
            case 'getRanchPlan': {
                const ranchPlan = require('../services/ranch-plan');
                const storeMod = require('../models/store');
                const mode = ranchPlan.normalizeMode(args[0]
                    || (typeof storeMod.getRanchIllustratedPlanMode === 'function' ? storeMod.getRanchIllustratedPlanMode() : 'off'));
                result = await ranchPlan.getRanchPlanStatus({
                    mode,
                    accountId: process.env.FARM_ACCOUNT_ID || '',
                });
                break;
            }
            case 'runRanchPlan': {
                const ranchPlan = require('../services/ranch-plan');
                const storeMod = require('../models/store');
                const mode = ranchPlan.normalizeMode(args[0]
                    || (typeof storeMod.getRanchIllustratedPlanMode === 'function' ? storeMod.getRanchIllustratedPlanMode() : 'off'));
                result = await ranchPlan.runPlanOnce({ mode, accountId: process.env.FARM_ACCOUNT_ID || '' });
                break;
            }
            case 'syncRanchPlan': {
                const ranchPlan = require('../services/ranch-plan');
                const storeMod = require('../models/store');
                const mode = ranchPlan.normalizeMode(args[0]
                    || (typeof storeMod.getRanchIllustratedPlanMode === 'function' ? storeMod.getRanchIllustratedPlanMode() : 'off'));
                result = await ranchPlan.syncRanchActivated({ mode, accountId: process.env.FARM_ACCOUNT_ID || '' });
                break;
            }
            // 把图鉴里已经 planted=true 的目标补进 done(别的客户端种的也算)
            case 'syncIllustratedPlan': {
                const planSvc = require('../services/illustrated-plan');
                const storeMod = require('../models/store');
                const mode = planSvc.normalizeMode(args[0]
                    || (typeof storeMod.getIllustratedPlanMode === 'function' ? storeMod.getIllustratedPlanMode() : 'off'));
                result = await planSvc.syncActivated({ mode, accountId: process.env.FARM_ACCOUNT_ID || '' });
                break;
            }
            case 'getBagSeeds':
                result = await require('../services/warehouse').getBagSeeds();
                break;
            case 'useItem': {
                const { useItem: _useItem } = require('../services/warehouse');
                const itemId = Number(args[0]) || 0;
                const count = Math.max(1, Number(args[1]) || 1);
                result = await _useItem(itemId, count, []);
                break;
            }
            case 'sellItems': {
                const { sellItems: _sell } = require('../services/warehouse');
                const sellList = Array.isArray(args[0]) ? args[0] : [];
                result = await _sell(sellList.map(it => ({ id: it.id, count: it.count, uid: it.uid || 0 })));
                break;
            }
            // ===== 牧场背包(场景 2, 与农场仓库完全独立) =====
            case 'useRanchItem': {
                // 牧场道具使用: 先进牧场场景, 再发 Use(与农场同一 RPC, 靠场景区分)
                const ranch = require('../services/ranch');
                try { await ranch.enterRanchSceneForApi(); } catch { /* 场景切不过去就让服务端报 */ }
                const itemId = Number(args[0]) || 0;
                const count = Math.max(1, Number(args[1]) || 1);
                const uid = Number(args[2]) || 0;
                const info = require('../config/gameConfig').getItemById(itemId);
                if (info && Number(info.type) === 109) {
                    // ⭐ 2026-11-22 用户定案(推翻 11-21 的"直接喂动物"): 点罐头"用"= **进罐头桶**,
                    //   喂动物是喂食按钮/自动喂食的事 —— 用户点用直接喂出去, 桶里反而没货。
                    //   服务端事实: 罐头 Use 的效果就是把桶时长加上(无直达动物接口)。
                    result = await ranch.useCanFillBucket(itemId, count, uid);
                } else {
                    const { useItem: _useRanch } = require('../services/warehouse');
                    result = await _useRanch(itemId, count, []);
                }
                break;
            }
            case 'sellRanchItems': {
                // 牧场产物出售: skipFarmFilter=true(否则农场果实过滤器会把牧场物全挡掉)
                const { sellItems: _sellRanch } = require('../services/warehouse');
                const list = Array.isArray(args[0]) ? args[0] : [];
                result = await _sellRanch(
                    list.map(it => ({ id: it.id, count: it.count, uid: it.uid || 0 })),
                    // scene='ranch' 让 sellItems 按 uid 对应格子的真实库存截断数量,
                    // 否则"合并数量 + 单格 uid"会报 1000019 不足
                    { skipFarmFilter: true, scene: 'ranch' },
                );
                // 手动出售也记入今日统计(与自动出售 ranchSell 同一计数)
                const manualSold = (Array.isArray(args[0]) ? args[0] : []).reduce((n, it) => n + (Number(it.count) || 0), 0);
                if (manualSold > 0) recordOperation('ranchSell', manualSold);
                break;
            }
            case 'setAutomation': {
                const payload = args && args[0] ? args[0] : {};
                applyRuntimeConfig({ automation: { [payload.key]: payload.value } }, true);
                result = getAutomation();
                break;
            }
            case 'operateLand': {
                const lo = args[0] || {};
                result = await operateSingleLand({
                    landId: lo.landId,
                    masterLandId: lo.masterLandId,
                    op: lo.op,
                    seedId: lo.seedId,
                    fertilizerId: lo.fertilizerId,
                });
                log('农场', `单地块操作: ${result.action} #${result.landId}${result.detail ? ` (${result.detail})` : ''}`, {
                    module: 'farm', event: '单地块操作', result: 'ok', landId: result.landId, op: lo.op,
                });
                break;
            }
            case 'doFarmOp':
                result = await runFarmOperation(args[0]); // opType
                break;
            case 'buyFertilizer': {
                const fertilizerType = args[0] || 'organic';
                const fertilizerCount = Number(args[1]) || 0;
                result = await autoBuyFertilizer(true, fertilizerType, fertilizerCount);
                break;
            }
            case 'checkAndBuyFertilizer': {
                const options = args[0] || {};
                result = await checkAndBuyFertilizerBoth(options);
                break;
            }
            case 'getAnalytics': {
                const { getPlantRankings } = require('../services/analytics');
                result = getPlantRankings(args[0]); // sortBy
                break;
            }
            case 'getDailyGiftOverview':
                result = await getDailyGiftOverview();
                break;
            case 'getSchedulers':
                result = getSchedulerRegistrySnapshot();
                break;
            case 'refreshCode':
                result = await refreshCode(args[0]);
                break;
            case 'beginCodeRefresh':
                pauseForCodeRefresh();
                result = { ok: true };
                break;

            case 'getMallCatalog': {
                // provider 传的是 { slotType, scene }; 之前直接把对象当 slotType 用导致永远按 1 查
                const options = args[0] || {};
                const slot = Number(options && typeof options === 'object' ? options.slotType : options);
                // scene=farm|ranch: 牧场商城是独立 slot 6/7(请求体 #3=2), 与农场 1/5 分开拉
                const scene = String((options && options.scene) || '');
                result = await getMallCatalog(
                    Number.isFinite(slot) && slot > 0 ? slot : (scene === 'ranch' ? 6 : 1),
                    { scene },
                );
                break;
            }
            case 'purchaseMallGoods': {
                const [goodsId, count, slotType, source, shopId] = args;
                result = await purchaseCatalogGoods(goodsId, count, slotType, source, shopId);
                break;
            }
            case 'claimMugeActivity':
                result = await require('../services/activity').claimMugeActivity(args[0] || {});
                break;
            case 'claimDailyRedPacket':
                result = { claimed: await performDailyRedPacket(true) };
                break;
            case 'getRedPacketState':
                result = getRedPacketDailyState();
                break;
            case 'getRanchBag':
                result = await require('../services/warehouse').getRanchBagDetail();
                break;
            case 'getRanchBagTabs':
                result = await require('../services/warehouse').getRanchBagTabs();
                break;
            // 牧场任务: 只读视图 + 手动一键领取(日常自动流程里也会领, 这里给面板入口)
            case 'getRanchTasks':
                result = await require('../services/task').getRanchTaskView();
                break;
            case 'claimRanchTasks':
                result = await require('../services/task').checkAndClaimRanchTasks();
                break;
            case 'getMugeOverview':
                result = await require('../services/activity').getMugeOverview();
                break;
            case 'getActivityOverview':
                result = await getActivityOverview(args[0] || {});
                break;
            case 'drawActivityLottery':
                result = await drawLottery(args[0] || {});
                break;
            case 'drawActivity':
                result = await drawActivity(args[0] || {});
                break;
            case 'performQingniangBrew':
                result = await performQingniangBrew(args[0] || {});
                break;
            case 'sellQingniangBrew':
                result = await sellQingniangBrew(args[0] || {});
                break;
            case 'shareSellQingniangBrew':
                result = await shareSellQingniangBrew(args[0] || {});
                break;
            case 'claimActivityBattlePass':
                result = await claimBattlePassRewards();
                break;
            case 'claimActivityTasks':
                result = await claimActivityTasks(args[0] || {});
                break;
            case 'claimActivityDailySignin':
                result = await claimDailySignin(args[0] || {});
                break;
            case 'exchangeActivityGoods':
                result = await exchangeShopGoods(args[0] || {});
                break;
            case 'getStarActivity':
                result = await getStarActivityOverview();
                break;
            case 'exchangeStarGoods':
                result = await exchangeStarShopGoods(args[0] || {});
                break;
            case 'lightUpStar':
                result = await lightUpStarRegister(args[0] || {});
                break;
            // ===== 夺宝(抢宝) =====
            case 'getTreasureBooks':
                result = { books: await treasureRob.getBookInventory() };
                break;
            case 'getTreasureTargets': {
                const opt = args[0] || {};
                if (opt.gid) {
                    result = { gid: Number(opt.gid), treasures: await treasureRob.queryFriendTreasures(opt.gid) };
                } else {
                    result = await treasureRob.collectTargets(opt);
                }
                break;
            }
            case 'getTreasureMyStatus':
                result = await treasureRob.getMyTreasureStatus();
                break;
            case 'getAdGiftQuota':
                result = await adGift.getAdGiftQuota();
                break;
            case 'claimAdGift':
                result = await adGift.claimDailyAdGift(!!(args[0] && args[0].force));
                break;
            case 'getGiftCodeStatus':
                result = giftCode.getGiftCodeStatus();
                break;
            case 'redeemGiftCodes':
                result = await runGiftCodes('manual', { force: true });
                break;
            case 'getRefreshShopStatus':
                result = refreshShop.getRefreshShopStatus();
                break;
            case 'runRefreshShop':
                result = await runRefreshShop('manual', { force: true });
                break;
            case 'getMilkTeaStatus': {
                // 页面顶部要展示: 店铺/等级/累计营业额/待领取收益/奶茶券余额
                // ⚠ 串行执行(不并发): 并发会把游戏请求队列打满 → "队列已满" + 心跳异常掉线
                const main = await milkTea.getMainStatus();
                const work = await milkTea.getWorkStatus().catch((e) => ({
                    ok: false,
                    hasEmployer: false,
                    reason: e && e.message ? e.message : '读取兼职状态失败',
                }));
                const cashier = await milkTea.getCashierStatus().catch(() => null);
                const coupon = await milkTea.getMilkCouponBalance().catch(() => 0);
                // ⚠ 待领取的权威来源是 cmd55/#160.#19; cmd60/#165.#2 是长期累计值, 只作兜底
                const cashierDetail = await milkTea.getCashierDetail().catch(() => null);
                // getCashierDetail 已包含 #160.#9 全量员工；复用快照，避免重复发送 cmd55。
                const employeesSnapshot = await milkTea.getOnDutyEmployees(cashierDetail).catch(() => null);
                const rawEmployees = (cashierDetail && cashierDetail.currentEmployees) || [];
                const employeeCandidates = rawEmployees.length
                    ? await milkTea.getEmployees().catch(() => null)
                    : null;
                const currentEmployees = milkTea.applyEmployeeSources(rawEmployees, employeeCandidates);
                const onDutyEmployees = currentEmployees.filter((employee) => employee.onDuty);
                const employees = employeesSnapshot && employeesSnapshot.ok
                    ? {
                        ...employeesSnapshot,
                        employees: currentEmployees,
                        currentEmployees,
                        onDutyEmployees,
                        onDutyEmployeeCount: onDutyEmployees.length,
                    }
                    : employeesSnapshot;
                const featuredRecipe = main.recipeId > 0
                    ? await milkTea.getFeaturedRecipe(main.recipeId).catch((e) => ({
                        ok: false,
                        id: main.recipeId,
                        name: `配方#${main.recipeId}`,
                        unlocked: null,
                        reason: e && e.message ? e.message : '读取主推配方失败',
                    }))
                    : null;
                result = {
                    ...main,
                    featuredRecipe,
                    work,
                    cashier,
                    cashierDetail,
                    employees,
                    currentEmployees,
                    employeeCapacity: (cashierDetail && cashierDetail.employeeCapacity) || 0,
                    employeeCount: currentEmployees.length,
                    onDutyEmployeeCount: onDutyEmployees.length,
                    milkCoupon: coupon,
                };
                break;
            }
            case 'getMilkTeaWork': {
                result = await milkTea.getWorkStatus();
                break;
            }
            case 'claimMilkTeaCashier':
                result = await milkTea.claimCashier();
                break;
            case 'craftMilkTea': {
                // 真正的"制作奶茶"(cmd=62): 果实 uid → 高级奶茶; all=true 则把背包里所有果实都做完
                const co = args[0] || {};
                result = co.all ? await milkTea.craftAllFruits(co.perBatch, co.maxBatches)
                    : await milkTea.craftMilkTea(co.limit);
                break;
            }
            case 'useMilkTeaSpeaker':
                result = await milkTea.useSpeaker();
                break;
            case 'openMilkTeaStore':
                result = await milkTea.openStore(args[0] && args[0].storeName);
                break;
            case 'hireMilkTea':
                result = await milkTea.hireFriend((args[0] && args[0].friendGid), (args[0] && args[0].duration));
                break;
            case 'interactMilkTea': {
                // 互动目标由服务端 #168 当前老板决定，页面只选择互动类型。
                const io2 = args[0] || {};
                result = await milkTea.interactWithFriend(io2.type);
                break;
            }
            case 'claimMilkTeaWage':
                result = await milkTea.claimWage();
                break;
            case 'getMapleOverview': {
                // 以薯换福总览: 状态+摊位+兑换列表 (串行, 服务内部已 300ms 节流)
                result = await mapleMarket.getOverview();
                break;
            }
            case 'probeMapleStalls': {
                // 好友摊位价探测(cmd92 传好友 gid): 拿好友列表逐个查, 返回价格表+最高价目标
                const friends = await getFriendsList(args[0] && args[0].force === true);
                result = await mapleMarket.probeFriendStalls(friends, { maxProbe: 60 });
                break;
            }
            case 'probeMapleStall': {
                // 探测单个 gid 的摊位
                const po = args[0] || {};
                result = await mapleMarket.getFriendStall(po.gid);
                break;
            }
            case 'debugRawSend': {
                // ⚠ 临时调试(2026-12-01 蜜薯摊 1034184 排查): 任意 service/method 直发, 排查完删掉
                const dp = args[0] || {};
                if (dp.mode === 'mapleGetState') {
                    // 走 maple 官方 getState 路径, 回传 operateRaw 原始结果字段号/hex
                    const { operateRaw, parseTop } = require('../services/mengchong');
                    const gid = Number(dp.gid) || 0;
                    const raw = await operateRaw(2026111708, 92, 192, Buffer.concat([
                        Buffer.from([0x08]),
                        (() => { const out = []; let n = gid; while (true) { const b7 = n & 0x7f; n >>>= 7; if (n) out.push(b7 | 0x80); else { out.push(b7); break; } } return Buffer.from(out); })(),
                    ]));
                    const top = parseTop(Buffer.from(raw.resultHex || '', 'hex'));
                    return {
                        ok: true,
                        mode: 'mapleGetState',
                        gid,
                        errorCode: raw.errorCode,
                        resultFieldNo: raw.resultFieldNo,
                        resultHexHead: (raw.resultHex || '').slice(0, 300),
                        stallFields: top.map((x) => ({ f: x.f, w: x.w, len: x.v ? x.v.length : x.v })),
                    };
                }
                const { sendMsgAsync } = require('../utils/network');
                const bodyBuf = dp.bodyHex ? Buffer.from(dp.bodyHex, 'hex') : Buffer.alloc(0);
                const { body: replyBody, meta } = await sendMsgAsync(dp.service, dp.method, bodyBuf, dp.timeout || 15000);
                result = {
                    ok: true,
                    service: dp.service,
                    method: dp.method,
                    sentBodyHex: bodyBuf.toString('hex').slice(0, 200),
                    sentBodyLen: bodyBuf.length,
                    replyLen: replyBody ? replyBody.length : 0,
                    replyHex: Buffer.from(replyBody || []).toString('hex').slice(0, 6000),
                    meta: meta || null,
                };
                break;
            }
            case 'probeMapleShopGroup': {
                // 探测子活动组(gid 组号)的 Operate cmd+100, 用于找回兑换商品 itemId
                const sg = args[0] || {};
                result = await mapleMarket.probeShopGroup(sg.group, sg.cmds || [1, 2, 3, 96, 97, 98], sg.payload || null);
                break;
            }
            case 'claimMapleSeed':
                result = await mapleMarket.claimSeeds();
                break;
            case 'reportMapleShare':
                // 分享暴击: ShareService.ReportShare{share_type=28, scene=2017}(2026-11-26 抓包定案)
                result = await mapleMarket.reportShareCrit(args[0] || {});
                break;
            case 'listMapleSellRecords':
                // 蜜薯出售记录(数量/单价/收入/卖给谁), 按账号持久化
                result = await mapleMarket.listSellRecords(args[0] || {});
                break;
            case 'clearMapleSellRecords':
                result = await mapleMarket.clearSellRecords();
                break;
            case 'sellMaplePotato': {
                // args[0].count = 卖出数量(0=全部背包); args[0].targetGid = 卖到哪个摊位(缺省自己)
                // args[0].source = auto/manual (出售记录里区分)
                const mo = args[0] || {};
                result = await mapleMarket.sellPotato(mo.count || 0, mo.targetGid || 0, { source: mo.source || 'manual' });
                break;
            }
            case 'publishMapleShareCard':
                // 发布我的摊位卡片(跨号卖薯凭证): cmd98 #198#4#5 落盘到 data/maple-share-cards/<gid>.json
                result = await mapleMarket.publishShareCard();
                break;
            case 'listMapleShareCards':
                result = { ok: true, cards: mapleMarket.listShareCards() };
                break;
            case 'sellMapleTo': {
                // 卖到指定账号摊位(自动带它的分享卡片)
                const so = args[0] || {};
                result = await mapleMarket.sellToGid(so.gid || so.targetGid || 0, so.count || 0);
                break;
            }
            case 'exchangeMaple': {
                const eo = args[0] || {};
                result = await mapleMarket.exchange(eo.slot, eo.count || 1);
                break;
            }
            case 'runMapleAuto':
                result = await runMaple('manual');
                break;
            case 'getMilkTeaCashier':
                result = await milkTea.getCashierStatus();
                break;
            case 'claimMilkTeaTask': {
                const to = args[0] || {};
                result = to.taskId ? await milkTea.claimTask(to.taskId) : await milkTea.claimAllTasks();
                break;
            }
            case 'getMilkTeaSalesRecord': {
                const to = args[0] || {};
                result = await milkTea.getSalesRecord(to.day);
                break;
            }
            case 'upgradeMilkTeaStore':
                result = await milkTea.upgradeStore();
                break;
            case 'getMilkTeaUpgrade':
                result = await milkTea.getUpgradeInfo();
                break;
            case 'getMilkTeaSales':
                result = await milkTea.getSalesRecords();
                break;
            case 'getMilkTeaStoreRankings': {
                const ro = args[0] || {};
                result = await milkTea.getStoreRankings(ro.page);
                break;
            }
            case 'getMilkTeaEmployees':
                result = await milkTea.getEmployees();
                break;
            case 'getMilkTeaOnDuty':
                result = await milkTea.getOnDutyEmployees();
                break;
            case 'getMilkTeaCashierDetail':
                result = await milkTea.getCashierDetail();
                break;
            case 'hireMilkTeaAll': {
                const ho = args[0] || {};
                result = await milkTea.hireAll(ho.hireGids, ho.limit, ho.duration);
                break;
            }
            case 'getMilkTeaFriends':
                result = await milkTea.getFriendList();
                break;
            case 'hireMilkTeaAuto':
                result = await milkTea.autoHire((args[0] && args[0].hireGids) || getMilkTeaConfig().hireGids, args[0] || {});
                break;
            case 'getMilkTeaShop':
                result = await milkTea.getShopGoods();
                break;
            case 'buyMilkTeaGoods': {
                const bo = args[0] || {};
                result = await milkTea.buyShopGoods(bo.goodsId, bo.count);
                break;
            }
            case 'getMilkTeaTasks':
                result = await milkTea.getTasks();
                break;
            case 'getHappyShareStatus':
                result = await happyShare.getHappyStatus();
                break;
            case 'runHappyShare':
                result = await happyShare.checkAndRunHappyShare(!!(args[0] && args[0].force));
                break;
            case 'getAutumnWishStatus':
                result = await autumnWish.getWishStatus();
                break;
            case 'claimAutumnWish':
                result = await autumnWish.checkAndClaimAutumnWish(!!(args[0] && args[0].force));
                break;
            case 'useFirework': {
                const fo = args[0] || {};
                result = await autumnWish.useFirework({ mode: fo.mode, friendGid: fo.friendGid, itemId: fo.itemId });
                break;
            }
            case 'getCollectionOverview':
                result = await require('../services/collection').getCollectionOverview(args[0] || {});
                break;
            case 'runCollectionTasks':
                result = await require('../services/collection').runCollectionTasks(args[0] || {});
                break;
            case 'upgradeCollection': {
                const cid = toNum((args[0] || {}).itemId);
                result = await require('../services/collection').upgradeCollection(cid);
                break;
            }
            case 'switchCollectionDisplay': {
                const cd = args[0] || {};
                result = await require('../services/collection').switchSceneDisplay(cd.itemId, cd);
                break;
            }
            case 'claimCollectionReward':
                result = await require('../services/collection').claimCollectionReward();
                break;
            case 'buyLimitedPacks': {
                const r = await require('../services/mall').checkAndBuyLimitedPacks(true);
                log('商城', `手动购买限时礼包: ${r.bought > 0 ? `成功 ${r.bought} 个(开包 ${r.opened})` : `未购买(${r.skipped || '未知'})`}${ 
                    r.goods.map(g => ` | ${g.name}: ${g.bought ? `买${g.bought}` : (g.skipped || '跳过')}`).join('')}`, {
                    module: 'mall', event: '限时礼包', result: r.bought > 0 ? 'ok' : 'warn', manual: true,
                });
                result = r;
                break;
            }
            case 'buyChallengeBooks': {
                const opt = args[0] || {};
                const cfgNow = getBuyBookConfig();
                const count = Math.max(0, Math.min(20, toNum(opt.count) || cfgNow.count || 0));
                result = await checkAndBuyChallengeBooks(!!opt.force, count);
                // 把这几个数字打进日志: 排查"为什么没买"时一眼能看出是谁拦住的
                log('商城', `手动购买挑战书: ${result.boughtNow > 0 ? `成功 ${result.boughtNow} 本` : `未购买(${result.skipped || '未知'})`}` +
                    ` | 机器人计数 ${result.todayBoughtByBot}/${result.target}` +
                    ` | 游戏侧已购 ${result.gameBought === null || result.gameBought === undefined ? '?' : result.gameBought}/${result.gameDailyLimit || '不限'}` +
                    ` | 本次计划 ${result.need === undefined ? '?' : result.need} 本`, {
                    module: 'mall', event: '购买挑战书', result: result.boughtNow > 0 ? 'ok' : 'warn', manual: true,
                });
                break;
            }
            case 'claimTreasureSettlement':
                result = await treasureRob.claimEscortSettlement();
                break;
            case 'checkAndClaimEscortSettlement':
                result = await treasureRob.checkAndClaimEscortSettlement();
                break;
            case 'listTreasureRobRecords':
                result = treasureRob.listRobRecords(args[0] || {});
                break;
            case 'clearTreasureRobRecords':
                result = treasureRob.clearRobRecords();
                break;
            case 'robTreasure': {
                const opt = args[0] || {};
                result = await treasureRob.robOnce({
                    gid: opt.gid,
                    treasureId: opt.treasureId,
                    bookItemId: opt.bookItemId,
                    friendName: opt.friendName || '',
                    source: opt.source || 'manual',
                    verify: opt.verify !== false,
                });
                break;
            }
            case 'runTreasureRobNow':
                result = await treasureRob.runAutoRobTreasure(args[0] || {});
                break;
            case 'getSolarTerms':
                result = await getSolarTerms();
                break;
            case 'claimSolarTerms':
                result = await claimSolarTerms(args[0]);
                break;
             case 'activateDog': {
                 const [activateTypeId] = args;
                 result = await activateDog(activateTypeId);
                 break;
             }
             case 'feedDog': {
                 const [feedItemId, feedCount] = args;
                 result = await feedDog(feedItemId, feedCount);
                 break;
             }
             case 'getDogStatus':
                 result = await getDogStatus(args[0] || 0);
                 break;
             case 'getDogFoodList':
                 result = await getDogFoodList();
                 break;
             case 'getPetList':
                 result = await getPetList();
                 break;
             case 'deployDog': {
                 const [deployTypeId] = args;
                 result = await deployDog(deployTypeId);
                 break;
             }
             case 'withdrawDog':
                 result = await withdrawDog();
                 break;
             case 'getPetBagInfo':
                 result = await getPetBagInfo(args[0] || null);
                 break;
             case 'getGuardLogs': {
                 const [guardPage, guardPageSize] = args;
                 result = await getGuardLogs(guardPage, guardPageSize);
                 break;
             }
             case 'getGuardReward':
                 result = await getGuardReward();
                 break;
             case 'claimGuardReward':
                 result = await claimGuardReward();
                 break;
             case 'getCapitalMode':
                 result = await getCapitalMode();
                 break;
             case 'setCapitalMode': {
                 const [capitalConfig] = args;
                 result = await setCapitalMode(capitalConfig);
                 break;
             }
            default:
                error = 'Unknown method';
        }
    } catch (e) {
        error = e.message;
    }

    sendToMaster({ type: 'api_response', id, result, error });
}

async function getDailyGiftOverview() {
    const auto = getAutomation() || {};
    const task = getTaskDailyStateLikeApp
        ? await getTaskDailyStateLikeApp()
        : (getTaskClaimDailyState ? getTaskClaimDailyState() : { doneToday: false, lastClaimAt: 0 });
    const growthTask = getGrowthTaskStateLikeApp
        ? await getGrowthTaskStateLikeApp()
        : { doneToday: false, completedCount: 0, totalCount: 0, tasks: [] };
    const email = getEmailDailyState ? getEmailDailyState() : { doneToday: false, lastCheckAt: 0 };
    const free = getFreeGiftDailyState ? getFreeGiftDailyState() : { doneToday: false, lastClaimAt: 0 };
    const share = getShareDailyState ? getShareDailyState() : { doneToday: false, lastClaimAt: 0 };
    const vip = getVipDailyState ? getVipDailyState() : { doneToday: false, lastClaimAt: 0 };
    const month = getMonthCardDailyState ? getMonthCardDailyState() : { doneToday: false, lastClaimAt: 0 };
    const redPacket = getRedPacketDailyState ? getRedPacketDailyState() : { doneToday: false, lastClaimAt: 0 };

    return {
        date: new Date().toISOString().slice(0, 10),
        growth: {
            key: 'growth_task',
            label: '成长任务',
            doneToday: !!growthTask.doneToday,
            completedCount: Number(growthTask.completedCount || 0),
            totalCount: Number(growthTask.totalCount || 0),
            tasks: Array.isArray(growthTask.tasks) ? growthTask.tasks : [],
        },
        gifts: [
            {
                key: 'task_claim',
                label: '每日任务',
                enabled: !!auto.task,
                doneToday: !!task.doneToday,
                lastAt: Number(task.lastClaimAt || 0),
                completedCount: Number(task.completedCount || 0),
                totalCount: Number(task.totalCount || 3),
            },
            // 以下功能默认启用，enabled 固定为 true
            { key: 'email_rewards', label: '邮箱奖励', enabled: true, doneToday: !!email.doneToday, lastAt: Number(email.lastCheckAt || 0) },
            { key: 'mall_free_gifts', label: '商城免费礼包', enabled: true, doneToday: !!free.doneToday, lastAt: Number(free.lastClaimAt || 0) },
            { key: 'daily_share', label: '分享礼包', enabled: true, doneToday: !!share.doneToday, lastAt: Number(share.lastClaimAt || 0) },
            {
                key: 'vip_daily_gift',
                label: '会员礼包',
                enabled: true,
                doneToday: !!vip.doneToday,
                lastAt: Number(vip.lastClaimAt || vip.lastCheckAt || 0),
                hasGift: Object.prototype.hasOwnProperty.call(vip, 'hasGift') ? !!vip.hasGift : undefined,
                canClaim: Object.prototype.hasOwnProperty.call(vip, 'canClaim') ? !!vip.canClaim : undefined,
                result: vip.result || '',
            },
            {
                key: 'month_card_gift',
                label: '月卡礼包',
                enabled: true,
                doneToday: !!month.doneToday,
                lastAt: Number(month.lastClaimAt || month.lastCheckAt || 0),
                hasCard: Object.prototype.hasOwnProperty.call(month, 'hasCard') ? !!month.hasCard : undefined,
                hasClaimable: Object.prototype.hasOwnProperty.call(month, 'hasClaimable') ? !!month.hasClaimable : undefined,
                result: month.result || '',
            },
            {
                key: 'red_packet_daily',
                label: '红包',
                enabled: true,
                doneToday: !!redPacket.doneToday,
                lastAt: Number(redPacket.lastClaimAt || redPacket.lastCheckAt || 0),
                claimableCount: Number(redPacket.claimableCount || 0),
                result: redPacket.result || '',
            },
        ],
    };
}

function syncStatus() {
    if (!process.send && !parentPort) return;

    const userState = getUserState();
    const ws = getWs();
    const connected = !!(loginReady && ws && ws.readyState === 1);
    if (connected && connectionDownInfo) connectionDownInfo = null;

    let expProgress = null;
    const level = (userState.level ?? statusData.level ?? 0);
    const exp = (userState.exp ?? statusData.exp ?? 0);

    if (level > 0 && exp >= 0) {
        expProgress = getLevelExpProgress(level, exp);
    }

    const limits = require('../services/friend').getOperationLimits();
    const fullStats = require('../services/stats').getStats(statusData, userState, connected, limits);
    const nowMs = Date.now();
    const farmRemainSec = Math.max(0, Math.ceil((Number(nextFarmRunAt || 0) - nowMs) / 1000));
    const helpRemainSec = Math.max(0, Math.ceil((Number(nextHelpRunAt || 0) - nowMs) / 1000));
    const stealRemainSec = Math.max(0, Math.ceil((Number(nextStealRunAt || 0) - nowMs) / 1000));
    // 牧场下次巡检倒计时: 三组各自一份(对照农场的 farm/help/steal)
    refreshNextRanchRunAt();
    const ranchAt = ranch.getRanchNextRunAt ? ranch.getRanchNextRunAt() : {};
    const toRemain = (at) => Math.max(0, Math.ceil((Number(at || 0) - nowMs) / 1000));
    const ranchRemainSec = toRemain(nextRanchRunAt);
    fullStats.nextChecks = {
        farmRemainSec,
        helpRemainSec,
        stealRemainSec,
        ranchRemainSec,
        ranchCoreRemainSec: toRemain(ranchAt.core),
        ranchDailyRemainSec: toRemain(ranchAt.daily),
        ranchStealRemainSec: toRemain(ranchAt.steal),
        friendRemainSec: Math.max(helpRemainSec, stealRemainSec),
    };

    if (fullStats.connection) {
        fullStats.connection = {
            ...fullStats.connection,
            connected,
            reason: connected ? '' : (connectionDownInfo ? connectionDownInfo.reason : ''),
            detail: connected ? '' : (connectionDownInfo ? connectionDownInfo.detail : ''),
            since: connected ? 0 : (connectionDownInfo ? connectionDownInfo.since : 0),
        };
    }
    fullStats.automation = getAutomation();
    fullStats.preferredSeed = getPreferredSeed();
    fullStats.levelProgress = expProgress;
    fullStats.configRevision = appliedConfigRevision;
    const hash = JSON.stringify(fullStats);
    const now = Date.now();
    if (hash !== lastStatusHash || now - lastStatusSentAt > 8000) {
        lastStatusHash = hash;
        lastStatusSentAt = now;
        sendToMaster({ type: 'status_sync', data: fullStats });
    }
}
