const process = require('node:process');
/**
 * 运行时存储 - 自动化开关、种子偏好、账号管理
 */

const fs = require('node:fs');
const path = require('node:path');
const { getDataFile, ensureDataDir } = require('../config/runtime-paths');
const { readTextFile, readJsonFile, writeJsonFileAtomic } = require('../services/json-db');

const STORE_FILE = getDataFile('store.json');
const ACCOUNTS_FILE = getDataFile('accounts.json');
const KNOWN_FRIEND_GIDS_DIR = getDataFile('known_friend_gids');

function ensureKnownFriendGidsDir() {
    if (!fs.existsSync(KNOWN_FRIEND_GIDS_DIR)) {
        fs.mkdirSync(KNOWN_FRIEND_GIDS_DIR, { recursive: true });
    }
    return KNOWN_FRIEND_GIDS_DIR;
}

function getKnownFriendGidsCacheFile(accountId) {
    const safeId = String(accountId || '').replace(/[^\w-]/g, '_');
    return path.join(ensureKnownFriendGidsDir(), `${safeId}.json`);
}

function readKnownFriendGidsCache(accountId) {
    try {
        const file = getKnownFriendGidsCacheFile(accountId);
        if (fs.existsSync(file)) {
            const data = readJsonFile(file);
            if (data && Array.isArray(data.gids)) {
                return data.gids;
            }
        }
    } catch {
        // 忽略读取错误
    }
    return null;
}

function writeKnownFriendGidsCache(accountId, gids) {
    try {
        const file = getKnownFriendGidsCacheFile(accountId);
        writeJsonFileAtomic(file, {
            gids: gids || [],
            updatedAt: Date.now(),
        });
    } catch {
        // 忽略写入错误
    }
}
const ALLOWED_PLANTING_STRATEGIES = ['preferred', 'level', 'max_exp', 'max_fert_exp', 'max_profit', 'max_fert_profit', 'bag_priority'];
// ---- 图鉴激活计划(2026-12-08) ----
//   off    关闭
//   normal 只做普通图鉴(list_type=1)
//   golden 只做黄金图鉴(list_type=2)
//   both   两类都做
// 语义见 services/illustrated-plan.js: 未激活的优先进空地, 一次只买 1 颗、只种 1 块, 见过一次就不再种。
const ALLOWED_ILLUSTRATED_PLAN_MODES = ['off', 'normal', 'golden', 'both'];
const DEFAULT_ILLUSTRATED_PLAN_MODE = 'off';
function normalizeIllustratedPlanMode(v, fallback = DEFAULT_ILLUSTRATED_PLAN_MODE) {
    const s = String(v || '').trim().toLowerCase();
    return ALLOWED_ILLUSTRATED_PLAN_MODES.includes(s) ? s : fallback;
}
// 牧场图鉴激活计划(2026-12-08, 与农场图鉴计划独立 —— 牧场/农场的策略本来就不通用):
//   off    关闭
//   normal 只做普通图鉴(list_type=101, 优先养没激活的动物, 一次买 1 只)
//   huge   只做巨大图鉴(重量分档位, 下一档没到就放巨大幼崽)
//   both   两个都做
// 语义见 services/ranch-plan.js。
const ALLOWED_RANCH_ILLUSTRATED_PLAN_MODES = ['off', 'normal', 'huge', 'both'];
const DEFAULT_RANCH_ILLUSTRATED_PLAN_MODE = 'off';
function normalizeRanchIllustratedPlanMode(v, fallback = DEFAULT_RANCH_ILLUSTRATED_PLAN_MODE) {
    const s = String(v || '').trim().toLowerCase();
    return ALLOWED_RANCH_ILLUSTRATED_PLAN_MODES.includes(s) ? s : fallback;
}
const ALLOWED_BAG_SEED_FALLBACK_STRATEGIES = ALLOWED_PLANTING_STRATEGIES.filter(s => s !== 'bag_priority');
// 牧场幼崽购买策略(独立于农场的种植策略)
// 牧场幼崽主策略(对应农场 ALLOWED_PLANTING_STRATEGIES 的牧场版)
// ⭐ 与农场 ALLOWED_PLANTING_STRATEGIES 同构(农场有的牧场都要有)
const ALLOWED_RANCH_CUB_STRATEGIES = ['max_level', 'max_exp', 'max_fert_exp', 'max_profit', 'max_fert_profit', 'bag_priority'];
// 第二优先策略: 不能是 bag_priority(背包优先本身没有"回退"语义),
// 与农场 ALLOWED_BAG_SEED_FALLBACK_STRATEGIES 同一思路
const ALLOWED_RANCH_CUB_FALLBACK_STRATEGIES = ALLOWED_RANCH_CUB_STRATEGIES.filter(s => s !== 'bag_priority');
const DEFAULT_RANCH_CUB_STRATEGY = 'max_profit';
function normalizeRanchCubStrategy(v) {
    const s = String(v || '');
    return ALLOWED_RANCH_CUB_STRATEGIES.includes(s) ? s : DEFAULT_RANCH_CUB_STRATEGY;
}
const MILK_TEA_INTERACT_TYPES = new Set([1, 2, 3, 4, 5]);
const MILK_TEA_HIRE_DURATIONS = new Set([1, 2, 3]);
const PUSHOO_CHANNELS = new Set([
    'webhook', 'qmsg', 'serverchan', 'pushplus', 'pushplushxtrip',
    'dingtalk', 'wecom', 'bark', 'gocqhttp', 'onebot', 'atri',
    'pushdeer', 'igot', 'telegram', 'feishu', 'ifttt', 'wecombot',
    'discord', 'wxpusher',
]);

const DEFAULT_FERTILIZER_LAND_TYPES = ['blue', 'amethyst', 'gold', 'black', 'red', 'normal'];
// 2026-11-02 之前的"全部土地"勾选组合(没有蓝晶土地)
const LEGACY_FERTILIZER_LAND_TYPES = ['amethyst', 'gold', 'black', 'red', 'normal'];
const FERTILIZER_LAND_TYPE_SET = new Set(DEFAULT_FERTILIZER_LAND_TYPES);
const INTERVAL_MAX_SEC = 86400;
const DEFAULT_KNOWN_FRIEND_GID_SYNC_COOLDOWN_SEC = 300;
const DEFAULT_FRIENDS_LIST_CACHE_TTL_SEC = 60;

function normalizeKnownFriendGids(input, fallback = []) {
    const source = Array.isArray(input) ? input : fallback;
    const normalized = [];
    for (const item of source) {
        const value = Number.parseInt(item, 10);
        if (!Number.isFinite(value) || value <= 0) continue;
        if (normalized.includes(value)) continue;
        normalized.push(value);
    }
    return normalized;
}

function normalizeKnownFriendGidSyncCooldownSec(input, fallback = DEFAULT_KNOWN_FRIEND_GID_SYNC_COOLDOWN_SEC) {
    const value = Number.parseInt(input, 10);
    const base = Number.isFinite(value) ? value : fallback;
    return Math.max(30, Math.min(INTERVAL_MAX_SEC, base));
}


function normalizeFriendsListCacheTtlSec(input, fallback = DEFAULT_FRIENDS_LIST_CACHE_TTL_SEC) {
    const value = Number.parseInt(input, 10);
    const base = Number.isFinite(value) ? value : fallback;
    return Math.max(10, Math.min(INTERVAL_MAX_SEC, base));
}

function normalizeBagSeedPriority(input) {
    if (!Array.isArray(input)) return [];
    const normalized = [];
    for (const item of input) {
        const value = Number.parseInt(item, 10);
        if (!Number.isFinite(value) || value <= 0) continue;
        if (normalized.includes(value)) continue;
        normalized.push(value);
    }
    return normalized;
}

/**
 * 口令码列表(用户自己加的码, 与内置码在 gift-code.js 里取并集)
 * 只做去空白/去重/限长, 不改内容 —— 口令码是中文串, 大小写和空格都可能是码的一部分。
 */
function normalizeGiftCodes(input) {
    if (!Array.isArray(input)) return [];
    const list = [];
    for (const raw of input) {
        const code = String(raw == null ? '' : raw)
            .replace(/^[\s　]+|[\s　]+$/g, '')
            .slice(0, 64);
        if (!code || list.includes(code)) continue;
        list.push(code);
        if (list.length >= 50) break;
    }
    return list;
}

function normalizeBagSeedFallbackStrategy(input, fallback = 'level') {
    const strategy = String(input || '').trim();
    if (ALLOWED_BAG_SEED_FALLBACK_STRATEGIES.includes(strategy)) return strategy;
    return fallback;
}

function normalizeMilkTeaInteractType(input, fallback = 2) {
    const value = Number.parseInt(input, 10);
    if (MILK_TEA_INTERACT_TYPES.has(value)) return value;
    return MILK_TEA_INTERACT_TYPES.has(fallback) ? fallback : 2;
}

function normalizeMilkTeaHireDuration(input, fallback = 1) {
    const value = Number.parseInt(input, 10);
    if (MILK_TEA_HIRE_DURATIONS.has(value)) return value;
    return MILK_TEA_HIRE_DURATIONS.has(fallback) ? fallback : 1;
}

