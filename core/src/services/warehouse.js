/**
 * 仓库系统 - 自动出售果实
 * 协议说明：BagReply 使用 item_bag（ItemBag），item_bag.items 才是背包物品列表
 */

const protobuf = require('protobufjs');
const { getFruitName, getPlantByFruitId, getPlantBySeedId, getItemById, getItemImageById, getSeedImageBySeedId, getMutantByEnumId, getMutationTypeByFruitId } = require('../config/gameConfig');
const { isAutomationOn, getSellGoldenFruit } = require('../models/store');
const { sendMsgAsync, networkEvents, getUserState } = require('../utils/network');
const { types } = require('../utils/proto');
const { toLong, toNum, log, logWarn, sleep } = require('../utils/utils');
const { updateStatusGold } = require('./status');


// 黄金变异枚举; 物品名或资源路径含黄金标识的也算
const GOLDEN_MUTANT_ENUM_IDS = new Set([5]);

const SELL_BATCH_SIZE = 15;
const FERTILIZER_RELATED_IDS = new Set([
    100003, // 化肥礼包
    100004, // 有机化肥礼包
    80001, 80002, 80003, 80004, // 普通化肥道具
    80011, 80012, 80013, 80014, // 有机化肥道具
]);
const FERTILIZER_CONTAINER_LIMIT_HOURS = 990;
const NORMAL_CONTAINER_ID = 1011;
const ORGANIC_CONTAINER_ID = 1012;
const NORMAL_FERTILIZER_ITEM_HOURS = new Map([
    [80001, 1], [80002, 4], [80003, 8], [80004, 12],
]);
const ORGANIC_FERTILIZER_ITEM_HOURS = new Map([
    [80011, 1], [80012, 4], [80013, 8], [80014, 12],
]);
let fertilizerGiftDoneDateKey = '';
let fertilizerGiftLastOpenAt = 0;

function getDateKey() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// ============ API ============

async function getBag() {
    const body = types.BagRequest.encode(types.BagRequest.create({})).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'Bag', body);
    return types.BagReply.decode(replyBody);
}

/**
 * 背包物品 id→count 快照
 *
 * 用途: 判断领奖回包里的奖励是否**真的入账**。
 * ⚠ 2026-11-29 实测: 图鉴全部领完后, ClaimAllRewardsV2 仍然每次回显
 *   2×1002×200(两类图鉴各一份总奖励), 但背包点券 95 秒内 0 增长
 *   —— 回包非空 ≠ 领取成功, 只有背包数量增加才算。
 *
 * @returns {Promise<Map<number, number>|null>} 背包读取失败返回 null
 */
async function getBagCountMap() {
    try {
        const rep = await getBag();
        const map = new Map();
        for (const it of (getBagItems(rep) || [])) {
            const id = toNum(it && it.id);
            // ⚠ 同一物品 id 可能散在多个 uid 格子里(sellItems/autoUseBagItems 都按多格处理),
            //   快照必须**累加**而不是覆盖, 否则 before/after 只看最后一格会漏判/误判增量。
            map.set(id, (map.get(id) || 0) + toNum(it && it.count));
        }
        return map;
    } catch {
        return null;
    }
}

/**
 * 奖励条目的物品 id
 * 图鉴单条目(corepb.Item)用 `id`; 巨大图鉴重量档(RanchWeightReward)用 `item_id`。
 */
function rewardItemId(item) {
    if (!item) return 0;
    return toNum(item.id !== undefined ? item.id : item.item_id);
}

/**
 * 对比两次背包快照, 找出回包奖励里**真的入账**的物品(按 id 去重, delta>0)
 * @param {Map<number,number>|null} before 领取前快照
 * @param {Map<number,number>|null} after 领取后快照
 * @param {Array} items 服务端回包里的奖励条目(id 或 item_id)
 * @returns {Array<{id:number,count:number}>} 实际增加的数量; 快照缺失时返回空数组
 */
function diffRewardGains(before, after, items) {
    if (!before || !after) return [];
    const gains = [];
    const seen = new Set();
    for (const it of (Array.isArray(items) ? items : [])) {
        const id = rewardItemId(it);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const delta = toNum(after.get(id)) - toNum(before.get(id));
        if (delta > 0) gains.push({ id, count: delta });
    }
    return gains;
}

function toSellItem(item) {
    const idNum = toNum(item && item.id);
    const countNum = toNum(item && item.count);
    const uidNum = toNum(item && item.uid);
    const payload = {
        id: toLong(idNum),
        count: toLong(countNum),
    };
    // SellRequest 通常只需要 id + count；仅在 uid 有效时携带
    if (uidNum > 0) payload.uid = toLong(uidNum);
    return payload;
}

/**
 * @param {Array} items 待出售物品
 * @param {{skipFarmFilter?: boolean}} opts skipFarmFilter=true 时允许非农场果实(牧场产物用)
 */
async function sellItems(items, opts = {}) {
    // ⚠ 数量不能超过**单个格子**的实际库存:
    //   背包 UI 展示的是合并后的总数, 但 Sell 请求里的 uid 指向某一个格子,
    //   服务端按该格子校验 → 拿合并数量去卖会报 code=1000019「xx不足」。
    //   这里把 uid 对应格子的真实上限截断, 剩下的由调用方下一轮再卖。
    let cellCap = null;
    if (opts.scene === 'ranch') {
        try {
            const raw = await getRanchBagItems();
            cellCap = new Map();
            for (const it of (raw || [])) {
                const uid = toNum(it && it.uid);
                const id = toNum(it && it.id);
                if (uid > 0 && id > 0) cellCap.set(`${id}:${uid}`, toNum(it.count));
            }
        } catch { cellCap = null; }
    }
    const clamp = (it) => {
        if (!cellCap) return it;
        const key = `${toNum(it && it.id)}:${toNum(it && it.uid)}`;
        const cap = cellCap.get(key);
        if (cap === undefined) return it;
        return { ...it, count: Math.min(toNum(it && it.count), cap) };
    };

    // 默认只允许农场果实(防误卖); 牧场产物走 skipFarmFilter
    // ⭐ 2026-12-02: 无价无 show 的活动果实(青梅/森野系列, 见 AUTO_SELLABLE_ACTIVITY_FRUIT_IDS)
    //   isSellableItem 会拦「无出售价格」— sellAllFruits 已按白名单放行过一次,
    //   这里再拦会让批量整包失败退化成逐个重试(每个又被拦) → 白名单条目在两处都放行。
    const payload = (items || [])
        .filter(it => opts.skipFarmFilter
            ? toNum(it && it.id) > 0
            : (isSellableItem(it) || (AUTO_SELLABLE_ACTIVITY_FRUIT_IDS.has(toNum(it && it.id)) && toNum(it && it.uid) > 0)))
        .map(clamp)
        .filter(it => toNum(it && it.count) > 0)
        .map(toSellItem);
    if (!payload.length) {
        throw new Error('没有可出售的物品');
    }
    const req = { items: payload };
    // 抓包实测: #8 恒为空字符串, 缺失时牧场产物会报 1000020
    if (types.SellRequest.fields && types.SellRequest.fields.scene_tag) {
        req.scene_tag = opts.skipFarmFilter ? '2' : '';
    }
    const body = types.SellRequest.encode(types.SellRequest.create(req)).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'Sell', body);
    return types.SellReply.decode(replyBody);
}

