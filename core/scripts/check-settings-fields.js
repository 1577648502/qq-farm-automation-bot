/**
 * 设置字段一致性检查: 「能保存的字段」是否都能「读回来」
 *
 * 为什么需要:
 *   设置链路有三处独立白名单, 新增字段时最容易漏掉某一处, 表现为
 *   "改了没保存" / "保存了但页面回显成默认值":
 *     ① 前端 settings 默认对象(web/src/stores/setting.ts)      —— 页面认哪些字段
 *     ② 保存侧 data-provider.js saveSettings 的 snapshot 对象   —— 哪些字段能存进 store
 *     ③ 读取侧 admin.js GET /api/settings 的 res.json data 对象 —— 哪些字段能读回来
 *   本仓库已因此踩过两次(robMaxPerRun/robDailyLimit/buyBookEnabled/buyBookCount 全漏过)。
 *
 * 用法: node scripts/check-settings-fields.js
 * 退出码 1 = 保存侧有字段读不回来(必须修)
 */
const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, '..', 'web');

/**
 * 从某段源码里按"固定缩进 + key:"提取对象字面量的键
 * @param regionMarker 先定位到这个标记之后, 再找 startMarker(避免命中文件里更早的同名代码)
 */
function extractKeys(file, startMarker, indent, regionMarker = '') {
    if (!fs.existsSync(file)) return new Set();
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const from = regionMarker ? lines.findIndex(l => l.includes(regionMarker)) : 0;
    if (from < 0) return new Set();
    const start = lines.findIndex((l, i) => i > from && l.includes(startMarker));
    if (start < 0) return new Set();
    const keys = new Set();
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*$/.test(line) || /^\s*\/\//.test(line)) continue;
        const cur = line.match(/^ */)[0].length;
        // 还没进入目标对象时(如 res.json({ 下的 ok/data 行)先跳过; 取到键之后再遇到更浅的缩进才算结束
        if (cur < indent) {
            if (keys.size) break;
            continue;
        }
        if (cur !== indent) continue;                  // 嵌套内容
        // 兼容 `key: value` 与简写 `key,`(读取侧很多字段是简写)
        const m1 = line.match(/^\s*([a-z_$][\w$]*)\s*:/i);
        const m2 = line.match(/^\s*([a-z_$][\w$]*)\s*,\s*$/i);
        const key = (m1 && m1[1]) || (m2 && m2[1]);
        if (key) keys.add(key);
    }
    return keys;
}

const saveKeys = extractKeys(path.join(ROOT, 'src/runtime/data-provider.js'), 'const snapshot = {', 16);
const readKeys = extractKeys(path.join(ROOT, 'src/controllers/admin.js'), 'res.json({', 20, "app.get('/api/settings'");
readKeys.add('intervals');   // 读取侧有若干字段来自局部变量拼接, 这里放宽
const frontKeys = extractKeys(path.join(WEB, 'src/stores/setting.ts'), 'robTreasureIntervalMinutes: 10,', 2);

// ⑤ worker 下发: 主进程保存后靠 config_sync → buildConfigSnapshotForAccount 把配置推给
//    worker 进程。漏在这里 = **页面保存成功、store 也写对了, 但 worker 一直用旧值**
//    (2026-11-19 线上: 账号 1 设了"背包优先", worker 仍按 max_profit 买鸡)。
const syncKeys = extractKeys(path.join(ROOT, 'src/runtime/runtime-state.js'), 'return {', 12);