const DEFAULT_OFFLINE_REMINDER = {
    channel: 'webhook',
    reloginUrlMode: 'none',
    endpoint: '',
    token: '',
    title: '账号下线提醒',
    msg: '账号下线',
    offlineDeleteSec: 0,
};
// ============ 全局配置 ============
const DEFAULT_ACCOUNT_CONFIG = {
    automation: {
        farm: true,
        farm_push: true,   // 收到 LandsNotify 推送时是否立即触发巡田
        land_upgrade: false, // 是否自动升级土地
        friend: true,       // 好友互动总开关
        friend_help_exp_limit: true, // 帮忙经验达上限后自动停止帮忙
        friend_steal: true, // 偷菜
        friend_help: true,  // 帮忙
        friend_bad: false,  // 捣乱(放虫草)
        task: true,
        // 以下功能默认启用，不再提供开关
        // email: true,
        // free_gifts: true,
        // share_reward: true,
        // vip_gift: true,
        // month_card: true,
        // open_server_gift: true,
        fertilizer_gift: false,
        auto_use_items: true, // 背包里能直接用的道具(宝箱/各类礼包/百宝瓶…)自动使用
        ranch_auto: true,     // 牧场自动化总开关
        ranch_sell: true,     // 自动出售牧场产物
        ranch_buy_cubs: true, // 自动买幼崽(收益最大)
        ranch_rotation: true, // 自动游商兑换
        ranch_clean: true,     // 自动清理自己的牧场(CleanAllRanch, 产便便)
        ranch_steal: true,     // 自动偷好友牧场产物(StealProduce)
        ranch_stroke: true,    // 自动照顾好友动物(StrokeAnimal, 每日 10 次)
        ranch_hazard: false,   // 自动对好友使坏(PutHazard, 每日 100 次; 默认关, 属于骚扰行为)
        ranch_task: true,      // 自动领取牧场任务(scene_id=2, 与农场任务独立)
        ranch_harvest: true,     // 自动收获(全场 HarvestRanch)
        ranch_produce: true,     // 自动催产(全场 TriggerProduce)
        ranch_feedmachine: true, // 牧草机自动补草
        ranch_buy_grass: true,   // 牧草断了时自动去牧场商店买(单价60金券)
        ranch_upgrade: true,   // 自动建筑升级 + 领竣工
        ranch_unlock: true,    // 自动地块解锁 + 领竣工
        fertilizer_buy_organic: false,
        fertilizer_buy_normal: false,
        mystery_shop: false, // 神秘商店自动购买
        star_light_up: false, // 千星游记自动点亮领取
        solar_terms: false,   // 节令小礼自动领取
        weather_task: false,     // 雨落成诗: 每日自动买瓶+对好友使用采集瓶
        weather_research: false, // 雨落成诗: 气象研究自动检查(升级协议待补)
        charity_task: false,     // 公益小红花: 每日领礼包+送爱心+分享
        mengchong_task: false,   // 萌宠游记: 每日任务(免费种子礼包 + 手记点亮/领取 + 自动投喂)
        mengchong_hunt: false,   // 萌宠游记: 自动寻宝(消耗元气糕 700/次)
        sell: false,
        fertilizer: 'smart',
        fertilizer_multi_season: true,
        fertilizer_land_types: [...DEFAULT_FERTILIZER_LAND_TYPES],
        fertilizer_smart_seconds: 300,
        // 牧场罐头策略(与农场施肥策略同构): none 不喂 / normal 仅普通罐头(每只一次)
        // / organic 仅有机(每轮每只一次) / both 普通+有机 / smart 普通+快成熟有机
        ranch_can: 'smart',
        ranch_can_smart_seconds: 300,
        // 自动购买罐头(判定=罐头桶余量低于阈值小时数 → 商城买 N 次; 与化肥自动购买同构)
        ranch_can_buy_normal: false,
        ranch_can_buy_normal_count: 10,
        ranch_can_buy_normal_threshold_hours: 10,
        ranch_can_buy_organic: false,
        ranch_can_buy_organic_count: 10,
        ranch_can_buy_organic_threshold_hours: 10,
        // 罐头自动购买检测间隔(分钟) —— 与化肥 fertilizerBuyCheckIntervalMinutes 同构,
        // 独立 setInterval 定时检测(不再挂牧场巡查轮)
        ranch_can_buy_check_interval_minutes: 10,
        skip_own_weed_bug: true,  // 不除自己草虫
        rob_treasure: false,      // 夺宝: 自动遍历好友可夺宝藏并用挑战书抢夺
    },
    plantingStrategy: 'max_exp',
    preferredSeedId: 0,
    // 图鉴激活计划: off/normal/golden/both —— 未激活图鉴优先进空地(见 services/illustrated-plan.js)
    illustratedPlanMode: DEFAULT_ILLUSTRATED_PLAN_MODE,
    ranchIllustratedPlanMode: DEFAULT_RANCH_ILLUSTRATED_PLAN_MODE,
    // ---- 牧场幼崽策略: 完全对照农场的三段结构 ----
    //   农场: plantingStrategy(主策略) + bagSeedPriority(背包顺序) + bagSeedFallbackStrategy(第二策略)
    //   牧场: ranchCubStrategy(主策略) + ranchCubPriority(顺序) + ranchCubFallbackStrategy(第二策略)
    // 主策略取值与农场同构:
    //   max_profit  收益比最高      (对应农场 max_profit)
    //   max_level   等级最高        (对应农场 level)
    //   bag_priority 背包幼崽优先   (对应农场 bag_priority)
    ranchCubStrategy: 'max_profit',
    // 背包优先顺序(animalId 列表), 对应农场 bagSeedPriority
    ranchCubPriority: [],
    // 幼崽排外列表(animalId), 对应农场 plantSeedExclude —— 排外的幼崽不买也不入栏
    ranchCubExclude: [],
    // 第二优先策略: 背包用完/主策略选不出时的回退, 对应农场 bagSeedFallbackStrategy
    ranchCubFallbackStrategy: 'max_level',
    intervals: {
        farm: 2,
        farmMin: 20,
        farmMax: 25,
        // 好友巡查：帮助和偷菜各自独立的间隔
        helpMin: 20,
        helpMax: 25,
        stealMin: 20,
        stealMax: 25,
        // 牧场巡查: 对照农场拆成三组独立节奏
        //   ranchMin/Max       core  收蛋/催产/入栏/买幼崽/牧草机 (与农场同频 20~25)
        //   ranchDailyMin/Max  daily 任务/游商/清理/建筑/地块/出售 (低频)
        //   ranchStealMin/Max  steal 偷好友牧场产物 (与好友偷菜同频)
        ranchMin: 20,
        ranchMax: 25,
        ranchDailyMin: 600,
        ranchDailyMax: 900,
        ranchStealMin: 20,
        ranchStealMax: 25,
    },
    friendQuietHours: {
        enabled: false,
        start: '01:00',
        end: '07:30',
    },
    knownFriendGids: [],
    knownFriendGidSyncCooldownSec: DEFAULT_KNOWN_FRIEND_GID_SYNC_COOLDOWN_SEC,
    friendsListCacheTtlSec: DEFAULT_FRIENDS_LIST_CACHE_TTL_SEC,
    friendBlacklist: [],
    // 蔬菜黑名单（偷菜时不偷的作物 seedId 列表）
    plantBlacklist: [
        20002,
        20003,
        20059,
        20065,
        20064,
        20060,
        20061,
    ],
    plantSeedExclude: [],
    // 好友作物成熟后延迟多少秒再偷取（0=不延迟）
    stealDelaySeconds: 1,
    // 自己农田种植时是否随机地块顺序
    plantOrderRandom: true,
    // 自己农田种植时每块地间隔秒数（0=使用默认50ms）
    plantDelaySeconds: 2,
    // 有机化肥购买数量
    fertilizerBuyOrganicCount: 1,
    // 有机化肥自动购买触发阈值（小时）
    fertilizerBuyOrganicThresholdHours: 10,
    // 无机化肥购买数量
    fertilizerBuyNormalCount: 1,
    // 无机化肥自动购买触发阈值（小时）
    fertilizerBuyNormalThresholdHours: 10,
    // 化肥自动购买检测间隔（分钟）
    fertilizerBuyCheckIntervalMinutes: 60,
    // ===== 防封号(低调)模式: 不定时上线收取, 不长期在线 =====
    stealthEnabled: false,            // 是否启用
    stealthOnlineMinMinutes: 3,       // 单次在线时长下限(分钟)
    stealthOnlineMaxMinutes: 8,       // 单次在线时长上限(分钟)
    stealthOfflineMinMinutes: 20,     // 离线时长下限(分钟)
    stealthOfflineMaxMinutes: 60,     // 离线时长上限(分钟)
    stealthWakeForRipe: true,         // 作物成熟时优先上线收取
    // ===== 夺宝(抢宝)=====
    robTreasureIntervalMinutes: 10,   // 自动夺宝检查间隔(分钟)
    robMaxPerRun: 1,                  // 每轮最多抢几个宝藏(挑战书消耗节奏, 1 = 最省)
    robDailyLimit: 20,                // 每日夺宝次数上限(官方规则 20 次; 0 = 不限)
    buyBookEnabled: true,             // 每日自动购买中级挑战书(150 金豆豆/个), 默认开启
    buyBookCount: 2,                  // 每日购买数量
    // ===== 限时礼包(藏品礼包, 2026-11-07 新) =====
    limitedPackEnabled: true,         // 自动买限时藏品礼包(按服务端限购买满 + 买完开包)
    // ===== 典藏室(2026-11-07) =====
    collectionEnabled: true,          // 自动: 展示 + 升星(有同名精灵才升) + 领评分奖励
    // ===== 秋祈良愿(2026-09-24 新活动) =====
    autumnWishEnabled: true,          // 每日自动祈愿领奖励(默认开启, 1 次/天)
    fireworkEnabled: false,           // 自动放烟花(默认关闭): 用烟花桶换经验 + 好友可见
    fireworkMode: 'self',             // 放烟花位置: self=自己家 / friend=去好友家
    fireworkCount: 1,                 // 每日放几个(每个 经验+30)
    // ===== 快乐不独享(2026-09-24 新活动) =====
    happyShareEnabled: true,          // 每日自动领快乐值 + 领可领的档位奖励
    // ===== 牧歌初启(2026-11-17 新活动) =====
    mugeEnabled: true,                // 档位/助力/任务/分享奖励一键领取(另有活动时间窗闸门)
    // ===== 奶茶热销中(2026-10-15 新活动) =====
    milkTeaEnabled: true,             // 自动经营总开关
    milkTeaCashier: true,             // 自动领收银台收益(满载会暂停营业, 必须定时领)
    milkTeaCraft: true,               // 自动工坊加工(活动果实 → 高级奶茶)
    milkTeaSpeaker: false,            // 自动使用宣传喇叭(消耗喇叭道具)
    milkTeaStoreName: '奶茶小铺',       // 首次开业的店名
    milkTeaHireGids: [],              // 雇佣好友白名单(可选好友, 参考萌宠游记的选择方式)
    milkTeaAutoHire: false,           // 自动雇佣(从白名单里挑)
    milkTeaHireDuration: 1,           // 雇佣班次档位: 1=4小时 / 2=12小时 / 3=24小时
    milkTeaAutoTask: false,           // 自动领取任务奖励(领取命令待确认, 默认关)
    milkTeaAutoInteract: false,       // 自动互动(需"自己被好友雇佣")
    milkTeaAutoWage: true,            // 自动领兼职工资(cmd 64, 纯收益; 需被雇佣)
    milkTeaAutoBuySeed: false,        // **自动兑换种子**(永久限购累计补齐, 日限购每日补齐, 商店组 cmd=1)
    milkTeaAutoUpgrade: true,         // **自动升级店铺**(营业额达标即升, cmd=61)
    milkTeaSeedBuyCount: 1,           // 每种活动种子购买目标(永久限购累计/日限购每日)
    milkTeaInteractType: 2,           // 互动类型(#2), 默认推荐 2(花式摇杯)
    milkTeaEmployerGid: '',           // 旧版配置兼容字段；互动目标只认刷新 #168.#1
    sellGoldenFruit: false,           // 自动卖果实时是否连黄金果实一起卖(默认保留)
    adGiftEnabled: true,              // 每日自动领「看广告礼包」(跳过广告直接领, 化肥×5)
    // ===== 口令码(2026-12-04): 内置码 + 用户自加码, 每个码每账号只兑一次 =====
    giftCodeEnabled: true,            // 自动兑换口令码(领过的落盘, 永不重发)
    giftCodes: [],                    // 用户自己加的口令码(内置码在 services/gift-code.js)
    // ===== 稀有商店(2026-12-04 抓包: shop_type=8, 每周一 00:00 重置) =====
    refreshShopEnabled: true,         // 自动买稀有种子(只买金币位)
    refreshShopBuyWithDiamond: false, // 钻石位也买(默认关: 用户定案钻石不买)
    refreshShopAdRefresh: true,       // 用「看广告」刷新(每周 1 次; 钻石刷新不做)
    refreshShopMaxGoldPerSlot: 0,     // 单格金币上限(0=不限)
    refreshShopMaxRounds: 2,          // 最多买到第几轮(1=只买首轮, 2=首轮+广告刷新)
    // ===== 以薯换福(2026-11-25 新活动) =====
    mapleEnabled: true,               // 自动流程总开关(领种子 + 卖蜜薯)
    mapleSell: true,                  // 自动卖蜜薯到自己摊位(服务端算价, 24:00 清仓价 80金 不划算 → 应天卖光)
    mapleSellMinTier: 3,              // 价格档位门槛(2026-11-27 用户定默认**只卖超高价**): 0=不限(最高价就卖) / 2=高价 / 3=超高价
    mapleSellTargetGid: 0,            // 2026-12-06 指定卖到某个账号的摊位(0=自动比价); 例: 其他号都卖给账号6 = 1226530474
    mapleAutoExchange: false,         // 自动兑换(福气币花出去)
    mapleExchangeRules: [],           // 兑换规则 [{slot, count}] (slot 来自兑换列表 1..10)
    // 背包种子优先顺序（seedId 数组）
    bagSeedPriority: [],
    // 背包种子用完后的回退策略
    bagSeedFallbackStrategy: 'level',
};
const ALLOWED_AUTOMATION_KEYS = new Set(Object.keys(DEFAULT_ACCOUNT_CONFIG.automation));

let accountFallbackConfig = {
    ...DEFAULT_ACCOUNT_CONFIG,
    // automation: { ...DEFAULT_ACCOUNT_CONFIG.automation },
    automation: { ...DEFAULT_ACCOUNT_CONFIG.automation, fertilizer_land_types: [...DEFAULT_FERTILIZER_LAND_TYPES] },
    intervals: { ...DEFAULT_ACCOUNT_CONFIG.intervals },
    friendQuietHours: { ...DEFAULT_ACCOUNT_CONFIG.friendQuietHours },
    knownFriendGids: [],
    knownFriendGidSyncCooldownSec: DEFAULT_KNOWN_FRIEND_GID_SYNC_COOLDOWN_SEC,
    friendsListCacheTtlSec: DEFAULT_FRIENDS_LIST_CACHE_TTL_SEC,
};

const globalConfig = {
    accountConfigs: {},
    defaultAccountConfig: cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG),
    ui: {
        theme: 'light',
    },
    offlineReminder: { ...DEFAULT_OFFLINE_REMINDER },
    // 用户隔离的下线提醒配置: { [username]: config }
    userOfflineReminders: {},
    adminPasswordHash: '',
    // 公告配置
    announcement: {
        content: '',
        showOnce: true,
        updatedAt: 0,
    },
    // 用户已读公告记录: { [username]: updatedAt }
    announcementReadRecords: {},
    // 系统运行配置
    systemConfig: null,
};

function normalizeOfflineReminder(input) {
    const src = (input && typeof input === 'object') ? input : {};
    let offlineDeleteSec = Number.parseInt(src.offlineDeleteSec, 10);
    if (!Number.isFinite(offlineDeleteSec) || offlineDeleteSec < 0) {
        offlineDeleteSec = DEFAULT_OFFLINE_REMINDER.offlineDeleteSec;
    }
    const rawChannel = (src.channel !== undefined && src.channel !== null)
        ? String(src.channel).trim().toLowerCase()
        : '';
    const endpoint = (src.endpoint !== undefined && src.endpoint !== null)
        ? String(src.endpoint).trim()
        : DEFAULT_OFFLINE_REMINDER.endpoint;
    const migratedChannel = rawChannel
        || (PUSHOO_CHANNELS.has(String(endpoint || '').trim().toLowerCase())
            ? String(endpoint || '').trim().toLowerCase()
            : DEFAULT_OFFLINE_REMINDER.channel);
    const channel = PUSHOO_CHANNELS.has(migratedChannel)
        ? migratedChannel
        : DEFAULT_OFFLINE_REMINDER.channel;
    const rawReloginUrlMode = (src.reloginUrlMode !== undefined && src.reloginUrlMode !== null)
        ? String(src.reloginUrlMode).trim().toLowerCase()
        : DEFAULT_OFFLINE_REMINDER.reloginUrlMode;
    const reloginUrlMode = new Set(['none', 'qq_link', 'qr_link']).has(rawReloginUrlMode)
        ? rawReloginUrlMode
        : DEFAULT_OFFLINE_REMINDER.reloginUrlMode;
    const token = (src.token !== undefined && src.token !== null)
        ? String(src.token).trim()
        : DEFAULT_OFFLINE_REMINDER.token;
    const title = (src.title !== undefined && src.title !== null)
        ? String(src.title).trim()
        : DEFAULT_OFFLINE_REMINDER.title;
    const msg = (src.msg !== undefined && src.msg !== null)
        ? String(src.msg).trim()
        : DEFAULT_OFFLINE_REMINDER.msg;
    return {
        channel,
        reloginUrlMode,
        endpoint,
        token,
        title,
        msg,
        offlineDeleteSec,
    };
}
function normalizeFertilizerLandTypes(input, fallback = DEFAULT_FERTILIZER_LAND_TYPES) {
    const source = Array.isArray(input) ? input : fallback;
    const normalized = [];
    for (const item of source) {
        const value = String(item || '').trim().toLowerCase();
        if (!FERTILIZER_LAND_TYPE_SET.has(value)) continue;
        if (normalized.includes(value)) continue;
        normalized.push(value);
    }
    // 旧配置只勾了全部旧类型(紫晶/金/黑/红/普通) = 当时"全部土地"；
    // 2026-11-02 新增蓝晶土地后把这种情况视为全选，避免新地块被排除。用户主动取消勾选则保持原样。
    if (LEGACY_FERTILIZER_LAND_TYPES.length === normalized.length
        && LEGACY_FERTILIZER_LAND_TYPES.every(type => normalized.includes(type))) {
        return [...DEFAULT_FERTILIZER_LAND_TYPES];
    }
    return normalized;
}