async function useItem(itemId, count = 1, landIds = []) {
    const body = types.UseRequest.encode(types.UseRequest.create({
        item_id: toLong(itemId),
        count: toLong(count),
        land_ids: (landIds || []).map((id) => toLong(id)),
    })).finish();
    try {
        const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'Use', body);
        return types.UseReply.decode(replyBody);
    } catch (e) {
        const msg = String((e && e.message) || '');
        const isParamError = msg.includes('code=1000020') || msg.includes('请求参数错误');
        if (!isParamError) throw e;

        // 兼容另一种 UseRequest 编码: { item: { id, count } }
        const writer = protobuf.Writer.create();
        const itemWriter = writer.uint32(10).fork(); // field 1: item
        itemWriter.uint32(8).int64(toLong(itemId));  // item.id
        itemWriter.uint32(16).int64(toLong(count));  // item.count
        itemWriter.ldelim();
        const fallbackBody = writer.finish();

        const { body: fallbackReplyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'Use', fallbackBody);
        return types.UseReply.decode(fallbackReplyBody);
    }
}

async function batchUseItems(items) {
    const payload = (items || []).map((it) => ({
        id: toLong(it.itemId),
        count: toLong(it.count || 1),
        uid: toLong(it.uid || 0),
    }));
    const body = types.BatchUseRequest.encode(types.BatchUseRequest.create({ items: payload })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'BatchUse', body);
    return types.BatchUseReply.decode(replyBody);
}

function isFruitItemId(id) {
    return !!getPlantByFruitId(Number(id));
}

/**
 * 出售拦截判定。
 * ⚠ 2026-11-28 抓包 161222 修: ItemInfo 表里大量活动果实 price=0(红薯40307/森野系列
 *   40021/40525~40529/青梅41221/森野柿子41435), 旧逻辑判"无出售价格"全部不卖,
 *   背包积压数万个。实际上 Bag 回包每格 #100.show.sell 带真实卖价({货币id, 单价}),
 *   ItemInfo price 缺失时用它兜底 —— 活动结束后这些果实照样能卖金币。
 * @param {object|number} itemOrId 背包物品(带 show)或纯 id
 * @returns {string} '' = 可卖, 否则拦截原因
 */
function getSellBlockReason(itemOrId) {
    const item = typeof itemOrId === 'object' ? itemOrId : null;
    const id = item ? toNum(item.id) : toNum(itemOrId);
    if (!isFruitItemId(id)) return '不是果实';
    const info = getItemById(id) || {};
    const text = `${info.name || ''} ${info.desc || ''} ${info.effectDesc || ''}`;
    if (/不售卖|不可出售|不能出售|无法出售|禁止出售/.test(text)) return '活动期间不可出售';
    const price = Number(info.price) || 0;
    const priceId = Number(info.price_id) || 0;
    if (price > 0 || priceId > 0) return '';
    // ItemInfo 没价 → 看背包格子自带的卖价(#100.show.sell)
    const sell = item && item.show && item.show.sell;
    const bagPrice = toNum(sell && sell.price);
    if (bagPrice > 0) return '';
    return '无出售价格';
}

/** 背包物品的实卖单价与货币(ItemInfo 优先, 缺失用 #100.show.sell 兜底) */
function getBagItemPrice(item) {
    const id = toNum(item && item.id);
    const info = getItemById(id) || {};
    let price = Number(info.price) || 0;
    let priceId = Number(info.price_id) || 0;
    if (price <= 0 && priceId <= 0) {
        const sell = item && item.show && item.show.sell;
        priceId = toNum(sell && sell.currency_id) || 0;
        price = toNum(sell && sell.price) || 0;
    }
    return { price, priceId };
}

function isSellableItem(itemOrId) {
    return getSellBlockReason(itemOrId) === '';
}

function getBagItems(bagReply) {
    if (bagReply && bagReply.item_bag && bagReply.item_bag.items && bagReply.item_bag.items.length) {
        return bagReply.item_bag.items;
    }
    return bagReply && bagReply.items ? bagReply.items : [];
}

function isFertilizerRelatedItemId(itemId) {
    const id = Number(itemId) || 0;
    if (id <= 0) return false;
    // 禁止对容器道具执行使用，避免触发 1011/1012 补充逻辑
    if (id === 1011 || id === 1012) return false;
    if (FERTILIZER_RELATED_IDS.has(id)) return true;
    const info = getItemById(id);
    if (!info || typeof info !== 'object') return false;
    const interactionType = String(info.interaction_type || '').toLowerCase();
    return interactionType === 'fertilizer' || interactionType === 'fertilizerpro';
}

function collectFertilizerUsePayload(items) {
    const merged = new Map();
    for (const it of (items || [])) {
        const id = toNum(it && it.id);
        const count = Math.max(0, toNum(it && it.count));
        if (id <= 0 || count <= 0) continue;
        if (!isFertilizerRelatedItemId(id)) continue;
        merged.set(id, (merged.get(id) || 0) + count);
    }
    return Array.from(merged.entries()).map(([id, count]) => ({ id, count }));
}

function getContainerHoursFromBagItems(items) {
    let normalSec = 0;
    let organicSec = 0;
    for (const it of (items || [])) {
        const id = toNum(it && it.id);
        const count = Math.max(0, toNum(it && it.count));
        if (id === NORMAL_CONTAINER_ID) normalSec = count;
        if (id === ORGANIC_CONTAINER_ID) organicSec = count;
    }
    return {
        normal: normalSec / 3600,
        organic: organicSec / 3600,
    };
}

function getFertilizerItemTypeAndHours(itemId) {
    const id = Number(itemId) || 0;
    if (NORMAL_FERTILIZER_ITEM_HOURS.has(id)) {
        return { type: 'normal', perItemHours: NORMAL_FERTILIZER_ITEM_HOURS.get(id) };
    }
    if (ORGANIC_FERTILIZER_ITEM_HOURS.has(id)) {
        return { type: 'organic', perItemHours: ORGANIC_FERTILIZER_ITEM_HOURS.get(id) };
    }
    const info = getItemById(id) || {};
    const interactionType = String(info.interaction_type || '').toLowerCase();
    if (interactionType === 'fertilizer') return { type: 'normal', perItemHours: 1 };
    if (interactionType === 'fertilizerpro') return { type: 'organic', perItemHours: 1 };
    return { type: 'other', perItemHours: 0 };
}

function isFertilizerContainerFullError(err) {
    const msg = String((err && err.message) || '');
    return msg.includes('code=1003002')
        || msg.includes('普通化肥容器已达到上限')
        || msg.includes('普通化肥容器已满')
        || msg.includes('有机化肥容器已达到上限')
        || msg.includes('有机化肥容器已满');
}

// ⭐ 2026-11-22 性能: 化肥礼包探测(1×getBag)原先每 farm tick(20~25s)打一遍且几乎永远空手,
//   礼包只在购买/领取后出现, 60s 节流足够(与 autoUseBagItems 的扫描节流同构)。
const FERT_PACK_SCAN_INTERVAL_MS = 60 * 1000;
let fertPackLastCheckAt = 0;