// 这些字段在 worker 侧不是从 config_sync 读的:
//   · 奶茶/夺宝/活动开关等由 worker 自己 require('../models/store') 的 getter 现取
//     (store 在每个进程各有一份, worker 靠 config_sync 里的同字段值覆盖)
//   · 间隔/自动化/黑名单等早已显式列出
// 这里只检查"牧场幼崽策略"这一类必须随 config_sync 走的字段, 全部逐条明确。
const WORKER_SYNC_REQUIRED = [
    'ranchCubStrategy', 'ranchCubPriority', 'ranchCubExclude', 'ranchCubFallbackStrategy',
    // 口令码列表(2026-12-04): 不外下发 worker 就永远只兑内置码, 用户加的码"保存了兑不了"
    'giftCodes', 'giftCodeEnabled',
    // 稀有商店(2026-12-04): 不下发 worker 就永远用默认值(金币上限/轮次改了不生效)
    'refreshShopEnabled', 'refreshShopBuyWithDiamond', 'refreshShopAdRefresh',
    'refreshShopMaxGoldPerSlot', 'refreshShopMaxRounds',
    // 以薯换福(2026-12-08): 一个 maple 字段都没下发过 → 保存后 worker 里是旧值
    'mapleEnabled', 'mapleSell', 'mapleSellMinTier', 'mapleSellTargetGid',
    'mapleAutoExchange', 'mapleExchangeRules',
    // 图鉴激活计划(2026-12-08): 不下发 worker 就永远读 off, 设置里选了也不种图鉴
    'illustratedPlanMode',
    // 牧场图鉴激活计划(2026-12-08): 同上, 牧场侧
    'ranchIllustratedPlanMode',
];

// 只关心这些前缀(避免把 intervals/ui 等历史噪音算进来)
const WATCH = /^(?:rob|buyBook|stealth|fertilizer|plant|bagSeed|steal|giftCode|refreshShop|illustrated|ranchIllustrated)/;

// 前端有意做的字段别名(读取侧用短名, 前端再映射成长名)
const ALIASES = {
    plantingStrategy: ['strategy'],
    preferredSeedId: ['preferredSeed'],
};
const isReadable = (key) => readKeys.has(key)
    || (ALIASES[key] || []).some(alias => readKeys.has(alias));

// ④ 保存规格表: data-provider 把字段塞进 snapshot 之后, applyConfigSnapshot 才是
//   真正写进 store 的地方, 而它**只认 ACCOUNT_CONFIG_NORMALIZERS 规格表**里的字段。
//   没登记 = 悄悄丢弃(2026-11-19 线上: ranchCubStrategy 选了 max_level 保存不成功)。
const storeSrc = fs.readFileSync(path.join(ROOT, 'src/models/store.js'), 'utf8');
const tableMatch = storeSrc.match(/const ACCOUNT_CONFIG_NORMALIZERS = \{([\s\S]*?)\n\};/);
const normalizerKeys = new Set();
if (tableMatch) {
    for (const line of tableMatch[1].split('\n')) {
        const m = line.match(/^\s{4}([a-z_$][\w$]*)\s*:/i);
        if (m) normalizerKeys.add(m[1]);
    }
}
// 这些字段由 applyConfigSnapshot 的"显式写法"分支单独处理, 不在规格表里也正常
const EXPLICIT_HANDLED = new Set([
    'plantingStrategy', 'bagSeedPriority', 'bagSeedFallbackStrategy',
    'plantBlacklist', 'plantSeedExclude', 'knownFriendGids',
    'milkTeaStoreName', 'milkTeaEmployerGid', 'milkTeaHireGids',
    // 以薯换福(2026-11-29 修复保存链路后走显式分支)
    'mapleEnabled', 'mapleSell', 'mapleSellMinTier', 'mapleAutoExchange', 'mapleExchangeRules',
    'mapleSellTargetGid',   // 2026-12-06 跨号卖薯目标(其他号全卖给账号6)
    'intervals', 'friendQuietHours', 'ui', 'automation',
    // 已下线功能: applyConfigSnapshot 里显式强制关闭, 不接受保存值
    'milkTeaAutoTask',
]);

const droppedOnSave = [...saveKeys]
    .filter(k => !EXPLICIT_HANDLED.has(k) && !normalizerKeys.has(k))
    .sort();

const canSaveNotRead = [...saveKeys].filter(k => WATCH.test(k) && !isReadable(k)).sort();
const expectNotRead = [...frontKeys].filter(k => WATCH.test(k) && !readKeys.has(k) && !saveKeys.has(k)).sort();
const missingInSync = WORKER_SYNC_REQUIRED.filter(k => saveKeys.has(k) && !syncKeys.has(k));