function cloneAccountConfig(base = DEFAULT_ACCOUNT_CONFIG) {
    const srcAutomation = (base && base.automation && typeof base.automation === 'object')
        ? base.automation
        : {};
    const automation = { ...DEFAULT_ACCOUNT_CONFIG.automation };
    for (const key of Object.keys(automation)) {
        if (key === 'fertilizer_land_types') {
            automation[key] = normalizeFertilizerLandTypes(srcAutomation[key], DEFAULT_FERTILIZER_LAND_TYPES);
            continue;
        }
        if (srcAutomation[key] !== undefined) automation[key] = srcAutomation[key];
    }

    const rawBlacklist = Array.isArray(base.friendBlacklist) ? base.friendBlacklist : [];

    const knownFriendGids = normalizeKnownFriendGids(base.knownFriendGids);
    const knownFriendGidSyncCooldownSec = normalizeKnownFriendGidSyncCooldownSec(base.knownFriendGidSyncCooldownSec);
    const friendsListCacheTtlSec = normalizeFriendsListCacheTtlSec(base.friendsListCacheTtlSec);

    // 蔬菜黑名单
    const rawPlantBlacklist = Array.isArray(base.plantBlacklist) ? base.plantBlacklist : [];
    // 种子排外列表
    const rawPlantSeedExclude = Array.isArray(base.plantSeedExclude) ? base.plantSeedExclude : [];

    return {
        ...base,
        automation,
        intervals: { ...(base.intervals || DEFAULT_ACCOUNT_CONFIG.intervals) },
        friendQuietHours: { ...(base.friendQuietHours || DEFAULT_ACCOUNT_CONFIG.friendQuietHours) },
        knownFriendGids,
        knownFriendGidSyncCooldownSec,
        friendsListCacheTtlSec,
        friendBlacklist: rawBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0),
        plantingStrategy: ALLOWED_PLANTING_STRATEGIES.includes(String(base.plantingStrategy || ''))
            ? String(base.plantingStrategy)
            : DEFAULT_ACCOUNT_CONFIG.plantingStrategy,
        preferredSeedId: Math.max(0, Number.parseInt(base.preferredSeedId, 10) || 0),
        illustratedPlanMode: normalizeIllustratedPlanMode(base.illustratedPlanMode),
        ranchIllustratedPlanMode: normalizeRanchIllustratedPlanMode(base.ranchIllustratedPlanMode),
        // 牧场幼崽策略(与农场独立)
        ranchCubStrategy: normalizeRanchCubStrategy(base.ranchCubStrategy),
        ranchCubPriority: (Array.isArray(base.ranchCubPriority) ? base.ranchCubPriority : [])
            .map(Number).filter(n => Number.isFinite(n) && n > 0),
        ranchCubExclude: (Array.isArray(base.ranchCubExclude) ? base.ranchCubExclude : [])
            .map(Number).filter(n => Number.isFinite(n) && n > 0),
        ranchCubFallbackStrategy: ALLOWED_RANCH_CUB_FALLBACK_STRATEGIES.includes(String(base.ranchCubFallbackStrategy || ''))
            ? String(base.ranchCubFallbackStrategy) : 'max_level',
        plantBlacklist: rawPlantBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0),
        plantSeedExclude: rawPlantSeedExclude.map(Number).filter(n => Number.isFinite(n) && n > 0),
        stealthEnabled: !!(base.stealthEnabled),
        stealthOnlineMinMinutes: Math.max(1, Math.min(180, Number(base.stealthOnlineMinMinutes) || 3)),
        stealthOnlineMaxMinutes: Math.max(1, Math.min(180, Number(base.stealthOnlineMaxMinutes) || 8)),
        stealthOfflineMinMinutes: Math.max(1, Math.min(1440, Number(base.stealthOfflineMinMinutes) || 20)),
        stealthOfflineMaxMinutes: Math.max(1, Math.min(1440, Number(base.stealthOfflineMaxMinutes) || 60)),
        stealthWakeForRipe: base.stealthWakeForRipe === undefined ? true : !!(base.stealthWakeForRipe),
        stealDelaySeconds: Math.max(0, Math.min(300, Number(base.stealDelaySeconds) || 0)),
        plantOrderRandom: !!(base.plantOrderRandom),
        plantDelaySeconds: Math.max(0, Math.min(60, Number(base.plantDelaySeconds) || 0)),
        fertilizerBuyOrganicCount: Math.max(0, Math.min(10000, Number(base.fertilizerBuyOrganicCount) || 0)),
        fertilizerBuyOrganicThresholdHours: Math.max(0, Math.min(990, Number(base.fertilizerBuyOrganicThresholdHours) || 0)),
        fertilizerBuyNormalCount: Math.max(0, Math.min(10000, Number(base.fertilizerBuyNormalCount) || 0)),
        fertilizerBuyNormalThresholdHours: Math.max(0, Math.min(990, Number(base.fertilizerBuyNormalThresholdHours) || 0)),
        fertilizerBuyCheckIntervalMinutes: Math.max(1, Math.min(1440, Number(base.fertilizerBuyCheckIntervalMinutes) || 30)),
        bagSeedPriority: normalizeBagSeedPriority(base.bagSeedPriority),
        bagSeedFallbackStrategy: normalizeBagSeedFallbackStrategy(base.bagSeedFallbackStrategy),
        // 口令码
        giftCodeEnabled: base.giftCodeEnabled === undefined ? true : !!base.giftCodeEnabled,
        giftCodes: normalizeGiftCodes(base.giftCodes),
        // 稀有商店(2026-12-04): 只买金币位 + 看广告刷新
        refreshShopEnabled: base.refreshShopEnabled === undefined ? true : !!base.refreshShopEnabled,
        refreshShopBuyWithDiamond: !!base.refreshShopBuyWithDiamond,
        refreshShopAdRefresh: base.refreshShopAdRefresh === undefined ? true : !!base.refreshShopAdRefresh,
        refreshShopMaxGoldPerSlot: Math.max(0, Math.min(100000000, Number(base.refreshShopMaxGoldPerSlot) || 0)),
        refreshShopMaxRounds: Math.max(1, Math.min(3, Number(base.refreshShopMaxRounds) || 2)),
    };
}

function resolveAccountId(accountId) {
    const direct = (accountId !== undefined && accountId !== null) ? String(accountId).trim() : '';
    if (direct) return direct;
    const envId = String(process.env.FARM_ACCOUNT_ID || '').trim();
    return envId;
}