async function autoOpenFertilizerGiftPacks() {
    const now = Date.now();
    if (now - fertPackLastCheckAt < FERT_PACK_SCAN_INTERVAL_MS) return 0;
    fertPackLastCheckAt = now;
    try {
        const bagReply = await getBag();
        const bagItems = getBagItems(bagReply);
        const payloads = collectFertilizerUsePayload(bagItems);
        if (payloads.length <= 0) {
            return 0;
        }
        const containerHours = getContainerHoursFromBagItems(bagItems);

        let opened = 0;
        const details = [];
        // 按条目 BatchUse，避免数量大时逐个 Use 造成请求风暴
        for (const row of payloads) {
            const itemId = Number(row.id) || 0;
            const rawCount = Math.max(1, Number(row.count) || 0);
            const { type, perItemHours } = getFertilizerItemTypeAndHours(itemId);
            let useCount = rawCount;

            // 容器达到 990h 后不再使用对应化肥道具；未达到时也按剩余可用小时裁剪数量
            if (type === 'normal' || type === 'organic') {
                const currentHours = type === 'normal' ? containerHours.normal : containerHours.organic;
                if (currentHours >= FERTILIZER_CONTAINER_LIMIT_HOURS) {
                    continue;
                }
                if (perItemHours > 0) {
                    const remainHours = Math.max(0, FERTILIZER_CONTAINER_LIMIT_HOURS - currentHours);
                    const maxCountByHours = Math.floor(remainHours / perItemHours);
                    useCount = Math.max(0, Math.min(rawCount, maxCountByHours));
                    if (useCount <= 0) continue;
                }
            }
            const itemInfo = getItemById(itemId);
            const itemName = itemInfo && itemInfo.name ? String(itemInfo.name) : `物品#${itemId}`;
            let used = 0;
            try {
                await batchUseItems([{ itemId, count: useCount, uid: 0 }]);
                used = useCount;
            } catch {
                // BatchUse 失败时直接跳过该条目
                used = 0;
            }
            if (used > 0) {
                opened += used;
                details.push(`${itemName}x${used}`);
                if (type === 'normal' && perItemHours > 0) containerHours.normal += used * perItemHours;
                if (type === 'organic' && perItemHours > 0) containerHours.organic += used * perItemHours;
            }
            await sleep(100);
        }

        if (opened > 0) {
            fertilizerGiftDoneDateKey = getDateKey();
            fertilizerGiftLastOpenAt = Date.now();
            log('仓库', `自动使用化肥类道具 x${opened}${details.length ? ` [${details.join('，')}]` : ''}`, {
                module: 'warehouse',
                event: '开启化肥礼包',
                result: 'ok',
                count: opened,
            });
        }
        return opened;
    } catch (e) {
        if (isFertilizerContainerFullError(e)) {
            return 0;
        }
        logWarn('仓库', `开启化肥礼包失败: ${e.message}`, {
            module: 'warehouse',
            event: '开启化肥礼包',
            result: 'error',
        });
        return 0;
    }
}

// 礼包自动开启: 物品表 type=11 且 can_use=1 即可打开(种子礼包/化肥礼包/宝箱等)
// 无开关, 巡查时自动开启; 60s 节流避免每轮巡查都拉背包
const GIFT_PACK_SCAN_INTERVAL_MS = 60 * 1000;
let giftPackLastCheckAt = 0;

/**
 * 可自动开启的礼包类型
 *   11 = 常规礼包(种子包/化肥包/惊喜礼包…)
 *   33 = 藏品礼包(钻石藏品礼包 101618 / 金豆豆藏品礼包 101619, 2026-11-07 抓包实测可 Use)
 * ⚠ 33 是 2026-11 新增的类型, 之前只认 11 → 商城买的藏品礼包会一直躺在背包里
 *   (抓包里客户端买到 101619 后立刻发 ItemService.Use 开包, 回的是开出来的东西)
 */
const GIFTPACK_ITEM_TYPES = new Set([11, 33]);

function isGiftPackItemId(itemId) {
    const info = getItemById(Number(itemId) || 0);
    if (!info || typeof info !== 'object') return false;
    return GIFTPACK_ITEM_TYPES.has(Number(info.type)) && Number(info.can_use) === 1;
}

/**
 * 哪些背包道具可以**自动使用**。
 *
 * 先把"其实已经在自动处理"的类型划出去, 免得同一轮重复处理或绕开已有保护:
 *
 *   type=11/33 礼包(种子包/宝箱/藏品礼包) → autoOpenGiftPacks, 无开关、随时开
 *   type=7    化肥道具 80001~80014      → autoOpenFertilizerGiftPacks, 受 fertilizer_gift
 *              控制, 且带"化肥容器 990h 上限"的裁剪, 不能绕过
 *
 * 再排除"能用但必须先选目标""要走别的协议""不该自动做"的:
 *
 *   type=2    容器道具(1011/1012 化肥桶、7003/7004 罐头桶) —— 是"桶容量"本身, 不能用
 *   type=109  罐头 80021~80034 —— 在**牧场背包**(GetBag{scene:2})里, 农场背包根本取不到,
 *             由 ranch.js 的 autoUseRanchBagItems 负责; 这里仍然排除, 避免两边抢着用
 *   type=23   活动道具(催化剂/重塑剂/放虫草瓶/烟花…) —— 必须指定地块或好友
 *   type=9    狗粮 90004~90006 —— 要走 dogpb.FeedDog, 且用户可能想留着自己喂
 *   type=25/27/36  微信红包/奶茶兑换券 —— 涉及站外权益或现金, 绝不自动用
 *
 * 剩下的就是本函数负责的: 目前是 type=14 种子解锁卡(用掉即解锁对应种子,
 * 没有目标参数、也没有副作用)。
 */
const AUTO_USE_EXCLUDED_TYPES = new Set([2, 7, 11, 33, 9, 23, 25, 27, 36, 109]);

/**
 * 这个道具能不能"自动使用"(受 auto_use_items 开关控制)。
 */
function isAutoUsableItemId(itemId) {
    const info = getItemById(Number(itemId) || 0);
    if (!info || typeof info !== 'object') return false;
    if (Number(info.can_use) !== 1) return false;
    return !AUTO_USE_EXCLUDED_TYPES.has(Number(info.type) || 0);
}

/**
 * 背包里能不能点"使用"按钮 —— 比自动使用宽一些:
 * 礼包(type 11/33)虽然不归 autoUseBagItems 管, 但用户手动开没问题, 所以也算可用。
 */
function isManualUsableItemId(itemId) {
    if (isAutoUsableItemId(itemId)) return true;
    return isGiftPackItemId(itemId);
}

// 自动使用背包道具: 内部自带节流(礼包已有 60s 巡查节流), 这里再单独限一次
const AUTO_USE_SCAN_INTERVAL_MS = 60 * 1000;
let autoUseLastCheckAt = 0;
// 连续失败就记住, 避免每轮巡查都对同一个道具报错刷日志(重启后重置)
const autoUseFailedIds = new Set();

