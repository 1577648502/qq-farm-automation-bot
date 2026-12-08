/**
 * 自己的农场操作 - 收获/浇水/除草/除虫/铲除/种植/商店/巡田
 */

const protobuf = require('protobufjs');
const { CONFIG, PlantPhase, PHASE_NAMES } = require('../config/config');
const { getPlantNameBySeedId, formatGrowTime, getPlantGrowTime, getAllSeeds, getPlantById, getPlantBySeedId, resolveMutationInfo, isGoldenPlant } = require('../config/gameConfig');
const { isAutomationOn, getPreferredSeed, getAutomation, getPlantingStrategy, getBagSeedPriority, getBagSeedFallbackStrategy, getPlantSeedExclude, getIllustratedPlanMode, getFertilizerBuyOrganicCount, getFertilizerBuyOrganicThresholdHours, getFertilizerBuyNormalCount, getFertilizerBuyNormalThresholdHours, getFertilizerBuyCheckIntervalMinutes } = require('../models/store');
const { sendMsgAsync, getUserState, networkEvents, getWsErrorState } = require('../utils/network');
const { createFailureBreaker } = require('../utils/failure-breaker');
// 巡田整轮异常的连续失败熔断: 连挂 3 次暂停 30 分钟(防未知故障每轮刷屏)
const FARM_CHECK_BREAKER = createFailureBreaker();
// 化肥自动购买检测(独立定时器)的连续失败熔断
const FERTILIZER_BUY_BREAKER = createFailureBreaker();
const { types } = require('../utils/proto');
const { toLong, toNum, getServerTimeSec, toTimeSec, log, logWarn, sleep, randomDelay } = require('../utils/utils');
const { getPlantRankings } = require('./analytics');
const { createScheduler } = require('./scheduler');
const { recordOperation } = require('./stats');
const { getBagSeeds } = require('./warehouse');
const { buildLandBoard, getSlaveLandIds, hasPlantData } = require('./land-layout');
const { buildLockedLand, buildEmptyLand, buildPlantedLand } = require('./land-view');
const { checkAndBuyFertilizerBoth } = require('./mall');
const { getCapitalModeConfig, deployDog, withdrawDog, DOG_TYPE_NAMES } = require('./pet');

// ============ 内部状态 ============
let isCheckingFarm = false;
let isFirstFarmCheck = true;
let farmLoopRunning = false;
let externalSchedulerMode = false;
let fertilizerBuyCheckTimer = null;
const farmScheduler = createScheduler('farm');
const LARGE_SEED_PRIORITY_MIN_SIZE = 2;
const LARGE_SEED_WAIT_MS = 10 * 60 * 1000;
const largeSeedWaitStates = new Map();

// ============ 农场 API ============

// 操作限制更新回调 (由 friend.js 设置)
let onOperationLimitsUpdate = null;
function setOperationLimitsCallback(callback) {
    onOperationLimitsUpdate = callback;
}

/**
 * 通用植物操作请求
 */