function normalizeAccountConfig(input, fallback = accountFallbackConfig) {
    const src = (input && typeof input === 'object') ? input : {};
    const cfg = cloneAccountConfig(fallback || DEFAULT_ACCOUNT_CONFIG);

    if (src.automation && typeof src.automation === 'object') {
        for (const [k, v] of Object.entries(src.automation)) {
            if (!ALLOWED_AUTOMATION_KEYS.has(k)) continue;
            if (k === 'fertilizer') {
                const allowed = ['both', 'normal', 'organic', 'smart', 'none'];
                cfg.automation[k] = allowed.includes(v) ? v : cfg.automation[k];
            } else if (k === 'fertilizer_land_types') {
                cfg.automation[k] = normalizeFertilizerLandTypes(v, cfg.automation[k]);
            } else if (k === 'fertilizer_smart_seconds') {
                cfg.automation[k] = Math.max(30, Math.min(3600, Number(v) || 300));
            } else if (k === 'ranch_can') {
                // ⭐ 字符串策略必须单独分支, 走默认 !!v 会被强转成布尔(true), 保存即损坏
                const allowed = ['both', 'normal', 'organic', 'smart', 'none'];
                cfg.automation[k] = allowed.includes(v) ? v : cfg.automation[k];
            } else if (k === 'ranch_can_smart_seconds') {
                cfg.automation[k] = Math.max(30, Math.min(3600, Number(v) || 300));
            } else if (k === 'ranch_can_buy_normal_count' || k === 'ranch_can_buy_organic_count') {
                cfg.automation[k] = Math.max(1, Math.min(99, Number(v) || 10));
            } else if (k === 'ranch_can_buy_normal_threshold_hours' || k === 'ranch_can_buy_organic_threshold_hours') {
                cfg.automation[k] = Math.max(0, Math.min(990, Number(v) || 10));
            } else if (k === 'ranch_can_buy_check_interval_minutes') {
                cfg.automation[k] = Math.max(1, Math.min(1440, Number(v) || 10));
            } else {
                cfg.automation[k] = !!v;
            }
        }
    }

    if (src.plantingStrategy && ALLOWED_PLANTING_STRATEGIES.includes(src.plantingStrategy)) {
        cfg.plantingStrategy = src.plantingStrategy;
    }

    if (src.preferredSeedId !== undefined && src.preferredSeedId !== null) {
        cfg.preferredSeedId = Math.max(0, Number.parseInt(src.preferredSeedId, 10) || 0);
    }

    // 图鉴激活计划(2026-12-08) —— ⚠ 这个函数是**第二道白名单**: 它从 cloneAccountConfig(fallback)
    //   起步再逐字段搬 src, 漏一行就等于"applyConfigSnapshot 写进去了, 存盘/读回时又变回默认值"。
    //   当天线上症状: 设置里选"普通图鉴"保存成功、回显立刻变回"关闭"。
    if (src.illustratedPlanMode !== undefined && src.illustratedPlanMode !== null) {
        cfg.illustratedPlanMode = normalizeIllustratedPlanMode(src.illustratedPlanMode, cfg.illustratedPlanMode);
    }
    if (src.ranchIllustratedPlanMode !== undefined && src.ranchIllustratedPlanMode !== null) {
        cfg.ranchIllustratedPlanMode = normalizeRanchIllustratedPlanMode(src.ranchIllustratedPlanMode, cfg.ranchIllustratedPlanMode);
    }

    // 牧场幼崽策略
    if (src.ranchCubStrategy !== undefined && src.ranchCubStrategy !== null) {
        cfg.ranchCubStrategy = normalizeRanchCubStrategy(src.ranchCubStrategy);
    }
    if (src.ranchCubPriority !== undefined && src.ranchCubPriority !== null) {
        cfg.ranchCubPriority = (Array.isArray(src.ranchCubPriority) ? src.ranchCubPriority : [])
            .map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (src.ranchCubExclude !== undefined && src.ranchCubExclude !== null) {
        cfg.ranchCubExclude = (Array.isArray(src.ranchCubExclude) ? src.ranchCubExclude : [])
            .map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (src.ranchCubFallbackStrategy !== undefined && src.ranchCubFallbackStrategy !== null) {
        if (ALLOWED_RANCH_CUB_FALLBACK_STRATEGIES.includes(String(src.ranchCubFallbackStrategy))) {
            cfg.ranchCubFallbackStrategy = String(src.ranchCubFallbackStrategy);
        }
    }

    if (src.intervals && typeof src.intervals === 'object') {
        for (const [type, sec] of Object.entries(src.intervals)) {
            if (cfg.intervals[type] === undefined) continue;
            cfg.intervals[type] = Math.max(1, Number.parseInt(sec, 10) || cfg.intervals[type] || 1);
        }
        cfg.intervals = normalizeIntervals(cfg.intervals);
    } else {
        cfg.intervals = normalizeIntervals(cfg.intervals);
    }

    // 口令码(内置码在 services/gift-code.js, 这里只存用户自己加的)
    if (src.giftCodeEnabled !== undefined && src.giftCodeEnabled !== null) {
        cfg.giftCodeEnabled = !!src.giftCodeEnabled;
    }
    if (src.giftCodes !== undefined && src.giftCodes !== null) {
        cfg.giftCodes = normalizeGiftCodes(src.giftCodes);
    }

    // 稀有商店(2026-12-04)
    if (src.refreshShopEnabled !== undefined && src.refreshShopEnabled !== null) {
        cfg.refreshShopEnabled = !!src.refreshShopEnabled;
    }
    if (src.refreshShopBuyWithDiamond !== undefined && src.refreshShopBuyWithDiamond !== null) {
        cfg.refreshShopBuyWithDiamond = !!src.refreshShopBuyWithDiamond;
    }
    if (src.refreshShopAdRefresh !== undefined && src.refreshShopAdRefresh !== null) {
        cfg.refreshShopAdRefresh = !!src.refreshShopAdRefresh;
    }
    if (src.refreshShopMaxGoldPerSlot !== undefined && src.refreshShopMaxGoldPerSlot !== null) {
        cfg.refreshShopMaxGoldPerSlot = Math.max(0, Math.min(100000000, Number(src.refreshShopMaxGoldPerSlot) || 0));
    }
    if (src.refreshShopMaxRounds !== undefined && src.refreshShopMaxRounds !== null) {
        cfg.refreshShopMaxRounds = Math.max(1, Math.min(3, Number(src.refreshShopMaxRounds) || 2));
    }

    if (src.friendQuietHours && typeof src.friendQuietHours === 'object') {
        const old = cfg.friendQuietHours || {};
        cfg.friendQuietHours = {
            enabled: src.friendQuietHours.enabled !== undefined ? !!src.friendQuietHours.enabled : !!old.enabled,
            start: normalizeTimeString(src.friendQuietHours.start, old.start || '23:00'),
            end: normalizeTimeString(src.friendQuietHours.end, old.end || '07:00'),
        };
    }

    if (Array.isArray(src.friendBlacklist)) {
        cfg.friendBlacklist = src.friendBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }

    if (src.knownFriendGids !== undefined) {
        cfg.knownFriendGids = normalizeKnownFriendGids(src.knownFriendGids, cfg.knownFriendGids);
    }

    if (src.knownFriendGidSyncCooldownSec !== undefined) {
        cfg.knownFriendGidSyncCooldownSec = normalizeKnownFriendGidSyncCooldownSec(
            src.knownFriendGidSyncCooldownSec,
            cfg.knownFriendGidSyncCooldownSec,
        );
    }

    if (src.friendsListCacheTtlSec !== undefined) {
        cfg.friendsListCacheTtlSec = normalizeFriendsListCacheTtlSec(
            src.friendsListCacheTtlSec,
            cfg.friendsListCacheTtlSec,
        );
    }

    // 蔬菜黑名单
    if (Array.isArray(src.plantBlacklist)) {
        cfg.plantBlacklist = src.plantBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }


    // 种子排外列表
    if (Array.isArray(src.plantSeedExclude)) {
        cfg.plantSeedExclude = src.plantSeedExclude.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    // 偷取延迟
    if (src.stealDelaySeconds !== undefined && src.stealDelaySeconds !== null) {
        cfg.stealDelaySeconds = Math.max(0, Math.min(300, Number.parseInt(src.stealDelaySeconds, 10) || 0));
    }

    // 种植顺序随机
    if (src.plantOrderRandom !== undefined && src.plantOrderRandom !== null) {
        cfg.plantOrderRandom = !!src.plantOrderRandom;
    }

    // 种植延迟
    if (src.plantDelaySeconds !== undefined && src.plantDelaySeconds !== null) {
        cfg.plantDelaySeconds = Math.max(0, Math.min(60, Number(src.plantDelaySeconds) || 0));
    }

    // 防封号(低调)模式
    if (src.stealthEnabled !== undefined && src.stealthEnabled !== null) {
        cfg.stealthEnabled = !!src.stealthEnabled;
    }
    if (src.stealthOnlineMinMinutes !== undefined && src.stealthOnlineMinMinutes !== null) {
        cfg.stealthOnlineMinMinutes = Math.max(1, Math.min(180, Number(src.stealthOnlineMinMinutes) || 3));
    }
    if (src.stealthOnlineMaxMinutes !== undefined && src.stealthOnlineMaxMinutes !== null) {
        cfg.stealthOnlineMaxMinutes = Math.max(1, Math.min(180, Number(src.stealthOnlineMaxMinutes) || 8));
    }
    if (src.stealthOfflineMinMinutes !== undefined && src.stealthOfflineMinMinutes !== null) {
        cfg.stealthOfflineMinMinutes = Math.max(1, Math.min(1440, Number(src.stealthOfflineMinMinutes) || 20));
    }
    if (src.stealthOfflineMaxMinutes !== undefined && src.stealthOfflineMaxMinutes !== null) {
        cfg.stealthOfflineMaxMinutes = Math.max(1, Math.min(1440, Number(src.stealthOfflineMaxMinutes) || 60));
    }
    if (src.stealthWakeForRipe !== undefined && src.stealthWakeForRipe !== null) {
        cfg.stealthWakeForRipe = !!src.stealthWakeForRipe;
    }
    if (src.robTreasureIntervalMinutes !== undefined && src.robTreasureIntervalMinutes !== null) {
        cfg.robTreasureIntervalMinutes = Math.max(1, Math.min(1440, Number(src.robTreasureIntervalMinutes) || 10));
    }
    if (src.robMaxPerRun !== undefined && src.robMaxPerRun !== null) {
        cfg.robMaxPerRun = Math.max(1, Math.min(20, Number(src.robMaxPerRun) || 1));
    }
    if (src.robDailyLimit !== undefined && src.robDailyLimit !== null) {
        cfg.robDailyLimit = Math.max(0, Math.min(200, Number(src.robDailyLimit) || 0));
    }
    if (src.buyBookEnabled !== undefined && src.buyBookEnabled !== null) {
        cfg.buyBookEnabled = !!src.buyBookEnabled;
    }
    if (src.buyBookCount !== undefined && src.buyBookCount !== null) {
        cfg.buyBookCount = Math.max(0, Math.min(20, Number(src.buyBookCount) || 0));
    }
    if (src.limitedPackEnabled !== undefined && src.limitedPackEnabled !== null) {
        cfg.limitedPackEnabled = !!src.limitedPackEnabled;
    }
    if (src.collectionEnabled !== undefined && src.collectionEnabled !== null) {
        cfg.collectionEnabled = !!src.collectionEnabled;
    }
    if (src.autumnWishEnabled !== undefined && src.autumnWishEnabled !== null) {
        cfg.autumnWishEnabled = !!src.autumnWishEnabled;
    }
    if (src.fireworkEnabled !== undefined && src.fireworkEnabled !== null) {
        cfg.fireworkEnabled = !!src.fireworkEnabled;
    }
    if (src.fireworkMode !== undefined && src.fireworkMode !== null) {
        cfg.fireworkMode = src.fireworkMode === 'friend' ? 'friend' : 'self';
    }
    if (src.fireworkCount !== undefined && src.fireworkCount !== null) {
        cfg.fireworkCount = Math.max(0, Math.min(20, Number(src.fireworkCount) || 0));
    }
    if (src.happyShareEnabled !== undefined && src.happyShareEnabled !== null) {
        cfg.happyShareEnabled = !!src.happyShareEnabled;
    }
    if (src.mugeEnabled !== undefined && src.mugeEnabled !== null) cfg.mugeEnabled = !!src.mugeEnabled;
    if (src.milkTeaEnabled !== undefined && src.milkTeaEnabled !== null) cfg.milkTeaEnabled = !!src.milkTeaEnabled;
    if (src.milkTeaCashier !== undefined && src.milkTeaCashier !== null) cfg.milkTeaCashier = !!src.milkTeaCashier;
    if (src.milkTeaCraft !== undefined && src.milkTeaCraft !== null) cfg.milkTeaCraft = !!src.milkTeaCraft;
    if (src.milkTeaSpeaker !== undefined && src.milkTeaSpeaker !== null) cfg.milkTeaSpeaker = !!src.milkTeaSpeaker;
    if (typeof src.milkTeaStoreName === 'string') cfg.milkTeaStoreName = src.milkTeaStoreName.slice(0, 20);
    if (Array.isArray(src.milkTeaHireGids)) {
        cfg.milkTeaHireGids = src.milkTeaHireGids.map((g) => String(g).trim()).filter(Boolean).slice(0, 50);
    }
    if (src.milkTeaAutoHire !== undefined && src.milkTeaAutoHire !== null) cfg.milkTeaAutoHire = !!src.milkTeaAutoHire;
    if (src.milkTeaHireDuration !== undefined && src.milkTeaHireDuration !== null) {
        cfg.milkTeaHireDuration = normalizeMilkTeaHireDuration(src.milkTeaHireDuration);
    }
    cfg.milkTeaAutoTask = false;
    if (src.milkTeaAutoInteract !== undefined && src.milkTeaAutoInteract !== null) cfg.milkTeaAutoInteract = !!src.milkTeaAutoInteract;
    if (src.milkTeaAutoWage !== undefined && src.milkTeaAutoWage !== null) cfg.milkTeaAutoWage = !!src.milkTeaAutoWage;
    if (src.milkTeaAutoBuySeed !== undefined && src.milkTeaAutoBuySeed !== null) cfg.milkTeaAutoBuySeed = !!src.milkTeaAutoBuySeed;
    if (src.milkTeaAutoUpgrade !== undefined && src.milkTeaAutoUpgrade !== null) cfg.milkTeaAutoUpgrade = !!src.milkTeaAutoUpgrade;
    if (src.milkTeaSeedBuyCount !== undefined && src.milkTeaSeedBuyCount !== null) cfg.milkTeaSeedBuyCount = Math.max(1, Math.min(9999, Number(src.milkTeaSeedBuyCount) || 1));
    if (src.milkTeaInteractType !== undefined && src.milkTeaInteractType !== null) cfg.milkTeaInteractType = normalizeMilkTeaInteractType(src.milkTeaInteractType);
    if (typeof src.milkTeaEmployerGid === 'string') cfg.milkTeaEmployerGid = src.milkTeaEmployerGid.trim().slice(0, 32);
    if (src.sellGoldenFruit !== undefined && src.sellGoldenFruit !== null) {
        cfg.sellGoldenFruit = !!src.sellGoldenFruit;
    }
    if (src.adGiftEnabled !== undefined && src.adGiftEnabled !== null) {
        cfg.adGiftEnabled = !!src.adGiftEnabled;
    }
    // 以薯换福
    if (src.mapleEnabled !== undefined && src.mapleEnabled !== null) cfg.mapleEnabled = !!src.mapleEnabled;
    if (src.mapleSell !== undefined && src.mapleSell !== null) cfg.mapleSell = !!src.mapleSell;
    if (src.mapleSellMinTier !== undefined && src.mapleSellMinTier !== null) {
        // 档位门槛: 0/1=不限(1=普通不卖没意义, 归一成 0), 2=高价, 3=超高价
        const t = Number(src.mapleSellMinTier) || 0;
        cfg.mapleSellMinTier = t === 3 ? 3 : t === 2 ? 2 : 0;
    }
    if (src.mapleSellTargetGid !== undefined && src.mapleSellTargetGid !== null) {
        // 0=自动比价; >0=固定卖到该 gid 的摊位(其他号都卖给账号6)
        cfg.mapleSellTargetGid = Math.max(0, Number(src.mapleSellTargetGid) || 0);
    }
    if (src.mapleAutoExchange !== undefined && src.mapleAutoExchange !== null) cfg.mapleAutoExchange = !!src.mapleAutoExchange;
    if (Array.isArray(src.mapleExchangeRules)) {
        cfg.mapleExchangeRules = src.mapleExchangeRules
            .map((r) => ({ slot: Number(r && r.slot) || 0, count: Math.max(1, Math.min(999, Number(r && r.count) || 1)) }))
            .filter((r) => r.slot > 0)
            .slice(0, 20);
    }

    // 有机化肥购买数量
    if (src.fertilizerBuyOrganicCount !== undefined && src.fertilizerBuyOrganicCount !== null) {
        cfg.fertilizerBuyOrganicCount = Math.max(0, Math.min(10000, Number(src.fertilizerBuyOrganicCount) || 0));
    }

    // 有机化肥自动购买触发阈值
    if (src.fertilizerBuyOrganicThresholdHours !== undefined && src.fertilizerBuyOrganicThresholdHours !== null) {
        cfg.fertilizerBuyOrganicThresholdHours = Math.max(0, Math.min(990, Number(src.fertilizerBuyOrganicThresholdHours) || 0));
    }

    // 无机化肥购买数量
    if (src.fertilizerBuyNormalCount !== undefined && src.fertilizerBuyNormalCount !== null) {
        cfg.fertilizerBuyNormalCount = Math.max(0, Math.min(10000, Number(src.fertilizerBuyNormalCount) || 0));
    }

    // 无机化肥自动购买触发阈值
    if (src.fertilizerBuyNormalThresholdHours !== undefined && src.fertilizerBuyNormalThresholdHours !== null) {
        cfg.fertilizerBuyNormalThresholdHours = Math.max(0, Math.min(990, Number(src.fertilizerBuyNormalThresholdHours) || 0));
    }

    // 化肥自动购买检测间隔
    if (src.fertilizerBuyCheckIntervalMinutes !== undefined && src.fertilizerBuyCheckIntervalMinutes !== null) {
        cfg.fertilizerBuyCheckIntervalMinutes = Math.max(1, Math.min(1440, Number(src.fertilizerBuyCheckIntervalMinutes) || 30));
    }

    // 背包种子优先顺序
    if (src.bagSeedPriority !== undefined && src.bagSeedPriority !== null) {
        cfg.bagSeedPriority = normalizeBagSeedPriority(src.bagSeedPriority);
    }

    // 背包种子回退策略
    if (src.bagSeedFallbackStrategy !== undefined && src.bagSeedFallbackStrategy !== null) {
        cfg.bagSeedFallbackStrategy = normalizeBagSeedFallbackStrategy(src.bagSeedFallbackStrategy);
    }

    return cfg;
}

function getAccountConfigSnapshot(accountId) {
    const id = resolveAccountId(accountId);
    if (!id) return cloneAccountConfig(accountFallbackConfig);
    return normalizeAccountConfig(globalConfig.accountConfigs[id], accountFallbackConfig);
}

function setAccountConfigSnapshot(accountId, nextConfig, persist = true) {
    const id = resolveAccountId(accountId);
    if (!id) {
        accountFallbackConfig = normalizeAccountConfig(nextConfig, accountFallbackConfig);
        globalConfig.defaultAccountConfig = cloneAccountConfig(accountFallbackConfig);
        if (persist) saveGlobalConfig();
        return cloneAccountConfig(accountFallbackConfig);
    }
    globalConfig.accountConfigs[id] = normalizeAccountConfig(nextConfig, accountFallbackConfig);
    if (persist) saveGlobalConfig();
    return cloneAccountConfig(globalConfig.accountConfigs[id]);
}

function removeAccountConfig(accountId) {
    const id = resolveAccountId(accountId);
    if (!id) return;
    if (globalConfig.accountConfigs[id]) {
        delete globalConfig.accountConfigs[id];
        saveGlobalConfig();
    }
}

function ensureAccountConfig(accountId, options = {}) {
    const id = resolveAccountId(accountId);
    if (!id) return null;
    if (globalConfig.accountConfigs[id]) {
        return cloneAccountConfig(globalConfig.accountConfigs[id]);
    }
    globalConfig.accountConfigs[id] = cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG);
    if (options.persist !== false) saveGlobalConfig();
    return cloneAccountConfig(globalConfig.accountConfigs[id]);
}

// 加载全局配置
function loadGlobalConfig() {
    ensureDataDir();
    try {
        const data = readJsonFile(STORE_FILE, () => ({}));
        if (data && typeof data === 'object') {
            // 先设置 accountFallbackConfig 为默认值，确保后续规范化使用正确的 fallback
            accountFallbackConfig = cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG);
            globalConfig.defaultAccountConfig = cloneAccountConfig(accountFallbackConfig);

            // 加载账号配置，使用 DEFAULT_ACCOUNT_CONFIG 作为 fallback
            const cfgMap = (data.accountConfigs && typeof data.accountConfigs === 'object')
                ? data.accountConfigs
                : {};
            globalConfig.accountConfigs = {};
            for (const [id, cfg] of Object.entries(cfgMap)) {
                const sid = String(id || '').trim();
                if (!sid) continue;
                globalConfig.accountConfigs[sid] = normalizeAccountConfig(cfg, DEFAULT_ACCOUNT_CONFIG);
            }
            // 统一规范化，确保内存中不残留旧字段（如 automation.friend）
            for (const [id, cfg] of Object.entries(globalConfig.accountConfigs)) {
                globalConfig.accountConfigs[id] = normalizeAccountConfig(cfg, DEFAULT_ACCOUNT_CONFIG);
            }
            globalConfig.ui = { ...globalConfig.ui, ...(data.ui || {}) };
            const theme = String(globalConfig.ui.theme || '').toLowerCase();
            globalConfig.ui.theme = theme === 'light' ? 'light' : 'dark';
            globalConfig.offlineReminder = normalizeOfflineReminder(data.offlineReminder);

            // 加载用户隔离的下线提醒配置
            if (data.userOfflineReminders && typeof data.userOfflineReminders === 'object') {
                globalConfig.userOfflineReminders = {};
                for (const [username, cfg] of Object.entries(data.userOfflineReminders)) {
                    if (username && cfg) {
                        globalConfig.userOfflineReminders[username] = normalizeOfflineReminder(cfg);
                    }
                }
            }
            // 兼容旧版本：将全局 offlineReminder 迁移到 admin 用户（如果存在）
            if (data.offlineReminder && typeof data.offlineReminder === 'object') {
                const legacyCfg = normalizeOfflineReminder(data.offlineReminder);
                // 只有当 admin 用户没有配置时才迁移
                if (!globalConfig.userOfflineReminders.admin) {
                    globalConfig.userOfflineReminders.admin = legacyCfg;
                }
            }

            if (typeof data.adminPasswordHash === 'string') {
                globalConfig.adminPasswordHash = data.adminPasswordHash;
            }

            // 加载公告配置
            if (data.announcement && typeof data.announcement === 'object') {
                globalConfig.announcement = {
                    content: String(data.announcement.content || '').trim(),
                    showOnce: data.announcement.showOnce !== false,
                    updatedAt: Number(data.announcement.updatedAt) || 0,
                };
            }
            // 加载公告已读记录
            if (data.announcementReadRecords && typeof data.announcementReadRecords === 'object') {
                globalConfig.announcementReadRecords = { ...data.announcementReadRecords };
            }

            // 加载系统运行配置
            if (data.systemConfig && typeof data.systemConfig === 'object') {
                globalConfig.systemConfig = {
                    serverUrl: String(data.systemConfig.serverUrl || '').trim(),
                    clientVersion: String(data.systemConfig.clientVersion || '').trim(),
                    platform: String(data.systemConfig.platform || 'qq').trim(),
                    os: String(data.systemConfig.os || 'iOS').trim(),
                    activityHeFeng: data.systemConfig.activityHeFeng !== false,
                    activityQingNiang: data.systemConfig.activityQingNiang !== false,
                    activityQianXing: data.systemConfig.activityQianXing !== false,
                    activityYuLuoChengShi: data.systemConfig.activityYuLuoChengShi !== false,
                    activityGongYiXiaoHongHua: data.systemConfig.activityGongYiXiaoHongHua !== false,
                    activityMengChong: data.systemConfig.activityMengChong !== false,
                    // ⚠ 曾漏掉这个字段: 保存时写了, 但加载白名单里没有 → 重启后被丢弃
                    //   → getActivityStatus 读 undefined → !== false → 变回 true
                    //   (用户反馈"关掉奶茶活动, 重启又出现了"就是这么来的)
                    activityMilkTea: data.systemConfig.activityMilkTea !== false,
                    activityMaple: data.systemConfig.activityMaple !== false,
                    activityMuge: data.systemConfig.activityMuge !== false,
                };
            }

        }
    } catch (e) {
        console.error('加载配置失败:', e.message);
    }
}

function sanitizeGlobalConfigBeforeSave() {
    // default 配置统一白名单净化
    accountFallbackConfig = normalizeAccountConfig(globalConfig.defaultAccountConfig, DEFAULT_ACCOUNT_CONFIG);
    globalConfig.defaultAccountConfig = cloneAccountConfig(accountFallbackConfig);

    // 每个账号配置也统一净化（使用 DEFAULT_ACCOUNT_CONFIG 作为 fallback，确保新账号使用正确的默认值）
    const map = (globalConfig.accountConfigs && typeof globalConfig.accountConfigs === 'object')
        ? globalConfig.accountConfigs
        : {};
    const nextMap = {};
    for (const [id, cfg] of Object.entries(map)) {
        const sid = String(id || '').trim();
        if (!sid) continue;
        nextMap[sid] = normalizeAccountConfig(cfg, DEFAULT_ACCOUNT_CONFIG);
    }
    globalConfig.accountConfigs = nextMap;

    // 净化用户隔离的下线提醒配置
    const userReminders = (globalConfig.userOfflineReminders && typeof globalConfig.userOfflineReminders === 'object')
        ? globalConfig.userOfflineReminders
        : {};
    const nextReminders = {};
    for (const [username, cfg] of Object.entries(userReminders)) {
        const u = String(username || '').trim();
        if (!u) continue;
        nextReminders[u] = normalizeOfflineReminder(cfg);
    }
    globalConfig.userOfflineReminders = nextReminders;
}

// 保存全局配置
function saveGlobalConfig() {
    ensureDataDir();
    try {
        const oldJson = readTextFile(STORE_FILE, '');

        sanitizeGlobalConfigBeforeSave();
        const newJson = JSON.stringify(globalConfig, null, 2);

        if (oldJson !== newJson) {
            console.warn('[系统] 正在保存配置到:', STORE_FILE);
            writeJsonFileAtomic(STORE_FILE, globalConfig);
        }
    } catch (e) {
        console.error('保存配置失败:', e.message);
    }
}

function getAdminPasswordHash() {
    return String(globalConfig.adminPasswordHash || '');
}

function setAdminPasswordHash(hash) {
    globalConfig.adminPasswordHash = String(hash || '');
    saveGlobalConfig();
    return globalConfig.adminPasswordHash;
}

// 初始化加载
loadGlobalConfig();

function getAutomation(accountId) {
    // return { ...getAccountConfigSnapshot(accountId).automation };
    const automation = { ...getAccountConfigSnapshot(accountId).automation };
    automation.fertilizer_land_types = normalizeFertilizerLandTypes(automation.fertilizer_land_types);
    return automation;
}

function getConfigSnapshot(accountId) {
    const cfg = getAccountConfigSnapshot(accountId);
    return {
        automation: { ...cfg.automation },
        plantingStrategy: cfg.plantingStrategy,
        preferredSeedId: cfg.preferredSeedId,
        illustratedPlanMode: cfg.illustratedPlanMode,
        ranchIllustratedPlanMode: cfg.ranchIllustratedPlanMode,
        // 牧场幼崽策略(独立于农场)
        ranchCubStrategy: cfg.ranchCubStrategy,
        ranchCubPriority: [...(cfg.ranchCubPriority || [])],
        ranchCubExclude: [...(cfg.ranchCubExclude || [])],
        ranchCubFallbackStrategy: cfg.ranchCubFallbackStrategy,
        intervals: { ...cfg.intervals },
        friendQuietHours: { ...cfg.friendQuietHours },
        knownFriendGids: [...(cfg.knownFriendGids || [])],
        knownFriendGidSyncCooldownSec: cfg.knownFriendGidSyncCooldownSec,
        friendsListCacheTtlSec: cfg.friendsListCacheTtlSec,
        friendBlacklist: [...(cfg.friendBlacklist || [])],
        plantBlacklist: [...(cfg.plantBlacklist || [])],
        plantSeedExclude: [...(cfg.plantSeedExclude || [])],
        stealthEnabled: !!cfg.stealthEnabled,
        stealthOnlineMinMinutes: Math.max(1, Math.min(180, Number(cfg.stealthOnlineMinMinutes) || 3)),
        stealthOnlineMaxMinutes: Math.max(1, Math.min(180, Number(cfg.stealthOnlineMaxMinutes) || 8)),
        stealthOfflineMinMinutes: Math.max(1, Math.min(1440, Number(cfg.stealthOfflineMinMinutes) || 20)),
        stealthOfflineMaxMinutes: Math.max(1, Math.min(1440, Number(cfg.stealthOfflineMaxMinutes) || 60)),
        stealthWakeForRipe: cfg.stealthWakeForRipe === undefined ? true : !!cfg.stealthWakeForRipe,
        robTreasureIntervalMinutes: Math.max(1, Math.min(1440, Number(cfg.robTreasureIntervalMinutes) || 10)),
        robMaxPerRun: Math.max(1, Math.min(20, Number(cfg.robMaxPerRun) || 1)),
        robDailyLimit: Math.max(0, Math.min(200, Number(cfg.robDailyLimit) || 0)),
        buyBookEnabled: cfg.buyBookEnabled === undefined ? true : !!cfg.buyBookEnabled,
        buyBookCount: Math.max(0, Math.min(20, Number(cfg.buyBookCount) || 0)),
        limitedPackEnabled: cfg.limitedPackEnabled === undefined ? true : !!cfg.limitedPackEnabled,
        collectionEnabled: cfg.collectionEnabled === undefined ? true : !!cfg.collectionEnabled,
        autumnWishEnabled: cfg.autumnWishEnabled === undefined ? true : !!cfg.autumnWishEnabled,
        fireworkEnabled: !!cfg.fireworkEnabled,
        fireworkMode: cfg.fireworkMode === 'friend' ? 'friend' : 'self',
        fireworkCount: Math.max(0, Math.min(20, Number(cfg.fireworkCount) || 0)),
        happyShareEnabled: cfg.happyShareEnabled === undefined ? true : !!cfg.happyShareEnabled,
        mugeEnabled: cfg.mugeEnabled === undefined ? true : !!cfg.mugeEnabled,
        milkTeaEnabled: cfg.milkTeaEnabled === undefined ? true : !!cfg.milkTeaEnabled,
        milkTeaCashier: cfg.milkTeaCashier === undefined ? true : !!cfg.milkTeaCashier,
        milkTeaCraft: cfg.milkTeaCraft === undefined ? true : !!cfg.milkTeaCraft,
        milkTeaSpeaker: !!cfg.milkTeaSpeaker,
        milkTeaStoreName: cfg.milkTeaStoreName || '奶茶小铺',
        milkTeaHireGids: [...(cfg.milkTeaHireGids || [])],
        milkTeaAutoHire: !!cfg.milkTeaAutoHire,
        milkTeaHireDuration: normalizeMilkTeaHireDuration(cfg.milkTeaHireDuration),
        milkTeaAutoTask: false,
        milkTeaAutoInteract: !!cfg.milkTeaAutoInteract,
        milkTeaAutoWage: cfg.milkTeaAutoWage !== false,
        milkTeaAutoBuySeed: !!cfg.milkTeaAutoBuySeed,
        milkTeaAutoUpgrade: cfg.milkTeaAutoUpgrade !== false,
        milkTeaSeedBuyCount: Math.max(1, Math.min(9999, Number(cfg.milkTeaSeedBuyCount) || 1)),
        milkTeaInteractType: normalizeMilkTeaInteractType(cfg.milkTeaInteractType),
        milkTeaEmployerGid: cfg.milkTeaEmployerGid || '',
        sellGoldenFruit: !!cfg.sellGoldenFruit,
        adGiftEnabled: cfg.adGiftEnabled === undefined ? true : !!cfg.adGiftEnabled,
        giftCodeEnabled: cfg.giftCodeEnabled === undefined ? true : !!cfg.giftCodeEnabled,
        giftCodes: [...(cfg.giftCodes || [])],
        refreshShopEnabled: cfg.refreshShopEnabled === undefined ? true : !!cfg.refreshShopEnabled,
        refreshShopBuyWithDiamond: !!cfg.refreshShopBuyWithDiamond,
        refreshShopAdRefresh: cfg.refreshShopAdRefresh === undefined ? true : !!cfg.refreshShopAdRefresh,
        refreshShopMaxGoldPerSlot: Math.max(0, Math.min(100000000, Number(cfg.refreshShopMaxGoldPerSlot) || 0)),
        refreshShopMaxRounds: Math.max(1, Math.min(3, Number(cfg.refreshShopMaxRounds) || 2)),
        mapleEnabled: cfg.mapleEnabled === undefined ? true : !!cfg.mapleEnabled,
        mapleSell: cfg.mapleSell === undefined ? true : !!cfg.mapleSell,
        mapleSellTargetGid: Math.max(0, Number(cfg.mapleSellTargetGid) || 0),
        mapleSellMinTier: Number(cfg.mapleSellMinTier) || 0,
        mapleAutoExchange: !!cfg.mapleAutoExchange,
        mapleExchangeRules: [...(cfg.mapleExchangeRules || [])],
        stealDelaySeconds: Math.max(0, Math.min(300, Number(cfg.stealDelaySeconds) || 0)),
        plantOrderRandom: !!cfg.plantOrderRandom,
        plantDelaySeconds: Math.max(0, Math.min(60, Number(cfg.plantDelaySeconds) || 0)),
        fertilizerBuyOrganicCount: Math.max(0, Math.min(10000, Number(cfg.fertilizerBuyOrganicCount) || 0)),
        fertilizerBuyOrganicThresholdHours: Math.max(0, Math.min(990, Number(cfg.fertilizerBuyOrganicThresholdHours) || 0)),
        fertilizerBuyNormalCount: Math.max(0, Math.min(10000, Number(cfg.fertilizerBuyNormalCount) || 0)),
        fertilizerBuyNormalThresholdHours: Math.max(0, Math.min(990, Number(cfg.fertilizerBuyNormalThresholdHours) || 0)),
        fertilizerBuyCheckIntervalMinutes: Math.max(1, Math.min(1440, Number(cfg.fertilizerBuyCheckIntervalMinutes) || 30)),
        ui: { ...globalConfig.ui },
    };
}


// ============ 账号配置字段归一化表 ============
// applyConfigSnapshot 用它逐字段更新配置。每个归一化器签名为 (input, fallback) =>
// 合法值; 遇到非法输入返回安全默认(绝不抛错), 避免脏配置把整个保存流程打挂。
//
// ⚠ 新增设置项时: 在这里加一行即可(applyConfigSnapshot 会自动覆盖到),
//   不要再回去改那个函数 —— 这正是当初 50 多个同构分支的成因。
const clampInt = (min, max, fallback) => (input, current) => {
    const value = Number(input);
    const base = Number.isFinite(value) ? value : (Number.isFinite(current) ? current : fallback);
    return Math.max(min, Math.min(max, base));
};
// `Number(x) || fallback` 语义: 0 会被当成"没填"而落到 fallback。
// 有些字段原本就是这么写的(如检测间隔 0 → 30 分钟), 必须原样保留, 否则 0 的含义会变。
const clampIntOrFallback = (min, max, fallback) => (input) => {
    const value = Number(input) || fallback;
    return Math.max(min, Math.min(max, value));
};
const asBool = (input) => !!input;

const ACCOUNT_CONFIG_NORMALIZERS = {
    // 种子与种植
    preferredSeedId: clampInt(0, Number.MAX_SAFE_INTEGER, 0),
    // 图鉴激活计划: 非法值保持原值, 不悄悄改成 off
    illustratedPlanMode: (v, cur) => {
        const next = String(v || '').trim().toLowerCase();
        return ALLOWED_ILLUSTRATED_PLAN_MODES.includes(next) ? next : (cur || DEFAULT_ILLUSTRATED_PLAN_MODE);
    },
    // 牧场图鉴激活计划(2026-12-08): off/normal/huge/both, 非法值保持原值
    ranchIllustratedPlanMode: (v, cur) => {
        const next = String(v || '').trim().toLowerCase();
        return ALLOWED_RANCH_ILLUSTRATED_PLAN_MODES.includes(next) ? next : (cur || DEFAULT_RANCH_ILLUSTRATED_PLAN_MODE);
    },

    // ⭐ 牧场幼崽策略(与农场独立)。
    //   ⚠ 2026-11-19 线上 bug: 这三个字段原先只在"读取/归一化"路径处理,
    //     **没有登记到 applyConfigSnapshot 的规格表**, 于是保存请求里带了也被
    //     整段忽略 → 设置页选"最高等级动物"保存成功但值仍是 max_profit。
    //   规格表是保存时的唯一入口, 新增设置项必须两边都加。
    ranchCubStrategy: (v, cur) => {
        const next = normalizeRanchCubStrategy(v);
        return next === DEFAULT_RANCH_CUB_STRATEGY && v !== DEFAULT_RANCH_CUB_STRATEGY && v != null
            ? (cur || next)   // 非法值保持原值, 不悄悄改成默认
            : next;
    },
    ranchCubFallbackStrategy: (v, cur) => (ALLOWED_RANCH_CUB_FALLBACK_STRATEGIES.includes(String(v))
        ? String(v)
        : (cur || 'max_level')),
    ranchCubPriority: (v) => (Array.isArray(v) ? v : [])
        .map(Number).filter(n => Number.isFinite(n) && n > 0),
    ranchCubExclude: (v) => (Array.isArray(v) ? v : [])
        .map(Number).filter(n => Number.isFinite(n) && n > 0),
    stealDelaySeconds: clampInt(0, 300, 0),
    plantDelaySeconds: clampInt(0, 60, 0),
    plantOrderRandom: asBool,

    // 好友
    knownFriendGidSyncCooldownSec: normalizeKnownFriendGidSyncCooldownSec,
    friendsListCacheTtlSec: normalizeFriendsListCacheTtlSec,

    // 防封号(低调)模式
    stealthEnabled: asBool,
    stealthOnlineMinMinutes: clampInt(1, 180, 3),
    stealthOnlineMaxMinutes: clampInt(1, 180, 8),
    stealthOfflineMinMinutes: clampInt(1, 1440, 20),
    stealthOfflineMaxMinutes: clampInt(1, 1440, 60),
    stealthWakeForRipe: asBool,

    // 夺宝
    robTreasureIntervalMinutes: clampInt(1, 1440, 10),
    robMaxPerRun: clampInt(1, 20, 1),
    robDailyLimit: clampInt(0, 200, 0),
    buyBookEnabled: asBool,
    buyBookCount: clampInt(0, 20, 0),

    // 各活动开关
    limitedPackEnabled: asBool,
    collectionEnabled: asBool,
    autumnWishEnabled: asBool,
    fireworkEnabled: asBool,
    fireworkMode: (input) => (input === 'friend' ? 'friend' : 'self'),
    fireworkCount: clampInt(0, 20, 0),
    happyShareEnabled: asBool,
    mugeEnabled: asBool,
    adGiftEnabled: asBool,
    sellGoldenFruit: asBool,
    // 口令码(用户自加列表; 内置码不落配置)
    giftCodeEnabled: asBool,
    giftCodes: (input) => normalizeGiftCodes(input),
    // 稀有商店(2026-12-04)
    refreshShopEnabled: asBool,
    refreshShopBuyWithDiamond: asBool,
    refreshShopAdRefresh: asBool,
    refreshShopMaxGoldPerSlot: (input) => Math.max(0, Math.min(100000000, Number(input) || 0)),
    refreshShopMaxRounds: (input) => Math.max(1, Math.min(3, Number(input) || 2)),

    // 奶茶热销中
    milkTeaEnabled: asBool,
    milkTeaCashier: asBool,
    milkTeaCraft: asBool,
    milkTeaSpeaker: asBool,
    milkTeaAutoHire: asBool,
    // ⚠ 这两个归一化器原本是单参调用(回落默认值), 不能把当前值当 fallback
    milkTeaHireDuration: (input) => normalizeMilkTeaHireDuration(input),
    milkTeaAutoInteract: asBool,
    milkTeaAutoWage: asBool,
    milkTeaAutoBuySeed: asBool,
    milkTeaAutoUpgrade: asBool,
    milkTeaSeedBuyCount: clampInt(1, 9999, 1),
    milkTeaInteractType: (input) => normalizeMilkTeaInteractType(input),

    // 化肥自动购买
    fertilizerBuyOrganicCount: clampInt(0, 10000, 0),
    fertilizerBuyOrganicThresholdHours: clampInt(0, 990, 0),
    fertilizerBuyNormalCount: clampInt(0, 10000, 0),
    fertilizerBuyNormalThresholdHours: clampInt(0, 990, 0),
    fertilizerBuyCheckIntervalMinutes: clampIntOrFallback(1, 1440, 30),
};

function applyConfigSnapshot(snapshot, options = {}) {
    const cfg = snapshot || {};
    const persist = options.persist !== false;
    const accountId = options.accountId;

    const current = getAccountConfigSnapshot(accountId);
    const next = normalizeAccountConfig(current, accountFallbackConfig);

    // ---- 1. automation 子对象: 非布尔字段单独处理 ----
    if (cfg.automation && typeof cfg.automation === 'object') {
        for (const [k, v] of Object.entries(cfg.automation)) {
            if (next.automation[k] === undefined) continue;
            if (k === 'fertilizer') {
                const allowed = ['both', 'normal', 'organic', 'smart', 'none'];
                next.automation[k] = allowed.includes(v) ? v : next.automation[k];
            } else if (k === 'fertilizer_land_types') {
                next.automation[k] = normalizeFertilizerLandTypes(v, next.automation[k]);
            } else if (k === 'fertilizer_smart_seconds') {
                next.automation[k] = Math.max(30, Math.min(3600, Number(v) || 300));
            } else if (k === 'ranch_can') {
                // ⭐ 字符串策略单独分支(同 normalizeAccountConfig, 防止被 !!v 毁掉)
                const allowed = ['both', 'normal', 'organic', 'smart', 'none'];
                next.automation[k] = allowed.includes(v) ? v : next.automation[k];
            } else if (k === 'ranch_can_smart_seconds') {
                next.automation[k] = Math.max(30, Math.min(3600, Number(v) || 300));
            } else if (k === 'ranch_can_buy_normal_count' || k === 'ranch_can_buy_organic_count') {
                next.automation[k] = Math.max(1, Math.min(99, Number(v) || 10));
            } else if (k === 'ranch_can_buy_normal_threshold_hours' || k === 'ranch_can_buy_organic_threshold_hours') {
                next.automation[k] = Math.max(0, Math.min(990, Number(v) || 10));
            } else if (k === 'ranch_can_buy_check_interval_minutes') {
                next.automation[k] = Math.max(1, Math.min(1440, Number(v) || 10));
            } else {
                next.automation[k] = !!v;
            }
        }
    }

    // ---- 2. 顶层数值/布尔字段: 表驱动 ----
    //
    // 这里原本是 50 多个结构完全相同的 `if (cfg.x != null) next.x = 归一化(cfg.x)`,
    // 每个分支只有"字段名 + 归一化方式"不同。改成规格表后新增设置项只需加一行,
    // 也顺手消除了"某个字段忘了判 null"这类不一致。
    // 规格表里没有的字段一律忽略(不会被意外写入)。
    for (const [key, normalize] of Object.entries(ACCOUNT_CONFIG_NORMALIZERS)) {
        if (cfg[key] === undefined || cfg[key] === null) continue;
        next[key] = normalize(cfg[key], next[key]);
    }

    // ---- 3. 不适配"值 → 值"的字段, 保持显式写法 ----

    if (cfg.plantingStrategy && ALLOWED_PLANTING_STRATEGIES.includes(cfg.plantingStrategy)) {
        next.plantingStrategy = cfg.plantingStrategy;
    }

    // 背包种子优先顺序 / 回退策略: 由专门函数校验
    if (cfg.bagSeedPriority !== undefined && cfg.bagSeedPriority !== null) {
        next.bagSeedPriority = normalizeBagSeedPriority(cfg.bagSeedPriority);
    }
    if (cfg.bagSeedFallbackStrategy !== undefined && cfg.bagSeedFallbackStrategy !== null) {
        next.bagSeedFallbackStrategy = normalizeBagSeedFallbackStrategy(cfg.bagSeedFallbackStrategy);
    }

    // 自由文本: 空串也要能保存, 所以不共用数值归一化
    if (typeof cfg.milkTeaStoreName === 'string') next.milkTeaStoreName = cfg.milkTeaStoreName.slice(0, 20);
    if (typeof cfg.milkTeaEmployerGid === 'string') next.milkTeaEmployerGid = cfg.milkTeaEmployerGid.trim().slice(0, 32);

    // 以薯换福 —— ⚠ 2026-11-29 修复: normalizeAccountConfig 里虽有同名字段处理,
    //   但它只清洗"存量配置"; applyConfigSnapshot(保存入口)此前不认这 5 个字段,
    //   保存请求带了也被静默丢弃(check-settings-fields.js exit=1, 与 ranchCubStrategy 同坑)。
    if (cfg.mapleEnabled !== undefined && cfg.mapleEnabled !== null) next.mapleEnabled = !!cfg.mapleEnabled;
    if (cfg.mapleSell !== undefined && cfg.mapleSell !== null) next.mapleSell = !!cfg.mapleSell;
    if (cfg.mapleSellMinTier !== undefined && cfg.mapleSellMinTier !== null) {
        // 档位门槛: 0/1=不限(1=普通不卖没意义, 归一成 0), 2=高价, 3=超高价
        const t = Number(cfg.mapleSellMinTier) || 0;
        next.mapleSellMinTier = t === 3 ? 3 : t === 2 ? 2 : 0;
    }
    if (cfg.mapleSellTargetGid !== undefined && cfg.mapleSellTargetGid !== null) {
        next.mapleSellTargetGid = Math.max(0, Number(cfg.mapleSellTargetGid) || 0);
    }
    if (cfg.mapleAutoExchange !== undefined && cfg.mapleAutoExchange !== null) next.mapleAutoExchange = !!cfg.mapleAutoExchange;
    if (Array.isArray(cfg.mapleExchangeRules)) {
        next.mapleExchangeRules = cfg.mapleExchangeRules
            .map((r) => ({ slot: Number(r && r.slot) || 0, count: Math.max(1, Math.min(999, Number(r && r.count) || 1)) }))
            .filter((r) => r.slot > 0)
            .slice(0, 20);
    }

    // 数组字段
    if (Array.isArray(cfg.plantBlacklist)) {
        next.plantBlacklist = cfg.plantBlacklist.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (Array.isArray(cfg.plantSeedExclude)) {
        next.plantSeedExclude = cfg.plantSeedExclude.map(Number).filter(n => Number.isFinite(n) && n > 0);
    }
    if (Array.isArray(cfg.milkTeaHireGids)) {
        next.milkTeaHireGids = cfg.milkTeaHireGids.map((g) => String(g).trim()).filter(Boolean).slice(0, 50);
    }

    // 子对象: 逐字段覆盖, 未传的保持原值
    if (cfg.intervals && typeof cfg.intervals === 'object') {
        next.intervals = { ...next.intervals, ...cfg.intervals };
    }
    if (cfg.friendQuietHours && typeof cfg.friendQuietHours === 'object') {
        next.friendQuietHours = { ...next.friendQuietHours, ...cfg.friendQuietHours };
    }

    // 好友 GID 列表: 还要同步落盘缓存
    if (cfg.knownFriendGids !== undefined) {
        next.knownFriendGids = normalizeKnownFriendGids(cfg.knownFriendGids, next.knownFriendGids);
        if (accountId) {
            writeKnownFriendGidsCache(accountId, next.knownFriendGids);
        }
    }

    // 奶茶自动任务已下线, 无论传什么都保持关闭
    next.milkTeaAutoTask = false;


    if (cfg.ui && typeof cfg.ui === 'object') {
        const theme = String(cfg.ui.theme || '').toLowerCase();
        if (theme === 'dark' || theme === 'light') {
            globalConfig.ui.theme = theme;
        }
    }

    setAccountConfigSnapshot(accountId, next, false);
    if (persist) saveGlobalConfig();
    return getConfigSnapshot(accountId);
}

function setAutomation(key, value, accountId) {
    return applyConfigSnapshot({ automation: { [key]: value } }, { accountId });
}

function isAutomationOn(key, accountId) {
    return !!getAccountConfigSnapshot(accountId).automation[key];
}

function getPreferredSeed(accountId) {
    return getAccountConfigSnapshot(accountId).preferredSeedId;
}

function getPlantingStrategy(accountId) {
    return getAccountConfigSnapshot(accountId).plantingStrategy;
}

/** 图鉴激活计划模式: off/normal/golden/both */
function getIllustratedPlanMode(accountId) {
    return normalizeIllustratedPlanMode(getAccountConfigSnapshot(accountId).illustratedPlanMode);
}

/** 牧场图鉴激活计划模式: off/normal/huge/both */
function getRanchIllustratedPlanMode(accountId) {
    return normalizeRanchIllustratedPlanMode(getAccountConfigSnapshot(accountId).ranchIllustratedPlanMode);
}

function getBagSeedPriority(accountId) {
    return [...(getAccountConfigSnapshot(accountId).bagSeedPriority || [])];
}

function getBagSeedFallbackStrategy(accountId) {
    return normalizeBagSeedFallbackStrategy(getAccountConfigSnapshot(accountId).bagSeedFallbackStrategy);
}

// ---- 牧场幼崽策略(独立于农场) ----
function getRanchCubStrategy(accountId) {
    return normalizeRanchCubStrategy(getAccountConfigSnapshot(accountId).ranchCubStrategy);
}
function getRanchCubPriority(accountId) {
    return [...(getAccountConfigSnapshot(accountId).ranchCubPriority || [])];
}
function getRanchCubExclude(accountId) {
    return [...(getAccountConfigSnapshot(accountId).ranchCubExclude || [])];
}
function getRanchCubFallbackStrategy(accountId) {
    const v = String(getAccountConfigSnapshot(accountId).ranchCubFallbackStrategy || '');
    return ALLOWED_RANCH_CUB_FALLBACK_STRATEGIES.includes(v) ? v : 'max_level';
}

function getIntervals(accountId) {
    return { ...getAccountConfigSnapshot(accountId).intervals };
}

function normalizeIntervals(intervals) {
    const src = (intervals && typeof intervals === 'object') ? intervals : {};
    const toSec = (v, d) => Math.max(1, Number.parseInt(v, 10) || d);
    const farm = toSec(src.farm, 2);

    let farmMin = toSec(src.farmMin, farm);
    let farmMax = toSec(src.farmMax, farm);
    if (farmMin > farmMax) [farmMin, farmMax] = [farmMax, farmMin];

    // 帮助和偷菜的独立间隔，默认使用 10 秒
    let helpMin = toSec(src.helpMin, 10);
    let helpMax = toSec(src.helpMax, 10);
    if (helpMin > helpMax) [helpMin, helpMax] = [helpMax, helpMin];

    let stealMin = toSec(src.stealMin, 10);
    let stealMax = toSec(src.stealMax, 10);
    if (stealMin > stealMax) [stealMin, stealMax] = [stealMax, stealMin];

    return {
        ...src,
        farm,
        farmMin,
        farmMax,
        helpMin,
        helpMax,
        stealMin,
        stealMax,
    };
}

function normalizeTimeString(v, fallback) {
    const s = String(v || '').trim();
    const m = s.match(/^(\d{1,2}):(\d{1,2})$/);
    if (!m) return fallback;
    const hh = Math.max(0, Math.min(23, Number.parseInt(m[1], 10)));
    const mm = Math.max(0, Math.min(59, Number.parseInt(m[2], 10)));
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function getFriendQuietHours(accountId) {
    return { ...getAccountConfigSnapshot(accountId).friendQuietHours };
}

function getKnownFriendGids(accountId) {
    const config = getAccountConfigSnapshot(accountId);
    const configGids = config.knownFriendGids || [];
    
    // 如果配置中有 GID，直接返回
    if (configGids.length > 0) {
        return [...configGids];
    }
    
    // 否则尝试从缓存文件读取
    const cachedGids = readKnownFriendGidsCache(accountId);
    if (cachedGids && cachedGids.length > 0) {
        return [...cachedGids];
    }
    
    return [];
}

function setKnownFriendGids(accountId, list) {
    const current = getAccountConfigSnapshot(accountId);
    const next = normalizeAccountConfig(current, accountFallbackConfig);
    const normalizedGids = normalizeKnownFriendGids(list, next.knownFriendGids);
    next.knownFriendGids = normalizedGids;
    setAccountConfigSnapshot(accountId, next);
    
    // 同时写入缓存文件
    writeKnownFriendGidsCache(accountId, normalizedGids);
    
    return [...normalizedGids];
}

function getKnownFriendGidSyncCooldownSec(accountId) {
    return normalizeKnownFriendGidSyncCooldownSec(getAccountConfigSnapshot(accountId).knownFriendGidSyncCooldownSec);
}

function setKnownFriendGidSyncCooldownSec(accountId, sec) {
    const current = getAccountConfigSnapshot(accountId);
    const normalized = normalizeKnownFriendGidSyncCooldownSec(sec, current.knownFriendGidSyncCooldownSec);
    const next = normalizeAccountConfig({
        ...current,
        knownFriendGidSyncCooldownSec: normalized,
    }, accountFallbackConfig);
    setAccountConfigSnapshot(accountId, next, true);
    return next.knownFriendGidSyncCooldownSec;
}

function getFriendsListCacheTtlSec(accountId) {
    return normalizeFriendsListCacheTtlSec(getAccountConfigSnapshot(accountId).friendsListCacheTtlSec);
}

function setFriendsListCacheTtlSec(accountId, sec) {
    const current = getAccountConfigSnapshot(accountId);
    const normalized = normalizeFriendsListCacheTtlSec(sec, current.friendsListCacheTtlSec);
    const next = normalizeAccountConfig({
        ...current,
        friendsListCacheTtlSec: normalized,
    }, accountFallbackConfig);
    setAccountConfigSnapshot(accountId, next, true);
    return next.friendsListCacheTtlSec;
}

function getFriendBlacklist(accountId) {
    return [...(getAccountConfigSnapshot(accountId).friendBlacklist || [])];
}

function setFriendBlacklist(accountId, list) {
    const current = getAccountConfigSnapshot(accountId);
    const next = normalizeAccountConfig(current, accountFallbackConfig);
    next.friendBlacklist = Array.isArray(list) ? list.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, next);
    return [...next.friendBlacklist];
}

function addFriendToBlacklist(accountId, gid) {
    const gidNum = Number(gid);
    if (!gidNum || gidNum <= 0) return false;
    const current = getFriendBlacklist(accountId);
    if (current.includes(gidNum)) return false;
    const newList = [...current, gidNum];
    setFriendBlacklist(accountId, newList);
    return true;
}

// ============ 偷取延迟 ============
function getStealDelaySeconds(accountId) {
    return Math.max(0, Math.min(300, Number(getAccountConfigSnapshot(accountId).stealDelaySeconds) || 0));
}

// ============ 种植顺序随机 ============
function getPlantOrderRandom(accountId) {
    return !!getAccountConfigSnapshot(accountId).plantOrderRandom;
}

// ============ 种植延迟 ============
function getPlantDelaySeconds(accountId) {
    return Math.max(0, Math.min(60, Number(getAccountConfigSnapshot(accountId).plantDelaySeconds) || 0));
}

// ============ 有机化肥购买数量 ============
function getFertilizerBuyOrganicCount(accountId) {
    return Math.max(0, Math.min(10000, Number(getAccountConfigSnapshot(accountId).fertilizerBuyOrganicCount) || 0));
}

// ============ 有机化肥自动购买触发阈值 ============
function getFertilizerBuyOrganicThresholdHours(accountId) {
    return Math.max(0, Math.min(990, Number(getAccountConfigSnapshot(accountId).fertilizerBuyOrganicThresholdHours) || 0));
}

// ============ 无机化肥购买数量 ============
function getFertilizerBuyNormalCount(accountId) {
    return Math.max(0, Math.min(10000, Number(getAccountConfigSnapshot(accountId).fertilizerBuyNormalCount) || 0));
}

// ============ 无机化肥自动购买触发阈值 ============
function getFertilizerBuyNormalThresholdHours(accountId) {
    return Math.max(0, Math.min(990, Number(getAccountConfigSnapshot(accountId).fertilizerBuyNormalThresholdHours) || 0));
}

// ============ 化肥自动购买检测间隔 ============
function getFertilizerBuyCheckIntervalMinutes(accountId) {
    return Math.max(1, Math.min(1440, Number(getAccountConfigSnapshot(accountId).fertilizerBuyCheckIntervalMinutes) || 30));
}

// ============ 蔬菜黑名单 ============
function getPlantBlacklist(accountId) {
    return [...(getAccountConfigSnapshot(accountId).plantBlacklist || [])];
}

function setPlantBlacklist(accountId, list) {
    const current = getAccountConfigSnapshot(accountId);
    const next = normalizeAccountConfig(current, accountFallbackConfig);
    next.plantBlacklist = Array.isArray(list) ? list.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, next);
    return [...next.plantBlacklist];
}



// ============ 种子排外列表 ============
function getPlantSeedExclude(accountId) {
    return [...(getAccountConfigSnapshot(accountId).plantSeedExclude || [])];
}

function setPlantSeedExclude(accountId, list) {
    const current = getAccountConfigSnapshot(accountId);
    const next = normalizeAccountConfig(current, accountFallbackConfig);
    next.plantSeedExclude = Array.isArray(list) ? list.map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
    setAccountConfigSnapshot(accountId, next);
    return [...next.plantSeedExclude];
}

function getUI() {
    return { ...globalConfig.ui };
}

function setUITheme(theme) {
    const t = String(theme || '').toLowerCase();
    const next = (t === 'light') ? 'light' : 'dark';
    return applyConfigSnapshot({ ui: { theme: next } });
}

// ============ 用户隔离的下线提醒配置 ============
function getOfflineReminder(username) {
    // 必须指定用户名，按用户隔离
    if (!username) {
        return normalizeOfflineReminder(globalConfig.offlineReminder);
    }
    const userCfg = globalConfig.userOfflineReminders && globalConfig.userOfflineReminders[username];
    if (userCfg) {
        return normalizeOfflineReminder(userCfg);
    }
    // 用户未设置时返回默认配置（但不保存到全局）
    return normalizeOfflineReminder({});
}

function setOfflineReminder(cfg, username) {
    // 必须指定用户名，按用户隔离
    if (!username) {
        // 兼容旧版本：如果没有指定用户名，保存到全局配置
        const current = normalizeOfflineReminder(globalConfig.offlineReminder);
        globalConfig.offlineReminder = normalizeOfflineReminder({ ...current, ...(cfg || {}) });
        saveGlobalConfig();
        return getOfflineReminder();
    }
    if (!globalConfig.userOfflineReminders) {
        globalConfig.userOfflineReminders = {};
    }
    const current = normalizeOfflineReminder(globalConfig.userOfflineReminders[username] || {});
    globalConfig.userOfflineReminders[username] = normalizeOfflineReminder({ ...current, ...(cfg || {}) });
    saveGlobalConfig();
    return getOfflineReminder(username);
}

function deleteUserOfflineReminder(username) {
    if (globalConfig.userOfflineReminders && globalConfig.userOfflineReminders[username]) {
        delete globalConfig.userOfflineReminders[username];
        saveGlobalConfig();
    }
}

// ============ 账号管理 ============
function loadAccounts() {
    ensureDataDir();
    const data = readJsonFile(ACCOUNTS_FILE, () => ({ accounts: [], nextId: 1 }));
    return normalizeAccountsData(data);
}

function saveAccounts(data) {
    ensureDataDir();
    writeJsonFileAtomic(ACCOUNTS_FILE, normalizeAccountsData(data));
}

function getAccounts() {
    return loadAccounts();
}

function normalizeAccountsData(raw) {
    const data = raw && typeof raw === 'object' ? raw : {};
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    const maxId = accounts.reduce((m, a) => Math.max(m, Number.parseInt(a && a.id, 10) || 0), 0);
    let nextId = Number.parseInt(data.nextId, 10);
    if (!Number.isFinite(nextId) || nextId <= 0) nextId = maxId + 1;
    if (accounts.length === 0) nextId = 1;
    if (nextId <= maxId) nextId = maxId + 1;
    return { accounts, nextId };
}

function addOrUpdateAccount(acc) {
    const data = normalizeAccountsData(loadAccounts());
    let touchedAccountId = '';
    // 备注里填写 QQ 号时以备注为准；QQ 号可能是 8-12 位。
    if (acc.id) {
        const idx = data.accounts.findIndex(a => a.id === acc.id);
        if (idx >= 0) {
            data.accounts[idx] = {
                ...data.accounts[idx],
                ...acc, name: acc.name !== undefined ? acc.name : data.accounts[idx].name, updatedAt: Date.now() };
            touchedAccountId = String(data.accounts[idx].id || '');
        }
    } else {
        const id = data.nextId++;
        touchedAccountId = String(id);
        data.accounts.push({
            id: touchedAccountId,
            name: acc.name || `账号${id}`,
            code: acc.code || '',
            platform: acc.platform || 'qq',
            uin: acc.uin ? String(acc.uin) : '',
            qq: acc.qq ? String(acc.qq) : (acc.uin ? String(acc.uin) : ''),
            avatar: acc.avatar || acc.avatarUrl || '',
            username: acc.username || '', // 保存用户名字段
            createdAt: Date.now(),
            updatedAt: Date.now(),
        });
    }
    saveAccounts(data);
    if (touchedAccountId) {
        ensureAccountConfig(touchedAccountId);
    }
    return data;
}

function deleteAccount(id) {
    const data = normalizeAccountsData(loadAccounts());
    data.accounts = data.accounts.filter(a => a.id !== String(id));
    if (data.accounts.length === 0) {
        data.nextId = 1;
    }
    saveAccounts(data);
    removeAccountConfig(id);
    return data;
}

// ============ 用户隔离支持 ============
function getAccountsByUser(username) {
    const allAccounts = loadAccounts();
    if (!username) return allAccounts;
    return {
        accounts: allAccounts.accounts.filter(a => a.username === username),
        nextId: allAccounts.nextId
    };
}

function deleteAccountsByUser(username) {
    const data = loadAccounts();
    const deletedIds = [];
    data.accounts = data.accounts.filter(a => {
        if (a.username === username) {
            deletedIds.push(a.id);
            return false;
        }
        return true;
    });
    if (data.accounts.length === 0) {
        data.nextId = 1;
    }
    saveAccounts(data);
    // 清理被删除账号的配置
    deletedIds.forEach(id => removeAccountConfig(id));
    return { deletedCount: deletedIds.length, deletedIds };
}

function deleteUserConfig(username) {
    // 删除用户特定的配置
    deleteUserOfflineReminder(username);
}

function getDefaultAccountConfig() {
    return cloneAccountConfig(DEFAULT_ACCOUNT_CONFIG);
}

// ============ 公告管理 ============
function getAnnouncement() {
    return {
        content: globalConfig.announcement?.content || '',
        showOnce: globalConfig.announcement?.showOnce ?? true,
        updatedAt: globalConfig.announcement?.updatedAt || 0,
    };
}

function setAnnouncement(content, showOnce = true) {
    globalConfig.announcement = {
        content: String(content || '').trim(),
        showOnce: !!showOnce,
        updatedAt: Date.now(),
    };
    saveGlobalConfig();
    return getAnnouncement();
}

function getAnnouncementReadRecord(username) {
    if (!username) return 0;
    return globalConfig.announcementReadRecords?.[username] || 0;
}

function markAnnouncementRead(username) {
    if (!username) return;
    if (!globalConfig.announcementReadRecords) {
        globalConfig.announcementReadRecords = {};
    }
    globalConfig.announcementReadRecords[username] = Date.now();
    saveGlobalConfig();
}

function shouldShowAnnouncement(username) {
    const announcement = getAnnouncement();
    if (!announcement.content) return false;
    if (!username) return false;
    if (!announcement.showOnce) return true;
    const readAt = getAnnouncementReadRecord(username);
    return readAt < announcement.updatedAt;
}

function getSystemConfig() {
    return globalConfig.systemConfig ? { ...globalConfig.systemConfig } : null;
}

function setSystemConfig(config) {
    if (!config || typeof config !== 'object') return null;
    // serverUrl / clientVersion 留空时**保留原值**, 不存空串:
    // 空串一旦落盘, 下次启动 updateRuntimeConfig 会把它当成有效值喂给运行时,
    // 管理页也会回显空白(曾是"服务器地址不显示/版本号改了不生效"的原因)。
    const prev = globalConfig.systemConfig || {};
    const serverUrl = String(config.serverUrl || '').trim();
    const clientVersion = String(config.clientVersion || '').trim();
    globalConfig.systemConfig = {
        serverUrl: serverUrl || String(prev.serverUrl || '').trim(),
        clientVersion: clientVersion || String(prev.clientVersion || '').trim(),
        platform: String(config.platform || 'qq').trim(),
        os: String(config.os || 'iOS').trim(),
        activityHeFeng: config.activityHeFeng !== false,
        activityQingNiang: config.activityQingNiang !== false,
        activityQianXing: config.activityQianXing !== false,
        activityYuLuoChengShi: config.activityYuLuoChengShi !== false,
        activityGongYiXiaoHongHua: config.activityGongYiXiaoHongHua !== false,
        activityMengChong: config.activityMengChong !== false,
        activityMilkTea: config.activityMilkTea !== false,
        activityMaple: config.activityMaple !== false,
        activityMuge: config.activityMuge !== false,
    };
    saveGlobalConfig();
    return { ...globalConfig.systemConfig };
}

/** 防封号(低调)模式配置(按账号读取, 未传则读默认配置) */
function getStealthConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    const onlineMin = Math.max(1, Math.min(180, Number(cfg.stealthOnlineMinMinutes) || 3));
    const onlineMax = Math.max(onlineMin, Math.min(180, Number(cfg.stealthOnlineMaxMinutes) || 8));
    const offlineMin = Math.max(1, Math.min(1440, Number(cfg.stealthOfflineMinMinutes) || 20));
    const offlineMax = Math.max(offlineMin, Math.min(1440, Number(cfg.stealthOfflineMaxMinutes) || 60));
    return {
        enabled: !!cfg.stealthEnabled,
        onlineMinMinutes: onlineMin,
        onlineMaxMinutes: onlineMax,
        offlineMinMinutes: offlineMin,
        offlineMaxMinutes: offlineMax,
        wakeForRipe: cfg.stealthWakeForRipe === undefined ? true : !!cfg.stealthWakeForRipe,
    };
}

