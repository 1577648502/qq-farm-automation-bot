const EventEmitter = require('node:events');
const { createModuleLogger } = require('../services/logger');
const { getTodayKey, loadPersistedStats } = require('../services/stats');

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

function createRuntimeState(options) {
    const {
        store,
        operationKeys = [],
    } = options;

    const workers = {};
    const globalLogs = [];
    const accountLogs = [];
    const runtimeEvents = new EventEmitter();
    let configRevision = Date.now();
    const runtimeLogger = createModuleLogger('runtime');

    function nextConfigRevision() {
        configRevision += 1;
        return configRevision;
    }

    function buildConfigSnapshotForAccount(accountId) {
        const accountsData = store.getAccounts();
        const accounts = accountsData && Array.isArray(accountsData.accounts) ? accountsData.accounts : [];
        const account = accounts.find(a => String(a && a.id) === String(accountId));
        return {
            keepRunningOnKickout: !!(account && account.keepRunningOnKickout),
            automation: store.getAutomation(accountId),
            plantSeedExclude: store.getPlantSeedExclude(accountId),
            plantingStrategy: store.getPlantingStrategy(accountId),
            preferredSeedId: store.getPreferredSeed(accountId),
            // 图鉴激活计划(2026-12-08): 不下发 → worker 里 farm.js 永远读 off, 种不出图鉴
            illustratedPlanMode: (typeof store.getIllustratedPlanMode === 'function'
                ? store.getIllustratedPlanMode(accountId)
                : 'off'),
            // 牧场图鉴激活计划(2026-12-08): 同上, 不下发 worker 里牧场永远读 off
            ranchIllustratedPlanMode: (typeof store.getRanchIllustratedPlanMode === 'function'
                ? store.getRanchIllustratedPlanMode(accountId)
                : 'off'),
            intervals: store.getIntervals(accountId),
            friendQuietHours: store.getFriendQuietHours(accountId),
            friendBlacklist: store.getFriendBlacklist(accountId),
            plantBlacklist: store.getPlantBlacklist(accountId),
            knownFriendGids: store.getKnownFriendGids(accountId),
            knownFriendGidSyncCooldownSec: store.getKnownFriendGidSyncCooldownSec(accountId),
            bagSeedPriority: store.getBagSeedPriority(accountId),
            bagSeedFallbackStrategy: store.getBagSeedFallbackStrategy(accountId),
            // 牧场幼崽策略(独立于农场种植策略)
            // ⚠ 2026-11-19 线上: 保存成 bag_priority 后 worker 仍按 max_profit 买鸡。
            //   主进程 store.json 已写对, 但 worker 靠 config_sync 拿配置, 而这里没下发
            //   这三个字段 → worker 里 applyCubStrategy 一直读旧值(启动时的 max_profit)。
            //   与 saveSettings 的快照、worker 的 store 读接口保持同一份字段, 少一个就会"保存不生效"。
            ranchCubStrategy: store.getRanchCubStrategy(accountId),
            ranchCubPriority: store.getRanchCubPriority(accountId),
            ranchCubExclude: store.getRanchCubExclude(accountId),
            ranchCubFallbackStrategy: store.getRanchCubFallbackStrategy(accountId),
            // 口令码(2026-12-04): worker 靠 config_sync 拿配置 —— 不下发就"保存了不生效"
            giftCodeEnabled: (typeof store.getGiftCodeConfig === 'function'
                ? store.getGiftCodeConfig(accountId).enabled
                : true),
            giftCodes: (typeof store.getGiftCodeConfig === 'function'
                ? store.getGiftCodeConfig(accountId).codes
                : []),
            // 稀有商店(2026-12-04): 同上, 不下发就"保存了不生效"
            refreshShopEnabled: (typeof store.getRefreshShopConfig === 'function'
                ? store.getRefreshShopConfig(accountId).enabled
                : true),
            refreshShopBuyWithDiamond: (typeof store.getRefreshShopConfig === 'function'
                ? store.getRefreshShopConfig(accountId).buyWithDiamond
                : false),
            refreshShopAdRefresh: (typeof store.getRefreshShopConfig === 'function'
                ? store.getRefreshShopConfig(accountId).adRefresh
                : true),
            refreshShopMaxGoldPerSlot: (typeof store.getRefreshShopConfig === 'function'
                ? store.getRefreshShopConfig(accountId).maxGoldPerSlot
                : 0),
            refreshShopMaxRounds: (typeof store.getRefreshShopConfig === 'function'
                ? store.getRefreshShopConfig(accountId).maxRounds
                : 2),
            // 以薯换福(2026-12-08): ⚠ 这里此前**一个 maple 字段都没下发** —— 主进程保存设置后
            //   worker 里 cfg 仍是启动时的旧值, 表现为"设了卖薯目标/开了卖薯下一轮照样不卖"
            //   (账号1/3/4 之所以生效是重启时从磁盘重新加载的假象)。与口令码/稀有商店同坑。
            mapleEnabled: (typeof store.getMapleConfig === 'function' ? store.getMapleConfig(accountId).enabled : true),
            mapleSell: (typeof store.getMapleConfig === 'function' ? store.getMapleConfig(accountId).sell : true),
            mapleSellMinTier: (typeof store.getMapleConfig === 'function' ? store.getMapleConfig(accountId).sellMinTier : 3),
            mapleSellTargetGid: (typeof store.getMapleConfig === 'function' ? store.getMapleConfig(accountId).sellTargetGid : 0),
            mapleAutoExchange: (typeof store.getMapleConfig === 'function' ? store.getMapleConfig(accountId).autoExchange : false),
            mapleExchangeRules: (typeof store.getMapleConfig === 'function' ? store.getMapleConfig(accountId).exchangeRules : []),
            __revision: configRevision,
        };
    }

    function log(tag, msg, extra = {}) {
        const time = formatLocalDateTime24(new Date());
        const level = tag === '错误' ? 'error' : 'info';
        runtimeLogger[level](msg, { tag, ...extra });
        const moduleName = (tag === '系统' || tag === '错误') ? 'system' : '';
        const entry = {
            time,
            tag,
            msg,
            meta: moduleName ? { module: moduleName } : {},
            ts: Date.now(),
            ...extra,
        };
        entry._searchText = `${entry.msg || ''} ${entry.tag || ''} ${JSON.stringify(entry.meta || {})}`.toLowerCase();
        globalLogs.push(entry);
        if (globalLogs.length > 1000) globalLogs.shift();
        runtimeEvents.emit('log', entry);
    }

    function addAccountLog(action, msg, accountId = '', accountName = '', extra = {}) {
        const entry = {
            time: formatLocalDateTime24(new Date()),
            action,
            msg,
            accountId: accountId ? String(accountId) : '',
            accountName: accountName || '',
            ...extra,
        };
        accountLogs.push(entry);
        if (accountLogs.length > 300) accountLogs.shift();
        runtimeEvents.emit('account_log', entry);
    }

    function normalizeStatusForPanel(data, accountId, accountName) {
        const src = (data && typeof data === 'object') ? data : {};
        const ops = (src.operations && typeof src.operations === 'object') ? { ...src.operations } : {};
        for (const k of operationKeys) {
            if (ops[k] === undefined || ops[k] === null || Number.isNaN(Number(ops[k]))) {
                ops[k] = 0;
            } else {
                ops[k] = Number(ops[k]);
            }
        }
        return {
            ...src,
            accountId,
            accountName,
            operations: ops,
        };
    }

    function buildDefaultOperations() {
        const ops = {};
        for (const k of operationKeys) ops[k] = 0;
        return ops;
    }

    function buildDefaultStatus(accountId) {
        const id = String(accountId || '');
        const operations = buildDefaultOperations();
        let totalSteal = 0;

        if (id) {
            const saved = loadPersistedStats(id);
            const todayKey = getTodayKey();
            if (saved) {
                if (saved.date === todayKey && saved.operations) {
                    for (const k of operationKeys) {
                        if (saved.operations[k] !== undefined) {
                            operations[k] = Number(saved.operations[k]) || 0;
                        }
                    }
                }
                if (typeof saved.totalSteal === 'number') {
                    totalSteal = saved.totalSteal;
                }
            }
        }

        return {
            connection: { connected: false },
            status: { name: '', level: 0, gold: 0, exp: 0, platform: 'qq' },
            uptime: 0,
            operations,
            totalSteal,
            sessionExpGained: 0,
            sessionGoldGained: 0,
            sessionCouponGained: 0,
            lastExpGain: 0,
            lastGoldGain: 0,
            limits: {},
            wsError: null,
            automation: store.getAutomation(accountId),
            preferredSeed: store.getPreferredSeed(accountId),
            expProgress: { current: 0, needed: 0, level: 0 },
            configRevision,
            accountId: id,
        };
    }

    function filterLogs(list, filters = {}) {
        const f = filters || {};
        const keyword = String(f.keyword || '').trim().toLowerCase();
        const keywordTerms = keyword ? keyword.split(/\s+/).filter(Boolean) : [];
        const tag = String(f.tag || '').trim();
        const moduleName = String(f.module || '').trim();
        const eventName = String(f.event || '').trim();
        const levelName = String(f.level || '').trim().toLowerCase();
        const isWarn = f.isWarn;
        const timeFromMs = f.timeFrom ? Date.parse(String(f.timeFrom)) : Number.NaN;
        const timeToMs = f.timeTo ? Date.parse(String(f.timeTo)) : Number.NaN;
        return (list || []).filter((l) => {
            const logMs = Number(l && l.ts) || Date.parse(String((l && l.time) || ''));
            if (Number.isFinite(timeFromMs) && Number.isFinite(logMs) && logMs < timeFromMs) return false;
            if (Number.isFinite(timeToMs) && Number.isFinite(logMs) && logMs > timeToMs) return false;
            if (tag && String(l.tag || '') !== tag) return false;
            if (moduleName) {
                const logModule = String((l.meta || {}).module || '');
                // 兼容历史主进程日志：仅有 tag=系统/错误，没有 meta.module
                if (moduleName === 'system') {
                    const isSystemTag = ['系统', '警告', '错误'].includes(String(l.tag || ''));
                    if (logModule !== 'system' && !isSystemTag) return false;
                } else if (moduleName === 'mystery_shop') {
                    if (logModule !== 'mystery_shop' && logModule !== 'mysteryshop') return false;
                } else if (logModule !== moduleName) {
                    return false;
                }
            }
            if (eventName && String((l.meta || {}).event || '') !== eventName) return false;
            if (levelName) {
                const tagName = String(l.tag || '');
                const result = String((l.meta || {}).result || '').toLowerCase();
                const logLevel = tagName === '错误' || result === 'error'
                    ? 'error'
                    : result === 'skip'
                        ? 'skip'
                        : tagName === '警告' || result === 'warn' || !!l.isWarn
                            ? 'warn'
                            : 'info';
                if (logLevel !== levelName) return false;
            }
            if (isWarn !== undefined && isWarn !== null && String(isWarn) !== '') {
                const expected = String(isWarn) === '1' || String(isWarn).toLowerCase() === 'true';
                if (!!l.isWarn !== expected) return false;
            }
            if (keywordTerms.length > 0) {
                const text = String(l._searchText || `${l.msg || ''} ${l.tag || ''}`).toLowerCase();
                for (const term of keywordTerms) {
                    if (!text.includes(term)) return false;
                }
            }
            return true;
        });
    }

    return {
        workers,
        globalLogs,
        accountLogs,
        runtimeEvents,
        nextConfigRevision,
        buildConfigSnapshotForAccount,
        log,
        addAccountLog,
        normalizeStatusForPanel,
        buildDefaultStatus,
        filterLogs,
    };
}

module.exports = {
    createRuntimeState,
};