async function sendPlantRequest(RequestType, ReplyType, method, landIds, hostGid) {
    const body = RequestType.encode(RequestType.create({
        land_ids: landIds,
        host_gid: toLong(hostGid),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', method, body);
    return ReplyType.decode(replyBody);
}

async function getAllLands() {
    const body = types.AllLandsRequest.encode(types.AllLandsRequest.create({})).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', 'AllLands', body);
    const reply = types.AllLandsReply.decode(replyBody);
    // 更新操作限制
    if (reply.operation_limits && onOperationLimitsUpdate) {
        onOperationLimitsUpdate(reply.operation_limits);
    }
    return reply;
}

async function harvest(landIds) {
    const state = getUserState();
    const body = types.HarvestRequest.encode(types.HarvestRequest.create({
        land_ids: landIds,
        host_gid: toLong(state.gid),
        is_all: true,
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Harvest', body);
    return types.HarvestReply.decode(replyBody);
}

async function waterLand(landIds) {
    const state = getUserState();
    return sendPlantRequest(types.WaterLandRequest, types.WaterLandReply, 'WaterLand', landIds, state.gid);
}

async function weedOut(landIds) {
    const state = getUserState();
    return sendPlantRequest(types.WeedOutRequest, types.WeedOutReply, 'WeedOut', landIds, state.gid);
}

async function insecticide(landIds) {
    const state = getUserState();
    return sendPlantRequest(types.InsecticideRequest, types.InsecticideReply, 'Insecticide', landIds, state.gid);
}

// 普通肥料 ID
const NORMAL_FERTILIZER_ID = 1011;
// 有机肥料 ID
const ORGANIC_FERTILIZER_ID = 1012;

/**
 * 施肥 - 必须逐块进行，服务器不支持批量
 * 游戏中拖动施肥间隔很短，这里用 50ms
 */
async function fertilize(landIds, fertilizerId = NORMAL_FERTILIZER_ID) {
    let successCount = 0;
    for (const landId of landIds) {
        try {
            const body = types.FertilizeRequest.encode(types.FertilizeRequest.create({
                land_ids: [toLong(landId)],
                fertilizer_id: toLong(fertilizerId),
            })).finish();
            await sendMsgAsync('gamepb.plantpb.PlantService', 'Fertilize', body);
            successCount++;
        } catch {
            // 施肥失败（可能肥料不足），停止继续
            break;
        }
        if (landIds.length > 1) await sleep(50);  // 50ms 间隔
    }
    return successCount;
}

/**
 * 有机肥循环施肥:
 * 按地块顺序 1-2-3-...-1 持续施肥，直到出现失败即停止。
 */
async function fertilizeOrganicLoop(landIds) {
    const ids = (Array.isArray(landIds) ? landIds : []).filter(Boolean);
    if (ids.length === 0) return 0;

    let successCount = 0;
    let idx = 0;

    while (true) {
        const landId = ids[idx];
        try {
            const body = types.FertilizeRequest.encode(types.FertilizeRequest.create({
                land_ids: [toLong(landId)],
                fertilizer_id: toLong(ORGANIC_FERTILIZER_ID),
            })).finish();
            await sendMsgAsync('gamepb.plantpb.PlantService', 'Fertilize', body);
            successCount++;
        } catch {
            // 常见是有机肥耗尽，按需求直接停止
            break;
        }

        idx = (idx + 1) % ids.length;
        await randomDelay(1000, 1500);
    }

    return successCount;
}

function getOrganicFertilizerTargetsFromLands(lands) {
    const list = Array.isArray(lands) ? lands : [];
    const targets = [];
    for (const land of list) {
        if (!land || !land.unlocked) continue;
        const landId = toNum(land.id);
        if (!landId) continue;

        const plant = land.plant;
        if (!plant || !plant.phases || plant.phases.length === 0) continue;
        const currentPhase = getCurrentPhase(plant.phases);
        if (!currentPhase) continue;
        if (currentPhase.phase === PlantPhase.DEAD) continue;

        // 服务端有该字段时，<=0 说明该地当前不能再施有机肥
        if (Object.prototype.hasOwnProperty.call(plant, 'left_inorc_fert_times')) {
            const leftTimes = toNum(plant.left_inorc_fert_times);
            if (leftTimes <= 0) continue;
        }

        targets.push(landId);
    }
    return targets;
}

function getFastMatureLands(lands, thresholdSec = 300) {
    const list = Array.isArray(lands) ? lands : [];
    const targets = [];
    const nowSec = getServerTimeSec();
    const threshold = Math.max(0, toNum(thresholdSec) || 300);

    for (const land of list) {
        if (!land || !land.unlocked) continue;
        const landId = toNum(land.id);
        if (!landId) continue;

        const plant = land.plant;
        if (!plant || !plant.phases || plant.phases.length === 0) continue;
        const currentPhase = getCurrentPhase(plant.phases);
        if (!currentPhase) continue;
        if (currentPhase.phase === PlantPhase.DEAD) continue;
        if (currentPhase.phase === PlantPhase.MATURE) continue;

        const maturePhase = plant.phases.find(p => toNum(p.phase) === PlantPhase.MATURE);
        if (!maturePhase) continue;

        const matureBeginTime = toTimeSec(maturePhase.begin_time);
        if (matureBeginTime <= 0) continue;

        const timeToMature = matureBeginTime - nowSec;

        if (timeToMature <= threshold && timeToMature >= 0) {
            if (Object.prototype.hasOwnProperty.call(plant, 'left_inorc_fert_times')) {
                const leftTimes = toNum(plant.left_inorc_fert_times);
                if (leftTimes <= 0) continue;
            }
            targets.push(landId);
        }
    }
    return targets;
}
/**
 * 计算"下一次作物成熟时间"与"当前已成熟地块数" —— 供防封号(低调)模式决定何时上线收取
 * 返回: { nowSec, landCount, ripeCount, readyLandIds, nextReadyAt }
 *   nextReadyAt: 最近一次成熟的时间戳(秒); 0 表示没有正在生长的作物
 */
async function getNextRipeness() {
    const reply = await getAllLands();
    const lands = Array.isArray(reply && reply.lands) ? reply.lands : [];
    const landsMap = buildLandMap(lands);
    const nowSec = getServerTimeSec();
    let ripeCount = 0;
    let nextReadyAt = 0;
    const readyLandIds = [];

    for (const land of lands) {
        if (!land || !land.unlocked) continue;
        const { sourceLand } = getDisplayLandContext(land, landsMap);
        const plant = (sourceLand && sourceLand.plant) || land.plant;
        if (!plant || !Array.isArray(plant.phases) || plant.phases.length === 0) continue;

        const currentPhase = getCurrentPhase(plant.phases);
        if (currentPhase && toNum(currentPhase.phase) === PlantPhase.DEAD) continue;

        const landId = toNum(land.id);
        const isMature = currentPhase && toNum(currentPhase.phase) === PlantPhase.MATURE;
        if (isMature) {
            ripeCount += 1;
            if (landId) readyLandIds.push(landId);
            continue;
        }

        const maturePhase = plant.phases.find(ph => toNum(ph.phase) === PlantPhase.MATURE);
        const matureBeginTime = maturePhase ? toTimeSec(maturePhase.begin_time) : 0;
        if (matureBeginTime <= 0) continue;
        if (matureBeginTime <= nowSec) {
            ripeCount += 1;
            if (landId) readyLandIds.push(landId);
            continue;
        }
        if (!nextReadyAt || matureBeginTime < nextReadyAt) nextReadyAt = matureBeginTime;
    }

    return { nowSec, landCount: lands.length, ripeCount, readyLandIds, nextReadyAt };
}

function getLinkedMasterLand(land, landsMap) {
    const landId = toNum(land && land.id);
    const masterLandId = toNum(land && land.master_land_id);
    if (!masterLandId || masterLandId === landId) return null;

    const masterLand = landsMap.get(masterLandId);
    if (!masterLand) return null;

    const slaveIds = getSlaveLandIds(masterLand);
    if (slaveIds.length > 0 && !slaveIds.includes(landId)) return null;

    return masterLand;
}

function getDisplayLandContext(land, landsMap) {
    const masterLand = getLinkedMasterLand(land, landsMap);
    if (masterLand && hasPlantData(masterLand)) {
        const occupiedLandIds = [toNum(masterLand.id), ...getSlaveLandIds(masterLand)].filter(Boolean);
        return {
            sourceLand: masterLand,
            occupiedByMaster: true,
            masterLandId: toNum(masterLand.id),
            occupiedLandIds: occupiedLandIds.length > 0 ? occupiedLandIds : [toNum(masterLand.id)].filter(Boolean),
        };
    }

    const selfId = toNum(land && land.id);
    const ownSlaveIds = hasPlantData(land) ? getSlaveLandIds(land) : [];
    const ownOccupiedLandIds = [selfId, ...ownSlaveIds].filter(Boolean);
    return {
        sourceLand: land,
        occupiedByMaster: false,
        masterLandId: selfId,
        occupiedLandIds: ownOccupiedLandIds.length > 0 ? ownOccupiedLandIds : [selfId].filter(Boolean),
    };
}

function isOccupiedSlaveLand(land, landsMap) {
    return !!getDisplayLandContext(land, landsMap).occupiedByMaster;
}

/**
 * 汇总面板顶部的胶囊数字。
 *
 * 按**作物**计数, 不按格子: 2x2 合种作物是一棵植物占 4 块地,
 * 副地块(occupiedByMaster=true)在面板上已经被主地块合并掉了,
 * 再计入的话"可收 4"其实只有 1 棵作物。
 */
function summarizeLandDetails(lands) {
    const summary = {
        harvestable: 0,
        growing: 0,
        empty: 0,
        dead: 0,
        needWater: 0,
        needWeed: 0,
        needBug: 0,
    };

    for (const land of Array.isArray(lands) ? lands : []) {
        if (!land || !land.unlocked || land.occupiedByMaster) continue;

        const status = String(land.status || '');
        if (status === 'harvestable') summary.harvestable++;
        else if (status === 'dead') summary.dead++;
        else if (status === 'empty') summary.empty++;
        else if (status === 'growing' || status === 'stealable' || status === 'harvested') summary.growing++;

        if (land.needWater) summary.needWater++;
        if (land.needWeed) summary.needWeed++;
        if (land.needBug) summary.needBug++;
    }

    return summary;
}

// 土地等级/类型映射统一放在 config/land-types.js, 前端也用同一份语义
const {
    LAND_TYPE_KEYS: ALL_FERTILIZER_LAND_TYPES,
    getLandTypeByLevel,
    getLandTypeLabel,
} = require('../config/land-types');

function normalizeFertilizerLandTypes(input) {
    const source = Array.isArray(input) ? input : ALL_FERTILIZER_LAND_TYPES;
    const result = [];
    for (const item of source) {
        const value = String(item || '').trim().toLowerCase();
        if (!ALL_FERTILIZER_LAND_TYPES.includes(value)) continue;
        if (result.includes(value)) continue;
        result.push(value);
    }
    return result;
}

function filterLandIdsByTypes(landIds, landTypeById, selectedTypes) {
    const ids = Array.isArray(landIds) ? landIds : [];
    const selected = new Set(normalizeFertilizerLandTypes(selectedTypes));
    if (selected.size === 0) return [];
    if (selected.size === ALL_FERTILIZER_LAND_TYPES.length) return [...ids];

    const filtered = [];
    for (const id of ids) {
        const type = String(landTypeById.get(id) || '');
        if (!type) continue;
        if (selected.has(type)) filtered.push(id);
    }
    return filtered;
}

function formatFertilizerLandTypes(types) {
    return normalizeFertilizerLandTypes(types).map(type => getLandTypeLabel(type) || type);
}

async function runFertilizerByConfig(plantedLands = [], options = {}) {
    const automation = getAutomation() || {};
    const fertilizerConfig = automation.fertilizer || 'none';
    const reason = String(options.reason || '').trim().toLowerCase() === 'multi_season' ? 'multi_season' : 'normal';
    const reasonLabel = reason === 'multi_season' ? '多季补肥' : '常规施肥';
    const eventName = reason === 'multi_season' ? '多季节施肥' : '常规施肥';
    const selectedLandTypes = normalizeFertilizerLandTypes(automation.fertilizer_land_types);
    const selectedLandTypeNames = formatFertilizerLandTypes(selectedLandTypes);
    const planted = [...new Set((Array.isArray(plantedLands) ? plantedLands : []).map(v => toNum(v)).filter(Boolean))];

    if (selectedLandTypes.length === 0) {
        log('施肥', `${reasonLabel}：未勾选施肥范围，跳过本轮施肥`, {
            module: 'farm',
            event: eventName,
            result: 'skip',
            reason,
            scope: 'none',
        });
        return { normal: 0, organic: 0 };
    }

    const { skipNormal = false } = options;

    if (planted.length === 0 && fertilizerConfig !== 'organic' && fertilizerConfig !== 'both' && fertilizerConfig !== 'smart') {
        return { normal: 0, organic: 0 };
    }
    // 调用方(巡田主流程)手上通常已有一份地块快照, 传进来就不用重复拉全量
    let latestLands = Array.isArray(options.lands) ? options.lands : [];
    const landTypeById = new Map();
    try {
        if (latestLands.length === 0) {
            const latest = await getAllLands();
            latestLands = Array.isArray(latest && latest.lands) ? latest.lands : [];
        }
        for (const land of latestLands) {
            if (!land) continue;
            const landId = toNum(land.id);
            if (!landId) continue;
            landTypeById.set(landId, getLandTypeByLevel(land.level));
        }
    } catch (e) {
        logWarn('施肥', `${reasonLabel}：获取土地信息失败，按已知地块继续: ${e.message}`, {
            module: 'farm',
            event: eventName,
            result: 'error',
            reason,
        });
    }

    const isAllLandTypesSelected = selectedLandTypes.length === ALL_FERTILIZER_LAND_TYPES.length;
    if (landTypeById.size === 0 && !isAllLandTypesSelected) {
        logWarn('施肥', `${reasonLabel}：无法确认土地类型，已跳过本轮施肥`, {
            module: 'farm',
            event: eventName,
            result: 'skip',
            reason,
            landTypes: selectedLandTypes,
        });
        return { normal: 0, organic: 0 };
    }

    let normalTargets = planted;
    if (landTypeById.size > 0) {
        normalTargets = filterLandIdsByTypes(planted, landTypeById, selectedLandTypes);
    }

    let fertilizedNormal = 0;
    let fertilizedOrganic = 0;


    if (!skipNormal && (fertilizerConfig === 'normal' || fertilizerConfig === 'both' || fertilizerConfig === 'smart') && normalTargets.length > 0) {
        fertilizedNormal = await fertilize(normalTargets, NORMAL_FERTILIZER_ID);
        if (fertilizedNormal > 0) {
            log('施肥', `${reasonLabel}：已为 ${fertilizedNormal}/${normalTargets.length} 块地施普通化肥（范围: ${selectedLandTypeNames.join('、')}）`, {
            module: 'farm',
            event: eventName,
            result: 'ok',
            reason,
            type: 'normal',
            count: fertilizedNormal,
            landTypes: selectedLandTypes,
        });
            recordOperation('fertilize', fertilizedNormal);
        }
    }

    if (fertilizerConfig === 'organic' || fertilizerConfig === 'both') {
        let organicTargets = planted;

        if (latestLands.length > 0) {
            organicTargets = getOrganicFertilizerTargetsFromLands(latestLands);
        }
        if (landTypeById.size > 0) {
            organicTargets = filterLandIdsByTypes(organicTargets, landTypeById, selectedLandTypes);
            }

        fertilizedOrganic = await fertilizeOrganicLoop(organicTargets);
        if (fertilizedOrganic > 0) {
            log('施肥', `${reasonLabel}：有机化肥循环施肥完成，共施 ${fertilizedOrganic} 次（范围: ${selectedLandTypeNames.join('、')}）`, {
                module: 'farm',
                event: eventName,
                result: 'ok',
                reason,
                type: 'organic',
                count: fertilizedOrganic,
                landTypes: selectedLandTypes,
            });
            recordOperation('fertilize', fertilizedOrganic);
        }
    }
    else if (fertilizerConfig === 'smart') {
        const smartSeconds = toNum(automation.fertilizer_smart_seconds) || 300;
        // 复用上面已经拉到的快照: 原来这里又打了一次全量 AllLands
        const organicTargets = getFastMatureLands(latestLands, smartSeconds);

        if (organicTargets.length > 0) {
            fertilizedOrganic = await fertilizeOrganicLoop(organicTargets);
            if (fertilizedOrganic > 0) {
                log('施肥', `有机化肥循环施肥完成，共施 ${fertilizedOrganic} 次`, {
                    module: 'farm',
                    event: '施肥',
                    result: 'ok',
                    type: 'organic',
                    count: fertilizedOrganic,
                });
                recordOperation('fertilize', fertilizedOrganic);
            }
        }
    }

    return { normal: fertilizedNormal, organic: fertilizedOrganic };
}

async function removePlant(landIds) {
    const body = types.RemovePlantRequest.encode(types.RemovePlantRequest.create({
        land_ids: landIds.map(id => toLong(id)),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', 'RemovePlant', body);
    return types.RemovePlantReply.decode(replyBody);
}

async function upgradeLand(landId) {
    const body = types.UpgradeLandRequest.encode(types.UpgradeLandRequest.create({
        land_id: toLong(landId),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', 'UpgradeLand', body);
    return types.UpgradeLandReply.decode(replyBody);
}

async function unlockLand(landId, doShared = false) {
    const body = types.UnlockLandRequest.encode(types.UnlockLandRequest.create({
        land_id: toLong(landId),
        do_shared: !!doShared,
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', 'UnlockLand', body);
    return types.UnlockLandReply.decode(replyBody);
}

// ============ 商店 API ============

async function getShopInfo(shopId) {
    const body = types.ShopInfoRequest.encode(types.ShopInfoRequest.create({
        shop_id: toLong(shopId),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.shoppb.ShopService', 'ShopInfo', body);
    return types.ShopInfoReply.decode(replyBody);
}

async function buyGoods(goodsId, num, price) {
    const body = types.BuyGoodsRequest.encode(types.BuyGoodsRequest.create({
        goods_id: toLong(goodsId),
        num: toLong(num),
        price: toLong(price),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.shoppb.ShopService', 'BuyGoods', body);
    return types.BuyGoodsReply.decode(replyBody);
}

async function buySeed(goodsId, num, price) {
    const reply = await buyGoods(goodsId, num, price);
    const getItems = (reply.get_items || []).map(it => ({ id: toNum(it.id), count: toNum(it.count) }));
    const costItems = (reply.cost_items || []).map(it => ({ id: toNum(it.id), count: toNum(it.count) }));
    return { ok: true, getItems, costItems };
}

// ============ 牧草种子(2026-11-24 抓包 20261124-202549_牧草种子购买) ============
// 商店分工: shop2=种子商城(152种, 无牧草种子), shop18=农场商店"道具组"页签
// (牧草种子 goods_id=2129, 20金币/个 + 头像框/农家装扮)。
// 牧草种子种下 10 分钟收 牧草(7001)x20, 是饲料商店买成品(60金券)之外的官方第二途径。
const GRASS_SEED_ITEM_ID = 20040;
const GRASS_SEED_SHOP_ID = 18;
// goods_id=2129 是抓包实测值; 若服务端调整货架, buyGrassSeed 会先查 ShopInfo 校准
const GRASS_SEED_GOODS_ID_FALLBACK = 2129;
const GRASS_SEED_PRICE = 20;

async function getGrassSeedGoods() {
    const reply = await getShopInfo(GRASS_SEED_SHOP_ID);
    const goods = (reply.goods_list || []).find(g => toNum(g.item_id) === GRASS_SEED_ITEM_ID);
    if (!goods) return null;
    return {
        goodsId: toNum(goods.id),
        price: toNum(goods.price),
        limitCount: toNum(goods.limit_count),
        boughtNum: toNum(goods.bought_num),
        unlocked: goods.unlocked !== false,
        requiredLevel: (() => {
            for (const cond of goods.conds || []) {
                if (toNum(cond.type) === 1) return toNum(cond.param);
            }
            return 0;
        })(),
    };
}

async function buyGrassSeed(count = 1) {
    const n = Math.max(1, Math.min(99, Math.floor(toNum(count) || 1)));
    let goods = null;
    try {
        goods = await getGrassSeedGoods();
    } catch { /* 商店拉不到就按抓包锚点直买 */ }
    const goodsId = goods ? goods.goodsId : GRASS_SEED_GOODS_ID_FALLBACK;
    const price = goods ? goods.price : GRASS_SEED_PRICE;

    if (goods && !goods.unlocked) {
        return { ok: false, error: '牧草种子未解锁' };
    }
    if (goods && goods.limitCount > 0 && goods.boughtNum >= goods.limitCount) {
        return { ok: false, error: `牧草种子今日限购已满(${goods.boughtNum}/${goods.limitCount})` };
    }

    const state = getUserState();
    if (goods && goods.requiredLevel > 0 && state.level < goods.requiredLevel) {
        return { ok: false, error: `等级不足(需 Lv${goods.requiredLevel})` };
    }

    const reply = await buyGoods(goodsId, n, price);
    const getItems = (reply.get_items || []).map(it => ({ id: toNum(it.id), count: toNum(it.count) }));
    const costItems = (reply.cost_items || []).map(it => ({ id: toNum(it.id), count: toNum(it.count) }));
    const got = getItems.find(it => it.id === GRASS_SEED_ITEM_ID);
    log('商店', `购买牧草种子 x${n}(单价 ${price} 金币)`, {
        module: 'farm', event: '牧草种子购买', result: 'ok', count: n, price,
        got: got ? got.count : 0,
    });
    return { ok: true, goodsId, price, count: n, getItems, costItems };
}

// 牧草种子自动补货节流(内存态, 重启清零): 商店偶尔限购/断货, 别每轮巡田都试
let _grassSeedStockAt = 0;
const GRASS_SEED_STOCK_INTERVAL_MS = 30 * 60 * 1000;
// 低于 50 颗才补, 一次补到 100(种子 20 金币/颗, 100 颗 = 2000 金币, 够 2.5 牧草机容量)
const GRASS_SEED_STOCK_MIN = 50;
const GRASS_SEED_STOCK_TOPUP_TO = 100;

/**
 * 牧草种子库存自动补货("补草优先用农场种植的"上游):
 * 背包 20040 < GRASS_SEED_STOCK_MIN → shop18 买到 GRASS_SEED_STOCK_TOPUP_TO。
 * 30 分钟节流; 商店拉不到/限购/失败静默返回, 不打扰巡查日志。
 */
async function ensureGrassSeedStock() {
    const now = Date.now();
    if (now - _grassSeedStockAt < GRASS_SEED_STOCK_INTERVAL_MS) return { bought: 0, skipped: 'throttled' };
    _grassSeedStockAt = now;

    const { getBagSeeds } = require('./warehouse');
    let have = 0;
    try {
        const seeds = await getBagSeeds();
        have = (seeds.find(s => Number(s.seedId) === GRASS_SEED_ITEM_ID) || {}).count || 0;
    } catch { /* 背包读不到就不补, 下轮再试 */ }
    if (have >= GRASS_SEED_STOCK_MIN) return { bought: 0, have };

    const need = GRASS_SEED_STOCK_TOPUP_TO - have;
    try {
        const r = await buyGrassSeed(need);
        if (r.ok) {
            log('商店', `牧草种子自动补货: 背包 ${have} → +${r.count} (目标 ${GRASS_SEED_STOCK_TOPUP_TO})`, {
                module: 'farm', event: '牧草种子补货', result: 'ok', bought: r.count, have,
            });
            return { bought: r.count, have };
        }
        return { bought: 0, error: r.error };
    } catch (e) {
        return { bought: 0, error: e.message };
    }
}

// ============ 种植 ============

function encodePlantRequest(seedId, landIds, autoSlave = false) {
    const writer = protobuf.Writer.create();
    const itemWriter = writer.uint32(18).fork();
    itemWriter.uint32(8).int64(seedId);
    const idsWriter = itemWriter.uint32(18).fork();
    for (const id of landIds) {
        idsWriter.int64(id);
    }
    idsWriter.ldelim();
    if (autoSlave) itemWriter.uint32(24).bool(true);
    itemWriter.ldelim();
    return writer.finish();
}

function getPlantSizeBySeedId(seedId) {
    const plantCfg = getPlantBySeedId(toNum(seedId));
    return Math.max(1, toNum(plantCfg && plantCfg.size) || 1);
}

/**
 * 种植 - 游戏中拖动种植间隔很短，这里用 50ms
 */
// async function plantSeeds(seedId, landIds) {
async function plantSeeds(seedId, landIds, options = {}) {
    let successCount = 0;
    // for (const landId of landIds) {
    const plantedLandIds = [];
    const occupiedLandIds = new Set();
    const maxPlantCount = Math.max(0, toNum(options.maxPlantCount) || 0) || Number.POSITIVE_INFINITY;
    const pendingLandIds = new Set((Array.isArray(landIds) ? landIds : []).map(id => toNum(id)).filter(Boolean));
    const plantSize = getPlantSizeBySeedId(seedId);
    const autoSlave = plantSize > 1;
    let hadRealError = false;

    for (const rawLandId of landIds) {
        const landId = toNum(rawLandId);
        if (!landId || !pendingLandIds.has(landId)) continue;
        if (successCount >= maxPlantCount) break;
        try {
            // 2x2 作物只提交主地块，并让服务端自动选择相邻的 3 个副地块。
            // 未设置 auto_slave 时，服务端会返回 1001052「选择错误的地块格子」。
            const body = encodePlantRequest(seedId, [landId], autoSlave);
            const { body: replyBody } = await sendMsgAsync('gamepb.plantpb.PlantService', 'Plant', body);
            // types.PlantReply.decode(replyBody);
            const reply = types.PlantReply.decode(replyBody);
            const changedLands = Array.isArray(reply && reply.land) ? reply.land : [];
            const changedMap = buildLandMap(changedLands);
            const selfLand = changedMap.get(landId);
            const displayContext = getDisplayLandContext(selfLand || { id: landId }, changedMap);
            const occupiedIds = displayContext.occupiedLandIds.length > 0
                ? displayContext.occupiedLandIds
                : [landId];
            successCount++;
            plantedLandIds.push(displayContext.masterLandId || landId);
            for (const occupiedId of occupiedIds) {
                occupiedLandIds.add(occupiedId);
                pendingLandIds.delete(occupiedId);
            }
        } catch (e) {
            const errorMessage = String((e && e.message) || '');
            const isExpectedBigCropCandidateError = autoSlave
                && (errorMessage.includes('code=1001008') || errorMessage.includes('code=1001052'));
            if (!isExpectedBigCropCandidateError) {
                hadRealError = true;
                logWarn('种植', `土地#${landId} 失败: ${errorMessage}`);
            }
        }
        if (landIds.length > 1) await sleep(50);  // 50ms 间隔
    }
    return {
        planted: successCount,
        plantedLandIds,
        occupiedLandIds: [...occupiedLandIds],
        hadRealError,
    };
}

const PLANTING_STRATEGY_LABELS = {
    preferred: '优先种植种子',
    level: '最高等级作物',
    max_exp: '最大经验/时',
    max_fert_exp: '最大普通肥经验/时',
    max_profit: '最大净利润/时',
    max_fert_profit: '最大普通肥净利润/时',
    bag_priority: '背包种子优先',
};

function getPlantingStrategyLabel(strategy) {
    return PLANTING_STRATEGY_LABELS[strategy] || strategy;
}

function getPlantSeedExcludeSet() {
    return new Set((getPlantSeedExclude() || []).map(id => Number(id)).filter(id => id > 0));
}

function isPlantSeedExcluded(seedId, excludeSet = getPlantSeedExcludeSet()) {
    return excludeSet.has(Number(seedId) || 0);
}

function sortBagSeedsForPlanting(bagSeeds, priorityList) {
    const indexMap = new Map();
    const priority = Array.isArray(priorityList) ? priorityList : [];
    priority.forEach((seedId, index) => {
        const id = Number(seedId);
        if (id > 0) indexMap.set(id, index);
    });

    return [...(Array.isArray(bagSeeds) ? bagSeeds : [])].sort((a, b) => {
        const aSize = Math.max(1, Number(a.plantSize || 1));
        const bSize = Math.max(1, Number(b.plantSize || 1));
        const aLarge = aSize >= LARGE_SEED_PRIORITY_MIN_SIZE;
        const bLarge = bSize >= LARGE_SEED_PRIORITY_MIN_SIZE;
        if (aLarge !== bLarge) return aLarge ? -1 : 1;

        const aIndex = indexMap.has(a.seedId) ? indexMap.get(a.seedId) : Number.MAX_SAFE_INTEGER;
        const bIndex = indexMap.has(b.seedId) ? indexMap.get(b.seedId) : Number.MAX_SAFE_INTEGER;
        if (aIndex !== bIndex) return aIndex - bIndex;

        // 未手动排序时，大作物优先消耗，避免先种满 1x1 后再也凑不出 2x2 空地。
        if (aSize !== bSize) return bSize - aSize;

        const aLevel = Number(a.requiredLevel || 0);
        const bLevel = Number(b.requiredLevel || 0);
        if (aLevel !== bLevel) return bLevel - aLevel;

        return Number(a.seedId || 0) - Number(b.seedId || 0);
    });
}

function getBagSeedPlantCapacity(seed, availableLandCount) {
    const plantSize = Math.max(1, Number(seed && seed.plantSize || 1));
    const landFootprint = plantSize * plantSize;
    return Math.min(
        Math.max(0, Number(seed && seed.count || 0)),
        Math.floor(Math.max(0, Number(availableLandCount) || 0) / landFootprint),
    );
}

function getLargeSeedWaitKey(seedId, accountId = process.env.FARM_ACCOUNT_ID || 'default') {
    return `${String(accountId || 'default')}:${Number(seedId) || 0}`;
}

function pruneLargeSeedWaitStates(activeSeedIds, accountId = process.env.FARM_ACCOUNT_ID || 'default') {
    const activeKeys = new Set(
        (Array.isArray(activeSeedIds) ? activeSeedIds : [])
            .map(seedId => getLargeSeedWaitKey(seedId, accountId)),
    );
    for (const key of largeSeedWaitStates.keys()) {
        if (key.startsWith(`${String(accountId || 'default')}:`) && !activeKeys.has(key)) {
            largeSeedWaitStates.delete(key);
        }
    }
}

function getOrCreateLargeSeedWaitState(seed, now = Date.now(), accountId = process.env.FARM_ACCOUNT_ID || 'default') {
    const seedId = Number(seed && seed.seedId) || 0;
    const plantSize = Math.max(1, Number(seed && seed.plantSize) || 1);
    const count = Math.max(0, Number(seed && seed.count) || 0);
    const key = getLargeSeedWaitKey(seedId, accountId);
    let state = largeSeedWaitStates.get(key);

    if (!state || state.plantSize !== plantSize || count > state.lastObservedCount) {
        state = {
            seedId,
            plantSize,
            lastObservedCount: count,
            startedAt: now,
            expiresAt: now + LARGE_SEED_WAIT_MS,
            shortageLogged: false,
            timeoutLogged: false,
        };
        largeSeedWaitStates.set(key, state);
    } else {
        state.lastObservedCount = count;
    }

    return {
        ...state,
        expired: now >= state.expiresAt,
    };
}

function markLargeSeedWaitShortage(state, accountId = process.env.FARM_ACCOUNT_ID || 'default') {
    const key = getLargeSeedWaitKey(state && state.seedId, accountId);
    const current = largeSeedWaitStates.get(key);
    if (!current) return false;
    const wasLogged = !!current.shortageLogged;
    current.shortageLogged = true;
    return !wasLogged;
}

function markLargeSeedWaitTimeout(state, accountId = process.env.FARM_ACCOUNT_ID || 'default') {
    const key = getLargeSeedWaitKey(state && state.seedId, accountId);
    const current = largeSeedWaitStates.get(key);
    if (!current) return false;
    const wasLogged = !!current.timeoutLogged;
    current.timeoutLogged = true;
    return !wasLogged;
}

function resetLargeSeedWaitStates(accountId = process.env.FARM_ACCOUNT_ID || 'default') {
    const prefix = `${String(accountId || 'default')}:`;
    for (const key of largeSeedWaitStates.keys()) {
        if (key.startsWith(prefix)) largeSeedWaitStates.delete(key);
    }
}

async function plantFromBagSeeds(landsToPlant) {
    const targetLandIds = (Array.isArray(landsToPlant) ? landsToPlant : []).map(id => Number(id)).filter(id => id > 0);
    if (targetLandIds.length === 0) {
        return { remainingLandIds: [], fallbackAllowed: false, plantedLandIds: [], totalPlanted: 0, occupiedCount: 0, waitingForLargeSeed: null };
    }

    const bagSeeds = await getBagSeeds();
    const allBagSeeds = Array.isArray(bagSeeds) ? bagSeeds : [];
    const excludeSet = getPlantSeedExcludeSet();
    const bagSeedsWithCount = allBagSeeds.filter(seed => Number(seed && seed.count) > 0);
    const usableSeeds = sortBagSeedsForPlanting(
        bagSeedsWithCount.filter(seed => !isPlantSeedExcluded(seed && seed.seedId, excludeSet)),
        getBagSeedPriority(),
    );
    pruneLargeSeedWaitStates(
        usableSeeds
            .filter(seed => Math.max(1, Number(seed && seed.plantSize) || 1) >= LARGE_SEED_PRIORITY_MIN_SIZE)
            .map(seed => seed.seedId),
    );

    if (usableSeeds.length === 0) {
        const hasAnyBagSeed = bagSeedsWithCount.length > 0;
        const hasExcludedBagSeed = bagSeedsWithCount.some(seed => isPlantSeedExcluded(seed && seed.seedId, excludeSet));
        log('种植', hasAnyBagSeed
            ? (hasExcludedBagSeed ? '背包种子均已排外，准备按第二优先策略补种' : '背包中没有可用种子，准备按第二优先策略补种')
            : '背包种子已用完，准备按第二优先策略补种', {
            module: 'farm',
            event: '种植种子',
            result: 'fallback_ready',
            strategy: 'bag_priority',
        });
        return { remainingLandIds: targetLandIds, fallbackAllowed: true, plantedLandIds: [], totalPlanted: 0, occupiedCount: 0, waitingForLargeSeed: null };
    }

    let remainingLandIds = [...targetLandIds];
    let fallbackAllowed = true;
    let totalPlanted = 0;
    let occupiedCount = 0;
    let waitingForLargeSeed = null;
    const plantedLandIds = [];
    const usedSeedLogs = [];

    for (const seed of usableSeeds) {
        if (remainingLandIds.length === 0) break;

        const plantSize = Math.max(1, Number(seed.plantSize || 1));
        const isLargeSeed = plantSize >= LARGE_SEED_PRIORITY_MIN_SIZE;
        const largeSeedWaitState = isLargeSeed ? getOrCreateLargeSeedWaitState(seed) : null;
        const maxPlantCount = getBagSeedPlantCapacity(seed, remainingLandIds.length);
        if (maxPlantCount <= 0) {
            if (isLargeSeed && !largeSeedWaitState.expired) {
                waitingForLargeSeed = {
                    seedId: seed.seedId,
                    name: seed.name,
                    plantSize,
                    availableLandCount: remainingLandIds.length,
                    expiresAt: largeSeedWaitState.expiresAt,
                };
                fallbackAllowed = false;
                if (markLargeSeedWaitShortage(largeSeedWaitState)) {
                    log('种植', `${plantSize}x${plantSize} 种子「${seed.name}」需要 ${plantSize * plantSize} 块连续空地，当前仅 ${remainingLandIds.length} 块；先保留空地等待，最多等待 10 分钟`, {
                        module: 'farm',
                        event: '大种子优先等待',
                        result: 'waiting',
                        seedId: seed.seedId,
                        plantSize,
                        availableLandCount: remainingLandIds.length,
                        expiresAt: largeSeedWaitState.expiresAt,
                    });
                }
                break;
            }
            if (isLargeSeed && markLargeSeedWaitTimeout(largeSeedWaitState)) {
                log('种植', `${plantSize}x${plantSize} 种子「${seed.name}」等待超时，本轮恢复其他种子补种`, {
                    module: 'farm',
                    event: '大种子优先等待',
                    result: 'timeout',
                    seedId: seed.seedId,
                    plantSize,
                    availableLandCount: remainingLandIds.length,
                });
            }
            continue;
        }

        const result = await plantSeeds(seed.seedId, remainingLandIds, { maxPlantCount });
        const currentOccupied = (Array.isArray(result.occupiedLandIds) ? result.occupiedLandIds : []).map(Number).filter(id => id > 0);
        const currentPlantedLandIds = (Array.isArray(result.plantedLandIds) ? result.plantedLandIds : []).map(Number).filter(id => id > 0);
        if (result.planted > 0) {
            totalPlanted += result.planted;
            occupiedCount += currentOccupied.length > 0 ? currentOccupied.length : result.planted;
            plantedLandIds.push(...currentPlantedLandIds);
            remainingLandIds = remainingLandIds.filter(id => !currentOccupied.includes(id));
            usedSeedLogs.push(`${seed.name}${plantSize > 1 ? `(${plantSize}x${plantSize})` : ''}x${result.planted}`);
        }

        if (result.planted < maxPlantCount && remainingLandIds.length > 0) {
            if (isLargeSeed && result.hadRealError === false) {
                if (!largeSeedWaitState.expired) {
                    waitingForLargeSeed = {
                        seedId: seed.seedId,
                        name: seed.name,
                        plantSize,
                        availableLandCount: remainingLandIds.length,
                        expiresAt: largeSeedWaitState.expiresAt,
                    };
                    fallbackAllowed = false;
                    if (markLargeSeedWaitShortage(largeSeedWaitState)) {
                        log('种植', `${plantSize}x${plantSize} 种子「${seed.name}」暂未找到连续空地，保留 ${remainingLandIds.length} 块空地继续等待，最多再等 ${Math.max(1, Math.ceil((largeSeedWaitState.expiresAt - Date.now()) / 60000))} 分钟`, {
                            module: 'farm',
                            event: '大种子优先等待',
                            result: 'waiting',
                            seedId: seed.seedId,
                            plantSize,
                            availableLandCount: remainingLandIds.length,
                            expiresAt: largeSeedWaitState.expiresAt,
                        });
                    }
                    break;
                }
                if (markLargeSeedWaitTimeout(largeSeedWaitState)) {
                    log('种植', `${plantSize}x${plantSize} 种子「${seed.name}」等待超时，本轮恢复其他种子补种`, {
                        module: 'farm',
                        event: '大种子优先等待',
                        result: 'timeout',
                        seedId: seed.seedId,
                        plantSize,
                        availableLandCount: remainingLandIds.length,
                    });
                }
            }
            // 仅在有真正异常错误时才禁止回退（2x2 布局预期错误不阻断回退）
            const isPureLayoutFailure = result.hadRealError === false && result.planted === 0;
            if (!isPureLayoutFailure) {
                fallbackAllowed = false;
            }
            if (!isLargeSeed || result.hadRealError) {
                logWarn('种植', `背包种子 ${seed.name} 实际种植 ${result.planted}/${maxPlantCount}，${isPureLayoutFailure ? '没有满足种植条件的土地，本轮执行第二优先策略' : '为避免误购商店种子，本轮不执行第二优先策略'}`, {
                    seedId: seed.seedId,
                    requested: maxPlantCount,
                    planted: result.planted,
                });
            }
        }
    }

    if (usedSeedLogs.length > 0) {
        log('种植', `已按背包优先策略种植: ${usedSeedLogs.join('，')}`, {
            module: 'farm',
            event: '种植种子',
            result: 'ok',
            strategy: 'bag_priority',
            count: totalPlanted,
        });
    }

    return {
        remainingLandIds,
        fallbackAllowed,
        plantedLandIds: [...new Set(plantedLandIds)],
        totalPlanted,
        occupiedCount,
        waitingForLargeSeed,
    };
}

async function findBestSeed(overrideStrategy) {
    const SEED_SHOP_ID = 2;
    const shopReply = await getShopInfo(SEED_SHOP_ID);
    if (!shopReply.goods_list || shopReply.goods_list.length === 0) {
        logWarn('商店', '种子商店无商品');
        return null;
    }

    const state = getUserState();
    const available = [];
    const excludeSet = getPlantSeedExcludeSet();
    let excludedAvailableCount = 0;
    for (const goods of shopReply.goods_list) {
        if (!goods.unlocked) continue;

        const seedId = toNum(goods.item_id);
        if (isPlantSeedExcluded(seedId, excludeSet)) {
            excludedAvailableCount++;
            continue;
        }

        let meetsConditions = true;
        let requiredLevel = 0;
        const conds = goods.conds || [];
        for (const cond of conds) {
            if (toNum(cond.type) === 1) {
                requiredLevel = toNum(cond.param);
                if (state.level < requiredLevel) {
                    meetsConditions = false;
                    break;
                }
            }
        }
        if (!meetsConditions) continue;

        const limitCount = toNum(goods.limit_count);
        const boughtNum = toNum(goods.bought_num);
        if (limitCount > 0 && boughtNum >= limitCount) continue;

        available.push({
            goods,
            goodsId: toNum(goods.id),
            seedId,
            price: toNum(goods.price),
            requiredLevel,
        });
    }

    if (available.length === 0) {
        logWarn('商店', excludedAvailableCount > 0 ? '没有可购买且未排外的种子' : '没有可购买的种子');
        return null;
    }

    // 按策略排序
    const strategy = overrideStrategy || getPlantingStrategy();
    const analyticsSortByMap = {
        max_exp: 'exp',
        max_fert_exp: 'fert',
        max_profit: 'profit',
        max_fert_profit: 'fert_profit',
    };
    const analyticsSortBy = analyticsSortByMap[strategy];
    if (analyticsSortBy) {
        try {
            const rankings = getPlantRankings(analyticsSortBy);
            const availableBySeedId = new Map(available.map(a => [a.seedId, a]));
            for (const row of rankings) {
                const seedId = Number(row && row.seedId) || 0;
                if (seedId <= 0) continue;
                const lv = Number(row && row.level);
                if (Number.isFinite(lv) && lv > state.level) continue;
                const found = availableBySeedId.get(seedId);
                if (found) return found;
            }
            logWarn('商店', `策略 ${strategy} 未找到可购买作物，回退最高等级`);
        } catch (e) {
            logWarn('商店', `策略 ${strategy} 计算失败: ${e.message}，回退最高等级`);
        }
        available.sort((a, b) => b.requiredLevel - a.requiredLevel);
        return available[0];
    }
    
    // 偏好模式
    if (strategy === 'preferred') {
        const preferred = getPreferredSeed();
        if (preferred > 0) {
            const found = available.find(a => a.seedId === preferred);
            if (found) return found;
            logWarn('商店', `优先种子 ${preferred} 当前不可购买，回退自动选择`);
        }
        // 如果偏好未找到或未设置，回退到默认（等级最高）
        available.sort((a, b) => b.requiredLevel - a.requiredLevel);
    }
    // 最高等级模式
    else if (strategy === 'level') {
        available.sort((a, b) => b.requiredLevel - a.requiredLevel);
    } 
    // 默认
    else {
        available.sort((a, b) => b.requiredLevel - a.requiredLevel);
    }

    return available[0];
}

async function getAvailableSeeds() {
    const SEED_SHOP_ID = 2;
    const state = getUserState();
    let list = [];
    
    try {
        const shopReply = await getShopInfo(SEED_SHOP_ID);
        if (shopReply.goods_list) {
            for (const goods of shopReply.goods_list) {
                // 不再过滤不可用的种子，而是返回给前端展示状态
                let requiredLevel = 0;
                for (const cond of goods.conds || []) {
                    if (toNum(cond.type) === 1) requiredLevel = toNum(cond.param);
                }
                
                const limitCount = toNum(goods.limit_count);
                const boughtNum = toNum(goods.bought_num);
                const isSoldOut = limitCount > 0 && boughtNum >= limitCount;
    
                list.push({
                    seedId: toNum(goods.item_id),
                    goodsId: toNum(goods.id),
                    name: getPlantNameBySeedId(toNum(goods.item_id)),
                    price: toNum(goods.price),
                    requiredLevel,
                    locked: !goods.unlocked || state.level < requiredLevel,
                    soldOut: isSoldOut,
                });
            }
        }
    } catch (e) {
        const wsErr = getWsErrorState();
        if (!wsErr || Number(wsErr.code) !== 400) {
            logWarn('商店', `获取商店失败: ${e.message}，使用本地备选列表`);
        }
    }

    // 如果商店请求失败或为空，使用本地配置
    if (list.length === 0) {
        const allSeeds = getAllSeeds();
        list = allSeeds.map(s => ({
            ...s,
            goodsId: 0,
            price: null, // 未知价格
            requiredLevel: null, // 未知等级
            unknownMeta: true,
            locked: false,
            soldOut: false,
        }));
    }
    return list.sort((a, b) => {
        const av = (a.requiredLevel === null || a.requiredLevel === undefined) ? 9999 : a.requiredLevel;
        const bv = (b.requiredLevel === null || b.requiredLevel === undefined) ? 9999 : b.requiredLevel;
        return av - bv;
    });
}

async function getLandsDetail() {
    try {
        const landsReply = await getAllLands();
        if (!landsReply.lands) return { lands: [], summary: {} };
        //const status = analyzeLands(landsReply.lands);
        const nowSec = getServerTimeSec();
        const lands = [];
        const landsMap = buildLandMap(landsReply.lands);

        for (const land of landsReply.lands) {
            const id = toNum(land.id);
            const level = toNum(land.level);
            const maxLevel = toNum(land.max_level);
            const landsLevel = toNum(land.lands_level);
            const landSize = toNum(land.land_size);
            const couldUnlock = !!land.could_unlock;
            const couldUpgrade = !!land.could_upgrade;
            // 服务端 2026-11-02 起不再下发 could_upgrade: 自己按 level/max_level + #8 条件判断
            const upgradeState = resolveLandUpgradeState(land);
            const canUpgrade = upgradeState.upgradable;
            const upgradeCostText = formatLandUpgradeCost(upgradeState);
            const upgradeBlockedReason = upgradeState.missing.join('；');
            const {
                sourceLand,
                occupiedByMaster,
                masterLandId,
                occupiedLandIds,
            } = getDisplayLandContext(land, landsMap);
            // 升级相关字段(自己农场独有)由这里补上, 公共字段交给 land-view
            const upgradeFields = { maxLevel, landsLevel, landSize, couldUnlock, couldUpgrade, canUpgrade, upgradeCostText, upgradeBlockedReason };
            const context = { occupiedByMaster, masterLandId, occupiedLandIds };

            if (!land.unlocked) {
                lands.push({ ...buildLockedLand({ id, level }), ...upgradeFields });
                continue;
            }
            const plant = sourceLand && sourceLand.plant;
            if (!plant || !plant.phases || plant.phases.length === 0) {
                lands.push({ ...buildEmptyLand({ id, level, phaseName: '空地', context }), ...upgradeFields });
                continue;
            }
            const currentPhase = getCurrentPhase(plant.phases, false, '');
            if (!currentPhase) {
                lands.push({ ...buildEmptyLand({ id, level, phaseName: '', context }), ...upgradeFields });
                continue;
            }

            const plantId = toNum(plant.id);
            const planted = buildPlantedLand({
                id,
                level,
                plant,
                context,
                currentPhase,
                nowSec,
                usePhaseTimers: true,
                // 自己的农场: 成熟=可收、枯死=dead, 其余都在生长
                resolveStatus: (phaseVal) => {
                    if (phaseVal === PlantPhase.MATURE) return 'harvestable';
                    if (phaseVal === PlantPhase.DEAD) return 'dead';
                    return 'growing';
                },
            });
            // 占位植物(29999): 整块跳过
            if (!planted) continue;

            const mutantConfigIds = Array.isArray(plant.mutant_config_ids) ? plant.mutant_config_ids : [];
            // 变异检测: 合并植物级与阶段级 mutant_config_id, 按服务端枚举精确解析。
            const mutationInfo = resolveMutationInfo(plantId, mutantConfigIds, plant.phases);

            lands.push({
                ...planted,
                stealable: !!plant.stealable,
                isMutant: mutationInfo ? mutationInfo.isMutant : false,
                isGolden: mutationInfo ? mutationInfo.isGolden : isGoldenPlant(plantId),
                mutationType: mutationInfo ? mutationInfo.mutationType : null,
                mutationQuality: mutationInfo ? mutationInfo.mutationQuality : null,
                mutationKey: mutationInfo ? mutationInfo.mutationKey : null,
                mutationEffect: mutationInfo ? mutationInfo.mutationEffect : null,
                mutationIcon: mutationInfo ? mutationInfo.mutationIcon : null,
                mutationColor: mutationInfo ? mutationInfo.mutationColor : null,
                mutationDescription: mutationInfo ? mutationInfo.mutationDescription : null,
                mutations: mutationInfo && Array.isArray(mutationInfo.mutations) ? mutationInfo.mutations : [],
                ...upgradeFields,
            });
        }

        return {
            lands,
            summary: summarizeLandDetails(lands),
            // 棋盘要用**原始**地块算: 化简后的 lands 里副地块已经被主地块的作物数据覆盖,
            // 分组关系(slave_land_ids)只剩主地块这一份, 拿它算会和实际格子位置对不上
            board: buildLandBoard(landsReply.lands),
        };
    } catch {
        return { lands: [], summary: {} };
    }
}

async function autoPlantEmptyLands(deadLandIds, emptyLandIds) {
    const landsToPlant = [...emptyLandIds];
    const state = getUserState();

    // 1. 铲除枯死/收获残留植物（一键操作）
    if (deadLandIds.length > 0) {
        try {
            await removePlant(deadLandIds);
            log('铲除', `已铲除 ${deadLandIds.length} 块 (${deadLandIds.join(',')})`, {
                module: 'farm', event: '铲除植物', result: 'ok', count: deadLandIds.length
            });
            landsToPlant.push(...deadLandIds);
        } catch (e) {
            logWarn('铲除', `批量铲除失败: ${e.message}`, {
                module: 'farm', event: '铲除植物', result: 'error'
            });
            // 失败时仍然尝试种植
            landsToPlant.push(...deadLandIds);
        }
    }

    if (landsToPlant.length === 0) return;

    // ===== 图鉴激活计划(优先) =====
    // 用户口径: 没激活的图鉴优先种, 但一次只买 1 颗、只占 1 块地, 且同一个目标只种一次
    // (图鉴要收到手才激活, 反复种是白花钱)。种完的地从本轮空地里扣掉, 剩下的照原策略种。
    try {
        // 懒加载: illustrated-plan 会反过来 require 本模块(买种子/种植/商店), 顶层互相 require 会成环
        const illustratedPlan = require('./illustrated-plan');
        const planMode = illustratedPlan.normalizeMode(getIllustratedPlanMode());
        if (planMode !== 'off') {
            const plan = await illustratedPlan.runPlanOnce({
                accountId: process.env.FARM_ACCOUNT_ID || '',
                mode: planMode,
                emptyLandIds: landsToPlant,
                level: toNum(state && state.level) || 0,
            });
            const usedLandIds = (plan && plan.planted ? plan.planted : [])
                .flatMap(p => (Array.isArray(p.landIds) && p.landIds.length ? p.landIds : [p.landId]))
                .map(toNum).filter(Boolean);
            if (usedLandIds.length) {
                for (const id of usedLandIds) {
                    const idx = landsToPlant.indexOf(id);
                    if (idx >= 0) landsToPlant.splice(idx, 1);
                }
            }
            if (plan && plan.planted && plan.planted.length) {
                log('图鉴', `图鉴计划: 本轮占用 ${usedLandIds.length} 块地种未激活图鉴, 剩余 ${landsToPlant.length} 块走正常策略`, {
                    module: 'farm', event: '图鉴计划', result: 'ok', plantedCount: plan.planted.length,
                });
            }
            if (plan && !plan.ok && plan.reason) {
                logWarn('图鉴', `图鉴计划跳过: ${plan.reason}`, { module: 'farm', event: '图鉴计划', result: 'skip' });
            }
        }
    } catch (e) {
        logWarn('图鉴', `图鉴计划异常(不影响正常种植): ${String((e && e.message) || e).slice(0, 80)}`, {
            module: 'farm', event: '图鉴计划', result: 'error',
        });
    }
    if (landsToPlant.length === 0) return;

    const accountStrategy = String(getPlantingStrategy() || '').trim();

    // 背包种子优先策略
    if (accountStrategy === 'bag_priority') {
        let bagResult;
        try {
            bagResult = await plantFromBagSeeds(landsToPlant);
        } catch (e) {
            logWarn('种植', `读取背包种子失败，本轮跳过第二优先策略以避免误购: ${e.message}`, {
                module: 'farm',
                event: '种植种子',
                result: 'bag_load_error',
            });
            return { plantedLands: [] };
        }

        const plantedLands = bagResult.plantedLandIds || [];
        
        // 如果允许回退且有剩余空地，使用第二优先策略补种
        if (bagResult.fallbackAllowed && bagResult.remainingLandIds.length > 0) {
            const fallbackStrategy = getBagSeedFallbackStrategy() || 'level';
            log('种植', `开始按第二优先策略"${getPlantingStrategyLabel(fallbackStrategy)}"补种剩余空地`, {
                module: 'farm',
                event: '种植种子',
                result: 'fallback_start',
                strategy: fallbackStrategy,
                remainingCount: bagResult.remainingLandIds.length,
            });
            const shopResult = await plantFromShop(bagResult.remainingLandIds, state, fallbackStrategy);
            plantedLands.push(...(shopResult.plantedLands || []));
        }

        // 施肥
        if (plantedLands.length > 0) {
            await runFertilizerByConfig(plantedLands);
        }
        return;
    }

    // 其他策略：从商店购买种植
    const shopResult = await plantFromShop(landsToPlant, state);
    if (shopResult.plantedLands && shopResult.plantedLands.length > 0) {
        await runFertilizerByConfig(shopResult.plantedLands);
    }
}

async function plantFromShop(landsToPlant, state, overrideStrategy) {
    // 2. 查询种子商店
    let bestSeed;
    try {
        bestSeed = await findBestSeed(overrideStrategy);
    } catch (e) {
        logWarn('商店', `查询失败: ${e.message}`);
        return { plantedLands: [] };
    }
    if (!bestSeed) return { plantedLands: [] };

    const seedName = getPlantNameBySeedId(bestSeed.seedId);
    const growTime = getPlantGrowTime(1020000 + (bestSeed.seedId - 20000));  // 转换为植物ID
    const growTimeStr = growTime > 0 ? ` 生长${formatGrowTime(growTime)}` : '';
    const plantSize = getPlantSizeBySeedId(bestSeed.seedId);
    const landFootprint = plantSize * plantSize;
    log('商店', `最佳种子: ${seedName} (${bestSeed.seedId}) 价格=${bestSeed.price}金币${growTimeStr}`, {
        module: 'warehouse', event: '选择种子', seedId: bestSeed.seedId, price: bestSeed.price
    });

    // 3. 购买
    let needCount = landsToPlant.length;
    if (landFootprint > 1) {
        needCount = Math.floor(landsToPlant.length / landFootprint);
        if (needCount <= 0) {
            log('种植', `${seedName} 需要至少 ${landFootprint} 块空地才能合并种植，当前仅 ${landsToPlant.length} 块可用，已跳过`, {
                module: 'farm',
                event: '种植种子',
                result: 'skip',
                seedId: bestSeed.seedId,
                landFootprint,
                emptyCount: landsToPlant.length,
            });
            // ⚠ 必须返回和函数约定一致的对象: 调用方会直接读 shopResult.plantedLands,
            //   裸 return 会让它抛 TypeError, 被上层 catch 吞成一条警告, 整轮种植静默中断
            return { plantedLands: [] };
        }
    }
    const totalCost = bestSeed.price * needCount;
    if (totalCost > state.gold) {
        logWarn('商店', `金币不足! 需要 ${totalCost} 金币, 当前 ${state.gold} 金币`, {
            module: 'farm', event: '购买种子跳过', result: 'insufficient_gold', need: totalCost, current: state.gold
        });
        const canBuy = Math.floor(state.gold / bestSeed.price);
        if (canBuy <= 0) return { plantedLands: [] };
        // landsToPlant = landsToPlant.slice(0, canBuy);
        // log('商店', `金币有限，只种 ${canBuy} 块地`);
        needCount = canBuy;
        log('商店', plantSize > 1 ? `金币有限，只尝试种植 ${canBuy} 组 ${plantSize}x${plantSize} 作物` : `金币有限，只种 ${canBuy} 块地`);
    }


    let actualSeedId = bestSeed.seedId;
    try {
        const buyReply = await buyGoods(bestSeed.goodsId, needCount, bestSeed.price);
        if (buyReply.get_items && buyReply.get_items.length > 0) {
            const gotItem = buyReply.get_items[0];
            const gotId = toNum(gotItem.id);
            if (gotId > 0) actualSeedId = gotId;
        }
        if (buyReply.cost_items) {
            for (const item of buyReply.cost_items) {
                state.gold -= toNum(item.count);
            }
        }
        const boughtName = getPlantNameBySeedId(actualSeedId);
        //log('购买', `已购买 ${boughtName}种子 x${landsToPlant.length}, 花费 ${bestSeed.price * landsToPlant.length} 金币`, {
        log('购买', `已购买 ${boughtName}种子 x${needCount}, 花费 ${bestSeed.price * needCount} 金币`, {
            module: 'warehouse',
            event: '购买种子',
            result: 'ok',
            seedId: actualSeedId,
            // count: landsToPlant.length,
            // cost: bestSeed.price * landsToPlant.length,
            count: needCount,
            cost: bestSeed.price * needCount,
        });
    } catch (e) {
        logWarn('购买', e.message);
        return { plantedLands: [] };
    }

    // 4. 种植（逐块拖动，间隔50ms）
    let plantedLands = [];
    try {
        const { planted, plantedLandIds, occupiedLandIds } = await plantSeeds(actualSeedId, landsToPlant, { maxPlantCount: needCount });
        const occupiedCount = occupiedLandIds.length > 0 ? occupiedLandIds.length : planted;
        log('种植', plantSize > 1
            ? `已种植 ${planted} 组 ${plantSize}x${plantSize} 作物，占用 ${occupiedCount} 块地 (${occupiedLandIds.join(',')})`
            : `已在 ${planted} 块地种植 (${landsToPlant.slice(0, planted).join(',')})`, {
            module: 'farm',
            event: '种植种子',
            result: 'ok',
            seedId: actualSeedId,
            count: planted,
            occupiedCount,
        });
        if (planted > 0) {
            plantedLands = plantedLandIds;
        }
    } catch (e) {
        logWarn('种植', e.message);
    }

    return { plantedLands };
}

/**
 * 解析土地升级条件 (实测 20261102-110136 抓包: AllLands #8)
 *   #1 = 条件类型(1)   #2 = 需要的农场主等级   #3 = repeated {#1 物品ID, #2 数量}
 * 物品 1001 = 金币, 1005 = 金豆豆
 *
 * ⚠ 2026-11-02 起服务端**不再下发 could_upgrade(#6)**: 满级地块没有 #8,
 *   未满级地块带 #8 但不等于"能升级"(等级/货币可能不够), 所以必须自己判断。
 */
const LAND_COST_ITEM_LABELS = { 1001: '金币', 1005: '金豆豆' };

function parseLandUpgradeCondition(condition) {
    if (!condition || typeof condition !== 'object') return null;
    const type = toNum(condition.type);
    const needLevel = toNum(condition.need_level);
    const costs = [];
    for (const item of (Array.isArray(condition.costs) ? condition.costs : [])) {
        const itemId = toNum(item && item.item_id);
        const amount = toNum(item && item.amount);
        if (!itemId || amount <= 0) continue;
        costs.push({ itemId, amount, name: LAND_COST_ITEM_LABELS[itemId] || `物品#${itemId}` });
    }
    if (!needLevel && !costs.length) return null;
    return { type, needLevel, costs };
}

/** 玩家当前持有的货币 (金币/金豆豆与条件物品 ID 对齐) */
function getLandCostBalance(itemId) {
    const state = getUserState() || {};
    if (itemId === 1001) return toNum(state.gold);
    if (itemId === 1005) return toNum(state.goldBean);
    return 0;
}

/**
 * 土地当前是否真的可以升级: 未满级 + 等级达标 + 货币足够。
 * 返回 { upgradable, level, maxLevel, needLevel, costs, missing: [...] }
 */
function resolveLandUpgradeState(land) {
    const level = toNum(land && land.level);
    const maxLevel = toNum(land && land.max_level);
    const cond = parseLandUpgradeCondition(land && land.upgrade_condition);
    const missing = [];
    if (!land || !land.unlocked) return { upgradable: false, level, maxLevel, needLevel: 0, costs: [], missing: ['未解锁'] };
    if (maxLevel <= 0 || level >= maxLevel) {
        return { upgradable: false, level, maxLevel, needLevel: 0, costs: [], missing: ['已满级'] };
    }
    const playerLevel = toNum((getUserState() || {}).level);
    if (cond && cond.needLevel > 0 && playerLevel < cond.needLevel) {
        missing.push(`需农场主 Lv${cond.needLevel}(当前 ${playerLevel})`);
    }
    for (const cost of (cond ? cond.costs : [])) {
        const have = getLandCostBalance(cost.itemId);
        if (have < cost.amount) {
            missing.push(`${cost.name}不足(需 ${cost.amount}, 现有 ${have})`);
        }
    }
    return {
        upgradable: missing.length === 0,
        level,
        maxLevel,
        needLevel: cond ? cond.needLevel : 0,
        costs: cond ? cond.costs : [],
        missing,
    };
}

/** 升级条件的可读文本: "Lv125 + 金币 1亿 + 金豆豆 11350" */
function formatLandUpgradeCost(upgradeState) {
    if (!upgradeState) return '';
    const parts = [];
    if (upgradeState.needLevel > 0) parts.push(`农场主 Lv${upgradeState.needLevel}`);
    for (const cost of (upgradeState.costs || [])) {
        parts.push(`${cost.name} ${cost.amount}`);
    }
    return parts.join(' + ');
}

function getCurrentPhase(phases, debug, landLabel) {
    if (!phases || phases.length === 0) return null;

    const nowSec = getServerTimeSec();

    if (debug) {
        console.warn(`    ${landLabel} 服务器时间=${nowSec} (${new Date(nowSec * 1000).toLocaleTimeString()})`);
        for (let i = 0; i < phases.length; i++) {
            const p = phases[i];
            const bt = toTimeSec(p.begin_time);
            const phaseName = PHASE_NAMES[p.phase] || `阶段${p.phase}`;
            const diff = bt > 0 ? (bt - nowSec) : 0;
            const diffStr = diff > 0 ? `(未来 ${diff}s)` : diff < 0 ? `(已过 ${-diff}s)` : '';
            console.warn(`    ${landLabel}   [${i}] ${phaseName}(${p.phase}) begin=${bt} ${diffStr} dry=${toTimeSec(p.dry_time)} weed=${toTimeSec(p.weeds_time)} insect=${toTimeSec(p.insect_time)}`);
        }
    }

    for (let i = phases.length - 1; i >= 0; i--) {
        const beginTime = toTimeSec(phases[i].begin_time);
        if (beginTime > 0 && beginTime <= nowSec) {
            if (debug) {
                console.warn(`    ${landLabel}   → 当前阶段: ${PHASE_NAMES[phases[i].phase] || phases[i].phase}`);
            }
            return phases[i];
        }
    }

    if (debug) {
        console.warn(`    ${landLabel}   → 所有阶段都在未来，使用第一个: ${PHASE_NAMES[phases[0].phase] || phases[0].phase}`);
    }
    return phases[0];
}

function analyzeLands(lands) {
    const result = {
        harvestable: [], needWater: [], needWeed: [], needBug: [],
        growing: [], empty: [], dead: [], unlockable: [], upgradable: [],
    };

    const nowSec = getServerTimeSec();
    const debug = isFirstFarmCheck;
    const landsMap = buildLandMap(lands);

    for (const land of lands) {
        const id = toNum(land.id);
        if (!land.unlocked) {
            if (land.could_unlock) {
                result.unlockable.push(id);
            }
            continue;
        }
        // 服务端已不下发 could_upgrade(#6): 以 level < max_level + 条件(等级/货币)为准
        if (resolveLandUpgradeState(land).upgradable) {
            result.upgradable.push(id);
        }

        if (isOccupiedSlaveLand(land, landsMap)) {
            continue;
        }

        const plant = land.plant;
        if (!plant || !plant.phases || plant.phases.length === 0) {
            result.empty.push(id);
            continue;
        }

        const plantName = plant.name || '未知作物';
        const landLabel = `土地#${id}(${plantName})`;

        const currentPhase = getCurrentPhase(plant.phases, debug, landLabel);
        if (!currentPhase) {
            result.empty.push(id);
            continue;
        }
        const phaseVal = currentPhase.phase;

        if (phaseVal === PlantPhase.DEAD) {
            result.dead.push(id);
            continue;
        }

        if (phaseVal === PlantPhase.MATURE) {
            result.harvestable.push(id);
            continue;
        }

        const dryNum = toNum(plant.dry_num);
        const dryTime = toTimeSec(currentPhase.dry_time);
        if (dryNum > 0 || (dryTime > 0 && dryTime <= nowSec)) {
            result.needWater.push(id);
        }

        const weedsTime = toTimeSec(currentPhase.weeds_time);
        const hasWeeds = (plant.weed_owners && plant.weed_owners.length > 0) || (weedsTime > 0 && weedsTime <= nowSec);
        if (hasWeeds) {
            result.needWeed.push(id);
        }

        const insectTime = toTimeSec(currentPhase.insect_time);
        const hasBugs = (plant.insect_owners && plant.insect_owners.length > 0) || (insectTime > 0 && insectTime <= nowSec);
        if (hasBugs) {
            result.needBug.push(id);
        }

        result.growing.push(id);
    }

    return result;
}

function buildLandMap(lands) {
    const map = new Map();
    const list = Array.isArray(lands) ? lands : [];
    for (const land of list) {
        const id = toNum(land && land.id);
        if (id > 0) map.set(id, land);
    }
    return map;
}

function getLandLifecycleState(land) {
    if (!land) return 'unknown';
    const plant = land.plant;
    if (!plant || !Array.isArray(plant.phases) || plant.phases.length === 0) {
        return 'empty';
    }

    const currentPhase = getCurrentPhase(plant.phases, false, '');
    if (!currentPhase) return 'empty';

    const phaseVal = toNum(currentPhase.phase);
    if (phaseVal === PlantPhase.DEAD) return 'dead';
    if (phaseVal === PlantPhase.UNKNOWN) return 'empty';
    if (phaseVal >= PlantPhase.SEED && phaseVal <= PlantPhase.MATURE) return 'growing';
    return 'unknown';
}

function classifyHarvestedLandsByMap(landIds, landsMap) {
    const removable = [];
    const growing = [];
    const unknown = [];
    for (const id of landIds) {
        const land = landsMap.get(id);
        if (!land) {
            unknown.push(id);
            continue;
        }
        const state = getLandLifecycleState(land);
        if (state === 'dead' || state === 'empty') {
            removable.push(id);
            continue;
        }
        if (state === 'growing') {
            growing.push(id);
            continue;
        }
        unknown.push(id);
    }
    return { removable, growing, unknown };
}

/**
 * 2x2(4x4) 作物整组空出时，**副地块既不在 empty 里也不在 dead 里**：
 * analyzeLands 在作物还在时会把它们当"被主地块占用的副地块"跳过，收获也只回主地块。
 * 若只把主地块放回待种列表，这一轮就只有 1 块空地 → 2x2 种子判定
 * "需要 4 块连续空地"失败，直接进入最长 10 分钟的等待。
 *
 * 契约：`releasedMasterIds` 是待检查的作物主地块；`lands` 是地块快照。
 * 主地块只有满足下列之一才算"整组空出"：快照里已是空/枯，或在 `trustedMasterIds`
 * （本轮已经确认收获/铲除的地块，快照是操作前的旧状态）。
 * 优先用快照里的 slave_land_ids，取不到再用 master_land_id 反查；副地块自身必须已是空地。
 */
function collectReleasedLandGroupIds(releasedMasterIds, lands, options = {}) {
    const masterIds = new Set((Array.isArray(releasedMasterIds) ? releasedMasterIds : []).map(id => toNum(id)).filter(Boolean));
    const list = Array.isArray(lands) ? lands : [];
    if (masterIds.size === 0 || list.length === 0) return [];
    const trustedMasterIds = new Set((Array.isArray(options.trustedMasterIds) ? options.trustedMasterIds : [])
        .map(id => toNum(id)).filter(Boolean));

    const stateById = new Map();
    for (const land of list) {
        const landId = toNum(land && land.id);
        if (landId) stateById.set(landId, getLandLifecycleState(land));
    }
    // 副地块自己必须也已经是空地, 否则说明这组作物还没整组空出来
    const isFreeLand = (landId) => stateById.get(landId) === 'empty';

    // 主地块整组还没空出来时不能回收(否则会把仍在生长的 2x2 副地块当空地)
    const releasedMasters = new Set();
    for (const landId of masterIds) {
        if (trustedMasterIds.has(landId) || stateById.get(landId) === 'dead' || isFreeLand(landId)) {
            releasedMasters.add(landId);
        }
    }
    if (releasedMasters.size === 0) return [];

    const released = new Set();
    for (const land of list) {
        const landId = toNum(land && land.id);
        if (!landId) continue;
        if (releasedMasters.has(landId)) {
            // 主地块自带的 slave_land_ids（最可靠）
            for (const slaveId of getSlaveLandIds(land)) {
                if (!releasedMasters.has(slaveId) && isFreeLand(slaveId)) released.add(slaveId);
            }
            continue;
        }
        // 反查 master_land_id（服务端收获后会把主地块的 slave_land_ids 清空）
        const masterLandId = toNum(land && land.master_land_id);
        if (masterLandId && releasedMasters.has(masterLandId) && isFreeLand(landId)) {
            released.add(landId);
        }
    }
    return [...released];
}

function getLandPlantSize(land) {
    const cfg = getPlantById(toNum(land && land.plant && land.plant.id));
    return Math.max(1, toNum(cfg && cfg.size) || 1);
}

/**
 * 本轮空出/枯死的地块里有没有大作物(2x2 及以上)。
 * 小作物不占副地块, 不需要为此多拉一次地块状态。
 */
function hasLargeCropAmong(landIds, lands) {
    const ids = new Set((Array.isArray(landIds) ? landIds : []).map(id => toNum(id)).filter(Boolean));
    if (ids.size === 0) return false;
    return (Array.isArray(lands) ? lands : []).some(land => {
        const landId = toNum(land && land.id);
        if (!landId || !ids.has(landId)) return false;
        return getLandPlantSize(land) >= LARGE_SEED_PRIORITY_MIN_SIZE || getSlaveLandIds(land).length > 0;
    });
}

/**
 * 收获/铲除让整组大作物空出时，补出同组副地块（已排除 dead/empty 里已有的地块）。
 * `allowRefresh` 时才在必要时补拉一次 AllLands：服务端收获后会清空主地块的
 * slave_land_ids，只能靠操作后的快照按 master_land_id 反查。
 */
async function resolveReleasedLargeCropLandIds(deadLandIds, emptyLandIds, options = {}) {
    const knownLandIds = [...deadLandIds, ...emptyLandIds];
    let released = collectReleasedLandGroupIds(knownLandIds, options.lands, {
        trustedMasterIds: options.trustedMasterIds,
    });
    if (released.length === 0 && options.allowRefresh) {
        try {
            const latestLandsReply = await getAllLands();
            released = collectReleasedLandGroupIds(knownLandIds, latestLandsReply && latestLandsReply.lands);
        } catch (e) {
            logWarn('种植', `收获后地块状态补拉失败: ${e.message}`, {
                module: 'farm',
                event: '种植种子',
                result: 'error',
            });
        }
    }
    const knownSet = new Set(knownLandIds);
    return released.filter(id => !knownSet.has(id));
}

async function resolveRemovableHarvestedLands(harvestedLandIds, harvestReply) {
    const ids = Array.isArray(harvestedLandIds) ? harvestedLandIds.filter(Boolean) : [];
    if (ids.length === 0) {
        return { removable: [], growing: [], fallbackRemoved: 0 };
    }

    const replyMap = buildLandMap(harvestReply && harvestReply.land);
    const firstPass = classifyHarvestedLandsByMap(ids, replyMap);
    const removable = [...firstPass.removable];
    const growing = [...firstPass.growing];
    let unknown = [...firstPass.unknown];
    let fallbackRemoved = 0;

    if (unknown.length > 0) {
        try {
            const latestLandsReply = await getAllLands();
            const latestMap = buildLandMap(latestLandsReply && latestLandsReply.lands);
            const secondPass = classifyHarvestedLandsByMap(unknown, latestMap);
            removable.push(...secondPass.removable);
            growing.push(...secondPass.growing);
            unknown = secondPass.unknown;
        } catch (e) {
            logWarn('农场', `收后状态补拉失败: ${e.message}`, {
                module: 'farm',
                event: '收获后状态补拉',
                result: 'error',
            });
        }
    }

    if (unknown.length > 0) {
        // 按兼容策略：不可判定时保持旧行为，继续铲除
        removable.push(...unknown);
        fallbackRemoved = unknown.length;
    }

    return {
        removable: [...new Set(removable)],
        growing: [...new Set(growing)],
        fallbackRemoved,
    };
}

async function checkFarm() {
    const state = getUserState();
    if (isCheckingFarm || !state.gid || !isAutomationOn('farm')) return false;
    if (FARM_CHECK_BREAKER.isOpen()) return false;   // 连续失败熔断中: 静默跳过
    isCheckingFarm = true;

    try {
        // 复用手动操作逻辑
        const result = await runFarmOperation('all');
        isFirstFarmCheck = false;
        return !!(result && result.hadWork);
    } catch (err) {
        // 周期任务连续失败熔断(2026-11-22 全系统防刷屏): 连挂 3 次 → 暂停30分钟
        const st = FARM_CHECK_BREAKER.failure();
        if (st === 'open') {
            logWarn('巡田', `巡田连续失败, 暂停30分钟后重试: ${err.message}`);
        } else if (!st) {
            logWarn('巡田', `检查失败: ${err.message}`);
        }
        return false;
    } finally {
        isCheckingFarm = false;
    }
}

/**
 * 手动/自动执行农场操作
 * @param {string} opType - 'all', 'harvest', 'clear', 'plant', 'upgrade'
 */
/**
 * 把分析结果拼成一行摘要, 用于农场循环日志: [收:2 草:1 空:3 长:20]
 */
function buildLandStatusSummary(status) {
    const parts = [];
    if (status.harvestable.length) parts.push(`收:${status.harvestable.length}`);
    if (status.needWeed.length) parts.push(`草:${status.needWeed.length}`);
    if (status.needBug.length) parts.push(`虫:${status.needBug.length}`);
    if (status.needWater.length) parts.push(`水:${status.needWater.length}`);
    if (status.dead.length) parts.push(`枯:${status.dead.length}`);
    if (status.empty.length) parts.push(`空:${status.empty.length}`);
    if (status.unlockable.length) parts.push(`解:${status.unlockable.length}`);
    if (status.upgradable.length) parts.push(`升:${status.upgradable.length}`);
    parts.push(`长:${status.growing.length}`);
    return parts;
}

/**
 * 除草 / 除虫 / 浇水。串行执行以降低并发压力。
 * 自动模式(all)下受"不除自己草虫"开关控制; 手动 clear 不受影响。
 */
async function runWeedBugWater(status, opType, actions) {
    const skipOwnWeedBug = opType === 'all' && isAutomationOn('skip_own_weed_bug');

    const steps = [
        { list: status.needWeed, skip: skipOwnWeedBug, fn: () => weedOut(status.needWeed), label: '除草', tag: '除草', record: 'weed' },
        { list: status.needBug, skip: skipOwnWeedBug, fn: () => insecticide(status.needBug), label: '除虫', tag: '除虫', record: 'bug' },
        { list: status.needWater, skip: false, fn: () => waterLand(status.needWater), label: '浇水', tag: '浇水', record: 'water' },
    ];
    for (const step of steps) {
        if (step.list.length === 0 || step.skip) continue;
        try {
            await step.fn();
            actions.push(`${step.label}${step.list.length}`);
            recordOperation(step.record, step.list.length);
        } catch (e) {
            logWarn(step.tag, e.message);
        }
    }
}

/**
 * 资本模式: 即将成熟前提前放狗, 收获时上阵。
 * @param phase 'beforeHarvest' 收获前的"快成熟就放狗" / 'onHarvest' 真要收获时上阵
 */
async function runCapitalModeDog(phase, lands = []) {
    try {
        const capCfg = getCapitalModeConfig();
        if (!capCfg.enabled || !capCfg.selectedDogId) return;
        const dogName = DOG_TYPE_NAMES[capCfg.selectedDogId] || capCfg.selectedDogId;

        if (phase === 'onHarvest') {
            log('宠物', `资本模式: 即将收获, 自动上阵 ${dogName}`);
            await deployDog(capCfg.selectedDogId);
            return;
        }

        if (!capCfg.secondsBeforeMature || capCfg.secondsBeforeMature <= 0) return;
        const nowSec = getServerTimeSec();
        let soonestRemain = null;
        for (const land of lands) {
            if (!land.plant || !land.plant.phases) continue;
            const maturePhase = land.plant.phases.find(p => toNum(p.phase) === PlantPhase.MATURE);
            if (!maturePhase) continue;
            const matureTime = toTimeSec(maturePhase.begin_time);
            if (!matureTime || matureTime <= nowSec) continue;
            const remainSec = matureTime - nowSec;
            if (remainSec > capCfg.secondsBeforeMature) continue;
            if (soonestRemain === null || remainSec < soonestRemain) soonestRemain = remainSec;
        }
        if (soonestRemain !== null) {
            log('宠物', `资本模式: 余${soonestRemain}秒成熟, 自动上阵 ${dogName}`);
            await deployDog(capCfg.selectedDogId);
        }
    } catch (e) {
        const label = phase === 'onHarvest' ? '上阵失败' : '提前放狗失败';
        log('宠物', `资本模式: ${label} ${e.message || e}`);
    }
}

/**
 * 收获全部成熟作物, 并检测本次收获到的变异作物。
 * @returns { harvestedLandIds, harvestReply }
 */
async function runHarvest(status, opType, actions) {
    if (status.harvestable.length === 0) {
        return { harvestedLandIds: [], harvestReply: null };
    }
    await runCapitalModeDog('onHarvest');

    try {
        const harvestReply = await harvest(status.harvestable);
        log('收获', `收获完成 ${status.harvestable.length} 块土地`, {
            module: 'farm',
            event: '收获作物',
            result: 'ok',
            count: status.harvestable.length,
            landIds: [...status.harvestable],
        });
        actions.push(`收获${status.harvestable.length}`);
        recordOperation('harvest', status.harvestable.length);

        logHarvestedMutants(harvestReply);

        networkEvents.emit('farmHarvested', {
            count: status.harvestable.length,
            landIds: [...status.harvestable],
            opType,
        });
        return { harvestedLandIds: [...status.harvestable], harvestReply };
    } catch (e) {
        logWarn('收获', e.message, {
            module: 'farm',
            event: '收获作物',
            result: 'error',
        });
        return { harvestedLandIds: [], harvestReply: null };
    }
}

/** 收获回复里如果有变异作物, 打一条汇总日志 */
function logHarvestedMutants(harvestReply) {
    const mutated = [];
    for (const land of (harvestReply && harvestReply.land) || []) {
        if (!land || !land.plant) continue;
        const configIds = Array.isArray(land.plant.mutant_config_ids) ? land.plant.mutant_config_ids : [];
        const info = resolveMutationInfo(Number(land.plant.id) || 0, configIds, land.plant.phases);
        if (info && info.isMutant && info.mutationType) {
            mutated.push({
                landId: Number(land.id),
                plantName: land.plant.name || '',
                mutationType: info.mutationType,
                mutationQuality: info.mutationQuality,
                mutationKey: info.mutationKey || info.mutationType,
                mutationEffect: info.mutationEffect,
            });
        }
    }
    if (mutated.length === 0) return;
    log('变异', `收获发现变异作物: ${  mutated.map(m => `${m.mutationType}(${m.plantName}${m.mutationEffect ? `, ${m.mutationEffect}` : ''})`).join(', ')}`, {
        module: 'farm',
        event: '变异收获',
        result: 'ok',
        mutants: mutated,
    });
}

/**
 * 种植阶段: 计算待种地块(含 2x2 整组回收) → 种植 → 返回落地的地块。
 *
 * ⚠ 收获后先 randomDelay 再铲除枯地, 这是有意的节流, 别挪动顺序。
 */
async function runPlantPhase({ opType, status, lands, harvestedLandIds, harvestReply }) {
    const allEmptyLands = [...new Set(status.empty)];
    let allDeadLands = [...new Set(status.dead)];
    let postHarvest = null;

    if (opType === 'all' && harvestedLandIds.length > 0) {
        // 收获后延迟再铲除枯地
        await randomDelay(1000, 1500);
        postHarvest = await resolveRemovableHarvestedLands(harvestedLandIds, harvestReply);
        allDeadLands = [...new Set([...allDeadLands, ...postHarvest.removable])];
    }

    // 收获/枯死的 2x2、4x4: analyzeLands 在作物还在时会把副地块当"被主地块占用"跳过,
    // 主地块清空后这些副地块不会自己出现在 empty/dead 里。不补回来的话这一轮只有主地块
    // 1 块空地, 2x2 种子会被判定"凑不齐连续空地"而进入最长 10 分钟的等待。
    // `lands` 是操作前的快照(那时 slave_land_ids 还在, 整组关系可还原) —— 快照里这些主地块
    // 还显示有作物, 所以只把"本轮收获后确认已空/枯"的地块放行。
    // 多季作物收获后会回到生长状态(growing), 不在该列表里, 其副地块不会被误回收。
    const releasedSlaveIds = await resolveReleasedLargeCropLandIds(allDeadLands, allEmptyLands, {
        lands,
        trustedMasterIds: postHarvest && postHarvest.removable ? postHarvest.removable : [],
        // 只在本轮确实有大作物时才多拉一次地块状态, 普通小作物不额外打请求
        allowRefresh: harvestedLandIds.length > 0 && hasLargeCropAmong([...harvestedLandIds, ...allDeadLands], lands),
    });
    if (releasedSlaveIds.length > 0) {
        allEmptyLands.push(...releasedSlaveIds);
        log('种植', `大作物整组空出后补入 ${releasedSlaveIds.length} 块副地块一并待种 (${releasedSlaveIds.join(',')})`, {
            module: 'farm',
            event: '种植种子',
            result: 'release_group',
            landIds: releasedSlaveIds,
        });
    }

    // 注意：如果是单纯点"一键种植"，harvestedLandIds 为空，只种当前的空地/死地
    let plantCount = 0;
    if (allDeadLands.length > 0 || allEmptyLands.length > 0) {
        try {
            plantCount = allDeadLands.length + allEmptyLands.length;
            await autoPlantEmptyLands(allDeadLands, allEmptyLands);
        } catch (e) {
            logWarn('种植', e.message);
        }
    }
    return { postHarvest, plantCount };
}

/**
 * 解锁 / 升级土地。
 * 手动 upgrade 总是执行; 自动 all 受 land_upgrade 开关控制。
 */
async function runLandUpgradePhase({ opType, status, lands, actions }) {
    const shouldAutoUpgrade = opType === 'all' && isAutomationOn('land_upgrade');
    if (!shouldAutoUpgrade && opType !== 'upgrade') return;

    if (status.unlockable.length > 0) {
        let unlocked = 0;
        for (const landId of status.unlockable) {
            try {
                await unlockLand(landId, false);
                log('解锁', `土地#${landId} 解锁成功`, { module: 'farm', event: '解锁土地', result: 'ok', landId });
                unlocked++;
            } catch (e) {
                logWarn('解锁', `土地#${landId} 解锁失败: ${e.message}`, { module: 'farm', event: '解锁土地', result: 'error', landId });
            }
            await randomDelay(1000, 1500);
        }
        if (unlocked > 0) actions.push(`解锁${unlocked}`);
    }

    if (status.upgradable.length > 0) {
        let upgraded = 0;
        for (const landId of status.upgradable) {
            try {
                const reply = await upgradeLand(landId);
                const newLevel = reply.land ? toNum(reply.land.level) : '?';
                const costText = formatLandUpgradeCost(resolveLandUpgradeState(reply.land || {}));
                log('升级', `土地#${landId} 升级成功 → 等级${newLevel}${costText ? ` (条件 ${costText})` : ''}`, {
                    module: 'farm', event: '升级土地', result: 'ok', landId, level: newLevel
                });
                upgraded++;
            } catch (e) {
                log('升级', `土地#${landId} 升级失败: ${e.message}`, { module: 'farm', event: '升级土地', result: 'error', landId });
            }
            await randomDelay(1000, 1500);
        }
        if (upgraded > 0) {
            actions.push(`升级${upgraded}`);
            recordOperation('upgrade', upgraded);
        }
        return;
    }

    if (opType !== 'upgrade') return;
    // 手动"升级土地"没找到可升级地块: 给出原因(满级 / 等级不足 / 货币不足), 避免以为没生效
    const reasons = new Map();
    for (const land of lands) {
        if (!land || !land.unlocked) continue;
        const st = resolveLandUpgradeState(land);
        for (const reason of st.missing) reasons.set(reason, (reasons.get(reason) || 0) + 1);
    }
    const text = [...reasons.entries()].map(([reason, count]) => `${reason}×${count}`).join('、');
    log('升级', `没有可升级的土地${text ? ` → ${text}` : ''}`, { module: 'farm', event: '升级土地', result: 'skip' });
}

/**
 * 手动/自动执行农场操作
 * @param {string} opType - 'all', 'harvest', 'clear', 'plant', 'upgrade'
 */
async function runFarmOperation(opType) {
    const landsReply = await getAllLands();
    if (!landsReply.lands || landsReply.lands.length === 0) {
        if (opType !== 'all') {
            log('农场', '没有土地数据');
        }
        return { hadWork: false, actions: [] };
    }

    const lands = landsReply.lands;
    const status = analyzeLands(lands);
    const statusParts = buildLandStatusSummary(status);
    const actions = [];

    // 1. 除草 / 除虫 / 浇水
    if (opType === 'all' || opType === 'clear') {
        await runWeedBugWater(status, opType, actions);
    }

    // 2. 收获(含资本模式放狗)
    let harvestedLandIds = [];
    let harvestReply = null;
    if (opType === 'all' || opType === 'harvest') {
        await runCapitalModeDog('beforeHarvest', lands);
        ({ harvestedLandIds, harvestReply } = await runHarvest(status, opType, actions));

        // 资本模式: 收获后收回守护狗
        if (harvestedLandIds.length > 0) {
            try {
                const capCfg = getCapitalModeConfig();
                if (capCfg.enabled && capCfg.selectedDogId) {
                    await sleep(5000);
                    await withdrawDog();
                    log('宠物', '资本模式: 已收回狗');
                }
            } catch (e) {
                log('宠物', `资本模式: 收狗失败 ${  e.message || e}`);
            }
        }
    }

    // 3. 种植
    let postHarvest = null;
    if (opType === 'all' || opType === 'plant') {
        const result = await runPlantPhase({ opType, status, lands, harvestedLandIds, harvestReply });
        postHarvest = result.postHarvest;
        if (result.plantCount > 0) {
            actions.push(`种植${result.plantCount}`);
            recordOperation('plant', result.plantCount);
        }
    }

    // 4. 多季作物补肥
    if (opType === 'all' && postHarvest && Array.isArray(postHarvest.growing) && postHarvest.growing.length > 0 && isAutomationOn('fertilizer_multi_season')) {
        const multiSeasonTargets = [...new Set(postHarvest.growing.map(v => toNum(v)).filter(Boolean))];
        if (multiSeasonTargets.length > 0) {
            log('施肥', `检测到多季作物进入后续季，准备执行多季补肥，目标地块 ${multiSeasonTargets.length} 块`, {
                module: 'farm',
                event: '多季节施肥',
                result: 'trigger',
                count: multiSeasonTargets.length,
                landIds: multiSeasonTargets,
            });
            try {
                await runFertilizerByConfig(multiSeasonTargets, { reason: 'multi_season', lands });
            } catch (e) {
                logWarn('施肥', `多季补肥执行失败: ${e.message}`, {
                    module: 'farm',
                    event: '多季节施肥',
                    result: 'error',
                });
            }
        }
    }

    // 5. 解锁 / 升级
    await runLandUpgradePhase({ opType, status, lands, actions });

    // 6. smart 策略的有机肥补施
    if (opType === 'all') {
        const fertilizerConfig = getAutomation().fertilizer || 'none';
        if (fertilizerConfig === 'smart') {
            try {
                const result = await runFertilizerByConfig([], { skipNormal: true, lands });
                if (result.organic > 0) {
                    actions.push(`有机肥${result.organic}`);
                }
            } catch (e) {
                logWarn('施肥', `巡田时施肥失败: ${e.message}`);
            }
        }
    }

    // 7. 牧草种子自动补货 — 已移除(2026-11-26 用户定案): 不需要自动买种子,
    //    "牧草"指成品(shop6 60金券, ranch_buy_grass 管的就是它)。
    //    ensureGrassSeedStock/buyGrassSeed 保留导出, 只作手动 API 入口(admin.js)。

    // 日志
    const actionStr = actions.length > 0 ? ` → ${actions.join('/')}` : '';
    if (actions.length > 0) {
        log('农场', `[${statusParts.join(' ')}]${actionStr}`, {
            module: 'farm', event: '农场循环', opType, actions
        });
    }
    return { hadWork: actions.length > 0, actions };
}

/**
 * 把一个地块 ID 还原成它所属合种组的**主地块**。
 *
 * 合种作物(2x2/4x4)在面板上只显示一块跨格大地, 但背后是 4 块地:
 * 副地块不带 plant 数据, 而浇水/除草/除虫/收获/铲除/施肥这些协议服务端只认主地块
 * (收获的 Reply 也只回主地块)。
 *
 * 前端面板渲染的就是主地块, 正常情况下 `masterLandId` 直接由前端带上来,
 * 不再为了这一步多拉一次全量 AllLands。只有没带时才补拉快照兜底。
 */
async function resolveMasterLandId(landId, knownMasterLandId) {
    const known = toNum(knownMasterLandId);
    if (known > 0) return known;
    try {
        const reply = await getAllLands();
        const landsMap = buildLandMap(reply && reply.lands);
        const land = landsMap.get(landId);
        if (!land) return landId;
        const { masterLandId } = getDisplayLandContext(land, landsMap);
        return masterLandId || landId;
    } catch {
        return landId;
    }
}

/**
 * 单地块操作(我的农场里每块地单独操作)
 * @param opts.landId 地块 ID(可能是合种组的副地块)
 * @param opts.masterLandId 该地块所属合种组的主地块(前端已知时传入, 省掉一次全量拉取)
 * @param opts.op water|weed|bug|harvest|clear|fertilize|plant|upgrade|unlock
 * @param opts.seedId 种植时用的种子ID(不传则报错)
 * @param opts.fertilizerId 施肥用的化肥ID(默认普通化肥)
 * @returns {Promise<{ok:boolean, action:string, landId:number, detail?:string}>}
 */
async function operateSingleLand(opts = {}) {
    const rawLandId = toNum(opts.landId);
    const op = String(opts.op || '').trim();
    if (!rawLandId) throw new Error('缺少地块 ID');
    if (!op) throw new Error('缺少操作类型');

    // 升级/解锁/种植必须落在具体那块地上, 其余操作归属整组的主地块
    const landBelongsToGroup = ['water', 'weed', 'bug', 'harvest', 'clear', 'fertilize'].includes(op);
    const landId = landBelongsToGroup
        ? await resolveMasterLandId(rawLandId, opts.masterLandId)
        : rawLandId;

    switch (op) {
        case 'water':
            await waterLand([landId]);
            return { ok: true, action: '浇水', landId };
        case 'weed':
            await weedOut([landId]);
            return { ok: true, action: '除草', landId };
        case 'bug':
            await insecticide([landId]);
            return { ok: true, action: '除虫', landId };
        case 'harvest':
            await harvest([landId]);
            return { ok: true, action: '收获', landId };
        case 'clear':
            await removePlant([landId]);
            return { ok: true, action: '铲除', landId };
        case 'upgrade':
            await upgradeLand(landId);
            return { ok: true, action: '升级土地', landId };
        case 'unlock':
            await unlockLand(landId);
            return { ok: true, action: '解锁土地', landId };
        case 'plant': {
            const seedId = toNum(opts.seedId);
            if (!seedId) throw new Error('请先选择要种的种子');
            await plantSeeds(seedId, [landId]);
            return { ok: true, action: '种植', landId, detail: `seedId=${seedId}` };
        }
        case 'fertilize': {
            const fertilizerId = toNum(opts.fertilizerId) || NORMAL_FERTILIZER_ID;
            const n = await fertilize([landId], fertilizerId);
            if (n <= 0) throw new Error('施肥失败(可能化肥不足或该地块不支持)');
            return { ok: true, action: '施肥', landId, detail: `fertilizerId=${fertilizerId}` };
        }
        default:
            throw new Error(`不支持的操作: ${  op}`);
    }
}

function scheduleNextFarmCheck(delayMs = CONFIG.farmCheckInterval) {
    if (externalSchedulerMode) return;
    if (!farmLoopRunning) return;
    farmScheduler.setTimeoutTask('farm_check_loop', Math.max(0, delayMs), async () => {
        if (!farmLoopRunning) return;
        await checkFarm();
        if (!farmLoopRunning) return;
        scheduleNextFarmCheck(CONFIG.farmCheckInterval);
    });
}

function startFarmCheckLoop(options = {}) {
    if (farmLoopRunning) return;
    externalSchedulerMode = !!options.externalScheduler;
    farmLoopRunning = true;
    networkEvents.on('landsChanged', onLandsChangedPush);
    if (!externalSchedulerMode) {
        scheduleNextFarmCheck(2000);
    }
    // 启动化肥自动购买检测定时器
    startFertilizerBuyCheckTimer();
}

let lastPushTime = 0;
function onLandsChangedPush(_lands) {
    if (!isAutomationOn('farm_push')) {
        return;
    }
    if (isCheckingFarm) return;
    const now = Date.now();
    if (now - lastPushTime < 500) return;
    lastPushTime = now;
    // 内部调度细节不进日志: "收到推送 N 块土地变化"每轮推送都打一行纯刷屏,
    // 后续 浇水/收获/种植 的实际动作日志已经足够定位
    farmScheduler.setTimeoutTask('farm_push_check', 100, async () => {
        if (!isCheckingFarm) await checkFarm();
    });
}

function stopFarmCheckLoop() {
    farmLoopRunning = false;
    externalSchedulerMode = false;
    farmScheduler.clearAll();
    networkEvents.removeListener('landsChanged', onLandsChangedPush);
    // 停止化肥自动购买检测定时器
    stopFertilizerBuyCheckTimer();
}

function refreshFarmCheckLoop(delayMs = 200) {
    if (!farmLoopRunning) return;
    scheduleNextFarmCheck(delayMs);
}

// ============ 化肥自动购买定时检测 ============
// 记录当前定时器实际生效的间隔: restart 在每次配置快照下发时都会被调,
// 靠它判断"配置是否真的变了", 没变就静默跳过, 不刷 停止/启动 两条
let fertilizerBuyCheckIntervalMinutes = 0;

function startFertilizerBuyCheckTimer() {
    if (fertilizerBuyCheckTimer) {
        clearInterval(fertilizerBuyCheckTimer);
    }

    // 检查是否有开启的化肥购买功能
    if (!isAutomationOn('fertilizer_buy_organic') && !isAutomationOn('fertilizer_buy_normal')) {
        return;
    }

    // 设置定时检测
    const intervalMinutes = getFertilizerBuyCheckIntervalMinutes();
    const intervalMs = intervalMinutes * 60 * 1000;

    fertilizerBuyCheckTimer = setInterval(() => {
        checkFertilizerBuyOnce();
    }, intervalMs);
    fertilizerBuyCheckIntervalMinutes = intervalMinutes;

    log('农场', `化肥自动购买检测定时器已启动，间隔 ${intervalMinutes} 分钟`, {
        module: 'farm',
        event: '购买化肥计时器',
        result: 'start',
        intervalMinutes,
    });
}

function stopFertilizerBuyCheckTimer() {
    if (fertilizerBuyCheckTimer) {
        clearInterval(fertilizerBuyCheckTimer);
        fertilizerBuyCheckTimer = null;
        fertilizerBuyCheckIntervalMinutes = 0;
        // 只在实际清掉了定时器时才打日志(旧实现没定时器也打"已停止",
        // 配合 restart 成对循环刷屏)
        log('农场', '化肥自动购买检测定时器已停止', {
            module: 'farm',
            event: '购买化肥计时器',
            result: 'stop',
        });
    }
}

/**
 * 保存设置后重启化肥购买定时器(2026-11-21 修):
 * 旧实现 startFarmCheckLoop 才挂定时器, applyRuntimeConfig 只刷巡田循环,
 * 开关 关→开 / 改间隔后旧定时器仍按旧配置跑, 要等下次重启进程才生效。
 * startFertilizerBuyCheckTimer 自带"先清后挂 + 关着不挂", 幂等可重复调。
 *
 * 2026-11-24 加静默跳过: restart 在每次配置快照下发时都调, 旧实现无条件
 * stop+start, 设置没动也成对刷"已停止/已启动"两条。开关与间隔都没变时直接返回。
 */
function restartFertilizerBuyCheckTimer() {
    const wantOn = isAutomationOn('fertilizer_buy_organic') || isAutomationOn('fertilizer_buy_normal');
    if (wantOn && fertilizerBuyCheckTimer
        && fertilizerBuyCheckIntervalMinutes === getFertilizerBuyCheckIntervalMinutes()) {
        return;
    }
    stopFertilizerBuyCheckTimer();
    startFertilizerBuyCheckTimer();
}

async function checkFertilizerBuyOnce() {
    if (FERTILIZER_BUY_BREAKER.isOpen()) return;   // 连续失败熔断中: 静默跳过, 不发请求
    if (!isAutomationOn('fertilizer_buy_organic') && !isAutomationOn('fertilizer_buy_normal')) {
        return;
    }
    
    try {
        const options = {
            buyOrganic: isAutomationOn('fertilizer_buy_organic'),
            buyNormal: isAutomationOn('fertilizer_buy_normal'),
            organicCount: getFertilizerBuyOrganicCount(),
            organicThresholdHours: getFertilizerBuyOrganicThresholdHours(),
            normalCount: getFertilizerBuyNormalCount(),
            normalThresholdHours: getFertilizerBuyNormalThresholdHours(),
        };

        await checkAndBuyFertilizerBoth(options);
    } catch (e) {
        // 独立定时器的周期检测: 连挂 3 次 → 暂停30分钟, 防持续故障刷屏
        const st = FERTILIZER_BUY_BREAKER.failure();
        const tip = st === 'open' ? '连续失败, 暂停30分钟后重试: ' : '';
        if (st !== 'extend') {
            logWarn('农场', `化肥自动购买检测${tip}失败: ${e.message}`, {
                module: 'farm',
                event: 'fertilizer_auto_buy',
                result: 'error',
                error: e.message,
            });
        }
    }
}

module.exports = {
    checkFarm, startFarmCheckLoop, stopFarmCheckLoop,
    refreshFarmCheckLoop,
    restartFertilizerBuyCheckTimer,
    getCurrentPhase,
    setOperationLimitsCallback,
    getAllLands,
    getNextRipeness,
    getLandsDetail,
    getAvailableSeeds,
    buySeed,
    getShopInfo,
    getBagSeedsForPlan: getBagSeeds,
    getGrassSeedGoods,
    buyGrassSeed,
    ensureGrassSeedStock,
    runFarmOperation,
    operateSingleLand,
    runFertilizerByConfig,
    buildLandMap,
    getDisplayLandContext,
    isOccupiedSlaveLand,
    sortBagSeedsForPlanting,
    getBagSeedPlantCapacity,
    encodePlantRequest,
    plantSeeds,
    analyzeLands,
    __privateFarmFns: {
        getOrganicFertilizerTargetsFromLands,
        getFastMatureLands,
        LARGE_SEED_PRIORITY_MIN_SIZE,
        LARGE_SEED_WAIT_MS,
        getLargeSeedWaitKey,
        getOrCreateLargeSeedWaitState,
        resetLargeSeedWaitStates,
        plantFromBagSeeds,
        collectReleasedLandGroupIds,
    },
};