/** 夺宝(抢宝)自动检查间隔(分钟) */
function getRobTreasureIntervalMinutes(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return Math.max(1, Math.min(1440, Number(cfg.robTreasureIntervalMinutes) || 10));
}

function getBuyBookConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        // 默认开启: 这里必须与 normalizeAccountConfig/getConfigSnapshot 的默认值一致,
        // 不一致会出现"设置页显示开着、worker 认为关着"的诡异现象
        enabled: cfg.buyBookEnabled === undefined ? true : !!cfg.buyBookEnabled,
        count: Math.max(0, Math.min(20, Number(cfg.buyBookCount) || 0)),
    };
}

function getCollectionEnabled(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return cfg.collectionEnabled === undefined ? true : !!cfg.collectionEnabled;
}

function getLimitedPackConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        // 默认开启: 与 normalizeAccountConfig / getConfigSnapshot 的默认值保持一致
        enabled: cfg.limitedPackEnabled === undefined ? true : !!cfg.limitedPackEnabled,
    };
}

function getAutumnWishConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        wishEnabled: cfg.autumnWishEnabled === undefined ? true : !!cfg.autumnWishEnabled,
        fireworkEnabled: !!cfg.fireworkEnabled,
        fireworkMode: cfg.fireworkMode === 'friend' ? 'friend' : 'self',
        fireworkCount: Math.max(0, Math.min(20, Number(cfg.fireworkCount) || 0)),
    };
}