/**
 * 自动使用背包里所有**可直接使用**的道具(种子解锁卡等)。
 *
 * 与另外两套的分工见 isAutoUsableItemId 的注释: 礼包归 autoOpenGiftPacks,
 * 化肥归 autoOpenFertilizerGiftPacks, 这里只管剩下那些"用掉即生效、无副作用"的道具。
 *
 * @param opts.onlyIds 只处理这些物品ID(手动触发单个道具时用)
 * @returns {Promise<{used:number, details:string[]}>}
 */
async function autoUseBagItems(opts = {}) {
    const now = Date.now();
    const onlyIds = Array.isArray(opts.onlyIds) && opts.onlyIds.length
        ? new Set(opts.onlyIds.map(x => Number(x) || 0).filter(x => x > 0))
        : null;
    if (!onlyIds && now - autoUseLastCheckAt < AUTO_USE_SCAN_INTERVAL_MS) {
        return { used: 0, details: [] };
    }
    // 全量巡查才会刷新节流窗口(指定 onlyIds 的手动触发不占用这个窗口)
    const finish = (result) => {
        if (!onlyIds) autoUseLastCheckAt = now;
        return result;
    };

    let bagItems;
    try {
        const bagReply = await getBag();
        bagItems = getBagItems(bagReply);
    } catch (e) {
        logWarn('仓库', `自动使用道具: 读取背包失败: ${e.message}`, {
            module: 'warehouse', event: '自动使用道具', result: 'error',
        });
        return finish({ used: 0, details: [] });
    }

    // 同一物品可能散在多条(带有 uid), 先按 ID 合并数量
    const targets = new Map();
    for (const it of (bagItems || [])) {
        const id = toNum(it && it.id);
        const count = toNum(it && it.count);
        if (id <= 0 || count <= 0) continue;
        if (onlyIds && !onlyIds.has(id)) continue;
        if (!isAutoUsableItemId(id)) continue;
        if (autoUseFailedIds.has(id)) continue;
        targets.set(id, (targets.get(id) || 0) + count);
    }
    if (targets.size === 0) return finish({ used: 0, details: [] });

    let used = 0;
    const details = [];
    for (const [itemId, count] of targets.entries()) {
        const info = getItemById(itemId) || {};
        const itemName = info.name ? String(info.name) : `物品#${itemId}`;
        try {
            await useItem(itemId, count);
            used += count;
            details.push(`${itemName}x${count}`);
        } catch (e) {
            // 记下失败的 ID: 同一件道具反复失败大多是"当前条件不满足", 不必每轮重试刷屏
            autoUseFailedIds.add(itemId);
            logWarn('仓库', `自动使用道具失败: ${itemName}: ${e.message}`, {
                module: 'warehouse', event: '自动使用道具', result: 'error', itemId, count,
            });
        }
        await sleep(200);
    }

    if (used > 0) {
        log('仓库', `自动使用背包道具 x${used} [${details.join('，')}]`, {
            module: 'warehouse', event: '自动使用道具', result: 'ok', count: used, items: details,
        });
    }
    return finish({ used, details });
}

/** 测试/手动重试用: 清空失败记忆 */
function resetAutoUseFailedIds() {
    autoUseFailedIds.clear();
    autoUseLastCheckAt = 0;
}

/**
 * 自动开启背包礼包
 * @param opts.onlyIds  只开这些物品ID(其它礼包原样留着), 供商城"买完即开"使用
 *                      (传了 onlyIds 就不受 60s 全量巡查节流限制, 买完立刻开)
 *
 * ⚠ 数量一律**以背包实际数量为准**: 调用方传入的"买了几个"和包里真实数量
 *   往往不一致(前面的巡查/其它流程已经开掉一部分), 按传入数量 Use 会报
 *   `code=1000019 金豆豆藏品礼包不足`。
 */
async function autoOpenGiftPacks(opts = {}) {
    const now = Date.now();
    const onlyIds = Array.isArray(opts.onlyIds) && opts.onlyIds.length
        ? new Set(opts.onlyIds.map((x) => Number(x) || 0).filter((x) => x > 0))
        : null;
    if (!onlyIds && now - giftPackLastCheckAt < GIFT_PACK_SCAN_INTERVAL_MS) {
        return 0;
    }
    // 指定礼包的开箱不受"全量巡查"节流影响, 但也不能每次购买都刷新全量节流窗口
    if (!onlyIds) giftPackLastCheckAt = now;
    try {
        const bagReply = await getBag();
        const bagItems = getBagItems(bagReply);
        const packs = new Map();
        for (const it of (bagItems || [])) {
            const id = toNum(it && it.id);
            const count = toNum(it && it.count);
            if (id <= 0 || count <= 0 || !isGiftPackItemId(id)) continue;
            if (onlyIds && !onlyIds.has(id)) continue;
            packs.set(id, (packs.get(id) || 0) + count);
        }
        if (packs.size <= 0) return 0;

        let opened = 0;
        const details = [];
        for (const [itemId, count] of packs.entries()) {
            const itemInfo = getItemById(itemId);
            const itemName = itemInfo && itemInfo.name ? String(itemInfo.name) : `礼包#${itemId}`;
            try {
                // 抓包实测: Use { item_id, count } 一次可整包打开(如 101622 x10)
                await useItem(itemId, count);
                opened += count;
                details.push(`${itemName}x${count}`);
            } catch (e) {
                logWarn('仓库', `开启礼包失败: ${itemName}: ${e.message}`, {
                    module: 'warehouse',
                    event: '开启礼包',
                    result: 'error',
                    itemId,
                    count,
                });
            }
            await sleep(200);
        }
        if (opened > 0) {
            log('仓库', `自动开启背包礼包 x${opened}${details.length ? ` [${details.join('，')}]` : ''}`, {
                module: 'warehouse',
                event: '开启礼包',
                result: 'ok',
                count: opened,
            });
        }
        return opened;
    } catch (e) {
        logWarn('仓库', `开启礼包失败: ${e.message}`, {
            module: 'warehouse',
            event: '开启礼包',
            result: 'error',
        });
        return 0;
    }
}

/**
 * 开背包礼包
 * @param opts.onlyIds 只开指定物品ID(传了就不动其它礼包)
 * 数量以背包实际为准, 见 autoOpenGiftPacks 的注释
 */
async function openGiftPacksSilently(opts = {}) {
    return autoOpenGiftPacks(opts);
}

async function openFertilizerGiftPacksSilently() {
    return autoOpenFertilizerGiftPacks();
}

function getGoldFromItems(items) {
    for (const item of (items || [])) {
        const id = toNum(item.id);
        if (id === 1 || id === 1001) {
            const count = toNum(item.count);
            if (count > 0) return count;
        }
    }
    return 0;
}

/**
 * 从出售回包 get_items 里按**币种**解析收益
 * 实测币种物品ID: 1001 = 金币 · 1005 = 金豆豆 · 1002 = 点券
 * (普通果实卖得金币, 黄金果实卖得金豆豆 —— 2026-10-01 用户确认)
 */
function getCurrencyGains(items) {
    const out = { gold: 0, bean: 0, coupon: 0 };
    for (const item of (items || [])) {
        const id = toNum(item.id);
        const count = toNum(item.count);
        if (count <= 0) continue;
        if (id === 1 || id === 1001) out.gold += count;
        else if (id === 1005) out.bean += count;
        else if (id === 1002) out.coupon += count;
    }
    return out;
}

