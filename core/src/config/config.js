const process = require('node:process');
/**
 * 配置常量与枚举定义
 */

const DEFAULT_SYSTEM_CONFIG = {
    serverUrl: 'wss://gate-obt.nqf.qq.com/prod/ws',
    clientVersion: '1.17.0.4_20261117',   // 2026-11-17 抓包实测(真实客户端 1.17.0.4_20261117)
    platform: 'qq',
    os: 'iOS',
    // 活动入口默认开关 (前端菜单显隐)
    activityHeFeng: true,
    activityQingNiang: true,
    activityQianXing: true,
    activityYuLuoChengShi: true,
    activityGongYiXiaoHongHua: true,
    activityMengChong: true,
    activityMilkTea: true,      // 奶茶热销中(activityKey: milkTeaEnabled)
    activityMaple: true,        // 以薯换福(activityKey: mapleEnabled)
    activityMuge: true,         // 牧歌初启(activityKey: mugeEnabled)
};

const CONFIG = {
    serverUrl: DEFAULT_SYSTEM_CONFIG.serverUrl,
    clientVersion: DEFAULT_SYSTEM_CONFIG.clientVersion,
    platform: DEFAULT_SYSTEM_CONFIG.platform,
    os: DEFAULT_SYSTEM_CONFIG.os,
    heartbeatInterval: 25000,
    farmCheckInterval: 3000,
    friendCheckInterval: 12000,
    farmCheckIntervalMin: 3000,
    farmCheckIntervalMax: 5000,
    // 牧场三组独立节奏(对照农场): core / daily / steal
    ranchCheckIntervalMin: 20 * 1000,
    ranchCheckIntervalMax: 25 * 1000,
    ranchDailyIntervalMin: 600 * 1000,
    ranchDailyIntervalMax: 900 * 1000,
    ranchStealIntervalMin: 20 * 1000,
    ranchStealIntervalMax: 25 * 1000,
    friendCheckIntervalMin: 12000,
    friendCheckIntervalMax: 15000,
    adminPort: Number(process.env.ADMIN_PORT),
    adminPassword: process.env.ADMIN_PASSWORD,
};

function updateRuntimeConfig(newConfig) {
    // 只接受**非空字符串**: 历史数据里有 serverUrl/clientVersion 被存成空串的情况,
    // 空串不该把运行时默认值冲掉(否则连不上服务器却看不出原因)。
    const pick = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '');
    if (pick(newConfig.serverUrl)) {
        CONFIG.serverUrl = pick(newConfig.serverUrl);
    }
    if (pick(newConfig.clientVersion)) {
        CONFIG.clientVersion = pick(newConfig.clientVersion);
    }
    if (pick(newConfig.platform)) {
        CONFIG.platform = pick(newConfig.platform);
    }
    if (pick(newConfig.os)) {
        CONFIG.os = pick(newConfig.os);
    }
}

function getRuntimeConfig() {
    return {
        serverUrl: CONFIG.serverUrl,
        clientVersion: CONFIG.clientVersion,
        platform: CONFIG.platform,
        os: CONFIG.os,
    };
}

function getDefaultSystemConfig() {
    return { ...DEFAULT_SYSTEM_CONFIG };
}

// 生长阶段枚举
const PlantPhase = {
    UNKNOWN: 0,
    SEED: 1,
    GERMINATION: 2,
    SMALL_LEAVES: 3,
    LARGE_LEAVES: 4,
    BLOOMING: 5,
    MATURE: 6,
    DEAD: 7,
};

const PHASE_NAMES = ['未知', '种子', '发芽', '小叶', '大叶', '开花', '成熟', '枯死'];

module.exports = { CONFIG, PlantPhase, PHASE_NAMES, updateRuntimeConfig, getRuntimeConfig, getDefaultSystemConfig };