function getSellGoldenFruit(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return !!cfg.sellGoldenFruit;
}

function getHappyShareEnabled(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return cfg.happyShareEnabled === undefined ? true : !!cfg.happyShareEnabled;
}

/** 牧歌初启用户开关(2026-11-29 补; 后台总开关走 getActivityStatus().mugeEnabled) */
function getMugeEnabled(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return cfg.mugeEnabled === undefined ? true : !!cfg.mugeEnabled;
}

function getAdGiftEnabled(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return cfg.adGiftEnabled === undefined ? true : !!cfg.adGiftEnabled;
}

/** 口令码: 开关 + 用户自加的码列表(内置码在 services/gift-code.js 里取并集) */
function getGiftCodeConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        enabled: cfg.giftCodeEnabled === undefined ? true : !!cfg.giftCodeEnabled,
        codes: [...(cfg.giftCodes || [])],
    };
}

/** 稀有商店(shop_type=8): 只买金币位 + 看广告刷新 */
function getRefreshShopConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        enabled: cfg.refreshShopEnabled === undefined ? true : !!cfg.refreshShopEnabled,
        buyWithDiamond: !!cfg.refreshShopBuyWithDiamond,
        adRefresh: cfg.refreshShopAdRefresh === undefined ? true : !!cfg.refreshShopAdRefresh,
        maxGoldPerSlot: Math.max(0, Math.min(100000000, Number(cfg.refreshShopMaxGoldPerSlot) || 0)),
        maxRounds: Math.max(1, Math.min(3, Number(cfg.refreshShopMaxRounds) || 2)),
    };
}

function getMapleConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        enabled: cfg.mapleEnabled === undefined ? true : !!cfg.mapleEnabled,
        sell: cfg.mapleSell === undefined ? true : !!cfg.mapleSell,
        // ⭐ 2026-12-01: `|| 3` 会把显式设的 0(不限档位) 也吞成 3 —— 用 nullish 判断
        sellMinTier: Math.max(0, Math.min(3, cfg.mapleSellMinTier === undefined || cfg.mapleSellMinTier === null ? 3 : Number(cfg.mapleSellMinTier) || 0)),
        sellTargetGid: Math.max(0, Number(cfg.mapleSellTargetGid) || 0),
        autoExchange: !!cfg.mapleAutoExchange,
        exchangeRules: [...(cfg.mapleExchangeRules || [])],
    };
}

function getMilkTeaConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        enabled: cfg.milkTeaEnabled === undefined ? true : !!cfg.milkTeaEnabled,
        cashier: cfg.milkTeaCashier === undefined ? true : !!cfg.milkTeaCashier,
        craft: cfg.milkTeaCraft === undefined ? true : !!cfg.milkTeaCraft,
        speaker: !!cfg.milkTeaSpeaker,
        storeName: cfg.milkTeaStoreName || '奶茶小铺',
        hireGids: [...(cfg.milkTeaHireGids || [])],
        autoHire: !!cfg.milkTeaAutoHire,
        hireDuration: normalizeMilkTeaHireDuration(cfg.milkTeaHireDuration),
        autoTask: false,
        autoInteract: !!cfg.milkTeaAutoInteract,
        autoWage: cfg.milkTeaAutoWage !== false,
        autoBuySeed: !!cfg.milkTeaAutoBuySeed,
        autoUpgrade: cfg.milkTeaAutoUpgrade !== false,
        seedBuyCount: Math.max(1, Math.min(9999, Number(cfg.milkTeaSeedBuyCount) || 1)),
        interactType: normalizeMilkTeaInteractType(cfg.milkTeaInteractType),
    };
}