function deriveGoldGainFromSellReply(reply, lastKnownGold) {
    const gainFromGetItems = getGoldFromItems((reply && reply.get_items) || []);
    if (gainFromGetItems > 0) {
        // get_items 通常就是本次获得值
        return { gain: gainFromGetItems, nextKnownGold: lastKnownGold };
    }

    // 兼容旧 proto/旧结构
    const currentOrDelta = getGoldFromItems((reply && (reply.items || reply.sell_items)) || []);
    if (currentOrDelta <= 0) return { gain: 0, nextKnownGold: lastKnownGold };

    // 协议在不同场景下可能返回“当前总金币”或“本次变化值”
    if (lastKnownGold > 0 && currentOrDelta >= lastKnownGold) {
        return { gain: currentOrDelta - lastKnownGold, nextKnownGold: currentOrDelta };
    }
    return { gain: currentOrDelta, nextKnownGold: lastKnownGold };
}

function getCurrentTotals() {
    const state = getUserState() || {};
    return {
        gold: Number(state.gold || 0),
        exp: Number(state.exp || 0),
    };
}

function getItemMutantTypes(item, id) {
    const itemMutantTypes = [];
    if (item && item.mutant_types && item.mutant_types.length > 0) {
        try {
            for (let mi = 0; mi < item.mutant_types.length; mi++) {
                const mtv = Number(item.mutant_types[mi]);
                if (mtv > 0) {
                    const mutation = getMutantByEnumId(mtv);
                    const mapped = mutation && String(mutation.name || '').replace(/_(?:天工|珍品|稀有)$/, '');
                    itemMutantTypes.push(mapped || `mutant_${mtv}`);
                }
            }
        } catch {}
    }
    if (itemMutantTypes.length === 0) {
        try {
            const fm = getMutationTypeByFruitId ? getMutationTypeByFruitId(Number(id) || 0) : null;
            if (fm && fm.type) {
                itemMutantTypes.push(fm.type);
            }
        } catch {}
    }
    return Array.from(new Set(itemMutantTypes));
}

function getMutationGroupKey(item, id, itemMutantTypes) {
    const rawTypes = ((item && item.mutant_types) || [])
        .map((mt) => Number(mt) || 0)
        .filter((mt) => mt > 0)
        .sort((a, b) => a - b);
    if (rawTypes.length > 0) return `${id}:mutant:${rawTypes.join(',')}`;
    if (itemMutantTypes && itemMutantTypes.length > 0) return `${id}:mutant-name:${itemMutantTypes.slice().sort().join(',')}`;
    return `${id}:normal`;
}

function buildBagDetailFromItems(rawItems, opts = {}) {
    // scene: 'farm'(默认) / 'ranch'
    //  牧场背包里「罐头(type=109)」是**可以使用**的 —— 用掉就是灌进罐头桶,
    //  这是牧场唯一的消费方式; 农场背包里 109 不出售也不手动用。
    const isRanchScene = String(opts.scene || '') === 'ranch';
    // ⭐ 农场背包排除牧场专属条目(2026-11-22 用户反馈"其他"里出现松果/牧场经验/金券):
    //   服务端 ItemService.Bag(农场场景)返回的是**全局物品表**, 混着牧场侧的计数器/货币
    //   (实测 3 号号农场 bag 里有 松果1008 / 牧场经验1102 / 金券1007 / 动物收藏点3003)。
    //   ⚠ 7003/7004 罐头桶**不能**过滤: 农场 bag 是它们唯一数据源(牧场 GetBag scene=2
    //   没有), Dashboard 牧场区的罐头时长卡就靠这两个(见 test-ranch 罐头桶用例)。
    const RANCH_ONLY_BAG_IDS = new Set([1007, 1008, 1102, 3003]);
    const originalItems = [];
    const merged = new Map();
    // 被排除的牧场货币仍要带回数值(2026-11-28 回归修复):
    //   11-22 的"农场背包其他不显示牧场货币"把 1007/1008 从 /api/bag 返回里整个剔掉了,
    //   但 Dashboard 的金券/松果币卡片读的正是这个接口 → 首页从那天起一直显示 0。
    //   折中: items 列表继续不展示(背包页干净), 另起 currencies 数组带回,
    //   前端 bag store 用 items+currencies 合成 dashboardItems。
    const currencies = [];

    for (const it of (rawItems || [])) {
        const id = toNum(it.id);
        const count = toNum(it.count);
        const uid = toNum(it.uid);
        if (id <= 0 || count <= 0) continue;
        if (!isRanchScene && RANCH_ONLY_BAG_IDS.has(id)) {
            currencies.push({ id, count, name: '' });
            continue;
        }
        const itemMutantTypes = getItemMutantTypes(it, id);
        const bagGroupKey = getMutationGroupKey(it, id, itemMutantTypes);
        originalItems.push({ id, count, uid, bagGroupKey });
    }

    for (const it of (rawItems || [])) {
        const id = toNum(it.id);
        const count = toNum(it.count);
        if (id <= 0 || count <= 0) continue;
        if (!isRanchScene && RANCH_ONLY_BAG_IDS.has(id)) continue;
        const info = getItemById(id) || null;
        let name = info && info.name ? String(info.name) : '';
        let category = 'item';
        if (id === 1 || id === 1001) {
            name = '金币';
            category = 'gold';
        } else if (id === 1101) {
            name = '经验';
            category = 'exp';
        } else if (getPlantByFruitId(id)) {
            if (!name) name = `${getFruitName(id)}果实`;
            category = 'fruit';
        } else if (getPlantBySeedId(id)) {
            const p = getPlantBySeedId(id);
            if (!name) name = `${p && p.name ? p.name : '未知'}种子`;
            category = 'seed';
        }
        if (!name) name = `物品${id}`;
        const interactionType = info && info.interaction_type ? String(info.interaction_type) : '';
        const priceId = info ? (Number(info.price_id) || 0) : 0;
        const priceUnit = priceId === 1005 ? '金豆豆' : priceId === 1002 ? '点券' : '金';
        // 牧场背包里「产物」可以直接卖(107 蛋/崽 与 106 成品动物),
        // 农场那套 isFruitItemId 白名单不适用 —— 之前因此"售"按钮永远不出现。
        const ranchSellable = isRanchScene && [106, 107].includes(Number(info && info.type))
            && Number(info && info.price) > 0;
        const sellBlockedReason = ranchSellable ? '' : getSellBlockReason({ id });
        const sellable = sellBlockedReason === '';
        const itemMutantTypes = getItemMutantTypes(it, id);
        const bagGroupKey = getMutationGroupKey(it, id, itemMutantTypes);

        if (!merged.has(bagGroupKey)) {
            merged.set(bagGroupKey, {
                id,
                // uid 是实体道具格子标识, 牧场产物出售时必须带上(实测 1000020)
                uid: toNum(it.uid),
                bagGroupKey,
                count: 0,
                name,
                image: getItemImageById(id),
                category,
                itemType: info ? (Number(info.type) || 0) : 0,
                mutantTypes: itemMutantTypes,
                isMutantItem: itemMutantTypes.length > 0,
                priceId,
                price: info ? (Number(info.price) || 0) : 0,
                priceUnit,
                sellable,
                sellBlockedReason,
                // 能否在背包里点"使用": 由后端按 allowlist 判定, 前端不再自己猜类型
                usable: isManualUsableItemId(id) || (isRanchScene && Number(info && info.type) === 109),
                level: info ? (Number(info.level) || 0) : 0,
                interactionType,
                hoursText: '',
            });
        }
        const row = merged.get(bagGroupKey);
        row.count += count;
    }

    // 容器道具的 count 是**剩余秒数**, 统一换算成"N.N小时"。
    // ⚠ 2026-11-20 补: 罐头桶(7003 无机 / 7004 有机)的 interaction_type 是
    //   feedbucket / feedbucketpro, 不是 fertilizerbucket ——
    //   旧代码只认 fertilizerbucket, 于是罐头桶永远没有 hoursText,
    //   首页就显示 0.0h(数据其实取到了)。
    const CONTAINER_INTERACTION_TYPES = new Set([
        'fertilizerbucket',   // 1011/1012 化肥桶
        'feedbucket',         // 7003 无机罐头桶
        'feedbucketpro',      // 7004 有机罐头桶
    ]);
    const items = Array.from(merged.values()).map((row) => {
        if (CONTAINER_INTERACTION_TYPES.has(String(row.interactionType || '').toLowerCase()) && row.count > 0) {
            const hoursFloor1 = Math.floor((row.count / 3600) * 10) / 10;
            row.hoursText = `${hoursFloor1.toFixed(1)}小时`;
        } else {
            row.hoursText = '';
        }
        return row;
    });
    items.sort((a, b) => {
        const taRaw = Number(a.itemType || 0);
        const tbRaw = Number(b.itemType || 0);
        const typePriority = new Map([
            [17, 0],
            [5, 1],
            [6, 2],
        ]);
        const ta = typePriority.has(taRaw) ? typePriority.get(taRaw) : (taRaw > 0 ? (1000 + taRaw) : Number.MAX_SAFE_INTEGER);
        const tb = typePriority.has(tbRaw) ? typePriority.get(tbRaw) : (tbRaw > 0 ? (1000 + tbRaw) : Number.MAX_SAFE_INTEGER);
        if (ta !== tb) return ta - tb;
        const ca = Number(a.count || 0);
        const cb = Number(b.count || 0);
        if (cb !== ca) return cb - ca;
        const ida = Number(a.id || 0);
        const idb = Number(b.id || 0);
        if (ida !== idb) return ida - idb;
        return String(a.bagGroupKey || '').localeCompare(String(b.bagGroupKey || ''));
    });
    // 被排除货币补名字(ItemInfo): 金券/松果币/牧场经验/动物收藏点
    for (const c of currencies) {
        const info = getItemById(c.id) || null;
        c.name = info && info.name ? String(info.name) : `物品${c.id}`;
    }
    return { totalKinds: items.length, items, originalItems, currencies };
}