// ⑤ 前端保存 payload: settings.ts 的 performSaveSettings 里那个大对象。
//   前端"页面上有输入框、类型里也有字段"但**没放进 payload** → 后端永远收不到,
//   表现同样是"改了保存不成功"(2026-11-19 牧场幼崽策略就是这样)。
const settingTs = fs.readFileSync(path.join(WEB, 'src/stores/setting.ts'), 'utf8');
const payloadMatch = settingTs.match(/const settingsPayload = \{([\s\S]*?)\n {6}\}/);
const frontPayloadKeys = new Set();
if (payloadMatch) {
    for (const line of payloadMatch[1].split('\n')) {
        const m = line.match(/^\s*([a-z_$][\w$]*)\s*:/i);
        if (m) frontPayloadKeys.add(m[1]);
    }
}
// 后端能保存的字段(排除只读/仅服务端设置项)都应该能从界面发出去
// 这些字段界面上没有输入控件(历史遗留 / 由别的接口单独设置), 不算漏发
const NO_UI_FIELDS = new Set([
    'milkTeaAutoHire', 'milkTeaAutoTask', 'milkTeaEmployerGid', 'milkTeaHireGids',
]);
const frontMissing = [...saveKeys]
    .filter(k => k !== 'accountId' && !NO_UI_FIELDS.has(k) && !frontPayloadKeys.has(k))
    .sort();

// ⑥ 第二道白名单: normalizeAccountConfig 从 cloneAccountConfig(fallback) 起步, 再**逐字段**搬 src。
//   规格表里登记了、这里没搬 = applyConfigSnapshot 写进去了, 但每次读回都被重置成默认值。
//   2026-12-08 线上: illustratedPlanMode 就是这样"保存成功、回显立刻变回关闭"。
const normalizeMatch = storeSrc.match(/function normalizeAccountConfig\(input, fallback = accountFallbackConfig\) \{([\s\S]*?)\n\}/);
const normalizeBody = normalizeMatch ? normalizeMatch[1] : '';
const notCarried = normalizeBody
    ? [...normalizerKeys].filter(k => !new RegExp(`src\\.${k}\\b`).test(normalizeBody)).sort()
    : [];

let bad = 0;
if (notCarried.length) {
    bad += notCarried.length;
    console.error('✗ 规格表里有、normalizeAccountConfig 没搬(保存后读回会被重置成默认值):');
    notCarried.forEach(k => console.error(`  - ${k}  → 在 store.js normalizeAccountConfig 里补一行 src.${k} 的搬运`));
}
if (frontMissing.length) {
    bad += frontMissing.length;
    console.error('✗ 后端可保存、但前端保存 payload 没带(改了不会生效):');
    frontMissing.forEach(k => console.error(`  - ${k}  → 加到 web/src/stores/setting.ts 的 settingsPayload`));
}
if (missingInSync.length) {
    bad += missingInSync.length;
    console.error('✗ 保存侧有、config_sync 没下发(worker 会一直用启动时的旧值, 表现为"保存不生效"):');
    missingInSync.forEach(k => console.error(`  - ${k}  → 加到 runtime-state.js buildConfigSnapshotForAccount 的返回对象里`));
}
if (droppedOnSave.length) {
    bad += droppedOnSave.length;
    console.error('✗ 保存侧有、applyConfigSnapshot 规格表没有(会被静默丢弃, 表现为"保存不成功"):');
    droppedOnSave.forEach(k => console.error(`  - ${k}  → 加到 store.js 的 ACCOUNT_CONFIG_NORMALIZERS, 或写显式分支`));
}
if (canSaveNotRead.length) {
    bad += canSaveNotRead.length;
    console.error('✗ 保存侧有、读取侧没有(会导致"保存了但回显默认值"):');
    canSaveNotRead.forEach(k => console.error(`  - ${k}  → 需要加到 admin.js GET /api/settings 的 res.json data 里`));
}
if (expectNotRead.length) {
    console.error(`⚠ 前端有默认值、接口既不返回也不能保存(仅提示): ${expectNotRead.join(', ')}`);
}

console.log(`保存侧字段 ${saveKeys.size} 个 / 读取侧 ${readKeys.size} 个 / 前端默认 ${frontKeys.size} 个`);
if (bad) process.exit(1);
console.log('✓ 设置字段读写一致');