function getRobThrottleConfig(accountId) {
    const cfg = (typeof getConfigSnapshot === 'function' ? getConfigSnapshot(accountId) : (globalConfig.accountConfig || {})) || {};
    return {
        maxPerRun: Math.max(1, Math.min(20, Number(cfg.robMaxPerRun) || 1)),
        dailyLimit: Math.max(0, Math.min(200, Number(cfg.robDailyLimit) || 0)),
    };
}

function getActivityStatus() {
    const cfg = globalConfig.systemConfig || {};
    return {
        heFengEnabled: cfg.activityHeFeng !== false,
        qingNiangEnabled: cfg.activityQingNiang !== false,
        qianXingEnabled: cfg.activityQianXing !== false,
        yuLuoChengShiEnabled: cfg.activityYuLuoChengShi !== false,
        gongYiXiaoHongHuaEnabled: cfg.activityGongYiXiaoHongHua !== false,
        mengChongEnabled: cfg.activityMengChong !== false,
        milkTeaEnabled: cfg.activityMilkTea !== false,
        mapleEnabled: cfg.activityMaple !== false,
        mugeEnabled: cfg.activityMuge !== false,
    };
}

module.exports = {
    getConfigSnapshot,
    applyConfigSnapshot,
    getAutomation,
    setAutomation,
    isAutomationOn,
    getPreferredSeed,
    getPlantingStrategy,
    getIllustratedPlanMode,
    normalizeIllustratedPlanMode,
    ALLOWED_ILLUSTRATED_PLAN_MODES,
    getRanchIllustratedPlanMode,
    normalizeRanchIllustratedPlanMode,
    ALLOWED_RANCH_ILLUSTRATED_PLAN_MODES,
    getRobTreasureIntervalMinutes,
    getRobThrottleConfig,
    getBuyBookConfig,
    getAutumnWishConfig,
    getHappyShareEnabled,
    getMugeEnabled,
    getLimitedPackConfig,
    getCollectionEnabled,
    getMilkTeaConfig,
    normalizeMilkTeaHireDuration,
    getSellGoldenFruit,
    getAdGiftEnabled,
    getGiftCodeConfig,
    getRefreshShopConfig,
    getMapleConfig,
    getBagSeedPriority,
    getBagSeedFallbackStrategy,
    getRanchCubStrategy,
    getRanchCubPriority,
    getRanchCubExclude,
    getRanchCubFallbackStrategy,
    getIntervals,
    getFriendQuietHours,
    getKnownFriendGids,
    setKnownFriendGids,
    getKnownFriendGidSyncCooldownSec,
    setKnownFriendGidSyncCooldownSec,
    getFriendsListCacheTtlSec,
    setFriendsListCacheTtlSec,
    getFriendBlacklist,
    setFriendBlacklist,
    addFriendToBlacklist,
    getStealDelaySeconds,
    getPlantOrderRandom,
    getPlantDelaySeconds,
    getFertilizerBuyOrganicCount,
    getFertilizerBuyOrganicThresholdHours,
    getFertilizerBuyNormalCount,
    getFertilizerBuyNormalThresholdHours,
    getFertilizerBuyCheckIntervalMinutes,
    getUI,
    setUITheme,
    getOfflineReminder,
    setOfflineReminder,
    deleteUserOfflineReminder,
    getAccounts,
    addOrUpdateAccount,
    deleteAccount,
    getAdminPasswordHash,
    setAdminPasswordHash,
    // 用户隔离支持
    getAccountsByUser,
    deleteAccountsByUser,
    deleteUserConfig,
    // 蔬菜黑名单
    getPlantBlacklist,
    setPlantBlacklist,
    // 种子排外列表
    getPlantSeedExclude,
    setPlantSeedExclude,
    // 默认配置
    getDefaultAccountConfig,
    // 公告管理
    getAnnouncement,
    setAnnouncement,
    getAnnouncementReadRecord,
    markAnnouncementRead,
    shouldShowAnnouncement,
    // 系统配置
    getSystemConfig,
    setSystemConfig,
    getActivityStatus,
    getStealthConfig,
};