async function getBagDetail() {
    const bagReply = await getBag();
    const rawItems = getBagItems(bagReply);
    return buildBagDetailFromItems(rawItems);
}

// ============ 牧场背包(独立于农场, 2026-11-17 实测) ============
// ⚠ ItemService.Bag 返回的是**农场**背包, 牧场物(牧草/幼崽/便便/罐头)在里面是 0;
//   牧场仓库必须用 GetBag{global_scene_id:2}。
//   见 docs/mc-ranch/牧场仓库（MCWarehouse）功能文档.md
const RANCH_SCENE_ID = 2;

/** 拉牧场背包(全量) */
async function getRanchBag() {
    const body = types.GetBagRequest.encode(types.GetBagRequest.create({
        global_scene_id: toLong(RANCH_SCENE_ID),
        tab_id: toLong(0),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'GetBag', body);
    return types.GetBagReply.decode(replyBody);
}

/**
 * 牧场经验(物品 1102 累计值) —— 注意它和农场经验(1101)是两个独立计数器。
 * 实测(20261118 抓包): 1102 = 17396, 游戏内牧场界面显示 Lv9 / 7396/1.3万,
 * 即 17396 - 7396 = 10000 = Lv9 的累计起点。所以 1102 是牧场经验累计总值。
 */
async function getRanchExp() {
    const reply = await getRanchBag();
    const list = [...(reply.items || []), ...(reply.virtual_items || [])];
    const it = list.find(x => toNum(x.id) === 1102);
    return it ? toNum(it.count) : 0;
}

/** 牧场背包物品列表 [{id, count, itemType?}] */
async function getRanchBagItems() {
    const reply = await getRanchBag();
    return (reply && reply.items ? reply.items : []).map(it => ({
        id: toNum(it.id),
        count: toNum(it.count),
        uid: toNum(it.uid),
    }));
}

/** 牧场背包 → 与 getBagDetail 同形 */
async function getRanchBagDetail() {
    return buildBagDetailFromItems(await getRanchBagItems(), { scene: 'ranch' });
}

/** 牧场背包页签 */
/**
 * 牧场背包页签。
 *
 * ⚠ 必须把 protobuf Long 转成数字再返回: 直接回 Long 对象会让前端拿到
 *   {"low":5,"high":0,"unsigned":false}, 页签点击/过滤全部失效(线上实测)。
 *
 * 页签 id 与物品 itemType 的对应(2026-11-18 线上实测):
 *   5 牧场产物 ← itemType 107(蛋类)
 *   6 牧场幼崽 ← itemType 105
 *   7 牧场饲料 ← itemType 109(罐头)
 *   8 牧场道具 ← itemType 108(便便) / 106(成品动物)
 * 这里一并把 itemType 算好给前端, 免得前端自己猜。
 */
// ⭐ 2026-11-19 修正: 106 是**成品动物**(整鸡/鸭/鹅/巨大鸭), 属于"牧场产物", 不是道具。
//   用户实测背包里整鸡 x1197 全被归到「道具」页, 而且自动出售只认 107 导致越堆越多。
const RANCH_TAB_ITEM_TYPES = {
    5: [107, 106],   // 牧场产物: 蛋/崽(107) + 成品动物(106)
    6: [105],        // 牧场幼崽
    7: [109],        // 牧场饲料(罐头)
    8: [108],        // 牧场道具(便便)
};

async function getRanchBagTabs() {
    const body = types.GetBagTabRequest.encode(types.GetBagTabRequest.create({
        global_scene_id: toLong(RANCH_SCENE_ID),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'GetBagTab', body);
    const reply = types.GetBagTabReply.decode(replyBody);
    const tabs = (reply && reply.tabs ? reply.tabs : []).map((t) => {
        const id = toNum(t.id);
        return {
            id,
            name: t.name || '',
            capacity: toNum(t.capacity),
            field4: toNum(t.field4),
            // 该页签对应的物品类型(前端据此过滤, 不再自行推断)
            itemTypes: RANCH_TAB_ITEM_TYPES[id] || [],
        };
    });
    return { tabs };
}

// ============ 出售逻辑 ============

// 自动出售排除的物品 id(2026-11-24): 7001 牧草是牧场饲料(农场种牧草种子收的),
// 卖了只有 5 金币/根, 但喂牧草机保的是动物产出(蛋/崽) — 用户定案"补草优先用农场种植的",
// 收获的牧草必须留在背包等 autoFeedMachine 优先灌入, 绝不能被 sellAllFruits 当果实卖掉。
const SELL_EXCLUDED_ITEM_IDS = new Set([7001]);

// 活动果实自动出售白名单(2026-12-02): ItemInfo price=0 且背包格子无 #100.show.sell,
// 旧价格预判会把它们全部拦下; 官方客户端不做价格预判直接卖(抓包 161222 实证)。
// 官方 ItemInfo/Plant 收录后价格兜底走原路径, 这个白名单只补「两头都没价」的洞。
const AUTO_SELLABLE_ACTIVITY_FRUIT_IDS = new Set([
    40307,    // 红薯(以薯换福)
    41221,    // 青梅(秋祈良愿)
    40525,    // 森野甜莓
    40526,    // 森野白桃
    40527,    // 森野甜橙
    40528,    // 森野红柚
    40529,    // 森野芭乐
    40021,    // 森野可可豆
    41435,    // 森野柿子
    49005,    // 森野黄金芽
]);

/**
 * 检查并出售所有果实
 */
/**
 * 是不是"黄金果实": 物品名/资源路径含黄金标识, 或带黄金变异枚举 5
 */
function isGoldenFruitItem(item, id) {
    const info = getItemById(id) || {};
    if (/黄金/.test(String(info.name || ''))) return true;
    if (String(info.asset_name || '').startsWith('gold/')) return true;
    const mts = (item && item.mutant_types) || [];
    for (let i = 0; i < mts.length; i++) {
        const mid = Number(mts[i]);
        if (mid > 0 && GOLDEN_MUTANT_ENUM_IDS.has(mid)) return true;
        const mutation = mid > 0 ? getMutantByEnumId(mid) : null;
        const mName = mutation && mutation.name;
        if (mName && /黄金/.test(String(mName))) return true;
    }
    return false;
}

async function sellAllFruits() {
    const sellEnabled = isAutomationOn('sell');
    if (!sellEnabled) {
        return;
    }
    // 设置里的"连黄金果实一起卖"(默认关): 关着就把黄金果实留在背包
    const sellGolden = getSellGoldenFruit();
    let goldenSoldCount = 0;
    try {
        const bagReply = await getBag();
        const items = getBagItems(bagReply);

        const toSell = [];
        const names = [];
        // 分两组: 普通果实(卖得金币) / 黄金果实(卖得金豆豆) —— 分开卖才能分别统计收益
        const normalToSell = [];
        const goldenToSell = [];
        for (const item of items) {
            const id = toNum(item.id);
            const count = toNum(item.count);
            const itemInfo = getItemById(id);
            const itemType = itemInfo ? (Number(itemInfo.type) || 0) : 0;
            if (itemType !== 6 && itemType !== 17) continue;
            // 牧草(7001)是牧场饲料, 不出售 — 留给 autoFeedMachine 优先灌牧草机
            if (SELL_EXCLUDED_ITEM_IDS.has(id)) continue;
            // 品质变异果实默认保留, 是否出售由品种和设置决定
            let hasQualityMutant = false;
            if (item.mutant_types && item.mutant_types.length > 0) {
                try {
                    for (let smi = 0; smi < item.mutant_types.length; smi++) {
                        const smId = Number(item.mutant_types[smi]);
                        if (smId <= 0) continue;
                        const mutation = getMutantByEnumId(smId);
                        if (mutation && (mutation.quality === '天工' || mutation.quality === '珍品' || mutation.quality === '稀有')) {
                            hasQualityMutant = true;
                            log('仓库', `品质变异物品: ${getFruitName(id)} x${count} (${mutation.name}) — 是否出售取决于"连黄金果实一起卖"设置`, {
                                module: 'warehouse',
                                event: 'quality_mutant_item',
                                result: 'evaluated',
                                itemId: id,
                                count,
                            });
                            break;
                        }
                    }
                } catch {}
            }
            // 黄金果实: 默认保留(含普通"黄金果"与黄金_天工等变异果实),
            // 只有设置里勾了"连黄金果实一起卖"才会进入出售流程
            const goldenItem = isGoldenFruitItem(item, id);
            if (goldenItem && !sellGolden) {
                continue;
            }
            // 勾了"连黄金果实一起卖"时, 黄金果实自身的品质变异不再拦它
            const allowGolden = goldenItem && sellGolden;
            // ⭐ 2026-12-02: 活动果实(青梅/森野系列/红薯等) ItemInfo price=0 且背包格子
            //   连 #100.show.sell 都没有(线上实测 3 号青梅 9723 个 priceId=0) →
            //   isSellableItem 判「无出售价格」整批拦下。官方客户端根本不做价格预判
            //   (抓包 161222: 青梅/森野/红薯全混一批直接卖, 全带 uid, 服务端按类型结算金币/金豆豆)
            //   → 这类格子直接放行, 实卖价以服务端结算为准。
            const sellable = isSellableItem(item) || (AUTO_SELLABLE_ACTIVITY_FRUIT_IDS.has(id) && toNum(item.uid) > 0);
            if ((!hasQualityMutant || allowGolden) && sellable && count > 0) {
                toSell.push(item);
                const suffix = (item.mutant_types && item.mutant_types.length > 0) ? '(变异)' : '';
                names.push(`${getFruitName(id)}x${count}${suffix}${goldenItem ? '[黄金]' : ''}`);
                if (goldenItem) {
                    goldenSoldCount += count;
                    goldenToSell.push(item);
                } else {
                    normalToSell.push(item);
                }
            }
        }

        if (toSell.length === 0) {
            log('仓库', '无果实可出售');
            return;
        }

        if (goldenSoldCount > 0) {
            log('仓库', `连黄金果实一起出售(设置已开启): 共 ${goldenSoldCount} 个`, {
                module: 'warehouse', event: 'sell_golden_fruit', result: 'ok', count: goldenSoldCount,
            });
        }

        const totalsBefore = getCurrentTotals();
        const goldBefore = totalsBefore.gold;
        let serverGoldTotal = 0;      // 金币(普通果实)
        let serverBeanTotal = 0;      // 金豆豆(黄金果实)
        let knownGold = goldBefore;
        const sellGroups = [
            { label: '普通果实', unit: '金币', list: normalToSell },
            { label: '黄金果实', unit: '金豆豆', list: goldenToSell },
        ].filter((g) => g.list.length > 0);

        const groupStats = [];
        for (const group of sellGroups) {
            let goldGain = 0;
            let beanGain = 0;
            for (let i = 0; i < group.list.length; i += SELL_BATCH_SIZE) {
                const batch = group.list.slice(i, i + SELL_BATCH_SIZE);
                try {
                    const reply = await sellItems(batch);
                    const gains = getCurrencyGains((reply && reply.get_items) || []);
                    if (gains.gold <= 0 && gains.bean <= 0 && gains.coupon <= 0) {
                        // 回包没给币种时退回旧的金币推断逻辑
                        const inferred = deriveGoldGainFromSellReply(reply, knownGold);
                        knownGold = inferred.nextKnownGold;
                        goldGain += Math.max(0, toNum(inferred.gain));
                    } else {
                        goldGain += gains.gold;
                        beanGain += gains.bean;
                    }
                } catch (batchErr) {
                    // 某个条目可能参数非法，降级为逐个出售，跳过错误条目
                    logWarn('仓库', `批量出售失败，改为逐个重试: ${batchErr.message}`);
                    for (const it of batch) {
                        try {
                            const singleReply = await sellItems([it]);
                            const gains = getCurrencyGains((singleReply && singleReply.get_items) || []);
                            if (gains.gold <= 0 && gains.bean <= 0 && gains.coupon <= 0) {
                                const inferred = deriveGoldGainFromSellReply(singleReply, knownGold);
                                knownGold = inferred.nextKnownGold;
                                goldGain += Math.max(0, toNum(inferred.gain));
                            } else {
                                goldGain += gains.gold;
                                beanGain += gains.bean;
                            }
                        } catch (singleErr) {
                            const sid = toNum(it.id);
                            const sc = toNum(it.count);
                            logWarn('仓库', `跳过不可售物品: ID=${sid} x${sc} (${singleErr.message})`, {
                                module: 'warehouse',
                                event: '跳过不可售物品',
                                result: 'skip',
                                itemId: sid,
                                count: sc,
                            });
                        }
                    }
                }
                if (i + SELL_BATCH_SIZE < group.list.length) await sleep(300);
            }
            serverGoldTotal += goldGain;
            serverBeanTotal += beanGain;
            groupStats.push({ label: group.label, unit: group.unit, count: group.list.length, gold: goldGain, bean: beanGain });
        }
        // 等待金币通知更新（最多 2s）
        let goldAfter = goldBefore;
        const startWait = Date.now();
        while (Date.now() - startWait < 2000) {
            const currentGold = (getUserState() && getUserState().gold) ? getUserState().gold : goldAfter;
            if (currentGold !== goldBefore) {
                goldAfter = currentGold;
                break;
            }
            await sleep(200);
        }
        const totalsAfter = getCurrentTotals();
        const totalGoldDelta = goldAfter > goldBefore ? (goldAfter - goldBefore) : 0;
        const totalsDeltaGold = totalsAfter.gold - totalsBefore.gold;
        const totalsDeltaExp = totalsAfter.exp - totalsBefore.exp;

        // 通知缺失时，尝试从背包读取金币做最终兜底
        let bagDelta = 0;
        if (totalGoldDelta <= 0 && serverGoldTotal <= 0) {
            try {
                const bagAfter = await getBag();
                const bagGold = getGoldFromItems(getBagItems(bagAfter));
                if (bagGold > goldBefore) bagDelta = bagGold - goldBefore;
            } catch {}
        }

        const totalGoldEarned = Math.max(serverGoldTotal, totalGoldDelta, bagDelta);
        if (totalGoldDelta <= 0 && totalGoldEarned > 0) {
            // 某些情况下 ItemNotify 丢失，使用出售回包做金币兜底同步
            const state = getUserState();
            if (state) {
                state.gold = Number(state.gold || 0) + totalGoldEarned;
                updateStatusGold(state.gold);
            }
        }
        // 收益文案: 普通果实 → 金币, 黄金果实 → 金豆豆(用户要求分开显示)
        const gainText = [];
        if (serverGoldTotal > 0) gainText.push(`金币 +${serverGoldTotal}`);
        if (serverBeanTotal > 0) gainText.push(`金豆豆 +${serverBeanTotal}`);
        const groupText = groupStats.map((g) => {
            const gain = [];
            if (g.gold > 0) gain.push(`金币+${g.gold}`);
            if (g.bean > 0) gain.push(`金豆豆+${g.bean}`);
            return `${g.label} ${g.count} 种${gain.length ? ` → ${gain.join('/')}` : ''}`;
        }).join('；');
        const shownGold = Math.max(serverGoldTotal, totalGoldEarned);
        const noGain = shownGold <= 0 && serverBeanTotal <= 0;
        log('仓库', `出售 ${names.join(', ')}${gainText.length ? ` → ${gainText.join('，')}` : ''}`
            + `${groupText ? `（${groupText}）` : ''}${noGain ? ' ⚠ 未收到收益回包' : ''}`, {
            module: 'warehouse',
            event: noGain ? 'sell_done' : 'sell_success',
            result: noGain ? 'unknown_gain' : 'ok',
            count: toSell.length,
            gold: serverGoldTotal || totalGoldEarned,
            goldBean: serverBeanTotal,
            groups: groupStats,
            totalsBefore,
            totalsAfter,
            totalsDeltaGold,
            totalsDeltaExp,
        });

        // 发送出售事件，用于统计金币收益
        if (totalGoldEarned > 0) {
            networkEvents.emit('sell', totalGoldEarned);
        }
    } catch (e) {
        logWarn('仓库', `出售失败: ${e.message}`);
    }
}

async function getBagSeeds() {
    const bagReply = await getBag();
    const rawItems = getBagItems(bagReply);
    const merged = new Map();

    for (const item of (rawItems || [])) {
        const seedId = toNum(item && item.id);
        const count = toNum(item && item.count);
        if (seedId <= 0 || count <= 0) continue;

        // 优先用植物表；新种子可能尚未进 Plant.json，回退 ItemInfo(type=5 种子物品)
        const plant = getPlantBySeedId(seedId);
        const seedItem = plant ? null : getItemById(seedId);
        if (!plant && !(seedItem && Number(seedItem.type) === 5)) continue;

        const current = merged.get(seedId) || {
            seedId,
            name: plant
                ? String(plant.name || `种子#${seedId}`)
                : String(seedItem.name || `种子#${seedId}`).replace(/种子$/, ''),
            count: 0,
            requiredLevel: plant
                ? Math.max(0, Number(plant.land_level_need || 0))
                : Math.max(0, Number(seedItem.level || 0)),
            image: getSeedImageBySeedId(seedId) || getItemImageById(seedId),
            plantSize: Math.max(1, Number((plant && plant.size) || 1)),
        };
        current.count += count;
        merged.set(seedId, current);
    }

    return Array.from(merged.values());
}

module.exports = {
    getBag,
    getBagDetail,
    sellItems,
    getRanchBag,
    getRanchExp,
    getRanchBagItems,
    getRanchBagDetail,
    getRanchBagTabs,
    useItem,
    batchUseItems,
    openFertilizerGiftPacksSilently,
    openGiftPacksSilently,
    autoUseBagItems,
    isAutoUsableItemId,
    isManualUsableItemId,
    resetAutoUseFailedIds,
    getFertilizerGiftDailyState: () => ({
        key: 'fertilizer_gift_open',
        doneToday: fertilizerGiftDoneDateKey === getDateKey(),
        lastOpenAt: fertilizerGiftLastOpenAt,
    }),
    sellAllFruits,
    isGoldenFruitItem,
    isSellableItem,
    getSellBlockReason,
    getBagItemPrice,
    getBagItems,
    getBagCountMap,
    diffRewardGains,
    getBagSeeds,
    getContainerHoursFromBagItems,
    __privateWarehouseFns: {
        buildBagDetailFromItems,
        getItemMutantTypes,
        getMutationGroupKey,
    },
};
